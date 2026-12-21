import { runtimeRequire } from "./runtime-dependencies.ts";
import type { OpenAIPoolProviderId } from "./shared-selection.ts";

const { createParser }: typeof import("eventsource-parser") = runtimeRequire("eventsource-parser");

export const OPENAI_QUOTA_CODE = "subscription_sharing_usage_limit_exceeded";
export const OPENAI_WORKPLACE_QUOTA_CODE = "subscription_sharing_workplace_individual_usage_limit_exceeded";
const OPENAI_QUOTA_CODES = [OPENAI_QUOTA_CODE, OPENAI_WORKPLACE_QUOTA_CODE] as const;
export const OPENAI_QUOTA_MESSAGE =
  "The ChatGPT user has reached their Subscription Sharing usage limit. Ask the user to try again after their usage limit resets or use an API key instead.";
export const CODEX_QUOTA_CODES = ["usage_limit_reached", "usage_not_included"] as const;
export const CODEX_ACCOUNT_UNUSABLE_CODES = ["deactivated_workspace"] as const;
export const CODEX_QUOTA_FALLBACK_MESSAGE = "usage_limit_reached: ChatGPT usage quota exceeded.";
const USAGE_SUFFIXES = [
  "\nCheck your ChatGPT usage: https://chatgpt.com/settings/usage",
  "\nYou've reached your ChatGPT workspace's usage limit. Ask your workspace admin to increase it at admin.openai.com → Workspace → Usage limits.",
] as const;
const CODEX_FRIENDLY_QUOTA_RE =
  /^You have hit your ChatGPT usage limit(?:\s+\([^)]+\))?\.(?:\s+Try again in ~\d+ min\.)?$/u;

function record(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function stripUsageSuffix(text: string): string {
  for (const suffix of USAGE_SUFFIXES) {
    if (text.endsWith(suffix)) return text.slice(0, -suffix.length);
  }
  return text;
}

function isOpenAIQuotaCode(value: unknown): boolean {
  return typeof value === "string" && (OPENAI_QUOTA_CODES as readonly string[]).includes(value);
}

/** Only call for a failed, attributed native OpenAI OAuth request, never for conversation text. */
export function isOpenAIQuotaError(message: string | undefined): boolean {
  if (!message) return false;
  let text = message.startsWith("Error: ") ? message.slice(7) : message;
  text = stripUsageSuffix(text);
  if (text === OPENAI_QUOTA_MESSAGE) return true;
  // response.failed and parsed stream errors preserve a code prefix. An unknown/missing
  // code may accompany exactly the user-requested sentence, never arbitrary diagnostic prose.
  for (const prefix of ["", "Error Code "]) {
    for (const code of OPENAI_QUOTA_CODES) {
      if (text === `${prefix}${code}` || text.startsWith(`${prefix}${code}: `)) return true;
    }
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
  for (const code of [...CODEX_QUOTA_CODES, ...CODEX_ACCOUNT_UNUSABLE_CODES]) {
    if (text === code || text.startsWith(`${code}: `)) return true;
  }
  if (text.startsWith("{")) {
    try {
      if (isCodexAccountUnusableEnvelope(JSON.parse(text))) return true;
    } catch {
      // Fall through to HTTP envelope check.
    }
  }
  const http = /^(?:OpenAI API error \((\d{3})\): |(\d{3}) )(.+)$/u.exec(text);
  if (!http) return false;
  const status = Number(http[1] ?? http[2]);
  let body = http[3] ?? "";
  if (body.startsWith(`${status} `)) body = body.slice(`${status} `.length);
  if (status === 429 && (body === "The usage limit has been reached" || CODEX_FRIENDLY_QUOTA_RE.test(body))) {
    return true;
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(body);
  } catch {
    return false;
  }
  if (isCodexAccountUnusableEnvelope(parsed) && status >= 400 && status < 500 && status !== 401) return true;
  if (status === 402 || status === 403) return isCodexQuotaEnvelope(parsed, status);
  if (status !== 429) return false;
  return isCodexQuotaEnvelope(parsed, status);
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
      if (!isOpenAIQuotaCode(item.code)) return false;
      exactCode = true;
    }
  }
  if (exactCode) return true;
  return error.message === OPENAI_QUOTA_MESSAGE || error.detail === OPENAI_QUOTA_MESSAGE;
}

function isCodexQuotaCode(value: unknown): boolean {
  return typeof value === "string" && (CODEX_QUOTA_CODES as readonly string[]).includes(value.toLowerCase());
}

function isCodexAccountUnusableCode(value: unknown): boolean {
  return typeof value === "string" && (CODEX_ACCOUNT_UNUSABLE_CODES as readonly string[]).includes(value.toLowerCase());
}

function isCodexAccountUnusableEnvelope(value: unknown): boolean {
  if (!record(value)) return false;
  const candidates: Record<string, unknown>[] = [value];
  if (record(value.error)) candidates.push(value.error);
  if (record(value.detail)) candidates.push(value.detail);
  if (record(value.error) && record(value.error.detail)) candidates.push(value.error.detail);
  return candidates.some((item) => isCodexAccountUnusableCode(item.code) || isCodexAccountUnusableCode(item.type));
}

function hasCodexUsageLimitMetadata(item: Record<string, unknown>): boolean {
  return (
    typeof item.plan_type === "string" ||
    typeof item.resets_at === "number" ||
    typeof item.resets_in_seconds === "number" ||
    (typeof item.message === "string" && /usage limit/iu.test(item.message))
  );
}

function isCodexQuotaEnvelope(value: unknown, httpStatus?: number): boolean {
  if (isCodexAccountUnusableEnvelope(value)) return true;
  if (httpStatus === undefined || httpStatus === 429) {
    if (isOpenAIQuotaEnvelope(value)) return true;
  }
  if (!record(value)) return false;
  const error = Object.hasOwn(value, "error") ? value.error : value;
  if (!record(error)) return false;
  let matched = false;
  let matchedUsageNotIncluded = false;
  for (const item of [value, error]) {
    const status = typeof item.status === "number" ? item.status : httpStatus;
    if (status !== undefined && status >= 400 && status !== 429 && status !== 402 && status !== 403) return false;
    const code = item.code;
    if (code !== undefined && code !== null && code !== "") {
      if (isCodexQuotaCode(code)) {
        matched = true;
        if (typeof code === "string" && code.toLowerCase() === "usage_not_included") matchedUsageNotIncluded = true;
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
        if (typeof type === "string" && type.toLowerCase() === "usage_not_included") matchedUsageNotIncluded = true;
      } else if (typeof type === "string" && type.toLowerCase() === "rate_limit_exceeded") {
        if (!hasCodexUsageLimitMetadata(error) && !hasCodexUsageLimitMetadata(value)) return false;
        matched = true;
      }
    }
  }
  if (httpStatus === 402 || httpStatus === 403) {
    return matchedUsageNotIncluded;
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
      const inspectStatus =
        response.status === 429 ||
        (provider === "openai-codex" &&
          (response.status === 400 || response.status === 402 || response.status === 403));
      if (!inspectStatus || !response.body) return response;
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
            limited = isPoolQuotaError(`${response.status} ${text}`, provider);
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
