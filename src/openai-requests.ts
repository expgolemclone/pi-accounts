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
import type { AccountStore, StoredCredential } from "./account-store.ts";
import type { AccountProviderAdapter, AccountProviderId } from "./oauth.ts";
import { probeAccount } from "./quota-probe.ts";
import type { QuotaRecovery, RecoveryResult } from "./quota-recovery.ts";
import { isNativePoolModel, QuotaTracker, type StreamWrapper } from "./quota-tracking.ts";
import type { OpenAIPoolProviderId, SharedSelection } from "./shared-selection.ts";

export type OpenAIRequestAuth = {
  selection: SharedSelection;
  credential?: StoredCredential;
  auth: ModelAuth;
  targetProvider: OpenAIPoolProviderId;
  targetModel: Model<Api>;
  targetStream?: ProviderStreams["streamSimple"];
};

type Pending = { revision: string; controller: AbortController; outcome?: RecoveryResult; completion?: Promise<void> };
type SessionRequests = {
  tail: Promise<void>;
  pending?: Pending;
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
    this.tracker = new QuotaTracker(
      store,
      (ctx, selection, model, signal, retryToken, round) =>
        this.recover(ctx, selection, model, signal, retryToken, round),
      (ctx, round) => {
        const session = this.sessions.get(ctx.sessionManager);
        if (session && session.sweep === round) session.sweep = undefined;
      },
    );
  }

  private async recover(
    ctx: ExtensionContext,
    selection: SharedSelection,
    model: Model<Api>,
    signal: AbortSignal,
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
    ctx.ui.notify("Checking saved OpenAI and Codex accounts for automatic recovery.", "warning");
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

  cancel(ctx: ExtensionContext, resetSweep = false): void {
    const session = this.sessions.get(ctx.sessionManager);
    session?.pending?.controller.abort();
    if (session) {
      session.pending = undefined;
      session.compactionFailed = false;
      if (resetSweep) session.sweep = undefined;
      session.inputRevision++;
    }
  }

  /** Reset the old recovery without invalidating a request still preparing its credentials. */
  cancelRecovery(ctx: ExtensionContext): void {
    const session = this.sessions.get(ctx.sessionManager);
    session?.pending?.controller.abort();
    if (session) {
      session.pending = undefined;
      session.compactionFailed = false;
      session.sweep = undefined;
    }
  }

  dispose(ctx: ExtensionContext): void {
    this.cancel(ctx);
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
        if (options?.signal && options.signal === ctx.signal) {
          session.route = crossProvider ? { source: model.provider, target: ready.targetModel } : undefined;
        }
        const account = ready.selection.account;
        const credential = ready.credential;
        if (account !== null && credential) {
          const round = session.sweep;
          const retryToken = round === undefined ? await this.recovery.retryToken(ready.selection, signal) : undefined;
          signal.throwIfAborted();
          if (!this.current(ctx)) throw new Error("Accounts session was replaced before the request.");
          const tracked = this.tracker.wrap(
            ctx,
            { provider: ready.targetProvider, account },
            credential,
            signal,
            ready.selection,
            () => this.current(ctx) && session.inputRevision === inputRevision,
            retryToken,
            round,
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
      if (!session?.route) return;
      const { source, target } = session.route;
      session.route = undefined;
      const last = messages.at(-1);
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
    this.pi.on("agent_settled", (_event, ctx) => {
      const session = this.sessions.get(ctx.sessionManager);
      if (session) session.sweep = undefined;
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
          entries: [
            ...event.entries,
            {
              type: "custom_message" as const,
              customType: "accounts:quota-continue",
              content: "continue",
              display: true,
              details: { failedRevision: pending.revision },
            },
          ],
          continue: true,
        };
      } catch {
        if (this.current(ctx) && !pending.controller.signal.aborted)
          ctx.ui.notify("OpenAI recovery could not complete safely. No continue was sent.", "error");
      }
    });
  }
}
