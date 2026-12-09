import Module from "node:module";
import path from "node:path";
import workerThreads, { type WorkerOptions } from "node:worker_threads";

const desktopAppPrefix = path.resolve(__dirname, "../../scratch/asar") + path.sep;
const workerPreloadPath = path.join(__dirname, "electron/worker-preload.js");

const desktopWorkerThreads = {
  ...workerThreads,
  Worker: new Proxy(workerThreads.Worker, {
    construct(target, args, newTarget) {
      const options: WorkerOptions | undefined = args[1];
      const execArgv = options?.execArgv ?? process.execArgv;
      if (!execArgv.includes(workerPreloadPath)) {
        args[1] = {
          ...options,
          execArgv: [...execArgv, "--require", workerPreloadPath],
        } satisfies WorkerOptions;
      }
      return Reflect.construct(target, args, newTarget);
    },
  }),
};

export function installModuleAliasHook(): void {
  const moduleWithLoad = Module as typeof Module & {
    _load: (
      request: string,
      parent: NodeModule | undefined,
      isMain: boolean,
    ) => unknown;
  };
  const originalLoad = moduleWithLoad._load;

  moduleWithLoad._load = function moduleAliasLoad(
    request: string,
    parent: NodeModule | undefined,
    isMain: boolean,
  ): unknown {
    if (request === "original-fs") {
      return originalLoad.call(this, "node:fs", parent, isMain);
    }

    if (
      (request === "node:worker_threads" || request === "worker_threads") &&
      parent?.filename.startsWith(desktopAppPrefix)
    ) {
      return desktopWorkerThreads;
    }

    if (request === "electron") {
      return originalLoad.call(this, path.resolve(
        path.resolve(__dirname, "../.."),
        "src/server/electron/index.js",
      ), parent, isMain);
    }

    return originalLoad.call(this, request, parent, isMain);
  };
}
