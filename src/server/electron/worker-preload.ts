import { workerData } from "node:worker_threads";

const electronVersion: unknown = workerData?.electronVersion;

if (typeof electronVersion === "string" && !process.versions.electron) {
  Object.defineProperty(process.versions, "electron", {
    value: electronVersion,
    configurable: true,
    enumerable: true,
  });
}
