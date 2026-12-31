import { randomUUID } from "node:crypto";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { getAgentDir } from "@earendil-works/pi-coding-agent";
import { type AccountStore, credentialGeneration, parseAccountName, type StoredCredential } from "./account-store.ts";
import type { RecoveryTrigger } from "./quota-errors.ts";
import { PROBE_FAILURES, type QuotaFailureReason, QuotaRecoveryError } from "./quota-failure.ts";
import {
  getPoolCredential,
  isOpenAIPoolProvider,
  listOpenAIPoolAccounts,
  type OpenAIPoolCandidate,
  type OpenAISelection,
  orderOpenAIPoolCandidates,
  poolCandidateKey,
  readSharedSelection,
  type SharedSelection,
  samePoolCandidate,
} from "./shared-selection.ts";
import { type AccountStorageBackend, FileAccountStorageBackend, isAccountLockError } from "./storage.ts";

export const QUOTA_RETRY_MS = 20 * 60_000;
export type QuotaWait = { id: string; at: number; sentAt?: number };

export type RecoveryResult =
  | { status: "ready"; revision: string; round: string }
  | { status: "stopped"; message: string; retry?: "quota" | "locked"; wait?: QuotaWait };
type Round = {
  // Ownership spans the sweep; the selection revision fences each representative.
  owner: string;
  revision: string;
  // Bounds real requests only. Every quota failure probes the full, current pool.
  remaining: OpenAIPoolCandidate[];
  quotaOnly?: boolean;
  startedAt: number;
  deadline: number;
  result?: RecoveryResult;
};
type Pool = ReturnType<typeof listOpenAIPoolAccounts>;
type Election = { id: string; round: Round; pool?: Pool };
type RecoveryData = { version: 3; rounds: Record<string, Round>; quota?: QuotaWait; [key: string]: unknown };
export type CandidateProbe = (
  candidate: OpenAIPoolCandidate,
  credential: StoredCredential,
  signal: AbortSignal,
) => Promise<"pong" | "quota" | "unsupported">;
type ProbeOutcome = Awaited<ReturnType<CandidateProbe>> | QuotaFailureReason | "unknown";
type Check = {
  candidate: OpenAIPoolCandidate;
  credential: StoredCredential;
  generation: string | undefined;
  outcome: ProbeOutcome;
};
const ROUND_TIMEOUT_MS = 180_000;
const RECHECK_DELAY_MS = 1_000;
const TRANSIENT = new Set<ProbeOutcome>(["transport", "inference_timeout", "provider", "reply"]);

const OUTCOME_LABEL: Record<ProbeOutcome, string> = {
  ...PROBE_FAILURES,
  quota: "usage limit",
  pong: "verified but skipped",
  unsupported: "unsupported",
  unknown: "unclassified errors",
};

// Replace each outcome on recheck. Old successes must not survive a new failure,
// and only safe categories, never provider text, may reach the shared result.
async function inspect(store: AccountStore, batch: Check[], probe: CandidateProbe, signal: AbortSignal) {
  await Promise.all(
    batch.map(async (check) => {
      if (signal.aborted) return;
      try {
        check.outcome = check.generation ? await probe(check.candidate, check.credential, signal) : "credential";
      } catch (error) {
        check.outcome = error instanceof QuotaRecoveryError ? error.reason : "unknown";
      }
    }),
  );
  signal.throwIfAborted();
  const latest = await store.readAsync(signal);
  for (const check of batch) {
    if (credentialGeneration(getPoolCredential(latest, check.candidate)) !== check.generation) {
      check.outcome = "credential";
    }
  }
  return readSharedSelection(latest);
}

function stopped(checks: Check[], round: Round): RecoveryResult {
  const counts = new Map<ProbeOutcome, number>();
  for (const { outcome } of checks) counts.set(outcome, (counts.get(outcome) ?? 0) + 1);
  if (counts.get("quota") === checks.length) {
    return {
      status: "stopped",
      retry: "quota",
      message: `Usage limit confirmed: ${checks.length}/${checks.length}.`,
    };
  }
  // A small ping can succeed even when every real request has hit its usage limit.
  if (
    round.quotaOnly &&
    counts.has("pong") &&
    checks.every(({ outcome }) => outcome === "quota" || outcome === "pong")
  ) {
    return { status: "stopped", retry: "quota", message: "Usage limit reached on every attempted login." };
  }
  if (counts.has("locked")) return LOCKED;
  const summary = Array.from(counts, ([reason, count]) => `${OUTCOME_LABEL[reason]}: ${count}`).join(", ");
  return {
    status: "stopped",
    retry: "quota",
    message: `Automatic retry scheduled - ${summary || "no saved accounts"}.`,
  };
}

const LOCKED: RecoveryResult = {
  status: "stopped",
  retry: "locked",
  message: "OpenAI account recovery could not acquire the account lock.",
};

const SUPERSEDED_ROUND: RecoveryResult = {
  status: "stopped",
  retry: "quota",
  message: "A newer OpenAI recovery round superseded this failure. Automatic retry scheduled.",
};

function isValidCandidate(value: unknown): value is OpenAIPoolCandidate {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const candidate = value as Partial<OpenAIPoolCandidate>;
  return (
    typeof candidate.provider === "string" &&
    isOpenAIPoolProvider(candidate.provider) &&
    typeof candidate.account === "string" &&
    parseAccountName(candidate.account).ok
  );
}

function validWait(value: QuotaWait | undefined): boolean {
  return (
    value === undefined ||
    (!!value &&
      typeof value.id === "string" &&
      !!value.id &&
      Number.isSafeInteger(value.at) &&
      value.at >= 0 &&
      (value.sentAt === undefined || (Number.isSafeInteger(value.sentAt) && value.sentAt >= 0)))
  );
}

function parse(raw: string | undefined): RecoveryData {
  const value = raw === undefined ? { version: 3, rounds: {} } : JSON.parse(raw);
  // This is transient coordination state, not account data. Discard obsolete rounds.
  if (value?.version === 1 || value?.version === 2) return { version: 3, rounds: {} };
  if (
    value?.version !== 3 ||
    !value.rounds ||
    typeof value.rounds !== "object" ||
    Array.isArray(value.rounds) ||
    !validWait(value.quota)
  ) {
    throw new Error("Invalid accounts recovery.json.");
  }
  const rounds = Object.create(null) as Record<string, Round>;
  for (const [id, item] of Object.entries(value.rounds)) {
    const round = item as Partial<Round> | null;
    if (
      !id ||
      !round ||
      typeof round !== "object" ||
      typeof round.owner !== "string" ||
      !round.owner ||
      typeof round.revision !== "string" ||
      !round.revision ||
      (round.quotaOnly !== undefined && typeof round.quotaOnly !== "boolean") ||
      !Array.isArray(round.remaining) ||
      !round.remaining.every(isValidCandidate) ||
      new Set(round.remaining.map(poolCandidateKey)).size !== round.remaining.length ||
      !Number.isSafeInteger(round.startedAt) ||
      (round.startedAt as number) < 0 ||
      !Number.isSafeInteger(round.deadline) ||
      (round.deadline as number) < 0 ||
      (round.result !== undefined &&
        (!round.result ||
          (round.result.status === "ready"
            ? typeof round.result.revision !== "string" || !round.result.revision || round.result.round !== id
            : round.result.status !== "stopped" ||
              typeof round.result.message !== "string" ||
              !validWait(round.result.wait) ||
              (round.result.retry !== undefined && round.result.retry !== "quota" && round.result.retry !== "locked"))))
    ) {
      throw new Error("Invalid accounts recovery.json.");
    }
    rounds[id] = round as Round;
  }
  return { ...value, rounds };
}

/** Short atomic elections/results only; inference and waiter delays never hold any file lock. */
export class QuotaRecovery {
  constructor(
    private readonly store: AccountStore,
    private readonly selection: OpenAISelection,
    private readonly backend: AccountStorageBackend = new FileAccountStorageBackend(
      join(getAgentDir(), "extensions", "accounts", "pool-recovery.json"),
    ),
    private readonly timeoutMs?: number,
  ) {}

  /** Only a request started after exhaustion may restart a sweep or wake its waiters. */
  async requestState(selection: SharedSelection, signal?: AbortSignal) {
    return this.backend.readAsync(async (raw) => {
      const data = parse(raw);
      const round = data.rounds[selection.revision];
      return { retryToken: round?.result?.status === "stopped" ? round.owner : undefined, waitId: data.quota?.id };
    }, signal);
  }

  async resume(waitId: string, revision: string, signal: AbortSignal): Promise<void> {
    await this.backend.withLockAsync(async (raw) => {
      const data = parse(raw);
      if (data.quota?.id !== waitId || readSharedSelection(await this.store.readAsync(signal))?.revision !== revision)
        return { result: undefined };
      delete data.quota;
      return { result: undefined, next: `${JSON.stringify(data, null, 2)}\n` };
    }, signal);
  }

  async recordSent(waitId: string, sentAt: number, signal: AbortSignal): Promise<void> {
    await this.backend.withLockAsync(async (raw) => {
      const data = parse(raw);
      if (data.quota?.id !== waitId || (data.quota.sentAt ?? -1) >= sentAt) return { result: undefined };
      data.quota.sentAt = sentAt;
      return { result: undefined, next: `${JSON.stringify(data, null, 2)}\n` };
    }, signal);
  }

  watchQuota(update: (quota: QuotaWait | undefined) => void): () => void {
    let active = true;
    let stop: (() => void) | undefined;
    const check = () => {
      if (!active) return;
      try {
        this.backend.readSnapshot?.((raw) => {
          // A missing file isn't evidence that a real request succeeded.
          if (raw !== undefined) update(parse(raw).quota);
        });
      } catch {
        // A missed change or transient read error is also checked at the next deadline.
      }
    };
    try {
      stop = this.backend.watch?.(check);
    } catch {
      // Still read the initial snapshot if watching is unavailable.
    }
    // Subscribe before the first read so a success during agent_settled isn't lost.
    queueMicrotask(check);
    return () => {
      active = false;
      stop?.();
    };
  }

  /** Reserve just one attempt per interval. No owner has to survive until the next one. */
  async claimRetry(wait: QuotaWait, signal: AbortSignal): Promise<number | undefined> {
    return this.backend.withLockAsync<number | undefined>(async (raw) => {
      const data = parse(raw);
      if (raw !== undefined && data.quota?.id !== wait.id) return { result: undefined };
      const now = Date.now();
      if (data.quota && data.quota.at > now) return { result: data.quota.at };
      // A previous winner may have died in its sweep. Don't let its expired round
      // consume the next real retry or publish over the new representative.
      for (const [id, round] of Object.entries(data.rounds)) {
        if (!round.result && round.deadline <= now) delete data.rounds[id];
      }
      // The winner can exit before dispatch. Reserving the next slot is not a send.
      data.quota = { ...(data.quota ?? wait), at: now + QUOTA_RETRY_MS };
      return { result: undefined, next: `${JSON.stringify(data, null, 2)}\n` };
    }, signal);
  }

  async recover(
    failed: SharedSelection,
    probe: CandidateProbe,
    signal: AbortSignal,
    retryToken?: string,
    continuation?: string,
    trigger: RecoveryTrigger = "quota",
    sentAt?: number,
  ): Promise<RecoveryResult> {
    signal.throwIfAborted();
    const owner = randomUUID();
    const { id, round, pool } = await this.backend.withLockAsync<Election>(async (raw) => {
      const id = continuation ?? failed.revision;
      const data = parse(raw);
      const accountsData = await this.store.readAsync(signal);
      const shared = readSharedSelection(accountsData);
      for (const [key, value] of Object.entries(data.rounds)) {
        if (
          value.revision !== shared?.revision &&
          !(value.result?.status === "ready" && value.result.revision === shared?.revision)
        ) {
          delete data.rounds[key];
        }
      }
      const existing = data.rounds[id];
      const advance =
        continuation !== undefined &&
        existing?.result?.status === "ready" &&
        existing.result.revision === failed.revision;
      const restart =
        continuation === undefined && existing?.result?.status === "stopped" && existing.owner === retryToken;
      if (existing && !advance && !restart) return { result: { id, round: existing } };
      const representative = Object.entries(data.rounds).find(
        ([key, value]) => key !== id && value.revision === failed.revision && value.result?.status !== "stopped",
      );
      // Fresh failures can share the current representative, including late results.
      // Competing continuations must not borrow candidates and repeat earlier accounts.
      if (representative && continuation === undefined)
        return { result: { id: representative[0], round: representative[1] } };
      const startedAt = Date.now();
      if (representative || shared?.revision !== failed.revision || (continuation !== undefined && !existing)) {
        return {
          result: {
            id,
            round: {
              owner,
              revision: failed.revision,
              remaining: [],
              startedAt,
              deadline: startedAt,
              result: SUPERSEDED_ROUND,
            } satisfies Round,
          },
          next: `${JSON.stringify(data, null, 2)}\n`,
        };
      }
      const pool = listOpenAIPoolAccounts(accountsData);
      const created: Round = {
        owner: advance ? existing.owner : owner,
        revision: failed.revision,
        remaining: advance ? existing.remaining : orderOpenAIPoolCandidates(accountsData, failed),
        quotaOnly: trigger === "quota" && (!advance || existing.quotaOnly === true),
        startedAt,
        // Token refresh is serialized even though inference runs concurrently.
        deadline: startedAt + (this.timeoutMs ?? Math.max(ROUND_TIMEOUT_MS, pool.length * 100_000 + 10_000)),
      };
      data.rounds[id] = created;
      // Credentials belong to the elected process, never to the shared recovery file.
      return { result: { id, round: created, pool }, next: `${JSON.stringify(data, null, 2)}\n` };
    }, signal);
    if (round.result) return round.result;
    if (!pool) return this.wait(id, round, signal);
    let result: RecoveryResult;
    const deadline = AbortSignal.timeout(Math.max(1, round.deadline - Date.now()));
    const operation = AbortSignal.any([signal, deadline]);
    try {
      result = await this.lead(id, round, pool, probe, operation);
    } catch (error) {
      result =
        !operation.aborted && isAccountLockError(error)
          ? LOCKED
          : {
              status: "stopped",
              retry: "quota",
              message: operation.aborted
                ? "OpenAI account recovery cancelled or timed out. Automatic retry scheduled."
                : "OpenAI account recovery failed. Automatic retry scheduled. Check account authentication, storage and transport.",
            };
    }
    // Publish cancellation too, so other processes stop waiting. Never use the cancelled
    // operation signal for the short cleanup transaction.
    return result.status === "ready" ? this.wait(id, round, signal) : this.finish(id, round, result, sentAt);
  }

  private async finish(id: string, round: Round, result: RecoveryResult, sentAt?: number): Promise<RecoveryResult> {
    return this.backend.withLockAsync(async (raw) => {
      const data = parse(raw);
      const current = data.rounds[id];
      if (!current || current.owner !== round.owner || current.revision !== round.revision)
        return { result: SUPERSEDED_ROUND };
      if (current.result) return { result: current.result };
      if (result.status === "stopped" && result.retry === "quota") {
        const now = Date.now();
        data.quota ??= { id: randomUUID(), at: now + QUOTA_RETRY_MS, ...(sentAt !== undefined && { sentAt }) };
        if (data.quota.at <= now) data.quota.at = now + QUOTA_RETRY_MS;
        result = { ...result, wait: data.quota };
      }
      current.result = result;
      return { result, next: `${JSON.stringify(data, null, 2)}\n` };
    });
  }

  private async wait(id: string, round: Round, signal: AbortSignal): Promise<RecoveryResult> {
    while (true) {
      signal.throwIfAborted();
      const current = await this.backend.readAsync(async (raw) => parse(raw).rounds[id], signal);
      if (!current || current.owner !== round.owner) return SUPERSEDED_ROUND;
      if (current.result) return current.result;
      if (Date.now() >= current.deadline)
        return this.finish(id, current, {
          status: "stopped",
          retry: "quota",
          message: "OpenAI recovery representative did not finish before its deadline. Automatic retry scheduled.",
        });
      await delay(Math.min(100, Math.max(1, current.deadline - Date.now())), undefined, { signal });
    }
  }

  private async lead(
    id: string,
    round: Round,
    pool: Pool,
    probe: CandidateProbe,
    signal: AbortSignal,
  ): Promise<RecoveryResult> {
    signal.throwIfAborted();
    const checks: Check[] = pool.map(({ credential, ...candidate }) => ({
      candidate,
      credential,
      generation: credentialGeneration(credential),
      outcome: "unknown",
    }));
    const byKey = new Map(checks.map((check) => [poolCandidateKey(check.candidate), check]));
    const remaining = round.remaining.flatMap((candidate) => byKey.get(poolCandidateKey(candidate)) ?? []);
    const watchController = new AbortController();
    const probeController = new AbortController();
    const probeSignal = AbortSignal.any([signal, probeController.signal]);
    const watchSignal = AbortSignal.any([signal, watchController.signal]);
    // One watcher cancels all in-flight probes on a manual switch.
    const watch = (async () => {
      try {
        while (!watchSignal.aborted) {
          await delay(100, undefined, { signal: watchSignal });
          const latest = await this.store.readAsync(watchSignal);
          if (readSharedSelection(latest)?.revision !== round.revision) {
            probeController.abort();
            return;
          }
        }
      } catch {
        if (!watchSignal.aborted) probeController.abort();
      }
    })();

    let winner: Check | undefined;
    try {
      const shared = await inspect(this.store, checks, probe, probeSignal);
      if (shared?.revision !== round.revision) return SUPERSEDED_ROUND;
      // First use a verified alternative in rotation order. Only the representative
      // rechecks inconclusive results, without starting another sweep or replaying the conversation.
      winner = remaining.find((check) => check.outcome === "pong");
      if (!winner) {
        const retry = remaining.filter((check) => TRANSIENT.has(check.outcome));
        // A small ping does not overturn a restriction on the actual request.
        // Only a first quota failure can retry its own login once.
        if (round.quotaOnly && id === round.revision && shared.account !== null) {
          const original = byKey.get(poolCandidateKey(shared));
          if (original && (original.outcome === "pong" || TRANSIENT.has(original.outcome))) retry.push(original);
        }
        if (retry.length) {
          await delay(RECHECK_DELAY_MS, undefined, { signal: probeSignal });
          const latest = await inspect(this.store, retry, probe, probeSignal);
          if (latest?.revision !== round.revision) return SUPERSEDED_ROUND;
          winner = retry.find((check) => check.outcome === "pong");
        }
      }
    } finally {
      watchController.abort();
      await watch;
    }
    probeSignal.throwIfAborted();
    if (!winner) return stopped(checks, round);
    const { candidate, generation } = winner;
    // Serialize result publication with waiter expiry. No inference runs under this
    // lock; a timed-out/dead representative cannot publish after its round stopped.
    return this.backend.withLockAsync(async (raw) => {
      const data = parse(raw);
      const current = data.rounds[id];
      if (!current || current.owner !== round.owner || current.revision !== round.revision)
        return { result: SUPERSEDED_ROUND };
      if (current.result) return { result: current.result };
      signal.throwIfAborted();
      const published = await this.selection.select(
        candidate,
        signal,
        () => !signal.aborted && Date.now() < round.deadline,
        round.revision,
        generation,
      );
      const result: RecoveryResult = published
        ? { status: "ready", revision: published.revision, round: id }
        : {
            status: "stopped",
            retry: "quota",
            message: "A newer OpenAI selection or credential superseded the verified probe. Automatic retry scheduled.",
          };
      current.remaining = current.remaining.filter((entry) => !samePoolCandidate(entry, candidate));
      current.result = result;
      return { result, next: `${JSON.stringify(data, null, 2)}\n` };
    }, signal);
  }
}
