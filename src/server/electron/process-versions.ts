import electronVersions from "../../electron-versions.json";

export function installElectronProcessVersions(): void {
  for (const [name, version] of Object.entries(electronVersions)) {
    if (!process.versions[name]) {
      Object.defineProperty(process.versions, name, {
        value: version,
        configurable: true,
        enumerable: true,
      });
    }
  }
}
