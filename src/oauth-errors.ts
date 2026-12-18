import type { AccountProviderId } from "./oauth.js";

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

function rejection(value: unknown, nested = false): boolean | undefined {
  if (!value || typeof value !== "object") return undefined;
  const { name, status, statusCode, code, oauthError, error, type } = value as Record<string, unknown>;
  if (name === "AbortError" || name === "TimeoutError") return false;
  const httpStatus = status ?? statusCode;
  if (httpStatus !== undefined && httpStatus !== 400 && httpStatus !== 401 && httpStatus !== 403) return false;
  const reason = oauthError ?? code ?? error ?? type;
  if (reason === undefined) return undefined;
  if (typeof reason === "string") return rejectedCodes.has(reason);
  return !nested && reason === error && rejection(error, true) === true;
}

/** Called only for exceptions thrown by the provider's OAuth refresh operation. */
export function isRejectedGrant(provider: AccountProviderId, error: unknown): boolean {
  const structured = rejection(error);
  if (structured !== undefined) return structured;
  let message = error instanceof Error ? error.message : typeof error === "string" ? error : "";
  // pi-ai exposes the token endpoint response in the error message for these adapters.
  if (provider === "openai" || provider === "openai-codex") {
    message = message.replace(/^OpenAI (?:OAuth token request|Codex token refresh) failed \(40[013]\): /u, "");
  } else if (provider === "anthropic") {
    const body =
      /^Anthropic token refresh request failed\. url=\S+; details=Error: HTTP request failed\. status=40[013]; url=\S+; body=(.*?)(?:; stack=|$)/su.exec(
        message,
      );
    if (body) message = body[1];
  } else if (provider === "xai") {
    const match = /^xAI OAuth token refresh failed \(HTTP 40[013]\): (\w+)(?:: |$)/u.exec(message);
    if (match) return rejectedCodes.has(match[1]);
  } else if (provider === "kimi-coding") {
    // Only invalid_grant produces this on 400. Kimi and Meta both infer expiry from any 401/403.
    if (/^Kimi Code token refresh unauthorized \(status 400\)(?:: |$)/u.test(message)) return true;
    message = message.replace(/^Kimi Code token refresh failed with status 400: /u, "");
  }
  message = message.trim();
  if (!message.startsWith("{")) return rejectedCodes.has(message);
  try {
    return rejection(JSON.parse(message)) === true;
  } catch {
    return false;
  }
}
