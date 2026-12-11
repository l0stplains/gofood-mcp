/** Typed error hierarchy for GoFood client and MCP tool failures. */

export class GoFoodError extends Error {
  readonly code: string;
  readonly actionableHint: string | undefined;

  constructor(
    message: string,
    options?: {
      code?: string;
      actionableHint?: string;
      cause?: unknown;
    },
  ) {
    super(message, options?.cause !== undefined ? { cause: options.cause } : undefined);
    this.name = new.target.name;
    this.code = options?.code ?? "GOFOOD_ERROR";
    this.actionableHint = options?.actionableHint;
  }

  toUserMessage(): string {
    const base = `[${this.code}] ${this.message}`;
    return this.actionableHint ? `${base} Next step: ${this.actionableHint}` : base;
  }
}

export class AuthRequiredError extends GoFoodError {
  constructor(
    message = "GoFood session is not authenticated or has expired.",
    actionableHint = "Call `gofood_login` in chat (or run `gofood-mcp login`) to sign in with your Gojek phone number and OTP.",
  ) {
    super(message, { code: "AUTH_REQUIRED", actionableHint });
  }
}

export class WafChallengeError extends GoFoodError {
  constructor(
    message = "GoFood returned a WAF CAPTCHA challenge.",
    actionableHint = "Automatic CAPTCHA solving is not used. Call `gofood_login` in chat (or run `gofood-mcp login`) to verify interactively in the browser, or retry slowly later.",
  ) {
    super(message, { code: "WAF_CHALLENGE", actionableHint });
  }
}

export class RateLimitError extends GoFoodError {
  constructor(
    message = "GoFood rate limit reached (HTTP 429).",
    actionableHint = "Wait a few seconds before sending more requests.",
  ) {
    super(message, { code: "RATE_LIMITED", actionableHint });
  }
}

export class NotFoundError extends GoFoodError {
  constructor(message: string, actionableHint?: string) {
    super(message, { code: "NOT_FOUND", actionableHint });
  }
}

export class InvalidRequestError extends GoFoodError {
  constructor(message: string, actionableHint?: string) {
    super(message, { code: "INVALID_REQUEST", actionableHint });
  }
}

export class LocationRequiredError extends GoFoodError {
  constructor(
    message = "No delivery location was provided and no default saved location exists.",
    actionableHint = "Pass a `location` query/alias (or `latitude`/`longitude`), call `gofood_save_location` in chat, or run `gofood-mcp location set home <lat> <lng> --default`.",
  ) {
    super(message, { code: "LOCATION_REQUIRED", actionableHint });
  }
}

export class ProviderError extends GoFoodError {
  constructor(message: string, options?: { actionableHint?: string; cause?: unknown }) {
    super(message, {
      code: "PROVIDER_ERROR",
      actionableHint: options?.actionableHint,
      cause: options?.cause,
    });
  }
}
