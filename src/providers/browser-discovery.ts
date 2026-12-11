import {
  accessSync,
  constants as fsConstants,
  readdirSync,
  realpathSync,
  statSync,
} from "node:fs";
import os from "node:os";
import path from "node:path";

import { ProviderError } from "../errors.js";

export interface BrowserDiscoveryOptions {
  platform?: NodeJS.Platform;
  env?: NodeJS.ProcessEnv;
  homeDir?: string;
  isExecutable?: (filePath: string) => boolean;
  listDir?: (dirPath: string) => string[];
}

const POSIX_EXECUTABLE_NAMES = [
  "google-chrome",
  "google-chrome-stable",
  "brave-browser",
  "brave-browser-stable",
  "microsoft-edge",
  "microsoft-edge-stable",
  "chromium",
  "chromium-browser",
  "vivaldi",
  "vivaldi-stable",
] as const;

const POSIX_DIRECT_FALLBACK_PATHS = [
  "/opt/google/chrome/chrome",
  "/opt/brave.com/brave/brave",
  "/opt/microsoft/msedge/msedge",
  "/usr/lib/chromium/chromium",
  "/usr/lib/chromium-browser/chromium-browser",
] as const;

const POSIX_DEFAULT_BIN_DIRS = [
  "/usr/bin",
  "/usr/sbin",
  "/usr/local/bin",
  "/snap/bin",
] as const;

const MACOS_APP_RELATIVE_PATHS = [
  "Google Chrome.app/Contents/MacOS/Google Chrome",
  "Brave Browser.app/Contents/MacOS/Brave Browser",
  "Microsoft Edge.app/Contents/MacOS/Microsoft Edge",
  "Arc.app/Contents/MacOS/Arc",
  "Chromium.app/Contents/MacOS/Chromium",
  "Vivaldi.app/Contents/MacOS/Vivaldi",
] as const;

const WINDOWS_RELATIVE_PATHS = [
  "Google\\Chrome\\Application\\chrome.exe",
  "BraveSoftware\\Brave-Browser\\Application\\brave.exe",
  "Microsoft\\Edge\\Application\\msedge.exe",
  "Chromium\\Application\\chrome.exe",
  "Vivaldi\\Application\\vivaldi.exe",
] as const;

/** Verify that a path points to a regular executable file on the current platform. */
export function isExecutableFile(
  filePath: string,
  platform: NodeJS.Platform = process.platform,
): boolean {
  try {
    if (!statSync(filePath).isFile()) return false;
    if (platform !== "win32") {
      accessSync(filePath, fsConstants.X_OK);
    }
    return true;
  } catch {
    return false;
  }
}

function safeListDir(dirPath: string): string[] {
  try {
    return readdirSync(dirPath);
  } catch {
    return [];
  }
}

function pathModuleFor(platform: NodeJS.Platform): typeof path.posix | typeof path.win32 {
  return platform === "win32" ? path.win32 : path.posix;
}

function expandHome(inputPath: string, homeDir: string, platform: NodeJS.Platform): string {
  const pathApi = pathModuleFor(platform);
  if (inputPath === "~") return homeDir;
  if (inputPath.startsWith("~/") || (platform === "win32" && inputPath.startsWith("~\\"))) {
    return pathApi.join(homeDir, inputPath.slice(2));
  }
  return inputPath;
}

function collectPosixSearchDirs(env: NodeJS.ProcessEnv): string[] {
  const fromPath = (env.PATH ?? "")
    .split(":")
    .map((entry) => entry.trim())
    .filter(Boolean);
  return [...new Set([...fromPath, ...POSIX_DEFAULT_BIN_DIRS])];
}

function searchBinaryOnPath(
  binaryName: string,
  platform: NodeJS.Platform,
  env: NodeJS.ProcessEnv,
  isExecutable: (filePath: string) => boolean,
): string | undefined {
  const pathApi = pathModuleFor(platform);
  if (platform === "win32") {
    const rawDirs = (env.PATH ?? "")
      .split(";")
      .map((entry) => entry.trim())
      .filter(Boolean);
    const names = binaryName.toLowerCase().endsWith(".exe")
      ? [binaryName]
      : [binaryName, `${binaryName}.exe`];
    for (const dir of [...new Set(rawDirs)]) {
      for (const name of names) {
        const candidate = pathApi.join(dir, name);
        if (isExecutable(candidate)) return candidate;
      }
    }
    return undefined;
  }

  for (const dir of collectPosixSearchDirs(env)) {
    const candidate = pathApi.join(dir, binaryName);
    if (isExecutable(candidate)) return candidate;
  }
  return undefined;
}

/**
 * Locate an already-cached Chromium binary under Playwright's local cache directories
 * so users who happen to have one on disk can reuse it without system Chrome installed.
 */
export function findCachedChromiumExecutable(
  opts?: BrowserDiscoveryOptions,
): string | undefined {
  return findCachedChromiumExecutables(opts)[0];
}

function findCachedChromiumExecutables(opts?: BrowserDiscoveryOptions): string[] {
  const platform = opts?.platform ?? process.platform;
  const env = opts?.env ?? process.env;
  const homeDir = opts?.homeDir ?? os.homedir();
  const isExecutable = opts?.isExecutable ?? ((p) => isExecutableFile(p, platform));
  const listDir = opts?.listDir ?? safeListDir;
  const pathApi = pathModuleFor(platform);

  let cacheRoot: string | undefined;
  if (platform === "darwin") {
    cacheRoot = pathApi.join(homeDir, "Library", "Caches", "ms-playwright");
  } else if (platform === "win32") {
    const localAppData = env.LOCALAPPDATA?.trim();
    cacheRoot = localAppData ? pathApi.join(localAppData, "ms-playwright") : undefined;
  } else {
    cacheRoot = pathApi.join(homeDir, ".cache", "ms-playwright");
  }

  if (!cacheRoot) return [];

  const revisions = listDir(cacheRoot)
    .filter((name) => name.startsWith("chromium-"))
    .sort()
    .reverse();

  const relCandidates: readonly string[][] =
    platform === "win32"
      ? [
          ["chrome-win", "chrome.exe"],
          ["chrome-win64", "chrome.exe"],
        ]
      : platform === "darwin"
        ? [
            ["chrome-mac", "Chromium.app", "Contents", "MacOS", "Chromium"],
            ["chrome-mac-arm64", "Chromium.app", "Contents", "MacOS", "Chromium"],
            [
              "chrome-mac",
              "Google Chrome for Testing.app",
              "Contents",
              "MacOS",
              "Google Chrome for Testing",
            ],
            [
              "chrome-mac-arm64",
              "Google Chrome for Testing.app",
              "Contents",
              "MacOS",
              "Google Chrome for Testing",
            ],
          ]
        : [
            ["chrome-linux", "chrome"],
            ["chrome-linux64", "chrome"],
          ];

  const found: string[] = [];
  for (const rev of revisions) {
    for (const segments of relCandidates) {
      const candidate = pathApi.join(cacheRoot, rev, ...segments);
      if (isExecutable(candidate)) {
        found.push(candidate);
      }
    }
  }
  return found;
}

/**
 * Discover all candidate Chromium-based browser executables in priority order.
 * Returns at most one candidate when an explicit path/name is specified.
 */
export function findBrowserCandidates(
  explicitPath?: string,
  opts?: BrowserDiscoveryOptions,
): string[] {
  const platform = opts?.platform ?? process.platform;
  const env = opts?.env ?? process.env;
  const homeDir = opts?.homeDir ?? os.homedir();
  const isExecutable = opts?.isExecutable ?? ((p) => isExecutableFile(p, platform));
  const pathApi = pathModuleFor(platform);
  const useRealpath = !opts?.isExecutable;

  const candidates: string[] = [];
  const seen = new Set<string>();
  const addIfExecutable = (rawPath: string): void => {
    if (!isExecutable(rawPath)) return;
    let identity = rawPath;
    if (useRealpath) {
      try {
        identity = realpathSync(rawPath);
      } catch {
        identity = rawPath;
      }
    }
    if (!seen.has(identity)) {
      seen.add(identity);
      candidates.push(rawPath);
    }
  };

  const trimmedExplicit = explicitPath?.trim();
  if (trimmedExplicit) {
    const expanded = expandHome(trimmedExplicit, homeDir, platform);
    if (expanded.includes("/") || expanded.includes("\\")) {
      addIfExecutable(expanded);
      return candidates;
    }
    const found = searchBinaryOnPath(expanded, platform, env, isExecutable);
    if (found) addIfExecutable(found);
    return candidates;
  }

  if (platform === "darwin") {
    const roots = ["/Applications", pathApi.join(homeDir, "Applications")];
    for (const rel of MACOS_APP_RELATIVE_PATHS) {
      for (const root of roots) {
        addIfExecutable(pathApi.join(root, rel));
      }
    }
  } else if (platform === "win32") {
    const roots = [
      env.LOCALAPPDATA?.trim(),
      env.PROGRAMFILES?.trim(),
      env["PROGRAMFILES(X86)"]?.trim(),
    ].filter((v): v is string => Boolean(v));
    for (const rel of WINDOWS_RELATIVE_PATHS) {
      for (const root of [...new Set(roots)]) {
        addIfExecutable(pathApi.join(root, rel));
      }
    }
  } else {
    const dirs = collectPosixSearchDirs(env);
    for (const binName of POSIX_EXECUTABLE_NAMES) {
      for (const dir of dirs) {
        addIfExecutable(pathApi.join(dir, binName));
      }
    }
    for (const directPath of POSIX_DIRECT_FALLBACK_PATHS) {
      addIfExecutable(directPath);
    }
  }

  for (const cached of findCachedChromiumExecutables({
    ...opts,
    platform,
    env,
    homeDir,
    isExecutable,
  })) {
    addIfExecutable(cached);
  }
  return candidates;
}

/** Discover a usable Chromium-based browser executable across macOS, Windows, and Linux. */
export function findBrowserExecutable(
  explicitPath?: string,
  opts?: BrowserDiscoveryOptions,
): string | undefined {
  return findBrowserCandidates(explicitPath, opts)[0];
}

/** Resolve a browser binary path or throw a descriptive ProviderError with setup guidance. */
export function resolveBrowserExecutable(
  explicitPath?: string,
  opts?: BrowserDiscoveryOptions,
): string {
  const resolved = findBrowserExecutable(explicitPath, opts);
  if (resolved) return resolved;

  const trimmed = explicitPath?.trim();
  if (trimmed) {
    throw new ProviderError(
      `Configured GOFOOD_BROWSER_PATH '${trimmed}' does not point to an executable Chromium browser.`,
      {
        actionableHint:
          "Set GOFOOD_BROWSER_PATH to a valid Chrome/Brave/Edge/Chromium binary or unset it for auto-detection.",
      },
    );
  }

  throw new ProviderError(
    "No Chromium-based browser found (checked Chrome, Brave, Edge, Arc, Chromium, Vivaldi).",
    {
      actionableHint:
        "Install Google Chrome, Brave, Microsoft Edge, or Chromium, or set GOFOOD_BROWSER_PATH or GOFOOD_CDP_URL.",
    },
  );
}
