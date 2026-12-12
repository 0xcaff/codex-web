import { serialize, deserialize } from "@ungap/structured-clone";
import electronVersions from "../electron-versions.json";
import {
  mapBrowserPathToInitialRoute,
  mapMemoryPathToBrowserPath,
} from "./routes";
import {
  handleLocalFilePickerMessage,
  isLocalFilePickerMessage,
} from "./files";
import {
  openSelectWorkspaceRootDialog,
  type WorkspaceDirectoryEntries,
} from "./workspace-root-dialog";

type IpcListener = (event: unknown, ...args: unknown[]) => void;

type RendererToMainMessage =
  | {
      type: "ipc-renderer-invoke";
      requestId: string;
      channel: string;
      args: unknown[];
    }
  | {
      type: "ipc-renderer-post-message";
      channel: string;
      message: unknown;
      portIds: string[];
    }
  | {
      type: "message-port-message";
      portId: string;
      data: ReturnType<typeof serialize>;
      portIds: string[];
    }
  | {
      type: "message-port-close";
      portId: string;
    }
  | {
      type: "ipc-renderer-send";
      channel: string;
      args: unknown[];
    }
  | {
      type: "workspace-directory-entries-request";
      requestId: string;
      directoryPath: string | null;
      directoriesOnly: boolean;
    };

type MainToRendererMessage =
  | {
      type: "ipc-main-post-message";
      channel: string;
      message: ReturnType<typeof serialize>;
      portIds: string[];
    }
  | {
      type: "ipc-main-event";
      channel: string;
      args: unknown[];
    }
  | {
      type: "ipc-renderer-invoke-result";
      requestId: string;
      ok: true;
      result: unknown;
    }
  | {
      type: "ipc-renderer-invoke-result";
      requestId: string;
      ok: false;
      errorMessage: string;
    }
  | {
      type: "workspace-directory-entries-result";
      requestId: string;
      ok: true;
      result: WorkspaceDirectoryEntries;
    }
  | {
      type: "workspace-directory-entries-result";
      requestId: string;
      ok: false;
      errorMessage: string;
    }
  | {
      type: "message-port-message";
      portId: string;
      data: ReturnType<typeof serialize>;
      portIds: string[];
    }
  | {
      type: "message-port-close";
      portId: string;
    };

const RECONNECT_DELAY_MS = 1_000;

type MemoryNavigationChange = {
  action: "POP" | "PUSH" | "REPLACE";
  delta: number;
  location: {
    hash: string;
    key: string;
    pathname: string;
    search: string;
    state: unknown;
  };
};

type StatsigGateEvaluation = {
  name: string;
  value: boolean;
  [key: string]: unknown;
};

type ElectronShimState = {
  services?: Record<string, unknown>;
  initialRoute?: string;
  initialSidebarState?: boolean;
  closeSidebar?: () => void;
  onMemoryNavigationChanged?: (navigation: MemoryNavigationChange) => void;
  overrideAdapter?: {
    getGateOverride?: (
      evaluation: StatsigGateEvaluation,
      ...args: unknown[]
    ) => StatsigGateEvaluation | null;
  };
};

declare global {
  interface Window {
    __ELECTRON_SHIM__?: ElectronShimState;
  }
}

declare const __CODEX_APP_VERSION__: string;

let requestCounter = 0;
let socket: WebSocket | null = null;
let needsReload = false;
let reconnectTimeoutId: number | null = null;
const outboundQueue: RendererToMainMessage[] = [];
const pendingInvokes = new Map<
  string,
  {
    reject: (reason?: unknown) => void;
    resolve: (value: unknown) => void;
  }
>();
const pendingDirectoryEntries = new Map<
  string,
  {
    reject: (reason?: unknown) => void;
    resolve: (value: WorkspaceDirectoryEntries) => void;
  }
>();
const rendererListeners = new Map<string, Set<IpcListener>>();
const messagePorts = new Map<
  string,
  { port: MessagePort; downloads?: AppHostDownloads }
>();

type PendingDownload = { fileName: string; base64?: string };

function downloadBase64(fileName: string, base64: string): void {
  const bytes =
    typeof Uint8Array.fromBase64 === "function"
      ? Uint8Array.fromBase64(base64)
      : Uint8Array.from(atob(base64), (character) => character.charCodeAt(0));
  const url = URL.createObjectURL(new Blob([bytes]));
  const link = document.createElement("a");
  link.href = url;
  link.download = fileName;
  link.hidden = true;
  try {
    document.body.append(link);
    link.click();
  } finally {
    link.remove();
    // Keep the URL alive while the browser starts the download.
    window.setTimeout(() => URL.revokeObjectURL(url), 60_000);
  }
}

class AppHostDownloads {
  // Cap'n Web reserves result 0 for the root object. Each push, pipe, and
  // stream allocates the next ID, which later appears in resolve/reject.
  private nextResultId = 1;
  private workspaceFilesId: number | undefined;
  private pending = new Map<number, PendingDownload>();

  outgoing(frame: unknown): unknown {
    if (!Array.isArray(frame)) return frame;
    const [operation, call] = frame;
    if (operation === "release" && typeof call === "number") {
      this.pending.delete(call);
    }
    if (
      operation !== "push" &&
      operation !== "pipe" &&
      operation !== "stream"
    ) {
      return frame;
    }
    const resultId = this.nextResultId++;
    if (
      operation !== "push" ||
      !Array.isArray(call) ||
      call[0] !== "pipeline" ||
      this.workspaceFilesId === undefined ||
      call[1] !== this.workspaceFilesId ||
      !Array.isArray(call[2]) ||
      call[2].length !== 1 ||
      call[2][0] !== "saveCopy" ||
      !Array.isArray(call[3]) ||
      call[3].length !== 1 ||
      !isRecord(call[3][0])
    )
      return frame;

    const request = call[3][0];
    const name =
      typeof request.fileName === "string" ? request.fileName : request.path;
    const fileName =
      (typeof name === "string" && name.split(/[\\/]/).pop()) || "download";

    if (
      Array.isArray(request.bytes) &&
      request.bytes[0] === "bytes" &&
      typeof request.bytes[1] === "string"
    ) {
      this.pending.set(resultId, { fileName, base64: request.bytes[1] });
      // Give the host a literal result so the RPC IDs stay aligned.
      return ["push", { path: fileName }];
    }
    if (
      typeof request.hostId !== "string" ||
      typeof request.path !== "string"
    ) {
      return frame;
    }
    this.pending.set(resultId, { fileName });
    return [
      "push",
      [
        "pipeline",
        call[1],
        ["read"],
        [
          {
            hostId: request.hostId,
            path: request.path,
            representation: "blob",
          },
        ],
      ],
    ];
  }

  incoming(frame: unknown): unknown {
    if (!Array.isArray(frame)) return frame;
    const [operation, id, value] = frame;
    if (
      (operation !== "resolve" && operation !== "reject") ||
      typeof id !== "number"
    )
      return frame;

    if (operation === "resolve" && isRecord(value)) {
      const service = value.workspaceFiles;
      if (
        Array.isArray(service) &&
        service[0] === "export" &&
        typeof service[1] === "number"
      ) {
        this.workspaceFilesId = service[1];
      }
    }
    const download = this.pending.get(id);
    if (!download) return frame;
    this.pending.delete(id);
    if (operation === "reject") return frame;

    try {
      const base64 = download.base64 ?? (isRecord(value) ? value.blob : null);
      if (typeof base64 !== "string")
        throw new Error("Missing workspace file data");
      downloadBase64(download.fileName, base64);
      return ["resolve", id, { path: download.fileName }];
    } catch (error) {
      return [
        "reject",
        id,
        [
          "error",
          "Error",
          error instanceof Error ? error.message : String(error),
        ],
      ];
    }
  }
}

function unimplemented(method: string): never {
  debugger;
  throw new Error(`[electron-stub] ${method} is not implemented`);
}

export function emitRendererEvent(
  channel: string,
  args: unknown[],
  ports: MessagePort[] = [],
): void {
  const listeners = rendererListeners.get(channel);
  if (!listeners || listeners.size === 0) {
    return;
  }
  const event = { sender: null, ports };
  for (const listener of listeners) {
    listener(event, ...args);
  }
}

function bindMessagePort(
  portId: string,
  port: MessagePort,
  downloads?: AppHostDownloads,
): void {
  if (messagePorts.has(portId))
    throw new Error("Duplicate transferred MessagePort id");
  messagePorts.set(portId, { port, downloads });
  port.addEventListener("message", (event) => {
    enqueueMessage({
      type: "message-port-message",
      portId,
      data: serialize(downloads ? downloads.outgoing(event.data) : event.data),
      portIds: exportMessagePorts(event.ports),
    });
  });
  const close = () => {
    if (messagePorts.delete(portId)) {
      port.close();
      enqueueMessage({ type: "message-port-close", portId });
    }
  };
  port.addEventListener("messageerror", close);
  port.addEventListener("close", close);
  port.start();
}

function exportMessagePorts(
  ports: readonly Transferable[],
  appHost = false,
): string[] {
  return ports.map((port) => {
    if (!(port instanceof MessagePort)) {
      throw new TypeError(
        "Only MessagePort transfers are supported by the browser IPC bridge.",
      );
    }
    const portId = `message_port_${nextRequestId()}`;
    bindMessagePort(
      portId,
      structuredClone(port, { transfer: [port] }),
      appHost ? new AppHostDownloads() : undefined,
    );
    return portId;
  });
}

function importMessagePorts(ids: string[]): MessagePort[] {
  return ids.map((id) => {
    const channel = new MessageChannel();
    bindMessagePort(id, channel.port1);
    return channel.port2;
  });
}

function handleIncomingMessage(message: MainToRendererMessage): void {
  if (message.type === "ipc-main-post-message") {
    emitRendererEvent(
      message.channel,
      [deserialize(message.message)],
      importMessagePorts(message.portIds),
    );
    return;
  }

  if (message.type === "ipc-main-event") {
    emitRendererEvent(message.channel, message.args);
    return;
  }

  if (message.type === "ipc-renderer-invoke-result") {
    const pending = pendingInvokes.get(message.requestId);
    if (!pending) {
      return;
    }
    pendingInvokes.delete(message.requestId);
    if (message.ok) {
      pending.resolve(message.result);
      return;
    }
    pending.reject(new Error(message.errorMessage));
    return;
  }

  if (message.type === "message-port-message") {
    const connection = messagePorts.get(message.portId);
    if (connection) {
      const data = deserialize(message.data);
      const ports = importMessagePorts(message.portIds);
      connection.port.postMessage(
        connection.downloads ? connection.downloads.incoming(data) : data,
        ports,
      );
    }
    return;
  }

  if (message.type === "message-port-close") {
    const connection = messagePorts.get(message.portId);
    messagePorts.delete(message.portId);
    connection?.port.close();
    return;
  }

  if (message.type === "workspace-directory-entries-result") {
    const pending = pendingDirectoryEntries.get(message.requestId);
    if (!pending) {
      return;
    }
    pendingDirectoryEntries.delete(message.requestId);
    if (message.ok) {
      pending.resolve(message.result);
      return;
    }
    pending.reject(new Error(message.errorMessage));
  }
}

function flushOutboundQueue(): void {
  if (!socket || socket.readyState !== WebSocket.OPEN) {
    return;
  }
  for (const message of outboundQueue.splice(0)) {
    socket.send(JSON.stringify(message));
  }
}

function scheduleReconnect(): void {
  if (reconnectTimeoutId !== null) {
    return;
  }
  reconnectTimeoutId = window.setTimeout(() => {
    reconnectTimeoutId = null;
    ensureSocket();
  }, RECONNECT_DELAY_MS);
}

function ensureSocket(): void {
  if (
    socket &&
    (socket.readyState === WebSocket.OPEN ||
      socket.readyState === WebSocket.CONNECTING)
  ) {
    return;
  }

  socket = new WebSocket(
    `${window.location.protocol === "https:" ? "wss:" : "ws:"}//${window.location.host}/__backend/ipc`,
  );
  socket.addEventListener("open", () => {
    // App-host RPC transfers MessagePorts once at startup. A new connection needs
    // a fresh app view; replaying requests against the closed ports cannot recover it.
    if (needsReload) {
      window.location.reload();
      return;
    }
    flushOutboundQueue();
  });
  socket.addEventListener("message", (event) => {
    try {
      const message = JSON.parse(String(event.data)) as MainToRendererMessage;
      handleIncomingMessage(message);
    } catch (error) {
      console.error(
        "[electron-stub] failed to parse IPC bridge message",
        error,
      );
    }
  });
  socket.addEventListener("close", () => {
    needsReload = true;
    const error = new Error("Connection to Codex was lost");
    for (const pending of pendingInvokes.values()) pending.reject(error);
    pendingInvokes.clear();
    for (const pending of pendingDirectoryEntries.values())
      pending.reject(error);
    pendingDirectoryEntries.clear();
    outboundQueue.length = 0;
    for (const { port } of messagePorts.values()) {
      port.close();
    }
    messagePorts.clear();
    scheduleReconnect();
  });
  socket.addEventListener("error", () => {
    scheduleReconnect();
  });
}

function enqueueMessage(message: RendererToMainMessage): void {
  outboundQueue.push(message);
  ensureSocket();
  flushOutboundQueue();
}

function nextRequestId(): string {
  requestCounter += 1;
  return `ipc_bridge_${requestCounter}`;
}

function invokeMain(channel: string, args: unknown[]): Promise<unknown> {
  const requestId = nextRequestId();
  return new Promise((resolve, reject) => {
    pendingInvokes.set(requestId, { resolve, reject });
    enqueueMessage({
      type: "ipc-renderer-invoke",
      requestId,
      channel,
      args,
    });
  });
}

function addIpcListener(channel: string, listener: IpcListener): void {
  const listeners = rendererListeners.get(channel) ?? new Set<IpcListener>();
  listeners.add(listener);
  rendererListeners.set(channel, listeners);
}

function shouldCloseSidebarForMemoryPath(path: string): boolean {
  return (
    path === "/" ||
    path.startsWith("/local/") ||
    path === "/skills" ||
    path === "/automations"
  );
}

export function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null;
}

function isUnhandledAddWorkspaceRootOptionMessage(value: unknown): value is {
  root?: unknown;
  type: "electron-add-new-workspace-root-option";
} {
  return (
    isRecord(value) &&
    value.type === "electron-add-new-workspace-root-option" &&
    typeof value.root !== "string"
  );
}

function isOpenInBrowserMessage(value: unknown): value is {
  type: "open-in-browser";
  url: string;
} {
  return (
    isRecord(value) &&
    value.type === "open-in-browser" &&
    typeof value.url === "string"
  );
}

function requestWorkspaceDirectoryEntries(
  directoryPath: string | null,
): Promise<WorkspaceDirectoryEntries> {
  const requestId = nextRequestId();
  return new Promise((resolve, reject) => {
    pendingDirectoryEntries.set(requestId, { resolve, reject });
    enqueueMessage({
      type: "workspace-directory-entries-request",
      requestId,
      directoryPath,
      directoriesOnly: true,
    });
  });
}

const themeMediaQuery = matchMedia("(prefers-color-scheme: dark)");
const buildFlavor: "prod" | "dev" | "agent" | string = "prod";

Object.assign(globalThis, {
  process: {
    argv: [],
    arch: "arm64",
    platform: "darwin",
    versions: { ...electronVersions },
  },
});

window.__ELECTRON_SHIM__ = ((): ElectronShimState => {
  const mobileMediaQuery = matchMedia("(max-width: 768px)");
  const initialRoute = mapBrowserPathToInitialRoute(
    window.location.pathname,
    window.location.search,
  );

  if (initialRoute.browserPath) {
    window.history.pushState(undefined, "", initialRoute.browserPath);
  }

  const electronShim: ElectronShimState = {
    // Keep device-local services in the browser while forwarding other services to the host.
    services: {
      clipboard: {
        async readText(): Promise<string> {
          return navigator.clipboard.readText();
        },
        async writeText(text: string): Promise<void> {
          await navigator.clipboard.writeText(text);
        },
      },
    },
    overrideAdapter: {
      getGateOverride(evaluation) {
        if (evaluation.name === "2911712394") {
          return {
            ...evaluation,
            value: true,
          };
        }

        if (evaluation.name === "1042620455") {
          // Remote control (Slingshot).
          return {
            ...evaluation,
            value: true,
          };
        }

        return null;
      },
    },
    initialRoute: initialRoute.memoryPath,
    initialSidebarState: !mobileMediaQuery.matches,
    onMemoryNavigationChanged(navigation) {
      const path = navigation.location.pathname;
      if (
        navigation.action !== "POP" &&
        mobileMediaQuery.matches &&
        shouldCloseSidebarForMemoryPath(path)
      ) {
        electronShim.closeSidebar?.();
      }

      const browserPath = mapMemoryPathToBrowserPath(path);
      if (browserPath == null) {
        return;
      }

      if (browserPath.titleChange) {
        document.title = browserPath.titleChange;
      }

      if (window.location.pathname === browserPath.path) {
        window.history.replaceState(undefined, "", browserPath.path);
        return;
      }

      window.history.pushState(undefined, "", browserPath.path);
    },
  };

  return electronShim;
})();

export const ipcRenderer = {
  invoke(channel: string, ...args: unknown[]): Promise<unknown> {
    if (channel === "codex_desktop:message-from-view" && args.length === 1) {
      if (isOpenInBrowserMessage(args[0])) {
        window.open(args[0].url, "_blank", "noopener,noreferrer");
        // Forwarding this request would also open Desktop's browser panel.
        return Promise.resolve();
      }

      if (isLocalFilePickerMessage(args[0])) {
        return handleLocalFilePickerMessage(args[0]);
      }

      if (
        isRecord(args[0]) &&
        args[0].type === "electron-pick-workspace-root-option"
      ) {
        return openSelectWorkspaceRootDialog({
          listDirectory: requestWorkspaceDirectoryEntries,
          mode: "pick",
        }).then((root) => {
          if (root) {
            emitRendererEvent("codex_desktop:message-for-view", [
              { type: "workspace-root-option-picked", root },
            ]);
          }
        });
      }

      if (isUnhandledAddWorkspaceRootOptionMessage(args[0])) {
        const message = args[0];
        return openSelectWorkspaceRootDialog({
          listDirectory: requestWorkspaceDirectoryEntries,
        }).then((root) => {
          if (!root) {
            return undefined;
          }

          return invokeMain(channel, [{ ...message, root }]);
        });
      }
    }

    return invokeMain(channel, args);
  },
  on(channel: string, listener: IpcListener): unknown {
    addIpcListener(channel, listener);
    return this;
  },
  once(channel: string, listener: IpcListener): unknown {
    const wrapped: IpcListener = (event, ...args) => {
      this.removeListener(channel, wrapped);
      listener(event, ...args);
    };
    addIpcListener(channel, wrapped);
    return this;
  },
  addListener(channel: string, listener: IpcListener): unknown {
    addIpcListener(channel, listener);
    return this;
  },
  removeListener(channel: string, listener: IpcListener): unknown {
    rendererListeners.get(channel)?.delete(listener);
    return this;
  },
  off(channel: string, listener: IpcListener): unknown {
    return this.removeListener(channel, listener);
  },
  send(channel: string, ...args: unknown[]): void {
    enqueueMessage({
      type: "ipc-renderer-send",
      channel,
      args,
    });
  },
  postMessage(
    channel: string,
    message: unknown,
    transfer?: Transferable[],
  ): void {
    enqueueMessage({
      type: "ipc-renderer-post-message",
      channel,
      message,
      portIds: exportMessagePorts(
        transfer ?? [],
        channel === "codex_desktop:connect-app-host",
      ),
    });
  },
  sendSync(channel: string, ..._args: unknown[]): unknown {
    if (channel === "codex_desktop:get-preload-bootstrap-info") {
      return {
        buildFlavor,
        displays: [
          {
            widthDip: window.screen.width,
            heightDip: window.screen.height,
            scaleFactor: window.devicePixelRatio,
          },
        ],
        sentryInitOptions: {
          codexAppSessionId: "42626fde-7064-471f-b44d-b1a7ad849c7f",
          buildFlavor,
          buildNumber: null,
          appVersion: __CODEX_APP_VERSION__,
          enabled: false,
        },
        initialAppearance: {
          systemThemeVariant: themeMediaQuery.matches ? "dark" : "light",
          reducedMotionPreference: "system",
          opaqueWindowSurfaceEnabled: true,
        },
        initialSwitchStatus: null,
      };
    }

    if (channel === "codex_desktop:get-build-flavor") {
      return buildFlavor;
    }

    if (channel === "codex_desktop:get-uses-owl-app-shell") {
      return false;
    }

    if (channel === "codex_desktop:get-shared-object-snapshot") {
      return {
        host_config: { id: "local", display_name: "Local", kind: "local" },
        remote_ssh_connections: [],
        remote_wsl_connections: [],
        remote_control_connections_state: {
          available: false,
          accessRequired: false,
          authRequired: false,
          clientAuthorized: false,
        },
        local_remote_control_client_id: null,
        pending_worktrees: [],
      };
    }

    if (
      channel === "codex_desktop:get-initial-sidebar-bootstrap" ||
      channel === "codex_desktop:take-initial-switch-status"
    ) {
      return null;
    }

    if (channel === "codex_desktop:get-system-theme-variant") {
      return themeMediaQuery.matches ? "dark" : "light";
    }

    return unimplemented(`ipcRenderer.sendSync(${channel})`);
  },
};

ensureSocket();

export const contextBridge = {
  exposeInMainWorld(_key: string, _api: unknown): void {
    Reflect.set(window, _key, _api);
  },
};

export const webUtils = {
  getPathForFile(_file: File): string | null {
    return unimplemented("webUtils.getPathForFile");
  },
};

export const webFrame = {};
