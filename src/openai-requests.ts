import {
  type Api,
  isContextOverflow,
  isRecoverableLength,
  lazyStream,
  type Model,
  type ModelAuth,
  type ProviderStreams,
  type SimpleStreamOptions,
} from "@earendil-works/pi-ai";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { Key, matchesKey } from "@earendil-works/pi-tui";
import type { AccountStore, StoredCredential } from "./account-store.ts";
import type { AccountProviderAdapter, AccountProviderId } from "./oauth.ts";
import type { RecoveryTrigger } from "./quota-errors.ts";
import { probeAccount } from "./quota-probe.ts";
import { QUOTA_RETRY_MS, type QuotaRecovery, type QuotaWait, type RecoveryResult } from "./quota-recovery.ts";
import { isNativePoolModel, QuotaTracker, type StreamWrapper } from "./quota-tracking.ts";
import type { OpenAIPoolProviderId, SharedSelection } from "./shared-selection.ts";
import { isAccountLockError } from "./storage.ts";

export type OpenAIRequestAuth = {
  selection: SharedSelection;
  credential?: StoredCredential;
  auth: ModelAuth;
  targetProvider: OpenAIPoolProviderId;
  targetModel: Model<Api>;
  targetStream?: ProviderStreams["streamSimple"];
};

type Retry =
  | { reason: "quota"; failedRevision: string; wait?: QuotaWait }
  | { reason: "interrupted" | "activation-lock" };

// Some native streams report an abort as an error rather than a stop reason.
const ABORTED_MESSAGE = /^(?:Error: |AbortError: )?(?:(?:The |This )?(?:operation|request) (?:was )?)?aborted\.?$/i;

function quotaContinue(failedRevision: string) {
  return { customType: "accounts:quota-continue", content: "continue", display: true, details: { failedRevision } };
}

type Pending = { revision: string; controller: AbortController; outcome?: RecoveryResult; completion?: Promise<void> };
type SessionRequests = {
  tail: Promise<void>;
  pending?: Pending;
  retry?: Retry;
  cancelTimer?: () => void;
  inputRevision: number;
  sent?: string;
  compactionFailed?: boolean;
  sweep?: string;
  route?: { source: string; target: Model<Api> };
};

/** Request-local dispatch; never recursively calls modelRegistry.stream or mutates a stream already sent. */
export class OpenAIRequests {
  private readonly sessions = new WeakMap<object, SessionRequests>();
  private readonly tracker: QuotaTracker;
  private sender?: SessionRequests;

  constructor(
    private readonly pi: ExtensionAPI,
    private readonly store: AccountStore,
    private readonly recovery: QuotaRecovery,
    private readonly adapters: ReadonlyMap<AccountProviderId, AccountProviderAdapter>,
    private readonly prepare: (
      ctx: ExtensionContext,
      signal: AbortSignal,
      model: Model<Api>,
    ) => Promise<OpenAIRequestAuth>,
    private readonly current: (ctx: ExtensionContext) => boolean,
    private readonly snapshot: () => SharedSelection | undefined,
    // Load once before the first parallel sweep. Concurrent dynamic imports in
    // Pi's source loader can expose a partially initialized probe module.
    private readonly probe: typeof probeAccount = probeAccount,
  ) {
    this.tracker = new QuotaTracker(store, (ctx) => {
      this.session(ctx).retry = { reason: "interrupted" };
    });
  }

  private async recover(
    ctx: ExtensionContext,
    selection: SharedSelection,
    model: Model<Api>,
    signal: AbortSignal,
    trigger: RecoveryTrigger,
    sentAt: number | undefined,
    retryToken?: string,
    round?: string,
  ): Promise<void> {
    const session = this.session(ctx);
    if (session.pending?.revision === selection.revision) {
      await session.pending.completion;
      return;
    }
    if (session.pending && selection.revision !== this.snapshot()?.revision) return;
    session.pending?.controller.abort();
    const controller = new AbortController();
    const operation = AbortSignal.any([signal, controller.signal]);
    const pending: Pending = { revision: selection.revision, controller };
    if (!ctx.isIdle()) session.pending = pending;
    const reason =
      trigger === "restricted" && selection.account !== null
        ? `Access restricted for ${selection.provider}:${selection.account}. Check the workspace. ` +
          (process.platform === "win32"
            ? `To sign in again: /accounts repair ${selection.provider}:${selection.account}. `
            : "")
        : "";
    ctx.ui.notify(`${reason}Checking saved OpenAI and Codex accounts for automatic recovery.`, "warning");
    // Await while the request's operation signal is still active. Escape cancels
    // all probes here; there must be no asynchronous waiting at the final boundary.
    pending.completion = this.recovery
      .recover(
        selection,
        (candidate, credential, probeSignal) =>
          this.probe(this.store, this.adapters, ctx, model, candidate, credential, probeSignal),
        operation,
        retryToken,
        round,
        trigger,
        sentAt,
      )
      .then((outcome) => {
        pending.outcome = outcome;
        if (outcome.status === "ready" && session.pending === pending && !operation.aborted && this.current(ctx)) {
          session.sweep = outcome.round;
        }
      });
    await pending.completion;
  }

  private session(ctx: ExtensionContext): SessionRequests {
    let session = this.sessions.get(ctx.sessionManager);
    if (!session) {
      session = { tail: Promise.resolve(), inputRevision: 0 };
      this.sessions.set(ctx.sessionManager, session);
    }
    return session;
  }

  bind(ctx: ExtensionContext): void {
    // The factory's pi.send* actions target only the most recently bound runner.
    this.sender?.cancelTimer?.();
    this.sender = this.session(ctx);
  }

  cancel(ctx: ExtensionContext, resetSweep = false): void {
    this.cancelRecovery(ctx, resetSweep);
    const session = this.sessions.get(ctx.sessionManager);
    if (session) session.inputRevision++;
  }

  /** Reset the old recovery without invalidating a request still preparing its credentials. */
  cancelRecovery(ctx: ExtensionContext, resetSweep = true): void {
    const session = this.sessions.get(ctx.sessionManager);
    if (!session) return;
    session.pending?.controller.abort();
    session.pending = undefined;
    session.compactionFailed = false;
    session.retry = undefined;
    session.cancelTimer?.();
    if (resetSweep) session.sweep = undefined;
  }

  beginTurn(ctx: ExtensionContext, locked: boolean): void {
    // Pi marks our own fail-closed ctx.abort() just like Escape and skips agent_before_settle.
    // A new native retry or queued turn supersedes any earlier interruption.
    this.session(ctx).retry = locked && !ctx.signal?.aborted ? { reason: "activation-lock" } : undefined;
  }

  private schedule(ctx: ExtensionContext, session: SessionRequests, retry: Retry): void {
    const model = ctx.model;
    if (session !== this.sender || !model || !isNativePoolModel(model) || ctx.hasPendingMessages()) return;
    session.cancelTimer?.();
    const manager = ctx.sessionManager;
    const id = manager.getSessionId();
    const leaf = manager.getLeafId();
    const { provider, id: modelId } = model;
    const wait = retry.reason === "quota" ? retry.wait : undefined;
    const at = wait?.at ?? Date.now() + (retry.reason === "quota" ? QUOTA_RETRY_MS : 600_000);
    const controller = new AbortController();
    let timer: NodeJS.Timeout;
    let unsubscribe: (() => void) | undefined;
    let unwatch: (() => void) | undefined;
    const cancel = () => {
      if (session.cancelTimer !== cancel) return;
      session.cancelTimer = undefined;
      controller.abort();
      clearTimeout(timer);
      unwatch?.();
      unsubscribe?.();
    };
    const eligible = () =>
      !controller.signal.aborted &&
      session === this.sender &&
      this.current(ctx) &&
      manager.getSessionId() === id &&
      manager.getLeafId() === leaf &&
      ctx.model?.provider === provider &&
      ctx.model.id === modelId &&
      isNativePoolModel(ctx.model) &&
      ctx.isIdle() &&
      !ctx.hasPendingMessages() &&
      !(ctx.mode === "tui" && ctx.ui.getEditorText().trim());
    const attempt = async (trigger: "deadline" | "resumed") => {
      try {
        if (!eligible()) return cancel();
        if (trigger === "deadline" && wait) {
          // A temporary storage failure must not strand an otherwise idle session.
          const next = await this.recovery.claimRetry(wait, controller.signal).catch(() => Date.now() + 60_000);
          // A notification or user input may have won the race while we held the election.
          if (!eligible()) return cancel();
          if (next !== undefined) return arm(next);
        }
        cancel();
        if (retry.reason === "quota") this.pi.sendMessage(quotaContinue(retry.failedRevision), { triggerTurn: true });
        else this.pi.sendUserMessage("continue");
      } catch {
        // SDK disposal can invalidate the context without a session_shutdown event.
        cancel();
      }
    };
    const arm = (deadline: number) => {
      timer = setTimeout(() => attempt("deadline"), Math.max(0, deadline - Date.now())).unref();
    };
    session.cancelTimer = cancel;
    arm(at);
    if (wait) {
      unwatch = this.recovery.watchQuota((quota) => {
        if (quota?.id !== wait.id) void attempt("resumed");
      });
    }
    if (ctx.mode === "tui") {
      unsubscribe = ctx.ui.onTerminalInput((data) => {
        if (!matchesKey(data, Key.escape)) return;
        cancel();
        ctx.ui.notify("Automatic continue cancelled.", "info");
      });
    }
    const action = wait ? "Quota check" : "Automatic continue";
    const when = wait && ctx.mode === "tui" ? "scheduled" : `at ${new Date(at).toLocaleTimeString()}`;
    ctx.ui.notify(`${action} ${when}.${unsubscribe ? " Press Escape to cancel." : ""}`, "warning");
  }

  dispose(ctx: ExtensionContext): void {
    this.cancel(ctx);
    if (this.sessions.get(ctx.sessionManager) === this.sender) this.sender = undefined;
    this.sessions.delete(ctx.sessionManager);
  }

  wrap(ctx: ExtensionContext, ownerSignal: AbortSignal): StreamWrapper {
    return (stream) => (model, context, options) => {
      if (!isNativePoolModel(model)) {
        return stream(model, context, options);
      }
      const session = this.session(ctx);
      const inputRevision = session.inputRevision;
      return lazyStream(model, async () => {
        const signal = options?.signal ? AbortSignal.any([ownerSignal, options.signal]) : ownerSignal;
        const previous = session.tail;
        let release!: () => void;
        session.tail = new Promise<void>((resolve) => {
          release = resolve;
        });
        let ready: OpenAIRequestAuth;
        try {
          await previous;
          signal.throwIfAborted();
          ready = await this.prepare(ctx, signal, model);
        } finally {
          release();
        }
        signal.throwIfAborted();
        if (!this.current(ctx)) throw new Error("Accounts session was replaced before the request.");
        const crossProvider = ready.targetProvider !== model.provider;
        const headers: Record<string, string | null> = {};
        for (const [name, value] of Object.entries(options?.headers ?? {})) {
          const lower = name.toLowerCase();
          if (lower === "authorization") {
            if (value !== `Bearer ${options?.apiKey}`) {
              throw new Error("OpenAI request authentication conflicts with the shared selection.");
            }
            if (!crossProvider && ready.auth.apiKey) headers.Authorization = `Bearer ${ready.auth.apiKey}`;
            continue;
          }
          if (crossProvider && (lower === "chatgpt-account-id" || lower === "openai-beta")) continue;
          headers[name] = value;
        }
        for (const [name, value] of Object.entries(ready.auth.headers ?? {})) {
          headers[name] = value;
        }
        const next: SimpleStreamOptions = { ...options, apiKey: ready.auth.apiKey, headers, signal };
        const dispatch = crossProvider ? ready.targetStream : stream;
        if (!dispatch) {
          throw new Error(`Shared OpenAI target stream for "${ready.targetProvider}" is unavailable.`);
        }
        const conversation = options?.signal !== undefined && options.signal === ctx.signal;
        if (conversation) {
          session.route = crossProvider ? { source: model.provider, target: ready.targetModel } : undefined;
        }
        const account = ready.selection.account;
        const credential = ready.credential;
        if (account !== null && credential) {
          const round = session.sweep;
          const { retryToken, waitId } = await this.recovery.requestState(ready.selection, signal);
          signal.throwIfAborted();
          if (!this.current(ctx)) throw new Error("Accounts session was replaced before the request.");
          const tracked = this.tracker.wrap(
            ctx,
            { provider: ready.targetProvider, account },
            credential,
            signal,
            () => this.current(ctx) && session.inputRevision === inputRevision,
            async () => {
              if (session.sweep === round) session.sweep = undefined;
              // Only a real agent response counts, not a probe, cache warmup or compaction.
              if (!conversation || !waitId) return;
              try {
                await this.recovery.resume(waitId, ready.selection.revision, signal);
              } catch {
                // Never turn a successful response into a failure. Waiters retain their timer.
              }
            },
            (trigger, sentAt) =>
              this.recover(
                ctx,
                ready.selection,
                ready.targetModel,
                signal,
                trigger,
                conversation ? sentAt : undefined,
                round === undefined ? retryToken : undefined,
                round,
              ),
            conversation && waitId ? (at) => this.recovery.recordSent(waitId, at, signal) : undefined,
          );
          return tracked(dispatch)(ready.targetModel, context, next);
        }
        return dispatch(ready.targetModel, context, next);
      });
    };
  }

  registerLifecycle(): void {
    this.pi.on("input", (event, ctx) => {
      if (event.streamingBehavior) {
        this.cancelRecovery(ctx);
        return;
      }
      this.cancel(ctx, true);
    });
    this.pi.on("agent_end", async ({ messages }, ctx) => {
      const session = this.sessions.get(ctx.sessionManager);
      if (!session) return;
      const last = messages.at(-1);
      if (last?.role !== "assistant" || (last.stopReason !== "error" && last.stopReason !== "aborted")) {
        session.retry = undefined;
      } else if (
        last.stopReason === "aborted" ||
        isAccountLockError(last.errorMessage) ||
        ABORTED_MESSAGE.test(last.errorMessage ?? "")
      ) {
        session.retry ??= { reason: "interrupted" };
      }
      if (!session.route) return;
      const { source, target } = session.route;
      session.route = undefined;
      if (
        ctx.model?.provider !== source ||
        ctx.model.id !== target.id ||
        last?.role !== "assistant" ||
        last.provider !== target.provider ||
        last.model !== target.id ||
        !(isContextOverflow(last, target.contextWindow) || isRecoverableLength(last, target.maxTokens)) ||
        this.pi.getSettings().compaction?.enabled === false
      )
        return;
      // Pi only recovers a failed request on the current model. Keep the physical
      // response intact and let Pi compact and retry with its actual limits.
      const level = this.pi.getThinkingLevel();
      if (await this.pi.setModel(target)) this.pi.setThinkingLevel(level);
    });
    this.pi.on("agent_settled", ({ aborted }, ctx) => {
      const session = this.sessions.get(ctx.sessionManager);
      if (!session) return;
      session.sweep = undefined;
      const retry = session.retry;
      session.retry = undefined;
      if (!retry || (aborted && retry.reason !== "activation-lock") || !this.current(ctx)) return;
      this.schedule(ctx, session, retry);
    });
    this.pi.on("session_compact_failed", (event, ctx) => {
      const session = this.sessions.get(ctx.sessionManager);
      if (session) session.compactionFailed = event.reason !== "manual" && !event.aborted;
    });
    this.pi.on("agent_before_settle", (event, ctx) => {
      const session = this.sessions.get(ctx.sessionManager);
      const pending = session?.pending;
      if (!session || !pending) return;
      session.pending = undefined;
      try {
        const result = pending.outcome;
        if (
          !result ||
          !this.current(ctx) ||
          pending.controller.signal.aborted ||
          ctx.signal?.aborted ||
          (event.outcome !== "error" && !session.compactionFailed) ||
          event.outcome === "aborted" ||
          event.context.pendingMessages.length > 0
        )
          return;
        session.compactionFailed = false;
        if (result.status === "stopped") {
          if (result.retry === "locked") session.retry = { reason: "interrupted" };
          else session.retry = { reason: "quota", failedRevision: pending.revision, wait: result.wait };
          ctx.ui.notify(result.message, "warning");
          return;
        }
        // This transaction is synchronous and bounded. User cancellation cannot race an
        // await here and leave a continue queued after Escape cancelled the boundary.
        if (this.snapshot()?.revision !== result.revision || session.sent === pending.revision) return;
        session.sent = pending.revision;
        // Pi commits this boundary message atomically and converts its literal content
        // to a user message for inference. No fire-and-forget sendUserMessage race, no
        // agent_end/notification-only agent_settled actions, and no tool/prompt replay.
        return {
          entries: [...event.entries, { type: "custom_message" as const, ...quotaContinue(pending.revision) }],
          continue: true,
        };
      } catch {
        if (this.current(ctx) && !pending.controller.signal.aborted)
          ctx.ui.notify("OpenAI recovery could not complete safely. No continue was sent.", "error");
      }
    });
  }
}
