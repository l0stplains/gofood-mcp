import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { afterEach, describe, expect, it } from "vitest";

import { runCli } from "../src/cli.js";
import { GoFoodClient } from "../src/client/index.js";
import { loadConfig, type AppConfig } from "../src/config.js";
import { WafChallengeError } from "../src/errors.js";
import { createHttpMcpServer, isAllowedHostHeader } from "../src/mcp/http.js";
import { createMcpServer } from "../src/mcp/server.js";
import { FakeGoFoodProvider } from "./helpers/fake-provider.js";

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const tempDirs: string[] = [];

function makeConfig(overrides?: Partial<AppConfig>): AppConfig {
  const dir = mkdtempSync(path.join(os.tmpdir(), "gofood-mcp-"));
  tempDirs.push(dir);
  return {
    ...loadConfig({
      GOFOOD_DATA_DIR: dir,
      GOFOOD_MIN_REQUEST_INTERVAL_MS: "0",
      GOFOOD_CACHE_TTL_SECONDS: "120",
    }),
    ...overrides,
  };
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) rmSync(dir, { recursive: true, force: true });
  }
});

describe("MCP server tools over InMemoryTransport", () => {
  it("registers all 11 read-only tools and invokes them end-to-end", async () => {
    const cfg = makeConfig();
    const provider = new FakeGoFoodProvider();
    const gofood = new GoFoodClient(provider, { config: cfg });
    gofood.locationStore.save({
      alias: "home",
      label: "Home",
      latitude: -6.175392,
      longitude: 106.827153,
      serviceAreaId: "1",
      serviceAreaName: "jakarta",
      localityName: "gambir",
      timezone: "Asia/Jakarta",
      isDefault: true,
    });

    const server = createMcpServer(gofood);
    const client = new Client({ name: "test-client", version: "1.0.0" });
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();

    await Promise.all([server.connect(serverTransport), client.connect(clientTransport)]);

    try {
      const { tools } = await client.listTools();
      const names = tools.map((t) => t.name).sort();
      expect(names).toEqual([
        "gofood_dish_deals",
        "gofood_estimate_checkout",
        "gofood_get_menu",
        "gofood_get_reviews",
        "gofood_list_cuisines",
        "gofood_login",
        "gofood_nearby_restaurants",
        "gofood_order_history",
        "gofood_recommendations",
        "gofood_resolve_location",
        "gofood_save_location",
        "gofood_search",
        "gofood_status",
        "gofood_taste_profile",
      ]);

      const setupTools = new Set(["gofood_login", "gofood_save_location"]);
      for (const tool of tools) {
        expect(tool.annotations?.readOnlyHint).toBe(!setupTools.has(tool.name));
        expect(tool.annotations?.destructiveHint).toBe(false);
      }

      const statusRes = await client.callTool({ name: "gofood_status", arguments: {} });
      const statusText = (statusRes.content as Array<{ text: string }>)[0]?.text ?? "";
      expect(JSON.parse(statusText).provider.authenticated).toBe(true);

      // gofood_login when already authenticated skips launching a browser
      const alreadyRes = await client.callTool({ name: "gofood_login", arguments: {} });
      const alreadyJson = JSON.parse((alreadyRes.content as Array<{ text: string }>)[0]?.text ?? "{}");
      expect(alreadyJson.alreadyLoggedIn).toBe(true);
      expect(provider.loginCalls).toHaveLength(0);

      // gofood_login when unauthenticated calls provider.interactiveLogin
      provider.authenticated = false;
      const loginRes = await client.callTool({
        name: "gofood_login",
        arguments: { timeoutSeconds: 45 },
      });
      const loginJson = JSON.parse((loginRes.content as Array<{ text: string }>)[0]?.text ?? "{}");
      expect(loginJson.authenticated).toBe(true);
      expect(loginJson.alreadyLoggedIn).toBe(false);
      expect(provider.loginCalls).toEqual([45]);

      // gofood_save_location works via place name AND via raw coordinates
      const saveByPlace = await client.callTool({
        name: "gofood_save_location",
        arguments: { alias: "bandung", query: "Dago", setDefault: false },
      });
      const placeJson = JSON.parse((saveByPlace.content as Array<{ text: string }>)[0]?.text ?? "{}");
      expect(placeJson.matchedFromQuery).toBe(true);
      expect(placeJson.saved.latitude).toBe(-6.8852);
      expect(placeJson.saved.serviceAreaId).toBe("2");

      const origListOutlets = provider.listOutlets.bind(provider);
      provider.listOutlets = async (payload) => {
        const res = await origListOutlets(payload);
        const outs = Array.isArray(res.outlets) ? (res.outlets as Array<Record<string, unknown>>) : [];
        const targetIdx = outs.findIndex((o) => o && o.uid !== "bonanza");
        if (targetIdx >= 0 && outs[targetIdx]) {
          const core = (outs[targetIdx].core ?? {}) as Record<string, unknown>;
          outs[targetIdx] = { ...outs[targetIdx], core: { ...core, serviceArea: { id: 2 } } };
        }
        return { ...res, outlets: outs };
      };
      const saveByCoords = await client.callTool({
        name: "gofood_save_location",
        arguments: { alias: "office", latitude: -6.89, longitude: 107.6, setDefault: false },
      });
      provider.listOutlets = origListOutlets;
      const coordsJson = JSON.parse((saveByCoords.content as Array<{ text: string }>)[0]?.text ?? "{}");
      expect(coordsJson.matchedFromQuery).toBe(false);
      expect(coordsJson.saved.alias).toBe("office");
      expect(coordsJson.saved.serviceAreaId).toBe("2");
      expect(coordsJson.saved.serviceAreaName).toBe("");

      const badSave = await client.callTool({
        name: "gofood_save_location",
        arguments: { alias: "broken" },
      });
      expect(badSave.isError).toBe(true);

      const estRes = await client.callTool({
        name: "gofood_estimate_checkout",
        arguments: {
          restaurantId: "outlet-ramen-001",
          items: [{ itemUid: "item-shoyu", quantity: 2 }],
        },
      });
      const estJson = JSON.parse((estRes.content as Array<{ text: string }>)[0]?.text ?? "{}");
      expect(estJson.bestTotalCostIdr).toBe(82500);
      expect(JSON.stringify(estJson)).not.toContain("SECRET_SYNTHETIC_WALLET_TOKEN_DO_NOT_LEAK");

      // Error propagation returns structured MCP tool error without stack trace
      provider.setError("searchOutlets", new WafChallengeError());
      const errRes = await client.callTool({
        name: "gofood_search",
        arguments: { query: "ramen" },
      });
      expect(errRes.isError).toBe(true);
      expect((errRes.content as Array<{ text: string }>)[0]?.text).toContain("WAF_CHALLENGE");
    } finally {
      await client.close();
      await server.close();
    }
  });
});

describe("Streamable HTTP transport and security guards", () => {
  it("refuses non-loopback binds without a Bearer token", () => {
    const client = new GoFoodClient(new FakeGoFoodProvider(), { config: makeConfig() });
    expect(() =>
      createHttpMcpServer({ client, host: "0.0.0.0", port: 0 }),
    ).toThrow(/Refusing to bind/);
  });

  it("enforces Bearer auth, Host checks, and completes full Streamable HTTP MCP calls", async () => {
    const cfg = makeConfig();
    const gofood = new GoFoodClient(new FakeGoFoodProvider(), { config: cfg });
    const handle = createHttpMcpServer({
      client: gofood,
      host: "127.0.0.1",
      port: 0,
      bearerToken: "super-secret-token-123",
    });

    const port = await handle.start();
    const baseUrl = `http://127.0.0.1:${port}`;

    try {
      const unauth = await fetch(`${baseUrl}/mcp`, { method: "POST" });
      expect(unauth.status).toBe(401);

      const wrongToken = await fetch(`${baseUrl}/mcp`, {
        method: "POST",
        headers: { authorization: "Bearer wrong-token" },
      });
      expect(wrongToken.status).toBe(401);

      const wrongPath = await fetch(`${baseUrl}/other`, {
        headers: { authorization: "Bearer super-secret-token-123" },
      });
      expect(wrongPath.status).toBe(404);

      const badHostStatus = await new Promise<number>((resolve, reject) => {
        const req = http.request(
          {
            hostname: "127.0.0.1",
            port,
            path: "/mcp",
            method: "POST",
            headers: {
              authorization: "Bearer super-secret-token-123",
              host: "evil.example.com",
            },
          },
          (res) => resolve(res.statusCode ?? 0),
        );
        req.on("error", reject);
        req.end();
      });
      expect(badHostStatus).toBe(421);

      const client = new Client({ name: "http-test", version: "1.0.0" });
      const transport = new StreamableHTTPClientTransport(new URL(`${baseUrl}/mcp`), {
        requestInit: {
          headers: { authorization: "Bearer super-secret-token-123" },
        },
      });
      await client.connect(transport);
      try {
        const { tools } = await client.listTools();
        expect(tools).toHaveLength(14);

        const res = await client.callTool({
          name: "gofood_dish_deals",
          arguments: { latitude: -6.175392, longitude: 106.827153, maxPriceIdr: 25000 },
        });
        const dealsJson = JSON.parse((res.content as Array<{ text: string }>)[0]?.text ?? "{}");
        expect(dealsJson.deals).toHaveLength(1);
        expect(dealsJson.deals[0].finalPriceIdr).toBe(24000);

        const revRes = await client.callTool({
          name: "gofood_get_reviews",
          arguments: { restaurantId: "outlet-ramen-001", limit: 5 },
        });
        const revJson = JSON.parse((revRes.content as Array<{ text: string }>)[0]?.text ?? "{}");
        expect(revJson.reviews).toHaveLength(1);
        expect(JSON.stringify(revJson)).not.toContain("SECRET REVIEWER NAME");
      } finally {
        await client.close();
      }
    } finally {
      await handle.close();
    }
  });
});

describe("CLI and live stdio MCP process", () => {
  it("handles location set (coords + geocode), setup wizard, --help flags, and strict validation", async () => {
    const cfg = makeConfig();
    const provider = new FakeGoFoodProvider();
    const clientFactory = () => new GoFoodClient(provider, { config: cfg });

    expect(await runCli(["--help"], cfg)).toBe(0);
    expect(await runCli(["--version"], cfg)).toBe(0);
    expect(await runCli(["setup", "--help"], cfg)).toBe(0);
    expect(await runCli(["login", "--help"], cfg)).toBe(0);
    expect(await runCli(["status", "--help"], cfg)).toBe(0);
    expect(await runCli(["serve", "--help"], cfg)).toBe(0);
    expect(await runCli(["location", "remove", "--help"], cfg)).toBe(0);
    expect(await runCli(["unknown-cmd"], cfg)).toBe(1);
    expect(await runCli(["serve", "--transport", "http", "--port", "8765abc"], cfg)).toBe(1);

    // Raw coordinate location set still works cleanly
    expect(
      await runCli(
        ["location", "set", "home", "-6.175392", "106.827153", "--label=Home", "--default"],
        cfg,
      ),
    ).toBe(0);
    // Place-name geocoding location set also works cleanly
    expect(
      await runCli(["location", "set", "bdg", "Dago"], cfg, { clientFactory }),
    ).toBe(0);
    expect(await runCli(["location", "set", "bad", "-95", "106.8"], cfg)).toBe(1);
    expect(await runCli(["location", "set", "home", "-6.17", "106.82", "--label"], cfg)).toBe(1);
    expect(await runCli(["location", "list"], cfg)).toBe(0);
    expect(await runCli(["location", "remove", "home"], cfg)).toBe(0);
    expect(await runCli(["location", "remove", "bdg"], cfg)).toBe(0);
    expect(await runCli(["location", "remove", "missing"], cfg)).toBe(1);

    // Interactive setup wizard (unauthenticated -> login -> place-name selection)
    provider.authenticated = false;
    const answers = ["Dago", "1"];
    expect(
      await runCli(["setup"], cfg, {
        clientFactory,
        prompt: async () => answers.shift() ?? "",
      }),
    ).toBe(0);
    expect(provider.loginCalls.length).toBeGreaterThan(0);

    // Reconfigure wizard with raw "lat, lng" input
    const coordAnswers = ["-6.20, 106.81"];
    expect(
      await runCli(["setup", "--reconfigure"], cfg, {
        clientFactory,
        prompt: async () => coordAnswers.shift() ?? "",
      }),
    ).toBe(0);

    // Cookie import via `login --import-cookie`, `login --cookie-file`, and `setup --import-cookie`
    provider.authenticated = false;
    provider.importCookieResult = true;
    expect(
      await runCli(["login", "--import-cookie"], cfg, {
        clientFactory,
        prompt: async () => "sid=imported-123; csrf=tok",
      }),
    ).toBe(0);
    expect(provider.importCookieCalls).toEqual(["sid=imported-123; csrf=tok"]);
    expect(provider.authenticated).toBe(true);

    const cookieFile = path.join(cfg.dataDir, "cookies.txt");
    writeFileSync(cookieFile, "Cookie: sid=from-file", "utf-8");
    expect(await runCli(["login", "--cookie-file", cookieFile], cfg, { clientFactory })).toBe(0);
    expect(provider.importCookieCalls.at(-1)).toBe("Cookie: sid=from-file");

    provider.importCookieResult = false;
    expect(await runCli(["login", "--cookie-file", cookieFile], cfg, { clientFactory })).toBe(1);

    provider.importCookieResult = true;
    const setupCurlAnswers = [
      "curl 'https://gofood.co.id/api/orders' \\",
      "  -H 'cookie: sid=from-setup' \\",
      "  --compressed",
      "-6.20, 106.81",
    ];
    expect(
      await runCli(["setup", "--import-cookie", "--reconfigure"], cfg, {
        clientFactory,
        prompt: async () => setupCurlAnswers.shift() ?? "",
      }),
    ).toBe(0);
    expect(provider.importCookieCalls.at(-1)).toContain("sid=from-setup");

    expect(isAllowedHostHeader(undefined, "0.0.0.0")).toBe(false);
    expect(isAllowedHostHeader("tunnel.example.com", "127.0.0.1", ["", "tunnel.example.com"])).toBe(
      true,
    );
  });

  it("completes initialize and tools/list over bare child-process stdio invocation", async () => {
    const cfg = makeConfig();
    const cliPath = path.join(REPO_ROOT, "dist", "cli.js");
    // Bare invocation (no `serve` arg) defaults to stdio MCP server for zero-config npx usage.
    const transport = new StdioClientTransport({
      command: process.execPath,
      args: [cliPath],
      env: { ...process.env, GOFOOD_DATA_DIR: cfg.dataDir },
    });
    const client = new Client({ name: "stdio-smoke", version: "1.0.0" });

    await client.connect(transport);
    try {
      const { tools } = await client.listTools();
      expect(tools).toHaveLength(14);
    } finally {
      await client.close();
    }
  });
});
