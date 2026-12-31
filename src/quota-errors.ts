import { runtimeRequire } from "./runtime-dependencies.ts";
import type { OpenAIPoolProviderId } from "./shared-selection.ts";

const { createParser }: typeof import("eventsource-parser") = runtimeRequire("eventsource-parser");

export const OPENAI_QUOTA_CODE = "subscription_sharing_usage_limit_exceeded";
export const OPENAI_WORKPLACE_QUOTA_CODE = "subscription_sharing_workplace_individual_usage_limit_exceeded";
const OPENAI_QUOTA_CODES = [OPENAI_QUOTA_CODE, OPENAI_WORKPLACE_QUOTA_CODE] as const;
export const OPENAI_QUOTA_MESSAGE =
  "The ChatGPT user has reached their Subscription Sharing usage limit. Ask the user to try again after their usage limit resets or use an API key instead.";
const CODEX_LIMIT = "usage_limit_reached";
const CODEX_PLAN_RESTRICTION = "usage_not_included";
const CODEX_WORKSPACE_RESTRICTION = "deactivated_workspace";
export const CODEX_QUOTA_FALLBACK_MESSAGE = `${CODEX_LIMIT}: ChatGPT usage quota exceeded.`;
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
  const http = httpFailure(text);
  if (http?.status !== 429) return false;
  const { body } = http;
  if (body === OPENAI_QUOTA_MESSAGE) return true;
  let parsed: unknown;
  try {
    parsed = JSON.parse(body);
  } catch {
    return false;
  }
  return isOpenAIQuotaEnvelope(parsed);
}

function httpFailure(text: string) {
  // Native OpenAI responses can repeat the HTTP status before the JSON body.
  const match = /^(?:OpenAI API error \((\d{3})\): |(\d{3}) )(.+)$/su.exec(text);
  if (!match) return;
  const status = Number(match[1] ?? match[2]);
  const body = match[3] ?? "";
  return { status, body: body.startsWith(`${status} `) ? body.slice(4) : body };
}

function isAccessDenied(value: unknown): boolean {
  if (!record(value) || !record(value.detail) || value.detail.error_code !== "access_denied") return false;
  // Do not reinterpret a different provider error just because it mentions this detail.
  return (
    value.error === undefined &&
    [value, value.detail].every(
      (item) =>
        (item.status === undefined || item.status === 403) &&
        (item.code === undefined || item.code === "access_denied") &&
        (item.error_code === undefined || item.error_code === "access_denied"),
    )
  );
}

export type RecoveryTrigger = "quota" | "restricted";
type RecoveryCause = RecoveryTrigger | false;

/** Only call for a failed, attributed native OpenAI Codex OAuth request, never for conversation text. */
export function codexRecoveryCause(message: string | undefined): RecoveryCause {
  if (!message) return false;
  if (isOpenAIQuotaError(message)) return "quota";
  let text = message.startsWith("Error: ") ? message.slice(7) : message;
  if (text.startsWith("Codex error: ")) text = text.slice("Codex error: ".length);
  if (text === "The usage limit has been reached" || CODEX_FRIENDLY_QUOTA_RE.test(text)) return "quota";
  for (const code of [CODEX_LIMIT, CODEX_PLAN_RESTRICTION, CODEX_WORKSPACE_RESTRICTION]) {
    if (text === code || text.startsWith(`${code}: `)) return code === CODEX_LIMIT ? "quota" : "restricted";
  }
  if (text.startsWith("{")) {
    try {
      if (isCodexAccountUnusableEnvelope(JSON.parse(text))) return "restricted";
    } catch {
      // Fall through to HTTP envelope check.
    }
  }
  const http = httpFailure(text);
  if (!http) return false;
  const { status, body } = http;
  if (status === 429 && (body === "The usage limit has been reached" || CODEX_FRIENDLY_QUOTA_RE.test(body))) {
    return "quota";
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(body);
  } catch {
    return false;
  }
  if (status === 403 && isAccessDenied(parsed)) return "restricted";
  if (isCodexAccountUnusableEnvelope(parsed) && status >= 400 && status < 500 && status !== 401) return "restricted";
  if (status !== 429 && status !== 402 && status !== 403) return false;
  return codexEnvelopeCause(parsed, status);
}

function poolRecoveryCause(message: string | undefined, provider: OpenAIPoolProviderId): RecoveryCause {
  if (provider === "openai-codex") return codexRecoveryCause(message);
  if (isOpenAIQuotaError(message)) return "quota";
  if (!message) return false;
  const http = httpFailure(message.startsWith("Error: ") ? message.slice(7) : message);
  if (http?.status !== 403) return false;
  try {
    return isAccessDenied(JSON.parse(http.body)) && "restricted";
  } catch {
    return false;
  }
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

function isCodexAccountUnusableCode(value: unknown): boolean {
  return typeof value === "string" && value.toLowerCase() === CODEX_WORKSPACE_RESTRICTION;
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

function codexEnvelopeCause(value: unknown, httpStatus?: number): RecoveryCause {
  if (isCodexAccountUnusableEnvelope(value)) return "restricted";
  if (httpStatus === undefined || httpStatus === 429) {
    if (isOpenAIQuotaEnvelope(value)) return "quota";
  }
  if (!record(value)) return false;
  const error = Object.hasOwn(value, "error") ? value.error : value;
  if (!record(error)) return false;
  let matched: RecoveryCause = false;
  for (const item of [value, error]) {
    const status = typeof item.status === "number" ? item.status : httpStatus;
    if (status !== undefined && status >= 400 && status !== 429 && status !== 402 && status !== 403) return false;
    for (const field of ["code", "type"]) {
      const raw = item[field];
      if (raw === undefined || raw === null || raw === "") continue;
      const code = typeof raw === "string" ? raw.toLowerCase() : undefined;
      if (code === CODEX_PLAN_RESTRICTION) {
        matched = "restricted";
      } else if (code === CODEX_LIMIT || code === "rate_limit_exceeded") {
        if (code === "rate_limit_exceeded" && !hasCodexUsageLimitMetadata(error) && !hasCodexUsageLimitMetadata(value))
          return false;
        matched ||= "quota";
      } else if (field === "code") {
        // A conflicting code rules out recovery. The type can also describe the stream event.
        return false;
      }
    }
  }
  if (matched === "restricted") return matched;
  if (httpStatus === 402 || httpStatus === 403) return false;
  if (matched) return matched;
  const friendly =
    (typeof error.message === "string" && CODEX_FRIENDLY_QUOTA_RE.test(error.message)) ||
    (typeof error.detail === "string" && CODEX_FRIENDLY_QUOTA_RE.test(error.detail));
  return friendly && "quota";
}

function envelopeCause(value: unknown, provider: OpenAIPoolProviderId): RecoveryCause {
  if (provider === "openai-codex") return codexEnvelopeCause(value);
  return isOpenAIQuotaEnvelope(value) && "quota";
}

/** Preserve transport evidence before the OpenAI/Codex SDK discards SSE/WebSocket error codes.
 * Bytes and normal retry behavior pass through unchanged. Only a verified limit
 * or account restriction gets the SDK's no-retry header. Never tee whole streams.
 */
export function captureQuotaEvidence(
  fetchRequest: typeof globalThis.fetch = globalThis.fetch,
  provider: OpenAIPoolProviderId = "openai",
) {
  let cause: RecoveryCause | undefined;
  const observeStreamEvent = (value: unknown, eventName?: string) => {
    if (!record(value)) return;
    if (eventName === "error" || value.type === "error") {
      cause = envelopeCause(value, provider);
    } else if (value.type === "response.failed" && record(value.response)) {
      cause = envelopeCause(value.response, provider);
    }
  };
  const fetch: typeof globalThis.fetch = async (input, init) => {
    cause = undefined;
    const response = await fetchRequest(input, init);
    if (!response.ok) {
      cause = false;
      const inspectStatus =
        response.status === 429 ||
        response.status === 403 ||
        (provider === "openai-codex" && (response.status === 400 || response.status === 402));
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
            cause = poolRecoveryCause(`${response.status} ${text}`, provider);
            break;
          }
          text += decoder.decode(part.value, { stream: true });
        }
      } finally {
        void reader.cancel().catch(() => {});
      }
      if (!cause) return response;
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
          cause = false;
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
              cause = false;
            }
          }
          controller.enqueue(chunk);
        },
      }),
    );
    return new Response(body, { status: response.status, statusText: response.statusText, headers: response.headers });
  };
  // Explicit negative evidence takes precedence over an SDK error that lost its code.
  return {
    fetch,
    observeStreamEvent,
    recoveryCause: (message?: string) => cause ?? poolRecoveryCause(message, provider),
  };
}
