import { isAbsolute, join } from "node:path";
import { pathToFileURL } from "node:url";
import type { Api, Model, ModelAuth, ProviderStreams } from "@earendil-works/pi-ai";
import { type ExtensionContext, getPackageDir } from "@earendil-works/pi-coding-agent";
import { type AccountStore, credentialGeneration, type StoredCredential } from "./account-store.ts";
import { type AccountProviderAdapter, type AccountProviderId, resolveProviderOAuth } from "./oauth.ts";
import { captureQuotaEvidence } from "./quota-errors.ts";
import { QuotaRecoveryError } from "./quota-failure.ts";
import { isNativePoolModel } from "./quota-tracking.ts";
import { notifyRevokedLogin, refreshStoredAccountCredential } from "./runtime-auth.ts";
import { runtimeRequire } from "./runtime-dependencies.ts";
import type { OpenAIPoolCandidate, OpenAIPoolProviderId } from "./shared-selection.ts";
import { isAccountLockError } from "./storage.ts";

const PROBE_INFERENCE_TIMEOUT_MS = 60_000;
const PROBE_SYSTEM_PROMPT = "Reply to ping with exactly pong. Do not use tools.";

type ProbeModules = {
  ai: typeof import("@earendil-works/pi-ai");
  api: ProviderStreams;
};

function toImportSpecifier(resolved: string): string {
  return isAbsolute(resolved) ? pathToFileURL(resolved).href : resolved;
}

async function loadProbeModules(providerId: OpenAIPoolProviderId): Promise<ProbeModules> {
  try {
    // Bundled Pi supplies virtual peer imports, not files beneath this extension.
    // Resolve public package exports from the running Node host without installing peer copies.
    const { createJiti }: typeof import("jiti") = runtimeRequire("jiti");
    const host = createJiti(join(getPackageDir(), "package.json"));
    const aiSpecifier = toImportSpecifier(host.esmResolve("@earendil-works/pi-ai"));
    const apiModuleId =
      providerId === "openai-codex"
        ? "@earendil-works/pi-ai/api/openai-codex-responses"
        : "@earendil-works/pi-ai/api/openai-responses";
    const apiSpecifier = toImportSpecifier(host.esmResolve(apiModuleId));
    const [ai, api] = (await Promise.all([import(aiSpecifier), import(apiSpecifier)])) as [
      typeof import("@earendil-works/pi-ai"),
      ProviderStreams,
    ];
    return { ai, api };
  } catch {
    throw new QuotaRecoveryError("modules");
  }
}

function providerFailure(status: number | undefined, retryableStream = false): QuotaRecoveryError {
  if (status === undefined) return new QuotaRecoveryError("transport");
  if (status === 401 || status === 403) return new QuotaRecoveryError("authentication");
  const transient =
    status === 408 || status === 409 || status === 429 || status >= 500 || (status < 400 && retryableStream);
  return new QuotaRecoveryError(transient ? "provider" : "rejected");
}

export async function runProbeProcess(
  model: Model<Api>,
  auth: ModelAuth,
  signal: AbortSignal,
): Promise<"pong" | "quota"> {
  signal.throwIfAborted();
  if (!auth.apiKey || auth.baseUrl || (auth.headers && Object.keys(auth.headers).length)) {
    throw new QuotaRecoveryError("authentication");
  }
  const providerId: OpenAIPoolProviderId = model.provider === "openai-codex" ? "openai-codex" : "openai";
  const { ai, api } = await loadProbeModules(providerId);
  signal.throwIfAborted();
  const timeoutSignal = AbortSignal.timeout(PROBE_INFERENCE_TIMEOUT_MS);
  const probeSignal = AbortSignal.any([signal, timeoutSignal]);
  let status: number | undefined;
  const evidence = captureQuotaEvidence(async (...args) => {
    const response = await fetch(...args);
    status = response.status;
    return response;
  }, providerId);
  try {
    // Only the probed login can supply authentication, never the active model's headers.
    const stream = api.streamSimple(
      { ...model, headers: undefined },
      ai.normalizeContext({
        systemPrompt: PROBE_SYSTEM_PROMPT,
        messages: [{ role: "user", content: "ping", timestamp: Date.now() }],
      }),
      {
        apiKey: auth.apiKey,
        maxRetries: 0,
        ...(providerId === "openai-codex" ? { transport: "sse" as const } : {}),
        signal: probeSignal,
        fetch: evidence.fetch,
        onProviderStreamEvent: async (event) => {
          evidence.observeStreamEvent(event);
        },
      },
    );
    const terminal = await stream.result();
    if (signal.aborted) throw new QuotaRecoveryError("cancelled");
    if (timeoutSignal.aborted) throw new QuotaRecoveryError("inference_timeout");
    if (terminal.stopReason === "stop") {
      const text = terminal.content
        .filter((part) => part.type === "text")
        .map((part) => part.text)
        .join("")
        .trim();
      const normalized = text
        .toLowerCase()
        .replace(/[.!]+$/u, "")
        .trim();
      if (normalized === "pong" && terminal.content.every((part) => part.type === "text" || part.type === "thinking")) {
        return "pong";
      }
      throw new QuotaRecoveryError("reply");
    }
    if (terminal.stopReason === "error") {
      const cause = evidence.recoveryCause(terminal.errorMessage);
      if (cause === "quota") return "quota";
      if (cause === "restricted") throw new QuotaRecoveryError("restricted");
      if (providerId === "openai-codex" && terminal.errorMessage?.includes("accountId")) {
        throw new QuotaRecoveryError("authentication");
      }
      throw providerFailure(status, ai.isRetryableAssistantError(terminal));
    }
    if (terminal.stopReason === "aborted") {
      throw new QuotaRecoveryError(signal.aborted ? "cancelled" : "inference_timeout");
    }
    throw new QuotaRecoveryError("reply");
  } catch (error) {
    if (error instanceof QuotaRecoveryError) throw error;
    if (signal.aborted) throw new QuotaRecoveryError("cancelled");
    if (timeoutSignal.aborted) throw new QuotaRecoveryError("inference_timeout");
    throw providerFailure(status);
  }
}

export async function probeAccount(
  store: AccountStore,
  adapters: ReadonlyMap<AccountProviderId, AccountProviderAdapter>,
  ctx: ExtensionContext,
  model: Model<Api>,
  candidate: OpenAIPoolCandidate,
  expected: StoredCredential,
  signal: AbortSignal,
): Promise<"pong" | "quota" | "unsupported"> {
  const adapter = adapters.get(candidate.provider);
  if (!adapter) return "unsupported";
  const targetModel =
    candidate.provider === model.provider ? model : ctx.modelRegistry.find(candidate.provider, model.id);
  // A missing catalog entry prevents routing the conversation, not checking
  // the same model ID on the other provider's native endpoint.
  const probeModel = targetModel ?? {
    ...model,
    provider: candidate.provider,
    api: candidate.provider === "openai" ? "openai-responses" : "openai-codex-responses",
    baseUrl: ctx.modelRegistry.getProvider(candidate.provider)?.baseUrl ?? "",
    compat: undefined,
  };
  if (!isNativePoolModel(probeModel, candidate.provider)) return "unsupported";
  const generation = credentialGeneration(expected);
  if (!generation) throw new QuotaRecoveryError("credential");
  const credential = await refreshStoredAccountCredential(
    store,
    candidate.provider,
    candidate.account,
    adapter,
    ctx,
    Date.now(),
    signal,
    generation,
  ).catch((error) => {
    signal.throwIfAborted();
    throw new QuotaRecoveryError(isAccountLockError(error) ? "locked" : "credential");
  });
  signal.throwIfAborted();
  if (credential === "removed") {
    notifyRevokedLogin(ctx, adapter, candidate.account);
    throw new QuotaRecoveryError("credential");
  }
  if (!credential || credentialGeneration(credential) !== generation) {
    throw new QuotaRecoveryError("credential");
  }
  const auth = await resolveProviderOAuth(adapter, ctx)
    .toAuth(credential)
    .catch(() => {
      throw new QuotaRecoveryError("credential");
    });
  signal.throwIfAborted();
  const outcome = await runProbeProcess(probeModel, auth, signal);
  return !targetModel && outcome === "pong" ? "unsupported" : outcome;
}
