import {
  type Api,
  isRetryableAssistantError,
  lazyStream,
  type Model,
  type ProviderStreams,
} from "@earendil-works/pi-ai";
import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import { type AccountStore, credentialGeneration, type StoredCredential } from "./account-store.ts";
import {
  CODEX_QUOTA_FALLBACK_MESSAGE,
  captureQuotaEvidence,
  OPENAI_QUOTA_CODE,
  OPENAI_QUOTA_MESSAGE,
  type RecoveryTrigger,
} from "./quota-errors.ts";
import { getPoolCredential, type OpenAIPoolCandidate, type OpenAIPoolProviderId } from "./shared-selection.ts";
import { isAccountLockError } from "./storage.ts";

export type StreamWrapper = (stream: ProviderStreams["streamSimple"]) => ProviderStreams["streamSimple"];

export function isNativePoolModel(
  model: Pick<Model<Api>, "provider" | "api" | "baseUrl">,
  provider?: OpenAIPoolProviderId,
): boolean {
  try {
    const origin = new URL(model.baseUrl).origin;
    if (model.provider === "openai" && (!provider || provider === "openai")) {
      return model.api === "openai-responses" && origin === "https://api.openai.com";
    }
    if (model.provider === "openai-codex" && (!provider || provider === "openai-codex")) {
      return model.api === "openai-codex-responses" && origin === "https://chatgpt.com";
    }
    return false;
  } catch {
    return false;
  }
}

export class QuotaTracker {
  constructor(
    private readonly store: AccountStore,
    private readonly locked: (ctx: ExtensionContext) => void,
  ) {}

  wrap(
    ctx: ExtensionContext,
    target: OpenAIPoolCandidate,
    credential: StoredCredential,
    signal: AbortSignal,
    isOperationCurrent: () => boolean,
    succeeded: () => Promise<void>,
    limited: (trigger: RecoveryTrigger, sentAt: number | undefined) => Promise<void>,
    sent?: (at: number) => Promise<void>,
  ): StreamWrapper {
    const access = credential.access;
    const generation = credentialGeneration(credential);
    if (!generation) throw new Error("OpenAI account generation is missing.");
    return (stream) => (model, context, options) => {
      if (!isNativePoolModel(model, target.provider) || options?.apiKey !== access) {
        return stream(model, context, options);
      }
      for (const [key, value] of Object.entries(options.headers ?? {})) {
        if (key.toLowerCase() === "authorization" && value !== `Bearer ${access}`) {
          return stream(model, context, options);
        }
      }
      return lazyStream(model, async () => {
        signal.throwIfAborted();
        let sentAt: number | undefined;
        let publication: Promise<void> | undefined;
        const dispatched = (at: number) => {
          if (sentAt !== undefined) return;
          sentAt = at;
          // Publish while the request is in flight. A status write must never fail inference.
          publication = sent?.(sentAt).catch(() => undefined);
        };
        const fetchRequest = options.fetch ?? globalThis.fetch;
        const evidence = captureQuotaEvidence((...args) => {
          const at = Date.now();
          const response = fetchRequest(...args);
          dispatched(at);
          return response;
        }, target.provider);
        const onProviderStreamEvent = options.onProviderStreamEvent;
        const source = stream(model, context, {
          ...options,
          fetch: evidence.fetch,
          onProviderStreamEvent: async (event, targetModel) => {
            // Codex WebSockets bypass fetch. The first provider event confirms dispatch.
            if (sentAt === undefined) dispatched(Date.now());
            evidence.observeStreamEvent(event);
            await onProviderStreamEvent?.(event, targetModel);
          },
        });
        const recover = async (trigger: RecoveryTrigger) => {
          try {
            const data = await this.store.readAsync(signal);
            if (credentialGeneration(getPoolCredential(data, target)) === generation && isOperationCurrent()) {
              await limited(trigger, sentAt);
            }
          } catch (error) {
            if (!signal.aborted) {
              try {
                if (isOperationCurrent() && !ctx.isIdle()) this.locked(ctx);
                if (!isAccountLockError(error)) {
                  ctx.ui.notify("OpenAI account recovery could not complete safely.", "error");
                }
              } catch {
                /* Stale UI. */
              }
            }
          }
        };
        return (async function* () {
          for await (const event of source) {
            if (publication && (event.type === "done" || event.type === "error")) await publication;
            if (event.type === "done" && !signal.aborted && isOperationCurrent()) await succeeded();
            if (event.type === "error" && event.error.stopReason === "error") {
              const cause = evidence.recoveryCause(event.error.errorMessage);
              if (cause) await recover(cause);
              // Prevent Pi from retrying the exhausted account before its actionable
              // boundary. Unrelated provider errors retain normal retry behavior.
              if (cause && isRetryableAssistantError(event.error)) {
                const errorMessage =
                  cause === "restricted"
                    ? "The plan or workspace does not allow this request."
                    : target.provider === "openai-codex"
                      ? CODEX_QUOTA_FALLBACK_MESSAGE
                      : `${OPENAI_QUOTA_CODE}: ${OPENAI_QUOTA_MESSAGE}`;
                yield { ...event, error: { ...event.error, errorMessage } };
                continue;
              }
            }
            yield event;
          }
        })();
      });
    };
  }
}
