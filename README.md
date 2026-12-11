# GoFood MCP

<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="https://raw.githubusercontent.com/l0stplains/gofood-mcp/main/assets/demo-dark.gif" />
    <source media="(prefers-color-scheme: light)" srcset="https://raw.githubusercontent.com/l0stplains/gofood-mcp/main/assets/demo-light.gif" />
    <img alt="GoFood MCP demo showing a casual dinner prompt, live MCP tool calls, and a tailored recommendation with Menu Murah and Gojek PLUS savings" src="https://raw.githubusercontent.com/l0stplains/gofood-mcp/main/assets/demo-light.gif" width="760" />
  </picture>
</p>

Unofficial, read-only GoFood client and [Model Context Protocol (MCP)](https://modelcontextprotocol.io/) server for personal AI agents.

Strictly read-only: no ordering, cart mutation, or payment endpoints are implemented. Not affiliated with Gojek or GoFood.

## Requirements

- Node.js 20+ (or Bun)
- Any installed Chromium browser (Chrome, Brave, Microsoft Edge, Arc, Chromium, or Vivaldi); no separate browser download is required.

## Quick Start

> *You can always ask your AI for guidance :D*

### Step 1: Run the setup wizard

```bash
npx gofood-mcp setup
```

Signs you into GoFood in a local browser, saves your default delivery area, and prints your MCP config.

> [!NOTE]
> Everything stays on your device. Login cookies and saved locations are stored locally and never sent to any third-party server.

### Step 2: Paste the config into your AI client

Add this to your AI client config (T3 Code, Claude Desktop, Cursor, or Hermes):

```json
{
  "mcpServers": {
    "gofood": {
      "command": "npx",
      "args": ["-y", "gofood-mcp"]
    }
  }
}
```

Prefer skipping the terminal? Paste the config above directly into your AI client, then ask for food or let your agent run `gofood_login` and `gofood_save_location` in chat.

**What works without logging in vs with login:**

- **Without login:** search restaurants, browse nearby places, inspect menus and variants, read customer reviews, check Menu Murah deals, and get live discovery recommendations (just paste the config above and mention your area).
- **With login (`setup` or `gofood_login`):** unlocks order history, taste profiles, meal-time habits, personalized recommendations, and checkout cost estimates.

That is all you need. Everything below is optional.

---

## Other Ways to Run

<details>
<summary>Bun (<code>bunx</code>)</summary>

```bash
bunx gofood-mcp setup
```

```json
{
  "mcpServers": {
    "gofood": {
      "command": "bunx",
      "args": ["gofood-mcp"]
    }
  }
}
```

</details>

<details>
<summary>From a Local Clone (Development)</summary>

```bash
git clone https://github.com/l0stplains/gofood-mcp.git
cd gofood-mcp
npm install
node dist/cli.js setup
```

Then point your MCP client at the built CLI:

```json
{
  "mcpServers": {
    "gofood": {
      "command": "node",
      "args": ["/path/to/gofood-mcp/dist/cli.js"]
    }
  }
}
```

</details>

<details>
<summary>Remote Access and ChatGPT (Streamable HTTP)</summary>

Use Streamable HTTP when connecting remote MCP clients or ChatGPT connectors over HTTPS:

1. Start the local HTTP server with an auto-generated Bearer token:

```bash
npx gofood-mcp serve --transport http --port 8765 --generate-token --allowed-host your-tunnel.example.com
```

2. Expose `http://127.0.0.1:8765/mcp` through a private HTTPS tunnel (such as Tailscale Funnel or `cloudflared`).
3. Configure your remote client with endpoint `https://your-tunnel.example.com/mcp` and header `Authorization: Bearer <token>`.

Security guard: binding to a non-loopback host (`--host 0.0.0.0`) refuses to start without `--bearer-token`, `GOFOOD_MCP_TOKEN`, or `--generate-token`, unless `--allow-insecure-no-auth` is explicitly passed.

</details>

<details>
<summary>Optional: Import Session from an Existing Browser</summary>

If you are already signed into `https://gofood.co.id` in your regular browser and prefer importing that session instead of signing in again:

1. Open `https://gofood.co.id` in your logged-in browser and open DevTools (`F12` -> `Network`).
2. Right-click a request to `gofood.co.id` (for example `/api/orders`) and choose `Copy` -> `Copy as cURL` (or copy its `Cookie:` request header).
3. Import it into your local GoFood MCP profile:

```bash
npx gofood-mcp login --import-cookie
```

You can also read from a temporary file (delete it afterward) or use `setup --import-cookie`:

```bash
npx gofood-mcp login --cookie-file /path/to/curl.txt
```

Imported cookies stay locally inside your user profile directory on your own device (`~/.config/gofood-mcp/browser-profile` on macOS/Linux, `%USERPROFILE%\.config\gofood-mcp\browser-profile` on Windows).

</details>

## Available Tools

### Read-Only Tools

| Tool | Login | Purpose |
| --- | --- | --- |
| `gofood_recommendations` | Optional | Rank nearby restaurants (uses live discovery and deals; adds order history and meal-time habits when logged in) |
| `gofood_taste_profile` | Yes | Summarize spend stats, meal-time habits, top restaurants, and recent 7-day meals |
| `gofood_order_history` | Yes | Fetch sanitized past orders (restaurants, items, variants, totals) |
| `gofood_estimate_checkout` | Yes | Stateless landed-cost quote (delivery fees, promos, Gojek PLUS) |
| `gofood_dish_deals` | No | Find Menu Murah and discounted dishes near a location |
| `gofood_get_reviews` | No | Read sanitized highlighted customer reviews and ordered dish names |
| `gofood_get_menu` | No | Inspect menus, review highlights, variant options, and `minEffectivePriceIdr` |
| `gofood_search` | No | Search restaurants and dishes by keyword |
| `gofood_nearby_restaurants` | No | Browse nearby outlets with distance, fee, rating, and promo filters |
| `gofood_resolve_location` | No | Geocode Indonesian addresses or landmarks into GoFood coordinates |
| `gofood_list_cuisines` | No | List official `TAXO_V2_*` cuisine filter codes |
| `gofood_status` | No | Check session authentication and list saved location aliases |

### Setup Tools

| Tool | Login | Purpose |
| --- | --- | --- |
| `gofood_login` | Runs login | Open browser sign-in (`gofood.co.id/login`) and persist local session cookies |
| `gofood_save_location` | No | Save a named location alias (`home`, `office`) from a place query or raw `lat`/`lng` |

## CLI Commands

| Command | Login | Description |
| --- | --- | --- |
| `gofood-mcp` | No | Start the `stdio` MCP server (default when invoked with no subcommand) |
| `gofood-mcp setup [--import-cookie] [--cookie-file <path>] [--timeout 300] [--reconfigure]` | Runs login | Run the guided terminal onboarding wizard |
| `gofood-mcp login [--import-cookie] [--cookie-file <path>] [--timeout 300]` | Runs login | Sign in interactively or import cookies from an existing browser session |
| `gofood-mcp status` | No | Print provider health and saved location aliases |
| `gofood-mcp serve [options]` | No | Start MCP server (`--transport stdio\|http`, `--host`, `--port`, `--bearer-token`, `--generate-token`, `--allowed-host`, `--allow-insecure-no-auth`) |
| `gofood-mcp location list` | No | List saved location aliases |
| `gofood-mcp location set <alias> "<query>" [options]` | No | Geocode a place name and save it as a location alias |
| `gofood-mcp location set <alias> <lat> <lng> [options]` | No | Save exact coordinates (`--label`, `--service-area-id`, `--service-area-name`, `--locality`, `--timezone`, `--default`) |
| `gofood-mcp location remove <alias>` | No | Remove a saved location alias |
| `gofood-mcp --version` | No | Print package version |

## Environment Variables

| Variable | Default | Description |
| --- | --- | --- |
| `GOFOOD_DATA_DIR` | `~/.config/gofood-mcp` (macOS/Linux) or `%USERPROFILE%\.config\gofood-mcp` (Windows) | Directory for local browser profile and `locations.json` |
| `GOFOOD_CDP_URL` | None | Attach to a running Chrome DevTools port instead of launching a managed browser |
| `GOFOOD_BROWSER_PATH` | Auto-detected | Explicit path or binary name for a Chromium-based browser |
| `GOFOOD_LOCALE` | `id` | GoFood locale header (`id` or `en`) |
| `GOFOOD_TIMEZONE` | `Asia/Jakarta` | Fallback IANA timezone |
| `GOFOOD_HEADLESS` | `true` | Run managed browser headless (`false` to show window) |
| `GOFOOD_MIN_REQUEST_INTERVAL_MS` | `350` | Minimum delay between upstream API requests |
| `GOFOOD_CACHE_TTL_SECONDS` | `120` | In-memory cache TTL (bypassed on checkout estimates) |
| `GOFOOD_MCP_TOKEN` | None | Bearer token for Streamable HTTP mode |

## Privacy and Safety

- **Local-only credentials:** Browser sessions, cookies, and saved locations stay on your machine inside `GOFOOD_DATA_DIR` (`0700` profile directory, `0600` `locations.json`) and are never transmitted to any external third-party service.
- **Read-only integration:** Order creation, cart mutation, and payment endpoints are not implemented.
- **PII and wallet redaction:** GoPay balances, payment tokens, masked card numbers, customer/driver IDs, reviewer names, and street notes/coordinates are stripped before returning results. If you want your personal agent to see fields like your GoPay balance or saved delivery address details to tailor recommendations further, clone the repo and adjust `src/sanitize.ts` and `src/parsers.ts` locally.
- **No anti-bot bypass:** WAF challenges and expired sessions fail cleanly with instructions to sign in via `gofood_login` or `gofood-mcp login`.

## Development

```bash
npm install
npm run check   # typecheck, lint, build, test
```
