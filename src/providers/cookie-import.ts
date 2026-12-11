import { InvalidRequestError } from "../errors.js";

export interface ParsedCookie {
  name: string;
  value: string;
}

const SET_COOKIE_ATTRIBUTE_NAMES = new Set([
  "path",
  "domain",
  "expires",
  "max-age",
  "samesite",
  "secure",
  "httponly",
  "priority",
  "partitioned",
]);

function normalizeCmdCurlLine(raw: string): string {
  // Join Windows cmd line continuations (`^` before CRLF/LF) and strip `^"` argument wrappers.
  return raw.replace(/\^\r?\n/g, " ");
}

function unescapeCmdToken(token: string): string {
  // Chrome "Copy as cURL (cmd)" wraps tokens in `^"..."^` and escapes cmd metacharacters with `^`.
  let stripped = token;
  if (stripped.startsWith('^"') && stripped.endsWith('^"') && stripped.length >= 4) {
    stripped = stripped.slice(2, -2);
  } else if (stripped.startsWith('"') && stripped.endsWith('"') && stripped.length >= 2) {
    stripped = stripped.slice(1, -1);
  }
  return stripped.replace(/\^([\s\S])/g, "$1");
}

function tokenizeCmdCurl(input: string): string[] {
  const joined = normalizeCmdCurlLine(input);
  const tokens: string[] = [];
  let i = 0;

  while (i < joined.length) {
    while (i < joined.length && /\s/.test(joined[i] ?? "")) {
      i += 1;
    }
    if (i >= joined.length) {
      break;
    }

    let current = "";
    let inCaretQuote = false;
    let inPlainQuote = false;

    while (i < joined.length) {
      const ch = joined[i] ?? "";
      const next = joined[i + 1] ?? "";

      if (inCaretQuote) {
        if (ch === "^" && next === '"') {
          const prev = joined[i - 1] ?? "";
          if (prev !== "^") {
            current += '^"';
            i += 2;
            inCaretQuote = false;
            continue;
          }
        }
        if (ch === "^" && i + 1 < joined.length) {
          current += ch + next;
          i += 2;
          continue;
        }
        current += ch;
        i += 1;
        continue;
      }

      if (inPlainQuote) {
        if (ch === '"') {
          current += ch;
          i += 1;
          inPlainQuote = false;
          continue;
        }
        current += ch;
        i += 1;
        continue;
      }

      if (/\s/.test(ch)) {
        break;
      }

      if (ch === "^" && next === '"') {
        current += '^"';
        i += 2;
        inCaretQuote = true;
        continue;
      }

      if (ch === '"') {
        current += ch;
        i += 1;
        inPlainQuote = true;
        continue;
      }

      if (ch === "^" && i + 1 < joined.length) {
        current += ch + next;
        i += 2;
        continue;
      }

      current += ch;
      i += 1;
    }

    tokens.push(unescapeCmdToken(current));
  }

  return tokens;
}

function unescapePosixAnsiSingle(text: string): string {
  return text.replace(/\\([\\'"nrt])/g, (_match, code: string) => {
    switch (code) {
      case "n":
        return "\n";
      case "r":
        return "\r";
      case "t":
        return "\t";
      default:
        return code;
    }
  });
}

function tokenizePosixCurl(input: string): string[] {
  const joined = input.replace(/\\\r?\n/g, " ");
  const tokens: string[] = [];
  let i = 0;

  while (i < joined.length) {
    while (i < joined.length && /\s/.test(joined[i] ?? "")) {
      i += 1;
    }
    if (i >= joined.length) {
      break;
    }

    let current = "";
    let mode: "unquoted" | "single" | "ansi_single" | "double" = "unquoted";

    while (i < joined.length) {
      const ch = joined[i] ?? "";
      const next = joined[i + 1] ?? "";

      if (mode === "single") {
        if (ch === "'") {
          mode = "unquoted";
        } else {
          current += ch;
        }
        i += 1;
        continue;
      }

      if (mode === "ansi_single") {
        if (ch === "\\" && i + 1 < joined.length) {
          current += unescapePosixAnsiSingle(ch + next);
          i += 2;
          continue;
        }
        if (ch === "'") {
          mode = "unquoted";
          i += 1;
          continue;
        }
        current += ch;
        i += 1;
        continue;
      }

      if (mode === "double") {
        if (ch === "\\" && (next === '"' || next === "\\" || next === "$" || next === "`")) {
          current += next;
          i += 2;
          continue;
        }
        if (ch === '"') {
          mode = "unquoted";
          i += 1;
          continue;
        }
        current += ch;
        i += 1;
        continue;
      }

      if (/\s/.test(ch)) {
        break;
      }

      if (ch === "$" && next === "'") {
        mode = "ansi_single";
        i += 2;
        continue;
      }
      if (ch === "'") {
        mode = "single";
        i += 1;
        continue;
      }
      if (ch === '"') {
        mode = "double";
        i += 1;
        continue;
      }
      if (ch === "\\" && i + 1 < joined.length) {
        current += next;
        i += 2;
        continue;
      }
      current += ch;
      i += 1;
    }

    tokens.push(current);
  }

  return tokens;
}

function isCmdCurlFormat(trimmed: string): boolean {
  return /\^\r?\n/.test(trimmed) || /\^"/.test(trimmed);
}

function extractCookieHeaderFromCurl(trimmed: string): string | null {
  const tokens = isCmdCurlFormat(trimmed)
    ? tokenizeCmdCurl(trimmed)
    : tokenizePosixCurl(trimmed);

  const cookieSegments: string[] = [];

  for (let i = 0; i < tokens.length; i += 1) {
    const token = tokens[i] ?? "";
    if (token === "-b" || token === "--cookie") {
      const value = tokens[i + 1];
      if (value) {
        cookieSegments.push(value);
        i += 1;
      }
      continue;
    }

    if (token.startsWith("--cookie=")) {
      const value = token.slice("--cookie=".length);
      if (value) {
        cookieSegments.push(value);
      }
      continue;
    }

    if (token === "-b=" && tokens[i + 1]) {
      cookieSegments.push(tokens[i + 1] ?? "");
      i += 1;
      continue;
    }

    if (token === "-H" || token === "--header") {
      const header = tokens[i + 1] ?? "";
      const match = /^cookie\s*:\s*(.+)$/i.exec(header);
      if (match?.[1]) {
        cookieSegments.push(match[1]);
      }
      i += 1;
      continue;
    }

    if (token.startsWith("--header=")) {
      const header = token.slice("--header=".length);
      const match = /^cookie\s*:\s*(.+)$/i.exec(header);
      if (match?.[1]) {
        cookieSegments.push(match[1]);
      }
    }
  }

  if (cookieSegments.length === 0) {
    return null;
  }

  return cookieSegments.join("; ");
}

function stripOuterQuotes(value: string): string {
  if (
    value.length >= 2 &&
    ((value.startsWith("'") && value.endsWith("'")) ||
      (value.startsWith('"') && value.endsWith('"')))
  ) {
    return value.slice(1, -1);
  }
  return value;
}

function extractCookieString(rawInput: string): string {
  const trimmed = rawInput.trim();
  if (!trimmed) {
    throw new InvalidRequestError(
      "Cookie input is empty. Paste a Cookie header value or 'Copy as cURL' from Chrome DevTools.",
    );
  }

  if (/^curl(?:\.exe)?(?:\s|$)/i.test(trimmed)) {
    const extracted = extractCookieHeaderFromCurl(trimmed);
    if (!extracted) {
      throw new InvalidRequestError(
        "No Cookie header or -b/--cookie flag was found in the pasted cURL command. Make sure you copied an authenticated request from gofood.co.id.",
      );
    }
    return extracted;
  }

  const headerLineMatch = /^(?:set-)?cookie\s*:\s*(.+)$/is.exec(trimmed);
  if (headerLineMatch?.[1]) {
    return stripOuterQuotes(headerLineMatch[1].trim());
  }

  return stripOuterQuotes(trimmed);
}

/**
 * Parse a GoFood session Cookie header, raw cookie pairs, or Chrome "Copy as cURL"
 * snippet into deduplicated name/value cookie entries without retaining header noise.
 */
export function parseCookieInput(rawInput: string): ParsedCookie[] {
  const cookieString = extractCookieString(rawInput);
  const cookiesByName = new Map<string, ParsedCookie>();

  for (const rawPair of cookieString.split(";")) {
    const pair = rawPair.trim();
    if (!pair) {
      continue;
    }

    const equalsIndex = pair.indexOf("=");
    if (equalsIndex <= 0) {
      continue;
    }

    const name = pair.slice(0, equalsIndex).trim();
    const value = pair.slice(equalsIndex + 1).trim();
    if (!name || /[\s()<>@,;:\\"/?[\]={}]/.test(name)) {
      continue;
    }

    if (SET_COOKIE_ATTRIBUTE_NAMES.has(name.toLowerCase())) {
      continue;
    }

    if (!value) {
      continue;
    }

    cookiesByName.set(name, { name, value });
  }

  if (cookiesByName.size === 0) {
    throw new InvalidRequestError(
      "No valid cookies were found in the pasted input. Expected 'name=value; ...', a 'Cookie:' header, or a Chrome 'Copy as cURL' command.",
    );
  }

  return [...cookiesByName.values()];
}
