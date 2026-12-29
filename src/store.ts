/**
 * Active store selection, with cross-session persistence.
 *
 * The store the tools operate on can be chosen at runtime (set_store) instead of
 * being fixed by env vars. The choice is persisted to
 * `~/.mcp-leclerc-drive/config.json` so it survives restarts. Resolution order:
 * persisted file → env/defaults (LeclercConfig).
 */

import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";

import { LeclercConfig } from "./config.js";
import { canonicalStoreHost, requireStoreHost } from "./hosts.js";

export interface StoreSelection {
  /** Canonical store number (noPL), e.g. "053701". Used in URLs and payloads. */
  storeId: string;
  /** Retrieval point (noPR); equals storeId for drives, differs for piéton relays. */
  noPR: string;
  /** Backend host, e.g. "fd9-courses.leclercdrive.fr" (the fdN prefix varies). */
  host: string;
  /** Human-readable name, e.g. "Rezé Atout Sud" (optional, for display). */
  name?: string;
}

const CONFIG_FILE = join(homedir(), ".mcp-leclerc-drive", "config.json");

export class StoreState {
  private selection: StoreSelection;

  constructor(
    config: LeclercConfig,
    private readonly file: string = CONFIG_FILE,
  ) {
    const fallback: StoreSelection = {
      storeId: config.storeId,
      noPR: config.storeId,
      host: requireStoreHost(config.host, "configuration"),
    };
    this.selection = readPersisted(file) ?? fallback;
  }

  current(): StoreSelection {
    return this.selection;
  }

  /** Throws, without persisting anything, if the host is not an allowed store host. */
  set(selection: StoreSelection): void {
    const checked = { ...selection, host: requireStoreHost(selection.host, "set_store") };
    this.selection = checked;
    writePersisted(this.file, checked);
  }

  /** Path of the persisted config file, for user-facing messages. */
  get configPath(): string {
    return this.file;
  }
}

function readPersisted(file: string): StoreSelection | null {
  try {
    if (!existsSync(file)) return null;
    const o = JSON.parse(readFileSync(file, "utf8"));
    if (o && typeof o.storeId === "string" && typeof o.host === "string") {
      const host = canonicalStoreHost(o.host);
      if (!host) {
        console.error(`mcp-leclerc-drive: host « ${o.host} » refusé dans ${file}, ignoré.`);
        return null;
      }
      return {
        storeId: o.storeId,
        noPR: typeof o.noPR === "string" ? o.noPR : o.storeId,
        host,
        name: typeof o.name === "string" ? o.name : undefined,
      };
    }
  } catch {
    /* ignore corrupt/unreadable config — fall back to defaults */
  }
  return null;
}

function writePersisted(file: string, selection: StoreSelection): void {
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(file, JSON.stringify(selection, null, 2) + "\n", "utf8");
}
