import { describe, expect, it } from "vitest";

import { InvalidRequestError } from "../src/errors.js";
import { parseCookieInput } from "../src/providers/cookie-import.js";

describe("parseCookieInput", () => {
  it("parses raw cookie pairs, preserves '=' in values, and strips Set-Cookie attributes", () => {
    const cookies = parseCookieInput(
      "  __Host-session=abc=123==; pref=id; Path=/; Secure; HttpOnly; SameSite=Lax; _ga=GA1.2.3  ",
    );
    expect(cookies).toEqual([
      { name: "__Host-session", value: "abc=123==" },
      { name: "pref", value: "id" },
      { name: "_ga", value: "GA1.2.3" },
    ]);
  });

  it("parses Cookie header lines case-insensitively and deduplicates repeated names", () => {
    const cookies = parseCookieInput("Cookie: foo=old; bar=two; foo=new");
    expect(cookies).toEqual([
      { name: "foo", value: "new" },
      { name: "bar", value: "two" },
    ]);
  });

  it("parses Chrome Copy as cURL (bash) multiline snippets with -H 'cookie:' and -b", () => {
    const curlBash = [
      "curl 'https://gofood.co.id/api/orders' \\",
      "  -H 'accept: application/json' \\",
      "  -H 'cookie: sid=secret-1; csrf=tok'\\''s' \\",
      "  -b $'extra=val\\\\2; __Secure-id=xyz==' \\",
      "  --compressed",
    ].join("\n");

    expect(parseCookieInput(curlBash)).toEqual([
      { name: "sid", value: "secret-1" },
      { name: "csrf", value: "tok's" },
      { name: "extra", value: "val\\2" },
      { name: "__Secure-id", value: "xyz==" },
    ]);
  });

  it("parses Chrome Copy as cURL (cmd) multiline snippets with caret escapes", () => {
    const curlCmd = [
      'curl ^"https://gofood.co.id/api/orders^" ^',
      '  -H ^"accept: application/json^" ^',
      '  -H ^"cookie: token=abc^^123; pct=100^%; sid=win_val^" ^',
      "  --compressed",
    ].join("\r\n");

    expect(parseCookieInput(curlCmd)).toEqual([
      { name: "token", value: "abc^123" },
      { name: "pct", value: "100%" },
      { name: "sid", value: "win_val" },
    ]);
  });

  it("rejects empty or cookie-less input without echoing secret values in error text", () => {
    expect(() => parseCookieInput("   ")).toThrow(InvalidRequestError);
    expect(() =>
      parseCookieInput("curl 'https://gofood.co.id/api/orders' -H 'accept: application/json'"),
    ).toThrow(InvalidRequestError);

    let message = "";
    try {
      parseCookieInput("curl 'https://gofood.co.id/' -H 'authorization: Bearer SUPER_SECRET_999'");
    } catch (err) {
      message = err instanceof Error ? err.message : String(err);
    }
    expect(message).not.toContain("SUPER_SECRET_999");
  });
});
