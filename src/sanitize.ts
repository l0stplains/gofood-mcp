/** Sanitization, PII/wallet redaction, and WAF detection helpers. */

const HTML_TAG_RE = /<[^>]*>/g;
const WHITESPACE_RE = /\s+/g;

const NAMED_ENTITIES: Record<string, string> = {
  amp: "&",
  lt: "<",
  gt: ">",
  quot: '"',
  apos: "'",
  "#39": "'",
  nbsp: " ",
};

const PAYMENT_METHOD_LABELS: Record<number, string> = {
  1: "Cash",
  4: "GoPay",
  15: "Card",
  16: "QRIS",
};

const WAF_MARKERS = ["wafcaptcha", "captcha.qcloud.com", "captchascript"] as const;

function decodeHtmlEntities(input: string): string {
  return input.replace(/&(#x?[0-9a-fA-F]+|[a-zA-Z]+);/g, (full, entity: string) => {
    const lower = entity.toLowerCase();
    if (lower in NAMED_ENTITIES) {
      return NAMED_ENTITIES[lower] ?? full;
    }
    if (lower.startsWith("#x")) {
      const code = Number.parseInt(lower.slice(2), 16);
      return Number.isFinite(code) ? String.fromCodePoint(code) : full;
    }
    if (lower.startsWith("#")) {
      const code = Number.parseInt(lower.slice(1), 10);
      return Number.isFinite(code) ? String.fromCodePoint(code) : full;
    }
    return full;
  });
}

export function stripHtml(text: string | null | undefined): string {
  if (!text) return "";
  const decoded = decodeHtmlEntities(text);
  return decoded.replace(HTML_TAG_RE, " ").replace(WHITESPACE_RE, " ").trim();
}

/**
 * Return deduplicated human-readable payment method labels.
 *
 * GoFood's pricing estimate endpoint embeds live GoPay balances (`amount`),
 * payment `token`s, `userId`, and `maskedCardNumber` inside `paymentMethods[]`.
 * None of those sensitive fields are ever read or forwarded.
 */
export function redactPaymentMethods(rawMethods: unknown): string[] {
  if (!Array.isArray(rawMethods)) return [];

  const labels: string[] = [];
  const seen = new Set<string>();

  for (const entry of rawMethods) {
    if (!entry || typeof entry !== "object") continue;
    const item = entry as Record<string, unknown>;
    const title = typeof item.title === "string" ? item.title.trim() : "";
    const methodCode = item.method;

    let label = "";
    if (title) {
      label = title;
    } else if (typeof methodCode === "number") {
      label = PAYMENT_METHOD_LABELS[methodCode] ?? `Method-${methodCode}`;
    } else if (typeof methodCode === "string" && methodCode.trim()) {
      label = methodCode.trim();
    }

    if (label && !seen.has(label)) {
      seen.add(label);
      labels.push(label);
    }
  }

  return labels;
}

/**
 * Extract only broad geographic area names from an order location.
 * Coordinates, street lines, landmarks, gate IDs, and delivery notes are excluded.
 */
export function sanitizeOrderLocation(loc: unknown): string | undefined {
  if (!loc || typeof loc !== "object") return undefined;
  const addrInfo = (loc as Record<string, unknown>).addressInfo;
  if (!addrInfo || typeof addrInfo !== "object") return undefined;

  const info = addrInfo as Record<string, unknown>;
  const parts: string[] = [];
  for (const key of ["sublocality", "locality", "district", "city"] as const) {
    const val = info[key];
    if (typeof val === "string") {
      const clean = val.trim();
      if (clean && !parts.includes(clean)) {
        parts.push(clean);
      }
    }
  }

  return parts.length > 0 ? parts.join(", ") : undefined;
}

/** Detect Tencent Cloud WAF CAPTCHA HTML returned in place of JSON (often with HTTP 200). */
export function looksLikeWafChallenge(text: string | null | undefined): boolean {
  if (!text) return false;
  const lowered = text.toLowerCase();
  return WAF_MARKERS.some((marker) => lowered.includes(marker));
}
