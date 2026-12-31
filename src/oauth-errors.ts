import type { AccountProviderId } from "./oauth.ts";

// Only authoritative refresh failures qualify. An access-token error, HTTP status,
// or a reference to one of these codes in diagnostic text is not enough.
const rejectedCodes = new Set([
  "invalid_grant",
  "invalid_refresh_token",
  "refresh_token_expired",
  "refresh_token_revoked",
  "refresh_token_invalidated",
  "refresh_token_reused",
]);

function rejection(value: unknown, tokenResponse = false, nested = false): boolean | undefined {
  if (!value || typeof value !== "object") return undefined;
  const { name, status, statusCode, code, oauthError, error, type } = value as Record<string, unknown>;
  if (name === "AbortError" || name === "TimeoutError") return false;
  if (status !== undefined && statusCode !== undefined && status !== statusCode) return false;
  const httpStatus = status ?? statusCode;
  if (httpStatus !== undefined && httpStatus !== 400 && httpStatus !== 401 && httpStatus !== 403) return false;
  const reason = oauthError ?? code ?? error ?? type;
  if (reason === undefined) return undefined;
  if ([oauthError, code, error].some((field) => field !== undefined && field !== reason)) return false;
  // invalid_grant by itself is also used as a diagnostic by SDKs. Require
  // an OAuth field or a response from the token endpoint, not just Error.message.
  const authoritative = tokenResponse || oauthError !== undefined || (httpStatus !== undefined && error !== undefined);
  if (typeof reason === "string") return rejectedCodes.has(reason) && (reason !== "invalid_grant" || authoritative);
  return !nested && reason === error && rejection(error, authoritative, true) === true;
}

/** Called only for exceptions thrown by the provider's OAuth refresh operation. */
export function isRejectedGrant(provider: AccountProviderId, error: unknown): boolean {
  const structured = rejection(error);
  if (structured !== undefined) return structured;
  let message = error instanceof Error ? error.message : typeof error === "string" ? error : "";
  // pi-ai exposes the token endpoint response in the error message for these adapters.
  let tokenResponse = false;
  if (provider === "openai" || provider === "openai-codex") {
    const prefix =
      provider === "openai"
        ? /^OpenAI OAuth token request failed \(40[013]\): /u
        : /^OpenAI Codex token refresh failed \(40[013]\): /u;
    tokenResponse = prefix.test(message);
    message = message.replace(prefix, "");
  } else if (provider === "anthropic") {
    const body =
      /^Anthropic token refresh request failed\. url=\S+; details=Error: HTTP request failed\. status=40[013]; url=\S+; body=(.*?)(?:; stack=|$)/su.exec(
        message,
      );
    if (body) {
      tokenResponse = true;
      message = body[1];
    }
  } else if (provider === "xai") {
    const match = /^xAI OAuth token refresh failed \(HTTP 40[013]\): (\w+)(?:: |$)/u.exec(message);
    if (match) return rejectedCodes.has(match[1]);
  } else if (provider === "kimi-coding") {
    // Only invalid_grant produces this on 400. Kimi and Meta both infer expiry from any 401/403.
    if (/^Kimi Code token refresh unauthorized \(status 400\)(?:: |$)/u.test(message)) return true;
    const prefix = /^Kimi Code token refresh failed with status 400: /u;
    tokenResponse = prefix.test(message);
    message = message.replace(prefix, "");
  }
  if (!tokenResponse) return false;
  message = message.trim();
  if (!message.startsWith("{")) return rejectedCodes.has(message);
  try {
    return rejection(JSON.parse(message), tokenResponse) === true;
  } catch {
    return false;
  }
}
