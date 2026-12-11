import { createHash, randomUUID, timingSafeEqual } from "node:crypto";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import { isInitializeRequest } from "@modelcontextprotocol/sdk/types.js";

import type { GoFoodClient } from "../client/index.js";
import { createMcpServer } from "./server.js";

const LOOPBACK_HOSTS = new Set(["127.0.0.1", "localhost", "::1", "[::1]"]);
const MAX_BODY_BYTES = 4 * 1024 * 1024;

export function isLoopbackHost(host: string): boolean {
  return LOOPBACK_HOSTS.has(host.trim().toLowerCase());
}

/** Constant-time Bearer token comparison via SHA-256 digests so length differences never leak. */
export function verifyBearerToken(
  authHeader: string | undefined,
  expectedToken: string,
): boolean {
  if (!authHeader || !expectedToken) return false;
  const spaceIdx = authHeader.indexOf(" ");
  if (spaceIdx <= 0) return false;
  const scheme = authHeader.slice(0, spaceIdx).toLowerCase();
  const provided = authHeader.slice(spaceIdx + 1).trim();
  if (scheme !== "bearer" || !provided) return false;

  const actualDigest = createHash("sha256").update(provided, "utf-8").digest();
  const expectedDigest = createHash("sha256").update(expectedToken, "utf-8").digest();
  return timingSafeEqual(actualDigest, expectedDigest);
}

function extractHostname(hostHeader: string): string {
  const trimmed = hostHeader.trim().toLowerCase();
  if (trimmed.startsWith("[")) {
    const endIdx = trimmed.indexOf("]");
    return endIdx !== -1 ? trimmed.slice(0, endIdx + 1) : trimmed;
  }
  const colonIdx = trimmed.indexOf(":");
  return colonIdx !== -1 ? trimmed.slice(0, colonIdx) : trimmed;
}

export function isAllowedHostHeader(
  hostHeader: string | undefined,
  bindHost: string,
  extraAllowedHosts?: string[],
): boolean {
  if (!hostHeader?.trim()) return false;
  const hostname = extractHostname(hostHeader);
  if (!hostname) return false;

  const normalizedExtra = (extraAllowedHosts ?? [])
    .map((h) => extractHostname(h))
    .filter(Boolean);

  if (normalizedExtra.length > 0 && normalizedExtra.includes(hostname)) {
    return true;
  }

  if (isLoopbackHost(bindHost)) {
    return LOOPBACK_HOSTS.has(hostname);
  }

  return normalizedExtra.length === 0;
}

function sendJson(
  res: ServerResponse,
  statusCode: number,
  body: Record<string, unknown>,
  headers?: Record<string, string>,
): void {
  const payload = JSON.stringify(body);
  res.writeHead(statusCode, {
    "content-type": "application/json",
    ...headers,
  });
  res.end(payload);
}

async function readJsonBody(req: IncomingMessage): Promise<unknown> {
  const chunks: Buffer[] = [];
  let total = 0;

  for await (const chunk of req) {
    const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk as Uint8Array);
    total += buf.length;
    if (total > MAX_BODY_BYTES) {
      throw new PayloadTooLargeError();
    }
    chunks.push(buf);
  }

  const text = Buffer.concat(chunks).toString("utf-8").trim();
  if (!text) return undefined;
  return JSON.parse(text) as unknown;
}

class PayloadTooLargeError extends Error {}

export interface HttpMcpServerOptions {
  client: GoFoodClient;
  host?: string | undefined;
  port?: number | undefined;
  bearerToken?: string | undefined;
  allowInsecureNoAuth?: boolean | undefined;
  allowedHosts?: string[] | undefined;
}

export interface HttpMcpServerHandle {
  server: Server;
  port: () => number;
  start: () => Promise<number>;
  close: () => Promise<void>;
}

/** Create a Streamable HTTP MCP server mounted at `/mcp` with Host & Bearer token security guards. */
export function createHttpMcpServer(options: HttpMcpServerOptions): HttpMcpServerHandle {
  const host = options.host ?? "127.0.0.1";
  const requestedPort = options.port ?? 8765;
  const token = options.bearerToken?.trim() || undefined;

  if (!isLoopbackHost(host) && !token && !options.allowInsecureNoAuth) {
    throw new Error(
      `Refusing to bind GoFood MCP HTTP server to non-loopback host '${host}' without a Bearer token. Pass --bearer-token / GOFOOD_MCP_TOKEN (or --allow-insecure-no-auth).`,
    );
  }

  const sessions = new Map<string, StreamableHTTPServerTransport>();

  const httpServer = createServer(async (req, res) => {
    try {
      if (!isAllowedHostHeader(req.headers.host, host, options.allowedHosts)) {
        sendJson(res, 421, { error: "Misdirected Request" });
        return;
      }

      if (token && !verifyBearerToken(req.headers.authorization, token)) {
        sendJson(
          res,
          401,
          { error: "Unauthorized", message: "Valid Bearer token required." },
          { "www-authenticate": "Bearer" },
        );
        return;
      }

      let reqPath: string;
      try {
        reqPath = new URL(req.url ?? "/", "http://127.0.0.1").pathname;
      } catch {
        sendJson(res, 400, { error: "Bad Request", message: "Invalid request URL." });
        return;
      }
      if (reqPath !== "/mcp") {
        sendJson(res, 404, { error: "Not Found" });
        return;
      }

      const method = (req.method ?? "GET").toUpperCase();
      const sessionHeader = req.headers["mcp-session-id"];
      const sessionId = Array.isArray(sessionHeader) ? sessionHeader[0] : sessionHeader;

      let parsedBody: unknown;
      if (method === "POST") {
        try {
          parsedBody = await readJsonBody(req);
        } catch (err) {
          if (err instanceof PayloadTooLargeError) {
            sendJson(res, 413, { error: "Payload Too Large" });
            return;
          }
          sendJson(res, 400, {
            jsonrpc: "2.0",
            error: { code: -32700, message: "Parse error: Invalid JSON body." },
            id: null,
          });
          return;
        }
      }

      if (sessionId) {
        const transport = sessions.get(sessionId);
        if (!transport) {
          sendJson(res, 404, {
            jsonrpc: "2.0",
            error: { code: -32001, message: "Session not found." },
            id: null,
          });
          return;
        }
        await transport.handleRequest(req, res, parsedBody);
        return;
      }

      if (method === "POST" && parsedBody !== undefined && isInitializeRequest(parsedBody)) {
        const mcpServer = createMcpServer(options.client);
        const transport = new StreamableHTTPServerTransport({
          sessionIdGenerator: () => randomUUID(),
          onsessioninitialized: (sid) => {
            sessions.set(sid, transport);
          },
          onsessionclosed: (sid) => {
            sessions.delete(sid);
          },
        });
        transport.onclose = () => {
          if (transport.sessionId) {
            sessions.delete(transport.sessionId);
          }
          void mcpServer.close().catch(() => {});
        };
        await mcpServer.connect(transport);
        await transport.handleRequest(req, res, parsedBody);
        return;
      }

      if (method === "POST" || method === "GET" || method === "DELETE") {
        sendJson(res, 400, {
          jsonrpc: "2.0",
          error: { code: -32000, message: "Bad Request: Missing or invalid mcp-session-id." },
          id: null,
        });
        return;
      }

      sendJson(res, 405, { error: "Method Not Allowed" });
    } catch {
      if (!res.headersSent) {
        sendJson(res, 500, {
          jsonrpc: "2.0",
          error: { code: -32603, message: "Internal server error." },
          id: null,
        });
      }
    }
  });

  return {
    server: httpServer,
    port() {
      const addr = httpServer.address() as AddressInfo | null;
      return addr?.port ?? requestedPort;
    },
    start() {
      return new Promise<number>((resolve, reject) => {
        httpServer.once("error", reject);
        httpServer.listen(requestedPort, host, () => {
          httpServer.off("error", reject);
          const addr = httpServer.address() as AddressInfo | null;
          resolve(addr?.port ?? requestedPort);
        });
      });
    },
    async close() {
      for (const transport of sessions.values()) {
        await transport.close().catch(() => {});
      }
      sessions.clear();
      await new Promise<void>((resolve) => {
        if (!httpServer.listening) {
          resolve();
          return;
        }
        httpServer.close(() => resolve());
      });
      await options.client.close();
    },
  };
}
