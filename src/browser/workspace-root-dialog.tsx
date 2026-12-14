import {
  QueryClient,
  QueryClientProvider,
  keepPreviousData,
  useQuery,
} from "@tanstack/react-query";
import React, {
  FormEvent,
  KeyboardEvent as ReactKeyboardEvent,
  useEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import { createRoot } from "react-dom/client";
import { CloseIcon, FolderIcon, UpIcon } from "./icons";

export type WorkspaceDirectoryEntry = {
  name: string;
  path: string;
  type: "directory" | "file";
};

export type WorkspaceDirectoryEntries = {
  directoryPath: string;
  parentPath: string | null;
  entries: WorkspaceDirectoryEntry[];
};

const TITLE_ID = "codex-web-workspace-root-dialog-title";
const DESCRIPTION_ID = "codex-web-workspace-root-dialog-description";
const PATH_INPUT_ID = "codex-web-workspace-root-dialog-path-input";
const LISTBOX_ID = "codex-web-workspace-root-dialog-listbox";

type DialogLabels = {
  addTitle: string;
  cancel: string;
  close: string;
  confirmAdd: string;
  confirmPick: string;
  description: string;
  empty: string;
  enterPathHint: string;
  loadError: string;
  loading: string;
  parentFolder: string;
  pathPlaceholder: string;
  pickTitle: string;
  selectedPathAria: string;
};

function getDialogLabels(): DialogLabels {
  const lang = (document.documentElement.lang || navigator.language || "en")
    .toLowerCase();

  if (lang.startsWith("zh")) {
    const isTraditional =
      lang.includes("tw") || lang.includes("hk") || lang.includes("hant");
    if (isTraditional) {
      return {
        addTitle: "新增專案資料夾",
        cancel: "取消",
        close: "關閉對話框",
        confirmAdd: "新增專案",
        confirmPick: "選擇",
        description: "選擇主機上的資料夾作為專案目錄。",
        empty: "此目錄中沒有資料夾。",
        enterPathHint: "輸入完整資料夾路徑以瀏覽",
        loadError: "無法載入此資料夾",
        loading: "正在載入資料夾內容…",
        parentFolder: "前往上層資料夾",
        pathPlaceholder: "/path/to/folder",
        pickTitle: "選擇資料夾",
        selectedPathAria: "選取的資料夾路徑",
      };
    }

    return {
      addTitle: "添加项目文件夹",
      cancel: "取消",
      close: "关闭对话框",
      confirmAdd: "添加项目",
      confirmPick: "选择",
      description: "选择主机上的文件夹作为项目目录。",
      empty: "此目录中没有文件夹。",
      enterPathHint: "输入完整文件夹路径以浏览",
      loadError: "无法加载此文件夹",
      loading: "正在加载文件夹内容…",
      parentFolder: "转到上级文件夹",
      pathPlaceholder: "/path/to/folder",
      pickTitle: "选择文件夹",
      selectedPathAria: "所选文件夹路径",
    };
  }

  return {
    addTitle: "Add remote project",
    cancel: "Cancel",
    close: "Close dialog",
    confirmAdd: "Add project",
    confirmPick: "Choose",
    description: "Choose a folder on the Codex Web host for your project.",
    empty: "No folders found in this directory.",
    enterPathHint: "Enter a full folder path to browse",
    loadError: "Unable to load this folder",
    loading: "Loading folder contents…",
    parentFolder: "Go to parent folder",
    pathPlaceholder: "/path/to/folder",
    pickTitle: "Select folder",
    selectedPathAria: "Selected folder path",
  };
}

function errorMessage(error: unknown): string {
  if (error instanceof Error) {
    return error.message;
  }
  return String(error);
}

function isBrowseablePath(value: string): boolean {
  return (
    value.startsWith("/") ||
    value === "~" ||
    value.startsWith("~/") ||
    /^[A-Za-z]:[\\/]/.test(value)
  );
}

function splitTypedPath(rawPath: string): {
  directoryPath: string;
  entryNamePrefix: string | null;
} {
  const normalized = rawPath.replace(/\\/g, "/");
  if (normalized === "/" || normalized === "~") {
    return { directoryPath: normalized, entryNamePrefix: null };
  }
  if (/^[A-Za-z]:\/$/.test(normalized)) {
    return { directoryPath: normalized, entryNamePrefix: null };
  }
  if (normalized.endsWith("/")) {
    const trimmed = normalized.replace(/\/+$/, "");
    return {
      directoryPath: trimmed.length > 0 ? trimmed : "/",
      entryNamePrefix: null,
    };
  }
  const slashIndex = normalized.lastIndexOf("/");
  if (slashIndex === -1) {
    return { directoryPath: normalized, entryNamePrefix: null };
  }
  const parent =
    slashIndex === 0
      ? "/"
      : /^[A-Za-z]:$/.test(normalized.slice(0, slashIndex))
        ? `${normalized.slice(0, slashIndex)}/`
        : normalized.slice(0, slashIndex);
  const basename = normalized.slice(slashIndex + 1).toLocaleLowerCase();
  return {
    directoryPath: parent,
    entryNamePrefix: basename.length > 0 ? basename : null,
  };
}

function getOptionId(entryPath: string): string {
  return `${LISTBOX_ID}-${encodeURIComponent(entryPath)}`;
}

function WorkspaceRootDialog({
  listDirectory,
  mode = "add",
  onClose,
}: WorkspaceRootDialogOptions & {
  onClose: (value: string | null) => void;
}): React.ReactElement {
  const labels = useMemo(() => getDialogLabels(), []);
  const [directoryPath, setDirectoryPath] = useState<string | null>(null);
  const [selectedPath, setSelectedPath] = useState<string | null>(null);
  const [isEditingInput, setIsEditingInput] = useState(false);
  const [inputDraft, setInputDraft] = useState("");
  const [activeEntryPath, setActiveEntryPath] = useState<string | null>(null);
  const [submitError, setSubmitError] = useState<string | null>(null);
  const [isValidatingSubmit, setIsValidatingSubmit] = useState(false);
  const dialogRef = useRef<HTMLDivElement | null>(null);

  const trimmedDraft = inputDraft.trim();
  const parsedTyping = useMemo(() => {
    if (!isEditingInput) {
      return {
        browsePath: directoryPath,
        entryNamePrefix: null as string | null,
        canQuery: true,
      };
    }
    if (!trimmedDraft || !isBrowseablePath(trimmedDraft)) {
      return {
        browsePath: null as string | null,
        entryNamePrefix: null as string | null,
        canQuery: false,
      };
    }
    const split = splitTypedPath(trimmedDraft);
    return {
      browsePath: split.directoryPath,
      entryNamePrefix: split.entryNamePrefix,
      canQuery: true,
    };
  }, [directoryPath, isEditingInput, trimmedDraft]);

  const directoryQuery = useQuery({
    enabled: parsedTyping.canQuery,
    placeholderData: keepPreviousData,
    queryFn: () => listDirectory(parsedTyping.browsePath),
    queryKey: ["workspace-directory-entries", parsedTyping.browsePath],
    retry: false,
  });

  const resolvedCurrentDir = directoryQuery.data?.directoryPath ?? "";

  useEffect(() => {
    if (directoryQuery.isPlaceholderData || isEditingInput) {
      return;
    }
    if (!resolvedCurrentDir) {
      return;
    }
    if (selectedPath === null || selectedPath === directoryPath) {
      setSelectedPath(resolvedCurrentDir);
    }
  }, [
    directoryPath,
    directoryQuery.isPlaceholderData,
    isEditingInput,
    resolvedCurrentDir,
  ]);

  const entries = useMemo(() => {
    if (!parsedTyping.canQuery || !directoryQuery.data) {
      return [];
    }
    return directoryQuery.data.entries.filter((entry) => {
      if (entry.type !== "directory") {
        return false;
      }
      if (
        parsedTyping.entryNamePrefix &&
        !entry.name
          .toLocaleLowerCase()
          .startsWith(parsedTyping.entryNamePrefix)
      ) {
        return false;
      }
      return true;
    });
  }, [
    directoryQuery.data,
    parsedTyping.canQuery,
    parsedTyping.entryNamePrefix,
  ]);

  const activeEntry = useMemo(
    () => entries.find((entry) => entry.path === activeEntryPath) ?? null,
    [activeEntryPath, entries],
  );

  const displayInputValue = isEditingInput
    ? inputDraft
    : (selectedPath ?? resolvedCurrentDir);
  const trimmedSelectedPath = displayInputValue.trim();

  const parentPath = parsedTyping.canQuery
    ? (directoryQuery.data?.parentPath ?? null)
    : null;
  const isBusy = directoryQuery.isFetching || isValidatingSubmit;
  const isInitialLoading =
    parsedTyping.canQuery && directoryQuery.isPending && !directoryQuery.data;

  function navigateTo(nextPath: string): void {
    const trimmed = nextPath.trim();
    if (!trimmed) {
      return;
    }
    setSubmitError(null);
    setActiveEntryPath(null);
    setIsEditingInput(false);
    setInputDraft("");
    setDirectoryPath(trimmed);
    setSelectedPath(trimmed);
  }

  function commitInputDraft(rawValue: string): void {
    const trimmed = rawValue.trim();
    setSelectedPath(trimmed);
    if (trimmed && isBrowseablePath(trimmed)) {
      setDirectoryPath(trimmed);
      setIsEditingInput(false);
      setInputDraft("");
    }
  }

  useEffect(() => {
    const host = dialogRef.current?.parentElement;
    function handleFocusOut(event: FocusEvent): void {
      if (
        event.relatedTarget instanceof Node &&
        host?.contains(event.relatedTarget)
      ) {
        // Let focus leave the underlying modal without its focus trap pulling it back.
        event.stopPropagation();
      }
    }
    document.addEventListener("focusout", handleFocusOut, true);
    return () => document.removeEventListener("focusout", handleFocusOut, true);
  }, []);

  useEffect(() => {
    function handleKeyDown(event: KeyboardEvent): void {
      if (event.key === "Escape") {
        event.preventDefault();
        event.stopPropagation();
        onClose(null);
      }
    }

    // Handle Escape before the underlying modal's document capture listener.
    window.addEventListener("keydown", handleKeyDown, true);
    return () => window.removeEventListener("keydown", handleKeyDown, true);
  }, [onClose]);

  function handleInputKeyDown(
    event: ReactKeyboardEvent<HTMLInputElement>,
  ): void {
    if (event.nativeEvent.isComposing || event.nativeEvent.keyCode === 229) {
      return;
    }
    if (event.key === "ArrowDown" || event.key === "ArrowUp") {
      if (entries.length === 0) {
        return;
      }
      event.preventDefault();
      const currentIndex = activeEntry ? entries.indexOf(activeEntry) : -1;
      const nextIndex =
        event.key === "ArrowDown"
          ? currentIndex === -1
            ? 0
            : (currentIndex + 1) % entries.length
          : currentIndex === -1
            ? entries.length - 1
            : (currentIndex - 1 + entries.length) % entries.length;
      setActiveEntryPath(entries[nextIndex]?.path ?? null);
      return;
    }
    if (event.key === "Enter" && activeEntry) {
      event.preventDefault();
      navigateTo(activeEntry.path);
    }
  }

  async function handleSubmit(event: FormEvent<HTMLFormElement>): Promise<void> {
    event.preventDefault();
    if (!trimmedSelectedPath || isValidatingSubmit) {
      return;
    }

    const isKnownDirectory =
      !isEditingInput &&
      !directoryQuery.isError &&
      !directoryQuery.isPlaceholderData &&
      (trimmedSelectedPath === directoryQuery.data?.directoryPath ||
        entries.some((entry) => entry.path === trimmedSelectedPath));

    if (isKnownDirectory) {
      onClose(trimmedSelectedPath);
      return;
    }

    setSubmitError(null);
    setIsValidatingSubmit(true);
    try {
      const resolved = await listDirectory(trimmedSelectedPath);
      onClose(resolved.directoryPath);
    } catch (error) {
      setSubmitError(errorMessage(error));
    } finally {
      setIsValidatingSubmit(false);
    }
  }

  const hasInvalidPathError = submitError != null;

  return (
    <>
      <div
        aria-hidden="true"
        className="codex-dialog-overlay fixed inset-0 pointer-events-auto bg-(--color-dialog-overlay)"
        data-state="open"
        onClick={() => onClose(null)}
        style={{ zIndex: 0 }}
      />
      <div
        aria-describedby={DESCRIPTION_ID}
        aria-labelledby={TITLE_ID}
        aria-modal="true"
        className="codex-dialog outline-none left-1/2 -translate-x-1/2 -translate-y-1/2 top-1/2 fixed text-default ring-[0.5px] ring-border shadow-lg bg-surface-elevated-secondary/90 backdrop-blur-xl rounded-3xl max-w-[92vw] overflow-visible w-130"
        data-state="open"
        ref={dialogRef}
        role="dialog"
        style={{ pointerEvents: "auto", zIndex: 1 }}
        tabIndex={-1}
      >
        <form
          className="flex flex-col text-base leading-normal tracking-normal gap-0 p-5"
          onSubmit={handleSubmit}
        >
          <div className="flex w-full flex-col pt-3 first:pt-0">
            <div className="flex flex-col items-start gap-3">
              <div className="flex min-w-0 flex-1 flex-col gap-1 self-stretch">
                <h2
                  className="heading-dialog min-w-0 font-semibold"
                  id={TITLE_ID}
                >
                  {mode === "pick" ? labels.pickTitle : labels.addTitle}
                </h2>
                <div className="sr-only" id={DESCRIPTION_ID}>
                  {labels.description}
                </div>
              </div>
            </div>
          </div>

          <div className="flex w-full flex-col pt-3 first:pt-0 gap-2">
            <div
              className="flex h-70 min-h-56 flex-col gap-3"
              onBlur={(event) => {
                if (
                  !isEditingInput ||
                  (event.relatedTarget instanceof Node &&
                    event.currentTarget.contains(event.relatedTarget))
                ) {
                  return;
                }
                commitInputDraft(inputDraft);
              }}
            >
              <div className="flex min-h-0 min-w-0 flex-1 flex-col">
                <div className="mt-1 mb-2 flex min-w-0 items-center gap-1">
                  <button
                    aria-label={labels.parentFolder}
                    className="no-drag cursor-interaction flex shrink-0 items-center justify-center rounded-full border border-transparent text-tertiary not-disabled:not-aria-disabled:hover:bg-secondary-ghost-hover focus:outline-hidden focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-offset-0 disabled:cursor-default disabled:opacity-40 h-7 aspect-square"
                    disabled={!parentPath || isBusy}
                    onClick={() => {
                      if (parentPath) {
                        navigateTo(parentPath);
                      }
                    }}
                    title={labels.parentFolder}
                    type="button"
                  >
                    <UpIcon />
                  </button>
                  <input
                    aria-activedescendant={
                      activeEntry ? getOptionId(activeEntry.path) : undefined
                    }
                    aria-autocomplete="list"
                    aria-controls={entries.length > 0 ? LISTBOX_ID : undefined}
                    aria-expanded={entries.length > 0}
                    aria-invalid={hasInvalidPathError || undefined}
                    aria-label={labels.selectedPathAria}
                    autoFocus
                    className="min-w-0 w-full flex-1 h-9 rounded-md border border-primary-outline bg-primary-soft px-2.5 text-sm text-default outline-none placeholder:text-tertiary focus:border-ring aria-invalid:border-text-danger aria-invalid:ring-2 aria-invalid:ring-text-danger/20 disabled:cursor-not-allowed disabled:bg-text/5 disabled:text-secondary"
                    id={PATH_INPUT_ID}
                    onChange={(event) => {
                      const nextValue = event.target.value;
                      setSubmitError(null);
                      setActiveEntryPath(null);
                      setSelectedPath(nextValue);
                      setIsEditingInput(true);
                      setInputDraft(nextValue);
                    }}
                    onKeyDown={handleInputKeyDown}
                    placeholder={labels.pathPlaceholder}
                    role="combobox"
                    spellCheck={false}
                    title={displayInputValue}
                    type="text"
                    value={displayInputValue}
                  />
                </div>

                {submitError ? (
                  <div className="mb-2 px-1 text-xs text-danger">
                    {submitError}
                  </div>
                ) : null}

                <div className="min-h-0 flex-1 bg-primary-soft border-primary-outline flex overflow-y-auto rounded-lg border">
                  {!parsedTyping.canQuery ? (
                    <div className="flex w-full items-center justify-center px-4 text-sm text-codex-description">
                      {labels.enterPathHint}
                    </div>
                  ) : isInitialLoading ? (
                    <div className="flex w-full items-center justify-center px-4 text-sm text-codex-description">
                      {labels.loading}
                    </div>
                  ) : directoryQuery.isError && !directoryQuery.data ? (
                    <div className="flex w-full items-center justify-center px-4 text-sm text-codex-description">
                      {labels.loadError}
                    </div>
                  ) : entries.length === 0 ? (
                    <div className="flex w-full items-center justify-center px-4 text-sm text-codex-description">
                      {labels.empty}
                    </div>
                  ) : (
                    <div
                      className="flex w-full flex-col py-1"
                      id={LISTBOX_ID}
                      role="listbox"
                    >
                      {entries.map((entry) => {
                        const isSelected =
                          entry.path === trimmedSelectedPath ||
                          entry.path === activeEntry?.path;
                        return (
                          <button
                            aria-selected={isSelected}
                            className={[
                              "flex w-full min-w-0 self-stretch items-center gap-2 px-3 py-1.5 text-start text-sm hover:bg-text/5",
                              isSelected ? "bg-text/10" : "",
                            ]
                              .filter(Boolean)
                              .join(" ")}
                            data-path={entry.path}
                            id={getOptionId(entry.path)}
                            key={entry.path}
                            onClick={() => {
                              navigateTo(entry.path);
                            }}
                            role="option"
                            title={entry.path}
                            type="button"
                          >
                            <FolderIcon />
                            <span className="truncate">{entry.name}</span>
                          </button>
                        );
                      })}
                    </div>
                  )}
                </div>
              </div>
            </div>
          </div>

          <div className="flex w-full flex-col pt-3 first:pt-0">
            <div className="flex w-full flex-wrap items-center justify-end gap-3">
              <button
                className="no-drag cursor-interaction items-center select-none disabled:cursor-default focus:outline-hidden disabled:opacity-40 focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-offset-0 whitespace-nowrap flex border gap-1 rounded-button-action text-tertiary not-disabled:not-aria-disabled:hover:bg-secondary-ghost-hover border-transparent px-4 py-1.5 text-base leading-[18px]"
                onClick={() => onClose(null)}
                type="button"
              >
                {labels.cancel}
              </button>
              <button
                className="no-drag cursor-interaction items-center select-none disabled:cursor-default focus:outline-hidden disabled:opacity-40 focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-offset-0 whitespace-nowrap flex border gap-1 rounded-button-action border-default bg-primary-solid not-disabled:not-aria-disabled:hover:bg-primary-solid-hover text-primary-solid px-4 py-1.5 text-base leading-[18px]"
                disabled={!trimmedSelectedPath || isValidatingSubmit}
                type="submit"
              >
                {mode === "pick" ? labels.confirmPick : labels.confirmAdd}
              </button>
            </div>
          </div>
        </form>

        <button
          aria-label={labels.close}
          className="no-drag cursor-interaction leading-none hover:bg-secondary-ghost-hover focus:outline-none focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-offset-0 text-text/80 rounded p-1 absolute top-4 right-4"
          onClick={() => onClose(null)}
          type="button"
        >
          <CloseIcon />
          <span className="sr-only">{labels.close}</span>
        </button>
      </div>
    </>
  );
}

function ensureHost(): HTMLElement {
  const DIALOG_ID = "codex-web-workspace-root-dialog";
  let element = document.getElementById(DIALOG_ID);
  if (!element) {
    element = document.createElement("div");
    element.id = DIALOG_ID;
    Object.assign(element.style, {
      inset: "0",
      isolation: "isolate",
      pointerEvents: "none",
      position: "fixed",
      zIndex: "var(--max-app-overlay-z-index, 10000)",
    });
    // The project form stays open underneath. Keep its modal focus and scroll
    // handlers from intercepting interactions with this separate React root.
    for (const eventName of [
      "click",
      "focusin",
      "keydown",
      "keyup",
      "mousedown",
      "pointerdown",
      "touchmove",
      "wheel",
    ] as const) {
      element.addEventListener(eventName, (event) => event.stopPropagation());
    }
    document.body.append(element);
  }
  return element;
}

type WorkspaceRootDialogOptions = {
  mode?: "add" | "pick";
  listDirectory: (
    directoryPath: string | null,
  ) => Promise<WorkspaceDirectoryEntries>;
};

export async function openSelectWorkspaceRootDialog({
  listDirectory,
  mode,
}: WorkspaceRootDialogOptions): Promise<string | null> {
  const activeElement = document.activeElement;

  const queryClient = new QueryClient({
    defaultOptions: {
      queries: {
        retry: false,
      },
    },
  });

  const { resolveFn, promise } = ((): {
    promise: Promise<string | null>;
    resolveFn: (target: string | null) => void;
  } => {
    let resolveFn = null;
    const promise = new Promise<string | null>((resolve) => {
      resolveFn = resolve;
    });

    return {
      resolveFn: resolveFn as any,
      promise,
    };
  })();

  const reactRoot = createRoot(ensureHost());
  reactRoot.render(
    <QueryClientProvider client={queryClient}>
      <WorkspaceRootDialog
        listDirectory={listDirectory}
        mode={mode}
        onClose={resolveFn}
      />
    </QueryClientProvider>,
  );

  const result = await promise;

  reactRoot.unmount();

  if (activeElement instanceof HTMLElement) {
    activeElement.focus();
  }

  return result;
}
