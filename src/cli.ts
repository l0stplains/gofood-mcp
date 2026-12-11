#!/usr/bin/env node

import { randomBytes } from "node:crypto";
import { readFileSync, realpathSync } from "node:fs";
import path from "node:path";
import { createInterface } from "node:readline/promises";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";

import { GoFoodClient } from "./client/index.js";
import { loadConfig, LocationStore, type AppConfig } from "./config.js";
import { GoFoodError } from "./errors.js";
import { startHttpServer, startStdioServer } from "./mcp/server.js";
import type { GoFoodProvider } from "./providers/types.js";
import { GoFoodWebProvider } from "./providers/web.js";

const MAIN_HELP = `Usage: gofood-mcp [command] [options]

Starts the stdio MCP server when invoked with no command.

Commands:
  setup      Interactive onboarding wizard (login, default location, MCP config)
  login      Open a browser window on gofood.co.id/login and persist your session
  status     Check authentication status and list saved delivery locations
  serve      Start the GoFood MCP server (stdio or Streamable HTTP)
  location   Manage saved local delivery location aliases

Options:
  -h, --help      Show help message
  -v, --version   Show package version

Run \`gofood-mcp <command> --help\` for command-specific options.
`;

const SETUP_HELP = `Usage: gofood-mcp setup [options]

Guided setup wizard: signs into GoFood (if needed), saves a default delivery
location from a place name or coordinates, and prints the MCP client config.

Options:
  --import-cookie              Import session cookies or Chrome "Copy as cURL" instead of opening a login browser
  --cookie-file <path>         Read session cookies or "Copy as cURL" from a file (implies --import-cookie)
  --timeout <seconds>          Seconds to wait for login completion (default: 300)
  --reconfigure                Prompt for default location even if one is saved
  -h, --help                   Show this help message
`;

const SERVE_HELP = `Usage: gofood-mcp serve [options]

Options:
  --transport <stdio|http>     MCP transport mode (default: stdio)
  --host <host>                HTTP bind host (default: 127.0.0.1)
  --port <port>                HTTP bind port (default: 8765)
  --bearer-token <token>       Bearer token for HTTP mode (default: GOFOOD_MCP_TOKEN)
  --generate-token             Auto-generate a random Bearer token for HTTP mode
  --allowed-host <hostname>    Extra Host header allowed for tunneled HTTP (repeatable)
  --allow-insecure-no-auth     Allow non-loopback HTTP bind without a Bearer token
  -h, --help                   Show this help message
`;

const LOGIN_HELP = `Usage: gofood-mcp login [options]

Options:
  --import-cookie              Import session cookies or Chrome "Copy as cURL" instead of opening a login browser
  --cookie-file <path>         Read session cookies or "Copy as cURL" from a file (implies --import-cookie)
  --timeout <seconds>          Seconds to wait for login completion (default: 300)
  -h, --help                   Show this help message
`;

const STATUS_HELP = `Usage: gofood-mcp status [-h|--help]

Check GoFood authentication status and list saved local delivery aliases.
`;

const LOCATION_HELP = `Usage: gofood-mcp location <subcommand>

Subcommands:
  list
  set <alias> "<place query>" [--label <text>] [--default]
  set <alias> <latitude> <longitude> [--service-area-id 1] [--service-area-name jakarta] [--locality <name>] [--timezone Asia/Jakarta] [--label <text>] [--default]
  remove <alias>
`;

export type PromptFn = (question: string) => Promise<string>;

export interface CliDeps {
  prompt?: PromptFn;
  clientFactory?: () => GoFoodClient;
}

function parseStrictInt(raw: string, min: number, max?: number): number | undefined {
  const trimmed = raw.trim();
  if (!/^\d+$/.test(trimmed)) return undefined;
  const parsed = Number.parseInt(trimmed, 10);
  if (!Number.isSafeInteger(parsed) || parsed < min) return undefined;
  if (max !== undefined && parsed > max) return undefined;
  return parsed;
}

function parseLatLngPair(input: string): { latitude: number; longitude: number } | undefined {
  const parts = input
    .trim()
    .split(/[,\s]+/)
    .filter(Boolean);
  if (parts.length !== 2) return undefined;
  const lat = Number(parts[0]);
  const lng = Number(parts[1]);
  if (!Number.isFinite(lat) || Math.abs(lat) > 90) return undefined;
  if (!Number.isFinite(lng) || Math.abs(lng) > 180) return undefined;
  return { latitude: lat, longitude: lng };
}

async function readAllStreamText(stream: NodeJS.ReadableStream): Promise<string> {
  const chunks: Buffer[] = [];
  for await (const chunk of stream) {
    chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk)));
  }
  return Buffer.concat(chunks).toString("utf-8");
}

async function readCookieInputFromPrompt(prompt: PromptFn): Promise<string> {
  console.log(
    "In your logged-in Chrome browser on gofood.co.id: open DevTools (F12) -> Network -> right-click a gofood.co.id request -> Copy -> Copy as cURL (or copy the Request 'Cookie:' header).",
  );
  const firstLine = await prompt("Paste 'Copy as cURL' or Cookie header, then press Enter: ");
  const trimmedFirst = firstLine.trim();
  if (!trimmedFirst) {
    return "";
  }

  const lines = [firstLine];
  if (/^curl(?:\.exe)?(?:\s|$)/i.test(trimmedFirst) && /[\\^]\s*$/.test(firstLine)) {
    while (true) {
      const nextLine = await prompt("");
      lines.push(nextLine);
      if (!/[\\^]\s*$/.test(nextLine)) {
        break;
      }
    }
  }

  return lines.join("\n");
}

async function resolveCookieInput(options: {
  cookieFile?: string;
  prompt?: PromptFn;
}): Promise<string> {
  if (options.cookieFile !== undefined) {
    const targetPath = options.cookieFile.trim();
    if (!targetPath) {
      throw new Error("--cookie-file path cannot be empty.");
    }
    return readFileSync(targetPath, "utf-8");
  }
  if (!process.stdin.isTTY && !options.prompt) {
    return readAllStreamText(process.stdin);
  }
  if (options.prompt) {
    return readCookieInputFromPrompt(options.prompt);
  }
  const rl = createInterface({ input: process.stdin, output: process.stdout });
  try {
    return await readCookieInputFromPrompt((question) => rl.question(question));
  } finally {
    rl.close();
  }
}

async function authenticateProviderSession(options: {
  provider: GoFoodProvider;
  profileDir: string;
  timeoutSeconds: number;
  importCookie: boolean;
  cookieFile?: string;
  pipedCookieInput?: string;
  prompt?: PromptFn;
}): Promise<boolean> {
  const {
    provider,
    profileDir,
    timeoutSeconds,
    importCookie,
    cookieFile,
    pipedCookieInput,
    prompt,
  } = options;

  if (importCookie || cookieFile !== undefined) {
    if (!provider.importCookies) {
      console.error("Error: Active provider does not support cookie import.");
      return false;
    }
    const rawCookieInput =
      pipedCookieInput !== undefined
        ? pipedCookieInput
        : await resolveCookieInput({ cookieFile, prompt });
    const ok = await provider.importCookies(rawCookieInput);
    if (!ok) {
      console.error(
        "Imported cookies did not authenticate an active GoFood session. Copy a fresh request from an authenticated https://gofood.co.id tab and try again.",
      );
      return false;
    }
    return true;
  }

  console.log(`Opening browser profile at ${profileDir} -> https://gofood.co.id/login`);
  console.log(
    "Complete phone + OTP login (and any CAPTCHA if prompted) in the browser window, then close the browser window to continue.",
  );
  if (!provider.interactiveLogin) {
    console.error("Error: Active provider does not support interactive browser login.");
    return false;
  }
  const ok = await provider.interactiveLogin(timeoutSeconds);
  if (!ok) {
    console.error("Login did not complete before timeout or browser was closed.");
    console.error(
      "Tip: If GoFood blocked automated login with a WAF 403 challenge, sign in using your regular Chrome browser and run `gofood-mcp login --import-cookie` instead.",
    );
    return false;
  }
  return true;
}

async function handleLogin(
  argv: string[],
  config: AppConfig,
  deps?: CliDeps,
): Promise<number> {
  const { values } = parseArgs({
    args: argv,
    options: {
      "import-cookie": { type: "boolean", default: false },
      "cookie-file": { type: "string" },
      timeout: { type: "string", default: "300" },
      help: { type: "boolean", short: "h", default: false },
    },
    allowPositionals: false,
  });
  if (values.help) {
    console.log(LOGIN_HELP);
    return 0;
  }

  const timeoutSec = parseStrictInt(values.timeout, 10);
  if (timeoutSec === undefined) {
    console.error("Error: --timeout must be an integer >= 10.");
    return 1;
  }

  const client = deps?.clientFactory?.();
  const provider = client ? client.provider : new GoFoodWebProvider(config);
  try {
    const ok = await authenticateProviderSession({
      provider,
      profileDir: config.profileDir,
      timeoutSeconds: timeoutSec,
      importCookie: values["import-cookie"],
      cookieFile: values["cookie-file"],
      prompt: deps?.prompt,
    });
    if (ok) {
      console.log("Login confirmed and browser session persisted.");
      return 0;
    }
    return 1;
  } finally {
    if (client) {
      await client.close();
    } else {
      await provider.close();
    }
  }
}

async function handleStatus(
  argv: string[],
  config: AppConfig,
  deps?: CliDeps,
): Promise<number> {
  const { values } = parseArgs({
    args: argv,
    options: {
      help: { type: "boolean", short: "h", default: false },
    },
    allowPositionals: false,
  });
  if (values.help) {
    console.log(STATUS_HELP);
    return 0;
  }

  const client = deps?.clientFactory ? deps.clientFactory() : new GoFoodClient(undefined, { config });
  try {
    const provider = await client.status();
    const savedLocations = client.locationStore.list();
    console.log(JSON.stringify({ provider, savedLocations }, null, 2));
    return provider.authenticated ? 0 : 1;
  } finally {
    await client.close();
  }
}

async function handleSetup(
  argv: string[],
  config: AppConfig,
  deps?: CliDeps,
): Promise<number> {
  const { values } = parseArgs({
    args: argv,
    options: {
      "import-cookie": { type: "boolean", default: false },
      "cookie-file": { type: "string" },
      timeout: { type: "string", default: "300" },
      reconfigure: { type: "boolean", default: false },
      help: { type: "boolean", short: "h", default: false },
    },
    allowPositionals: false,
  });
  if (values.help) {
    console.log(SETUP_HELP);
    return 0;
  }

  const timeoutSec = parseStrictInt(values.timeout, 10);
  if (timeoutSec === undefined) {
    console.error("Error: --timeout must be an integer >= 10.");
    return 1;
  }

  const useCookieImport = Boolean(
    values["import-cookie"] || values["cookie-file"] !== undefined,
  );
  const shouldReadPipedStdin =
    useCookieImport &&
    values["cookie-file"] === undefined &&
    !process.stdin.isTTY &&
    !deps?.prompt;

  const pipedCookieInput = shouldReadPipedStdin
    ? await readAllStreamText(process.stdin)
    : undefined;
  const rl =
    deps?.prompt || shouldReadPipedStdin
      ? undefined
      : createInterface({ input: process.stdin, output: process.stdout });
  const prompt: PromptFn =
    deps?.prompt ??
    (shouldReadPipedStdin ? async () => "" : async (question: string) => rl!.question(question));
  const client = deps?.clientFactory ? deps.clientFactory() : new GoFoodClient(undefined, { config });

  try {
    const currentStatus = await client.status();
    if (currentStatus.authenticated && !useCookieImport) {
      console.log(`Session already authenticated (${currentStatus.mode}).`);
    } else {
      const ok = await authenticateProviderSession({
        provider: client.provider,
        profileDir: config.profileDir,
        timeoutSeconds: timeoutSec,
        importCookie: values["import-cookie"],
        cookieFile: values["cookie-file"],
        pipedCookieInput,
        prompt,
      });
      if (!ok) {
        return 1;
      }
      console.log("Login confirmed and browser session persisted.");
    }

    const existingDefault = client.locationStore.getDefault();
    if (existingDefault && !values.reconfigure) {
      console.log(
        `Default location already set: '${existingDefault.alias}' (${existingDefault.label || existingDefault.serviceAreaName}).`,
      );
    } else if (shouldReadPipedStdin) {
      console.log(
        "Default delivery area prompt skipped (stdin was piped for cookie import). Set it later via `gofood-mcp location set` or in chat.",
      );
    } else {
      const answer = (
        await prompt("Default delivery area (e.g. 'Kemang, Jakarta') or 'lat, lng' (Enter to skip): ")
      ).trim();

      if (answer) {
        const coords = parseLatLngPair(answer);
        if (coords) {
          const inferred = await client
            .inferServiceArea(coords.latitude, coords.longitude)
            .catch(() => undefined);
          const serviceAreaId = inferred?.serviceAreaId ?? "1";
          const saved = client.locationStore.save({
            alias: "home",
            label: "Home",
            latitude: coords.latitude,
            longitude: coords.longitude,
            serviceAreaId,
            serviceAreaName: serviceAreaId === "1" ? "jakarta" : "",
            localityName: "",
            timezone: inferred?.timezone ?? config.timezone,
            isDefault: true,
          });
          console.log(`Saved default location '${saved.alias}' (${saved.latitude}, ${saved.longitude}).`);
        } else {
          const matches = await client.resolveLocation(answer, { limit: 3 });
          if (matches.length === 0) {
            console.log(
              `No GoFood match found for '${answer}'. Set it later via \`gofood-mcp location set\` or in chat.`,
            );
          } else {
            matches.forEach((m, idx) => {
              console.log(`  ${idx + 1}) ${m.name} - ${m.address} (${m.serviceAreaName})`);
            });
            const pickRaw =
              matches.length === 1
                ? "1"
                : (await prompt(`Choose [1-${matches.length}] (default 1): `)).trim() || "1";
            const pickIdx = parseStrictInt(pickRaw, 1, matches.length);
            const chosen = matches[(pickIdx ?? 1) - 1] ?? matches[0]!;
            const saved = client.locationStore.save({
              alias: "home",
              label: chosen.name || answer,
              latitude: chosen.latitude,
              longitude: chosen.longitude,
              serviceAreaId: chosen.serviceAreaId,
              serviceAreaName: chosen.serviceAreaName,
              localityName: chosen.localityName,
              timezone: chosen.timezone,
              isDefault: true,
            });
            console.log(`Saved default location '${saved.alias}' -> ${saved.label}.`);
          }
        }
      }
    }

    console.log("\nAdd this to your MCP client config (T3 Code, Claude Desktop, Cursor, Hermes):");
    console.log(
      JSON.stringify(
        {
          mcpServers: {
            gofood: {
              command: "npx",
              args: ["-y", "gofood-mcp"],
            },
          },
        },
        null,
        2,
      ),
    );
    return 0;
  } finally {
    rl?.close();
    await client.close();
  }
}

async function handleServe(argv: string[], config: AppConfig): Promise<number> {
  const { values } = parseArgs({
    args: argv,
    options: {
      transport: { type: "string", default: "stdio" },
      host: { type: "string", default: "127.0.0.1" },
      port: { type: "string", default: "8765" },
      "bearer-token": { type: "string" },
      "generate-token": { type: "boolean", default: false },
      "allowed-host": { type: "string", multiple: true },
      "allow-insecure-no-auth": { type: "boolean", default: false },
      help: { type: "boolean", short: "h", default: false },
    },
    allowPositionals: false,
  });
  if (values.help) {
    console.log(SERVE_HELP);
    return 0;
  }

  if (values.transport === "stdio") {
    await startStdioServer(config);
    return 0;
  }

  if (values.transport === "http") {
    const port = parseStrictInt(values.port, 1, 65535);
    if (port === undefined) {
      console.error("Error: --port must be an integer between 1 and 65535.");
      return 1;
    }

    let token = values["bearer-token"]?.trim() || config.mcpToken;
    if (!token && values["generate-token"]) {
      token = randomBytes(24).toString("base64url");
      console.error(`Generated Bearer token: ${token}`);
    }

    await startHttpServer({
      host: values.host,
      port,
      bearerToken: token,
      allowInsecureNoAuth: values["allow-insecure-no-auth"],
      allowedHosts: values["allowed-host"],
      config,
    });
    // Keep process alive until SIGINT/SIGTERM shuts down the HTTP server.
    await new Promise<void>(() => {});
    return 0;
  }

  console.error(`Error: Unknown transport '${values.transport}'. Use 'stdio' or 'http'.`);
  return 1;
}

async function handleLocation(
  argv: string[],
  config: AppConfig,
  deps?: CliDeps,
): Promise<number> {
  const sub = argv[0];
  if (!sub || sub === "--help" || sub === "-h") {
    console.log(LOCATION_HELP);
    return 0;
  }

  const store = new LocationStore(config.locationsPath);

  if (sub === "list") {
    console.log(JSON.stringify(store.list(), null, 2));
    return 0;
  }

  if (sub === "set") {
    const { values, positionals } = parseLocationSetArgs(argv.slice(1));
    if (values.help) {
      console.log(LOCATION_HELP);
      return 0;
    }

    if (positionals.length === 2) {
      const alias = positionals[0]?.trim() ?? "";
      const placeQuery = positionals[1]?.trim() ?? "";
      if (!alias || !placeQuery) {
        console.error(
          "Usage: gofood-mcp location set <alias> \"<place query>\" [--label <text>] [--default]",
        );
        return 1;
      }

      const client = deps?.clientFactory
        ? deps.clientFactory()
        : new GoFoodClient(undefined, { config, locationStore: store });
      try {
        const matches = await client.resolveLocation(placeQuery, { limit: 3 });
        const chosen = matches.find((m) => m.isServiceable) ?? matches[0];
        if (!chosen) {
          console.error(`Error: No GoFood delivery location matched '${placeQuery}'.`);
          return 1;
        }
        const saved = store.save({
          alias,
          label: values.label ?? (chosen.name || placeQuery),
          latitude: chosen.latitude,
          longitude: chosen.longitude,
          serviceAreaId: values.serviceAreaId ?? chosen.serviceAreaId,
          serviceAreaName: values.serviceAreaName ?? chosen.serviceAreaName,
          localityName: values.locality ?? chosen.localityName,
          timezone: values.timezone ?? chosen.timezone,
          isDefault: values.default,
        });
        console.log(JSON.stringify(saved, null, 2));
        return 0;
      } finally {
        await client.close();
      }
    }

    if (positionals.length !== 3) {
      console.error(
        "Usage: gofood-mcp location set <alias> (<place query> | <latitude> <longitude>) [--default]",
      );
      return 1;
    }

    const alias = positionals[0]?.trim() ?? "";
    const latStr = positionals[1]!;
    const lngStr = positionals[2]!;
    if (!alias) {
      console.error("Error: location alias cannot be empty.");
      return 1;
    }
    const latitude = Number(latStr);
    const longitude = Number(lngStr);
    if (!Number.isFinite(latitude) || Math.abs(latitude) > 90) {
      console.error("Error: latitude must be a finite number between -90 and 90.");
      return 1;
    }
    if (!Number.isFinite(longitude) || Math.abs(longitude) > 180) {
      console.error("Error: longitude must be a finite number between -180 and 180.");
      return 1;
    }
    const serviceAreaId = values.serviceAreaId ?? "1";
    const saved = store.save({
      alias,
      label: values.label ?? alias,
      latitude,
      longitude,
      serviceAreaId,
      serviceAreaName: values.serviceAreaName ?? (serviceAreaId === "1" ? "jakarta" : ""),
      localityName: values.locality ?? "",
      timezone: values.timezone ?? config.timezone,
      isDefault: values.default,
    });
    console.log(JSON.stringify(saved, null, 2));
    return 0;
  }

  if (sub === "remove") {
    const rest = argv.slice(1);
    if (rest.includes("-h") || rest.includes("--help")) {
      console.log(LOCATION_HELP);
      return 0;
    }
    const alias = rest[0];
    if (!alias || rest.length > 1) {
      console.error("Usage: gofood-mcp location remove <alias>");
      return 1;
    }
    const removed = store.remove(alias);
    if (!removed) {
      console.error(`Location alias '${alias}' not found.`);
      return 1;
    }
    console.log(`Removed location alias '${alias}'.`);
    return 0;
  }

  console.error(`Error: Unknown location subcommand '${sub}'.`);
  console.error(LOCATION_HELP);
  return 1;
}

interface LocationSetStringValues {
  serviceAreaId: string | undefined;
  serviceAreaName: string | undefined;
  locality: string | undefined;
  timezone: string | undefined;
  label: string | undefined;
}

const LOCATION_SET_VALUE_FLAGS: Record<string, keyof LocationSetStringValues> = {
  "--service-area-id": "serviceAreaId",
  "--service-area-name": "serviceAreaName",
  "--locality": "locality",
  "--timezone": "timezone",
  "--label": "label",
};

function parseLocationSetArgs(argv: string[]): {
  values: LocationSetStringValues & { default: boolean; help: boolean };
  positionals: string[];
} {
  // Handle negative coordinates (e.g. -6.175392 in Southern Hemisphere) without requiring `--`.
  const values: LocationSetStringValues & { default: boolean; help: boolean } = {
    serviceAreaId: undefined,
    serviceAreaName: undefined,
    locality: undefined,
    timezone: undefined,
    label: undefined,
    default: false,
    help: false,
  };
  const positionals: string[] = [];

  for (let i = 0; i < argv.length; i += 1) {
    const token = argv[i]!;
    if (token === "-h" || token === "--help") {
      values.help = true;
      continue;
    }
    if (token === "--default") {
      values.default = true;
      continue;
    }

    const eqIdx = token.indexOf("=");
    if (eqIdx > 0 && token.startsWith("--")) {
      const flag = token.slice(0, eqIdx);
      const field = LOCATION_SET_VALUE_FLAGS[flag];
      if (!field) {
        throw new Error(`Unknown option '${flag}'.`);
      }
      values[field] = token.slice(eqIdx + 1);
      continue;
    }

    const field = LOCATION_SET_VALUE_FLAGS[token];
    if (field) {
      const nextVal = argv[i + 1];
      if (nextVal === undefined) {
        throw new Error(`Missing value for '${token}'.`);
      }
      values[field] = nextVal;
      i += 1;
      continue;
    }

    if (/^-\d+(\.\d+)?$/.test(token) || !token.startsWith("-")) {
      positionals.push(token);
      continue;
    }
    throw new Error(`Unknown option '${token}'.`);
  }

  return { values, positionals };
}

function readPackageVersion(): string {
  try {
    const pkgPath = fileURLToPath(new URL("../package.json", import.meta.url));
    const parsed = JSON.parse(readFileSync(pkgPath, "utf-8")) as { version?: unknown };
    return typeof parsed.version === "string" ? parsed.version : "0.1.0";
  } catch {
    return "0.1.0";
  }
}

export async function runCli(
  argv: string[] = process.argv.slice(2),
  config: AppConfig = loadConfig(),
  deps?: CliDeps,
): Promise<number> {
  const command = argv[0];
  if (!command) {
    await startStdioServer(config);
    return 0;
  }
  if (command === "--help" || command === "-h") {
    console.log(MAIN_HELP);
    return 0;
  }
  if (command === "--version" || command === "-v") {
    console.log(readPackageVersion());
    return 0;
  }

  try {
    if (command === "setup") return await handleSetup(argv.slice(1), config, deps);
    if (command === "login") return await handleLogin(argv.slice(1), config, deps);
    if (command === "status") return await handleStatus(argv.slice(1), config, deps);
    if (command === "serve") return await handleServe(argv.slice(1), config);
    if (command === "location") return await handleLocation(argv.slice(1), config, deps);

    console.error(`Error: Unknown command '${command}'.`);
    console.error(MAIN_HELP);
    return 1;
  } catch (err) {
    const msg =
      err instanceof GoFoodError
        ? err.toUserMessage()
        : err instanceof Error
          ? err.message
          : String(err);
    console.error(`Error: ${msg}`);
    return 1;
  }
}

function isDirectExecution(): boolean {
  const entry = process.argv[1];
  if (!entry) return false;
  try {
    return realpathSync(fileURLToPath(import.meta.url)) === realpathSync(path.resolve(entry));
  } catch {
    return false;
  }
}

if (isDirectExecution()) {
  void runCli().then((code) => {
    if (code !== 0) process.exit(code);
  });
}
