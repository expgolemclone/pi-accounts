import { randomUUID } from "node:crypto";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { getAgentDir } from "@earendil-works/pi-coding-agent";
import { type AccountStore, credentialGeneration, parseAccountName, type StoredCredential } from "./account-store.js";
import { QuotaRecoveryError } from "./quota-failure.js";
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
} from "./shared-selection.js";
import { type AccountStorageBackend, FileAccountStorageBackend } from "./storage.js";

export type RecoveryResult =
  | { status: "ready"; revision: string; round: string }
  | { status: "stopped"; message: string };
type Round = {
  // Ownership spans the sweep; the selection revision fences each representative.
  owner: string;
  revision: string;
  // Bounds real requests only. Every quota failure probes the full, current pool.
  remaining: OpenAIPoolCandidate[];
  startedAt: number;
  deadline: number;
  result?: RecoveryResult;
};
type Pool = ReturnType<typeof listOpenAIPoolAccounts>;
type Election = { id: string; round: Round; pool?: Pool };
type RecoveryData = { version: 3; rounds: Record<string, Round>; [key: string]: unknown };
export type CandidateProbe = (
  candidate: OpenAIPoolCandidate,
  credential: StoredCredential,
  signal: AbortSignal,
) => Promise<"pong" | "quota" | "unsupported">;
const ROUND_TIMEOUT_MS = 180_000;

const SUPERSEDED_ROUND: RecoveryResult = {
  status: "stopped",
  message: "A newer OpenAI recovery round superseded this failure. No automatic retry was scheduled.",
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

function parse(raw: string | undefined): RecoveryData {
  const value = raw === undefined ? { version: 3, rounds: {} } : JSON.parse(raw);
  // This is transient coordination state, not account data. Discard obsolete rounds.
  if (value?.version === 1 || value?.version === 2) return { version: 3, rounds: {} };
  if (value?.version !== 3 || !value.rounds || typeof value.rounds !== "object" || Array.isArray(value.rounds)) {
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
            : round.result.status !== "stopped" || typeof round.result.message !== "string")))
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

  /** Only a request begun after a stopped round may authorize a fresh sweep. */
  async retryToken(selection: SharedSelection, signal?: AbortSignal): Promise<string | undefined> {
    return this.backend.readAsync(async (raw) => {
      const round = parse(raw).rounds[selection.revision];
      return round?.result?.status === "stopped" ? round.owner : undefined;
    }, signal);
  }

  async recover(
    failed: SharedSelection,
    probe: CandidateProbe,
    signal: AbortSignal,
    retryToken?: string,
    continuation?: string,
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
      result = {
        status: "stopped",
        message: operation.aborted
          ? "OpenAI account recovery cancelled or timed out. No automatic retry was scheduled."
          : error instanceof QuotaRecoveryError
            ? error.message
            : "OpenAI account recovery stopped. Check account authentication, storage and transport.",
      };
    }
    // Publish cancellation too, so other processes stop waiting. Never use the cancelled
    // operation signal for the short cleanup transaction.
    return result.status === "ready" ? this.wait(id, round, signal) : this.finish(id, round, result);
  }

  private async finish(id: string, round: Round, result: RecoveryResult): Promise<RecoveryResult> {
    return this.backend.withLockAsync(async (raw) => {
      const data = parse(raw);
      const current = data.rounds[id];
      if (!current || current.owner !== round.owner || current.revision !== round.revision)
        return { result: SUPERSEDED_ROUND };
      if (current.result) return { result: current.result };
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
          message: "OpenAI recovery representative did not finish before its deadline. No new probe was started.",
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
    const verified = new Map<string, string>();
    let limited = 0;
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
    try {
      const outcomes = await Promise.allSettled(
        pool.map(async ({ credential, ...candidate }) => {
          probeSignal.throwIfAborted();
          const generation = credentialGeneration(credential);
          if (!generation) throw new QuotaRecoveryError("credential");
          const outcome = await probe(candidate, credential, probeSignal);
          if (outcome === "quota") limited++;
          if (outcome === "pong") verified.set(poolCandidateKey(candidate), generation);
        }),
      );
      if (outcomes.length && outcomes.every((outcome) => outcome.status === "rejected")) throw outcomes[0].reason;
    } finally {
      watchController.abort();
      await watch;
    }
    probeSignal.throwIfAborted();
    const latest = await this.store.readAsync(signal);
    if (readSharedSelection(latest)?.revision !== round.revision) return SUPERSEDED_ROUND;

    // Response timing never decides the winner. A ping alone does not spend a real retry.
    for (const candidate of round.remaining) {
      const generation = verified.get(poolCandidateKey(candidate));
      if (!generation || credentialGeneration(getPoolCredential(latest, candidate)) !== generation) continue;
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
              message: "A newer OpenAI selection or credential superseded the verified probe.",
            };
        current.remaining = current.remaining.filter((entry) => !samePoolCandidate(entry, candidate));
        current.result = result;
        return { result, next: `${JSON.stringify(data, null, 2)}\n` };
      }, signal);
    }
    const message =
      pool.length > 0 && limited === pool.length
        ? "All checked accounts reported a usage limit."
        : "No saved OpenAI or Codex account is eligible for automatic retry.";
    return { status: "stopped", message: `${message} Send a new request to retry.` };
  }
}
