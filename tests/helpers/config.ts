/** The real config/models.yaml, parsed once, for tests that need a server or resolution. */
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { parseConfig } from "../../src/config/models.js";

export const CONFIG_PATH = join(import.meta.dirname, "..", "..", "config", "models.yaml");
export const realConfig = parseConfig(readFileSync(CONFIG_PATH, "utf8"), "config/models.yaml");
