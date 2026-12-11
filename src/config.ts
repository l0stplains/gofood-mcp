import { chmodSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";

export interface AppConfig {
  dataDir: string;
  profileDir: string;
  locationsPath: string;
  cdpUrl: string | undefined;
  browserPath: string | undefined;
  locale: string;
  timezone: string;
  headless: boolean;
  minRequestIntervalMs: number;
  cacheTtlSeconds: number;
  mcpToken: string | undefined;
}

export interface SavedLocation {
  alias: string;
  label: string;
  latitude: number;
  longitude: number;
  serviceAreaId: string;
  serviceAreaName: string;
  localityName: string;
  timezone: string;
  isDefault: boolean;
}

function parseBoolean(value: string | undefined, fallback: boolean): boolean {
  if (value === undefined) return fallback;
  const normalized = value.trim().toLowerCase();
  if (["1", "true", "yes", "on"].includes(normalized)) return true;
  if (["0", "false", "no", "off"].includes(normalized)) return false;
  return fallback;
}

function parseNonNegativeInt(value: string | undefined, fallback: number): number {
  if (value === undefined) return fallback;
  const parsed = Number.parseInt(value.trim(), 10);
  return Number.isFinite(parsed) && parsed >= 0 ? parsed : fallback;
}

function expandHome(inputPath: string): string {
  if (inputPath === "~") return os.homedir();
  if (inputPath.startsWith("~/")) return path.join(os.homedir(), inputPath.slice(2));
  return path.resolve(inputPath);
}

export function ensureSecureDir(dirPath: string): string {
  mkdirSync(dirPath, { recursive: true, mode: 0o700 });
  try {
    chmodSync(dirPath, 0o700);
  } catch {
    // Ignore on filesystems that do not support POSIX chmod.
  }
  return dirPath;
}

export function loadConfig(env: NodeJS.ProcessEnv = process.env): AppConfig {
  const rawDataDir = env.GOFOOD_DATA_DIR?.trim();
  const dataDir = rawDataDir
    ? expandHome(rawDataDir)
    : path.join(os.homedir(), ".config", "gofood-mcp");
  const rawCdp = env.GOFOOD_CDP_URL?.trim();
  const rawBrowserPath = env.GOFOOD_BROWSER_PATH?.trim();
  const rawToken = env.GOFOOD_MCP_TOKEN?.trim();

  return {
    dataDir,
    profileDir: path.join(dataDir, "browser-profile"),
    locationsPath: path.join(dataDir, "locations.json"),
    cdpUrl: rawCdp || undefined,
    browserPath: rawBrowserPath || undefined,
    locale: env.GOFOOD_LOCALE?.trim() || "id",
    timezone: env.GOFOOD_TIMEZONE?.trim() || "Asia/Jakarta",
    headless: parseBoolean(env.GOFOOD_HEADLESS, true),
    minRequestIntervalMs: parseNonNegativeInt(env.GOFOOD_MIN_REQUEST_INTERVAL_MS, 350),
    cacheTtlSeconds: parseNonNegativeInt(env.GOFOOD_CACHE_TTL_SECONDS, 120),
    mcpToken: rawToken || undefined,
  };
}

/** Manages user-saved delivery location aliases on disk with 0600 permissions. */
export class LocationStore {
  constructor(readonly filePath: string) {}

  list(): SavedLocation[] {
    return this.readAll().sort((a, b) => {
      if (a.isDefault !== b.isDefault) return a.isDefault ? -1 : 1;
      return a.alias.localeCompare(b.alias);
    });
  }

  get(alias: string): SavedLocation | undefined {
    const key = alias.trim().toLowerCase();
    return this.readAll().find((loc) => loc.alias.toLowerCase() === key);
  }

  getDefault(): SavedLocation | undefined {
    return this.readAll().find((loc) => loc.isDefault);
  }

  save(location: SavedLocation): SavedLocation {
    const alias = location.alias.trim().toLowerCase();
    if (!alias) {
      throw new Error("Location alias cannot be empty.");
    }
    if (!Number.isFinite(location.latitude) || Math.abs(location.latitude) > 90) {
      throw new Error("Latitude must be between -90 and 90.");
    }
    if (!Number.isFinite(location.longitude) || Math.abs(location.longitude) > 180) {
      throw new Error("Longitude must be between -180 and 180.");
    }

    const normalized: SavedLocation = {
      ...location,
      alias,
    };
    const items = this.readAll();
    const next: SavedLocation[] = [];
    let replaced = false;

    for (const existing of items) {
      if (existing.alias.toLowerCase() === normalized.alias) {
        next.push(normalized);
        replaced = true;
      } else {
        next.push(normalized.isDefault && existing.isDefault ? { ...existing, isDefault: false } : existing);
      }
    }

    if (!replaced) {
      next.push(normalized);
    }

    this.writeAll(next);
    return normalized;
  }

  remove(alias: string): boolean {
    const key = alias.trim().toLowerCase();
    const items = this.readAll();
    const remaining = items.filter((loc) => loc.alias.toLowerCase() !== key);
    if (remaining.length === items.length) {
      return false;
    }
    this.writeAll(remaining);
    return true;
  }

  private readAll(): SavedLocation[] {
    if (!existsSync(this.filePath)) return [];
    try {
      const parsed: unknown = JSON.parse(readFileSync(this.filePath, "utf-8"));
      if (!Array.isArray(parsed)) return [];
      return parsed.filter(isValidSavedLocation);
    } catch {
      return [];
    }
  }

  private writeAll(items: SavedLocation[]): void {
    ensureSecureDir(path.dirname(this.filePath));
    writeFileSync(this.filePath, `${JSON.stringify(items, null, 2)}\n`, {
      encoding: "utf-8",
      mode: 0o600,
    });
    try {
      chmodSync(this.filePath, 0o600);
    } catch {
      // Ignore on filesystems that do not support POSIX chmod.
    }
  }
}

function isValidSavedLocation(value: unknown): value is SavedLocation {
  if (!value || typeof value !== "object") return false;
  const v = value as Record<string, unknown>;
  return (
    typeof v.alias === "string" &&
    v.alias.trim().length > 0 &&
    typeof v.label === "string" &&
    typeof v.latitude === "number" &&
    Number.isFinite(v.latitude) &&
    Math.abs(v.latitude) <= 90 &&
    typeof v.longitude === "number" &&
    Number.isFinite(v.longitude) &&
    Math.abs(v.longitude) <= 180 &&
    typeof v.serviceAreaId === "string" &&
    typeof v.serviceAreaName === "string" &&
    typeof v.localityName === "string" &&
    typeof v.timezone === "string" &&
    typeof v.isDefault === "boolean"
  );
}
