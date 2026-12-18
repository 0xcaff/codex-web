import { serialize, deserialize } from "@ungap/structured-clone";
import electronVersions from "../electron-versions.json";
import {
  mapBrowserPathToInitialRoute,
  mapMemoryPathToBrowserPath,
} from "./routes";
import {
  pickBrowserFiles,
  type PickFilesRequest,
  type PickedFile,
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
  location: {
    pathname: string;
  };
};

type StatsigGateEvaluation = {
  name: string;
  value: boolean;
  [key: string]: unknown;
};

type AddWorkspaceRootOptions = {
  root?: string;
  name?: string;
  openInNewChat?: boolean;
};

type AppServices = {
  [name: string]: unknown;
  desktopWindow?: Record<string, unknown>;
  desktopWorkspace: Record<string, unknown> & {
    addRoot(options: AddWorkspaceRootOptions): Promise<void>;
  };
  fileAttachments: object;
};

type ElectronShimState = {
  overrideAppServices: (services: AppServices) => AppServices;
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
const messagePorts = new Map<string, MessagePort>();

function unimplemented(method: string): never {
  debugger;
  throw new Error(`[electron-stub] ${method} is not implemented`);
}

function emitRendererEvent(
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

function bindMessagePort(portId: string, port: MessagePort): void {
  if (messagePorts.has(portId))
    throw new Error("Duplicate transferred MessagePort id");
  messagePorts.set(portId, port);
  port.addEventListener("message", (event) => {
    enqueueMessage({
      type: "message-port-message",
      portId,
      data: serialize(event.data),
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

function exportMessagePorts(ports: readonly Transferable[]): string[] {
  return ports.map((port) => {
    if (!(port instanceof MessagePort)) {
      throw new TypeError(
        "Only MessagePort transfers are supported by the browser IPC bridge.",
      );
    }
    const portId = `message_port_${nextRequestId()}`;
    bindMessagePort(portId, structuredClone(port, { transfer: [port] }));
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
    messagePorts
      .get(message.portId)
      ?.postMessage(
        deserialize(message.data),
        importMessagePorts(message.portIds),
      );
    return;
  }

  if (message.type === "message-port-close") {
    const port = messagePorts.get(message.portId);
    messagePorts.delete(message.portId);
    port?.close();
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
    for (const port of messagePorts.values()) {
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

function shouldCloseSidebarForMemoryPath(path: string): boolean {
  return (
    path === "/" ||
    path.startsWith("/local/") ||
    path === "/skills" ||
    path === "/automations"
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

async function pickFiles(options: PickFilesRequest = {}): Promise<PickedFile[]> {
  if (options.kind !== "directory") {
    return pickBrowserFiles(options);
  }

  const folder = await openSelectWorkspaceRootDialog({
    listDirectory: requestWorkspaceDirectoryEntries,
    mode: "pick",
  });
  if (!folder) {
    return [];
  }

  const separator = folder.startsWith("/") ? "/" : "\\";
  return [
    {
      label: folder.split(separator).filter(Boolean).at(-1) ?? folder,
      path: folder.endsWith(separator) ? folder : folder + separator,
      fsPath: folder,
    },
  ];
}

const themeMediaQuery = matchMedia("(prefers-color-scheme: dark)");
const buildFlavor = "prod";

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
    overrideAppServices(services) {
      return {
        ...services,
        clipboard: {
          async readText(): Promise<string> {
            return navigator.clipboard.readText();
          },
          async writeText(text: string): Promise<void> {
            await navigator.clipboard.writeText(text);
          },
        },
        desktopWindow: {
          ...services.desktopWindow,
          async openLink({ url }: { url: string }): Promise<void> {
            window.open(url, "_blank", "noopener,noreferrer");
          },
        },
        desktopWorkspace: {
          ...services.desktopWorkspace,
          async addRoot(options: AddWorkspaceRootOptions = {}): Promise<void> {
            const root =
              options.root ??
              (await openSelectWorkspaceRootDialog({
                listDirectory: requestWorkspaceDirectoryEntries,
                mode: "add",
              }));
            if (!root) {
              emitRendererEvent("codex_desktop:message-for-view", [
                { type: "workspace-root-option-add-canceled" },
              ]);
              return;
            }

            await services.desktopWorkspace.addRoot({ ...options, root });
          },
          async pickRoot(): Promise<void> {
            const root = await openSelectWorkspaceRootDialog({
              listDirectory: requestWorkspaceDirectoryEntries,
              mode: "pick",
            });
            if (root) {
              emitRendererEvent("codex_desktop:message-for-view", [
                { type: "workspace-root-option-picked", root },
              ]);
            }
          },
        },
        // The RPC stub exposes its methods through property access.
        fileAttachments: new Proxy(services.fileAttachments, {
          get(target, property, receiver) {
            if (property === "pickFiles") {
              return pickFiles;
            }
            return Reflect.get(target, property, receiver);
          },
        }),
      };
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
  },
  on(channel: string, listener: IpcListener): unknown {
    const listeners = rendererListeners.get(channel) ?? new Set<IpcListener>();
    listeners.add(listener);
    rendererListeners.set(channel, listeners);
    return this;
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
      portIds: exportMessagePorts(transfer ?? []),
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
