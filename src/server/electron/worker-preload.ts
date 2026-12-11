import { installModuleAliasHook } from "../module";
import { installElectronProcessVersions } from "./process-versions";

installElectronProcessVersions();
installModuleAliasHook();
