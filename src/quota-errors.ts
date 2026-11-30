import { createParser } from "eventsource-parser";
import type { OpenAIPoolProviderId } from "./shared-selection.js";

export const OPENAI_QUOTA_CODE = "subscription_sharing_usage_limit_exceeded";
export const OPENAI_QUOTA_MESSAGE =
  "The ChatGPT user has reached their Subscription Sharing usage limit. Ask the user to try again after their usage limit resets or use an API key instead.";
export const CODEX_QUOTA_CODES = ["usage_limit_reached", "usage_not_included"] as const;
export const CODEX_QUOTA_FALLBACK_MESSAGE = "usage_limit_reached: ChatGPT usage quota exceeded.";
const USAGE_SUFFIX = "\nCheck your ChatGPT usage: https://chatgpt.com/settings/usage";
const CODEX_FRIENDLY_QUOTA_RE =
  /^You have hit your ChatGPT usage limit(?:\s+\([^)]+\))?\.(?:\s+Try again in ~\d+ min\.)?$/u;

function record(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

/** Only call for a failed, attributed native OpenAI OAuth request, never for conversation text. */
export function isOpenAIQuotaError(message: string | undefined): boolean {
  if (!message) return false;
  let text = message.startsWith("Error: ") ? message.slice(7) : message;
  if (text.endsWith(USAGE_SUFFIX)) text = text.slice(0, -USAGE_SUFFIX.length);
  if (text === OPENAI_QUOTA_MESSAGE) return true;
  // response.failed and parsed stream errors preserve a code prefix. An unknown/missing
  // code may accompany exactly the user-requested sentence, never arbitrary diagnostic prose.
  for (const prefix of ["", "Error Code "]) {
    if (text.startsWith(`${prefix}${OPENAI_QUOTA_CODE}: `)) return true;
    if (text === `${prefix}unknown: ${OPENAI_QUOTA_MESSAGE}`) return true;
    if (text === `${prefix}undefined: ${OPENAI_QUOTA_MESSAGE}`) return true;
  }
  const http = /^(?:OpenAI API error \((\d{3})\): |(\d{3}) )(.+)$/u.exec(text);
  if (!http || (http[1] ?? http[2]) !== "429") return false;
  let body = http[3] ?? "";
  if (body.startsWith("429 ")) body = body.slice(4);
  if (body === OPENAI_QUOTA_MESSAGE) return true;
  let parsed: unknown;
  try {
    parsed = JSON.parse(body);
  } catch {
    return false;
  }
  return isOpenAIQuotaEnvelope(parsed);
}

/** Only call for a failed, attributed native OpenAI Codex OAuth request, never for conversation text. */
export function isCodexQuotaError(message: string | undefined): boolean {
  if (!message) return false;
  if (isOpenAIQuotaError(message)) return true;
  let text = message.startsWith("Error: ") ? message.slice(7) : message;
  if (text.startsWith("Codex error: ")) text = text.slice("Codex error: ".length);
  if (text === "The usage limit has been reached" || CODEX_FRIENDLY_QUOTA_RE.test(text)) return true;
  for (const code of CODEX_QUOTA_CODES) {
    if (text === code || text.startsWith(`${code}: `)) return true;
  }
  const http = /^(?:OpenAI API error \((\d{3})\): |(\d{3}) )(.+)$/u.exec(text);
  if (!http || (http[1] ?? http[2]) !== "429") return false;
  let body = http[3] ?? "";
  if (body.startsWith("429 ")) body = body.slice(4);
  if (body === "The usage limit has been reached" || CODEX_FRIENDLY_QUOTA_RE.test(body)) return true;
  let parsed: unknown;
  try {
    parsed = JSON.parse(body);
  } catch {
    return false;
  }
  return isCodexQuotaEnvelope(parsed);
}

export function isPoolQuotaError(message: string | undefined, provider: OpenAIPoolProviderId = "openai"): boolean {
  return provider === "openai-codex" ? isCodexQuotaError(message) : isOpenAIQuotaError(message);
}

function isOpenAIQuotaEnvelope(value: unknown): boolean {
  if (!record(value)) return false;
  const error = Object.hasOwn(value, "error") ? value.error : value;
  if (!record(error)) return false;
  let exactCode = false;
  for (const item of [value, error]) {
    if (typeof item.status === "number" && item.status >= 400 && item.status !== 429) return false;
    if (item.code !== undefined && item.code !== null && item.code !== "") {
      if (item.code !== OPENAI_QUOTA_CODE) return false;
      exactCode = true;
    }
  }
  if (exactCode) return true;
  return error.message === OPENAI_QUOTA_MESSAGE || error.detail === OPENAI_QUOTA_MESSAGE;
}

function isCodexQuotaCode(value: unknown): boolean {
  return typeof value === "string" && (CODEX_QUOTA_CODES as readonly string[]).includes(value.toLowerCase());
}

function hasCodexUsageLimitMetadata(item: Record<string, unknown>): boolean {
  return (
    typeof item.plan_type === "string" ||
    typeof item.resets_at === "number" ||
    typeof item.resets_in_seconds === "number" ||
    (typeof item.message === "string" && /usage limit/iu.test(item.message))
  );
}

function isCodexQuotaEnvelope(value: unknown): boolean {
  if (isOpenAIQuotaEnvelope(value)) return true;
  if (!record(value)) return false;
  const error = Object.hasOwn(value, "error") ? value.error : value;
  if (!record(error)) return false;
  let matched = false;
  for (const item of [value, error]) {
    if (typeof item.status === "number" && item.status >= 400 && item.status !== 429) return false;
    const code = item.code;
    if (code !== undefined && code !== null && code !== "") {
      if (isCodexQuotaCode(code)) {
        matched = true;
      } else if (typeof code === "string" && code.toLowerCase() === "rate_limit_exceeded") {
        if (!hasCodexUsageLimitMetadata(error) && !hasCodexUsageLimitMetadata(value)) return false;
        matched = true;
      } else {
        return false;
      }
    }
    const type = item.type;
    if (type !== undefined && type !== null && type !== "" && type !== "error") {
      if (isCodexQuotaCode(type)) {
        matched = true;
      } else if (typeof type === "string" && type.toLowerCase() === "rate_limit_exceeded") {
        if (!hasCodexUsageLimitMetadata(error) && !hasCodexUsageLimitMetadata(value)) return false;
        matched = true;
      }
    }
  }
  if (matched) return true;
  return (
    (typeof error.message === "string" && CODEX_FRIENDLY_QUOTA_RE.test(error.message)) ||
    (typeof error.detail === "string" && CODEX_FRIENDLY_QUOTA_RE.test(error.detail))
  );
}

function isQuotaEnvelope(value: unknown, provider: OpenAIPoolProviderId): boolean {
  return provider === "openai-codex" ? isCodexQuotaEnvelope(value) : isOpenAIQuotaEnvelope(value);
}

/** Preserve transport evidence before the OpenAI/Codex SDK discards SSE/WebSocket error codes.
 * Bytes and normal retry behavior pass through unchanged. Only a verified HTTP
 * quota response gets the SDK's supported no-retry header. Never tee whole streams.
 */
export function captureQuotaEvidence(
  fetchRequest: typeof globalThis.fetch = globalThis.fetch,
  provider: OpenAIPoolProviderId = "openai",
) {
  let limited: boolean | undefined;
  const observeStreamEvent = (value: unknown, eventName?: string) => {
    if (!record(value)) return;
    if (eventName === "error" || value.type === "error") {
      limited = isQuotaEnvelope(value, provider);
    } else if (value.type === "response.failed" && record(value.response)) {
      limited = isQuotaEnvelope(value.response, provider);
    }
  };
  const fetch: typeof globalThis.fetch = async (input, init) => {
    limited = undefined;
    const response = await fetchRequest(input, init);
    if (!response.ok) {
      limited = false;
      if (response.status !== 429 || !response.body) return response;
      const copy = response.clone();
      const reader = copy.body?.getReader();
      if (!reader) return response;
      const decoder = new TextDecoder();
      let text = "";
      try {
        while (text.length <= 16_384) {
          const part = await reader.read();
          if (part.done) {
            text += decoder.decode();
            limited = isPoolQuotaError(`429 ${text}`, provider);
            break;
          }
          text += decoder.decode(part.value, { stream: true });
        }
      } finally {
        void reader.cancel().catch(() => {});
      }
      if (!limited) return response;
      const headers = new Headers(response.headers);
      headers.set("x-should-retry", "false");
      return new Response(response.body, { status: response.status, statusText: response.statusText, headers });
    }
    if (!response.body || !response.headers.get("content-type")?.includes("text/event-stream")) return response;
    let disabled = false;
    const decoder = new TextDecoder();
    const parser = createParser({
      maxBufferSize: 1_048_576,
      onError(error) {
        if (error.type === "max-buffer-size-exceeded") {
          disabled = true;
          limited = false;
        }
      },
      onEvent(event) {
        let value: unknown;
        try {
          value = JSON.parse(event.data);
        } catch {
          return;
        }
        observeStreamEvent(value, event.event);
      },
    });
    const body = response.body.pipeThrough(
      new TransformStream<Uint8Array, Uint8Array>({
        transform(chunk, controller) {
          if (!disabled) {
            try {
              parser.feed(decoder.decode(chunk, { stream: true }));
            } catch {
              disabled = true;
              limited = false;
            }
          }
          controller.enqueue(chunk);
        },
      }),
    );
    return new Response(body, { status: response.status, statusText: response.statusText, headers: response.headers });
  };
  return { fetch, observeStreamEvent, limited: () => limited };
}
