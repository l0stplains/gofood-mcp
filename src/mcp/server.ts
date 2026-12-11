import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";

import { GoFoodClient } from "../client/index.js";
import { loadConfig, type AppConfig } from "../config.js";
import { createHttpMcpServer, type HttpMcpServerHandle } from "./http.js";
import { registerGoFoodTools } from "./tools.js";

/** Create an `McpServer` bound to an existing `GoFoodClient`. */
export function createMcpServer(client: GoFoodClient): McpServer {
  const server = new McpServer(
    { name: "gofood-mcp", version: "0.1.0" },
    {
      instructions:
        "Read-only GoFood integration for discovering nearby restaurants, searching food, reading menus and variants, inspecting dish deals, synthesizing taste profiles from order history, and computing stateless checkout cost estimates. If tools report AUTH_REQUIRED or WAF_CHALLENGE, offer to run `gofood_login`. If tools report LOCATION_REQUIRED, ask the user for an area or coordinates and call `gofood_save_location`.",
    },
  );
  registerGoFoodTools(server, client);
  return server;
}

/** Run the MCP server over stdio until stdin closes or SIGINT/SIGTERM arrives. */
export async function startStdioServer(config: AppConfig = loadConfig()): Promise<void> {
  const client = new GoFoodClient(undefined, { config });
  const mcpServer = createMcpServer(client);
  const transport = new StdioServerTransport();

  let closing = false;
  const shutdown = async () => {
    if (closing) return;
    closing = true;
    await mcpServer.close().catch(() => {});
    await client.close().catch(() => {});
  };

  process.once("SIGINT", () => {
    void shutdown().then(() => process.exit(0));
  });
  process.once("SIGTERM", () => {
    void shutdown().then(() => process.exit(0));
  });
  transport.onclose = () => {
    void shutdown();
  };

  await mcpServer.connect(transport);
}

/** Start the Streamable HTTP MCP server and block until shutdown signal. */
export async function startHttpServer(options: {
  host?: string | undefined;
  port?: number | undefined;
  bearerToken?: string | undefined;
  allowInsecureNoAuth?: boolean | undefined;
  allowedHosts?: string[] | undefined;
  config?: AppConfig | undefined;
}): Promise<HttpMcpServerHandle> {
  const cfg = options.config ?? loadConfig();
  const client = new GoFoodClient(undefined, { config: cfg });
  const token = options.bearerToken ?? cfg.mcpToken;

  const handle = createHttpMcpServer({
    client,
    host: options.host,
    port: options.port,
    bearerToken: token,
    allowInsecureNoAuth: options.allowInsecureNoAuth,
    allowedHosts: options.allowedHosts,
  });

  const boundPort = await handle.start();
  const displayHost = options.host ?? "127.0.0.1";
  console.error(`GoFood MCP Streamable HTTP listening on http://${displayHost}:${boundPort}/mcp`);

  const shutdown = () => {
    void handle.close().then(() => process.exit(0));
  };
  process.once("SIGINT", shutdown);
  process.once("SIGTERM", shutdown);

  return handle;
}
