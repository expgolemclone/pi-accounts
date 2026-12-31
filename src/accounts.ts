import { randomUUID } from "node:crypto";
import type { ExtensionAPI, ExtensionCommandContext, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { type AccountActivationOutcome, type ActivateAccount, createAccountActivation } from "./account-activation.ts";
import {
  type PersistSelection,
  type ProviderSessionState,
  SessionSelectionOwner,
  type SyncProvider,
} from "./account-session.ts";
import {
  AccountStore,
  defineOwn,
  getOwnCredential,
  normalizeStoredCredential,
  parseAccountName,
  type StoredCredential,
  setEdgeLink,
} from "./account-store.ts";
import { registerAccountsProtocol } from "./accounts-protocol.ts";
import { completeGitHubCommand } from "./github/actions.ts";
import {
  type AccountProviderAdapter,
  type AccountProviderId,
  createBuiltinProviderAdapters,
  loginWithOAuthUI,
  SUPPORTED_PROVIDER_IDS,
} from "./oauth.ts";
import {
  parseCredentialReadinessRequest,
  parseCredentialRequest,
  registerOAuthCredentialReadiness,
  registerOAuthCredentialSource,
} from "./oauth-credential-source.ts";
import { OpenAIRequests } from "./openai-requests.ts";
import type { probeAccount } from "./quota-probe.ts";
import { QuotaRecovery } from "./quota-recovery.ts";
import { isNativePoolModel } from "./quota-tracking.ts";
import {
  type EnsureActiveProviderAuthResult,
  notifyRevokedLogin,
  RUNTIME_FAIL_CLOSED_API_KEY,
  RuntimeAuthCoordinator,
  redactTokenText,
} from "./runtime-auth.ts";
import {
  ACCOUNT_SELECTION_ENTRY_TYPE,
  cloneAccountSelections,
  createAccountSelectionEntryData,
  type ProviderAccountSelections,
  restoreAccountSelections,
  setAccountSelection,
} from "./session-selection.ts";
import {
  getPoolCredential,
  isOpenAIPoolProvider,
  OPENAI_POOL_PROVIDERS,
  type OpenAIPoolProviderId,
  OpenAISelection,
  readSharedSelection,
  removeStoredAccount,
  shouldPreconfigureOpenAIPool,
} from "./shared-selection.ts";
import { type AccountStorageBackend, isAccountLockError, LOCK_HELD_MESSAGE } from "./storage.ts";

export {
  ACCOUNTS_FILE,
  AccountStore,
  type AccountsData,
  InMemoryAccountStorageBackend,
  type ProviderAccountsData,
  parseAccountName,
  parseAccountsData,
  type StoredCredential,
} from "./account-store.ts";

export const ACCOUNTS_STATUS_KEY = "accounts";
export const FAIL_CLOSED_API_KEY = RUNTIME_FAIL_CLOSED_API_KEY;
export const DEFAULT_PI_LOGIN_LABEL = "(default pi login)";

export type AccountsDependencies = {
  store?: AccountStore;
  recoveryBackend?: AccountStorageBackend;
  probe?: typeof probeAccount;
  providers?: readonly AccountProviderAdapter[];
  closeCodexWebSockets?: (sessionId?: string) => unknown | Promise<unknown>;
};

export default function accountsExtension(pi: ExtensionAPI, dependencies: AccountsDependencies = {}): void {
  const store = dependencies.store ?? new AccountStore();
  const sharedSelection = new OpenAISelection(store);
  const recovery = new QuotaRecovery(store, sharedSelection, dependencies.recoveryBackend);
  let openaiRequests: OpenAIRequests | undefined;
  const providers = [
    ...(dependencies.providers ??
      createBuiltinProviderAdapters({ closeCodexWebSockets: dependencies.closeCodexWebSockets })),
  ];
  validateProviderSet(providers, dependencies.providers === undefined);
  const adapters = new Map(providers.map((provider) => [provider.id, provider]));
  const openaiPoolProviders = providers.filter((provider) => isOpenAIPoolProvider(provider.id));
  const sessionProviders = providers.filter((provider) => !isOpenAIPoolProvider(provider.id));
  const sessionOwners = new WeakMap<ExtensionContext["sessionManager"], SessionSelectionOwner>();

  if (openaiPoolProviders.length > 0 && process.env.PI_ACCOUNT === undefined) {
    try {
      if (shouldPreconfigureOpenAIPool(store.readSnapshot())) {
        for (const provider of openaiPoolProviders) {
          pi.registerProvider(provider.id, { apiKey: RUNTIME_FAIL_CLOSED_API_KEY });
        }
      }
    } catch {
      // Unreadable or invalid account storage is reported during session_start.
    }
  }

  registerOAuthCredentialSource(pi, [
    {
      offerCredential(data) {
        const request = parseCredentialRequest(data);
        if (!request) return;
        const owner = sessionOwners.get(request.session as ExtensionContext["sessionManager"]);
        const providerId = toProviderId(request.provider);
        if (!owner || !providerId) return;
        owner.providers.get(providerId)?.coordinator.offerCredential(data);
      },
    },
  ]);

  const isOwnerCurrent = (owner: SessionSelectionOwner): boolean =>
    sessionOwners.get(owner.sessionManager) === owner && !owner.signal.aborted;

  const initializeOwner = async (owner: SessionSelectionOwner, ctx: ExtensionContext): Promise<void> => {
    if (sessionProviders.length === 0) return;
    const restored = restoreAccountSelections(ctx.sessionManager.getEntries(), owner.sessionId);
    if (restored.status === "invalid") {
      owner.error = restored.message;
      ctx.ui.notify(
        owner.environmentAccount === undefined
          ? restored.message
          : "The saved session selection is invalid, but PI_ACCOUNT remains active. Unset it and restart Pi to recover via /accounts.",
        owner.environmentAccount === undefined ? "error" : "warning",
      );
      return;
    }
    let selections =
      restored.status === "loaded"
        ? restored.selections
        : cloneAccountSelections(Object.create(null) as ProviderAccountSelections);
    const missingProviders = sessionProviders.filter((provider) => !Object.hasOwn(selections, provider.id));
    if (restored.status === "loaded" && missingProviders.length === 0) {
      owner.selections = selections;
      return;
    }
    try {
      const data = await store.readAsync(owner.signal);
      if (!isOwnerCurrent(owner)) return;
      for (const provider of missingProviders) {
        selections = setAccountSelection(selections, provider.id, data.providers[provider.id]?.active ?? null);
      }
      owner.sessionManager.appendCustomEntry(
        ACCOUNT_SELECTION_ENTRY_TYPE,
        createAccountSelectionEntryData(owner.sessionId, selections),
      );
      if (!isOwnerCurrent(owner)) return;
      owner.selections = selections;
    } catch {
      if (!isOwnerCurrent(owner)) return;
      owner.error =
        "Could not persist this Pi session's account selection. Choose an account or default from /accounts to retry.";
      ctx.ui.notify(
        owner.environmentAccount === undefined
          ? owner.error
          : "Could not persist the saved session selection, but PI_ACCOUNT remains active. Unset it and restart Pi to retry via /accounts.",
        owner.environmentAccount === undefined ? "error" : "warning",
      );
    }
  };

  const startSessionOwner = (ctx: ExtensionContext): SessionSelectionOwner => {
    const previous = sessionOwners.get(ctx.sessionManager);
    if (previous?.sessionId === ctx.sessionManager.getSessionId() && !previous.signal.aborted) return previous;
    if (previous) {
      openaiRequests?.cancel(previous.context);
      void previous.dispose(ctx);
    }
    const environment = readEnvironmentAccount();
    const owner = new SessionSelectionOwner(
      ctx,
      (signal) => {
        // The installed stream outlives every individual activation and request.
        const wrap = openaiRequests?.wrap(ctx, signal);
        return providers.map(
          (provider) =>
            new RuntimeAuthCoordinator(
              provider,
              RUNTIME_FAIL_CLOSED_API_KEY,
              isOpenAIPoolProvider(provider.id) ? wrap : undefined,
            ),
        );
      },
      environment.account,
      environment.error,
    );
    sessionOwners.set(ctx.sessionManager, owner);
    if (openaiRequests && ctx.mode === "tui") {
      // Observe the shared schedule even in idle shells, without arming a local retry.
      const time = (at?: number) => (at === undefined ? "--:--:--" : new Date(at).toTimeString().slice(0, 8));
      let displayed: string | undefined;
      const stop = recovery.watchQuota((wait) => {
        const status = wait && `Quota | Last sent ${time(wait.sentAt)} | Next check ${time(wait.at)}`;
        if (status === displayed) return;
        setStatus(ctx, status, "accounts-quota");
        displayed = status;
      });
      owner.signal.addEventListener("abort", () => {
        stop();
        if (displayed) setStatus(ctx, undefined, "accounts-quota");
      });
    }
    if (owner.environmentError) ctx.ui.notify(owner.environmentError, "error");
    owner.ready = initializeOwner(owner, ctx);
    return owner;
  };

  const ensureSessionOwner = async (ctx: ExtensionContext): Promise<SessionSelectionOwner> => {
    let owner = sessionOwners.get(ctx.sessionManager);
    if (!owner || owner.sessionId !== ctx.sessionManager.getSessionId()) {
      owner = startSessionOwner(ctx);
    }
    await owner.ready;
    return owner;
  };

  const staleResult = (providerId: AccountProviderId): EnsureActiveProviderAuthResult => ({
    status: "inactive",
    providerId,
  });

  const syncProvider: SyncProvider = (providerId, ctx, owner, ownerSignal, model = ctx.model) => {
    const provider = owner.providers.get(providerId);
    if (!provider || !isOwnerCurrent(owner)) return Promise.resolve(staleResult(providerId));
    const adapter = requireAdapter(adapters, providerId);
    const { coordinator } = provider;
    let task!: Promise<EnsureActiveProviderAuthResult>;
    const current = () => isOwnerCurrent(owner) && provider.syncTask === task;
    const replacement = () =>
      provider.syncTask && provider.syncTask !== task ? provider.syncTask : staleResult(providerId);
    task = (async () => {
      const signal = ownerSignal ? AbortSignal.any([owner.signal, ownerSignal]) : owner.signal;
      let selectionError: string | Error | undefined =
        owner.environmentError ?? (owner.environmentAccount === undefined ? owner.error : undefined);
      let selectedAccount = owner.environmentAccount ?? owner.selections[providerId] ?? null;
      let sharedRevision: string | undefined;
      let poolPeerActive = false;
      if (isOpenAIPoolProvider(providerId)) {
        try {
          if (hasEnvironmentSelection(owner)) {
            throw new Error("Shared OpenAI account selection requires PI_ACCOUNT to be unset.");
          }
          const shared = await sharedSelection.ensure(signal);
          if (!current()) return replacement();
          selectedAccount = shared.account !== null && shared.provider === providerId ? shared.account : null;
          poolPeerActive = shared.account !== null && shared.provider !== providerId;
          sharedRevision = shared.revision;
          selectionError = undefined;
        } catch (error) {
          selectionError = error instanceof Error ? error : String(error);
        }
      }
      let result = selectionError
        ? await coordinator.forceFailClosed(ctx, "unknown", selectionError)
        : await coordinator.ensureActive(ctx, store, selectedAccount, Date.now(), signal, poolPeerActive);
      if (!current()) return replacement();
      let resync = false;
      if (result.removedAccount) {
        notifyRevokedLogin(ctx, adapter, hasEnvironmentSelection(owner) ? undefined : result.removedAccount);
        if (sharedRevision) {
          openaiRequests?.cancelRecovery(ctx);
        } else if (!hasEnvironmentSelection(owner) && owner.selections[providerId] === result.removedAccount) {
          try {
            resync = await persistSelection(owner, providerId, null, current);
          } catch {
            // The login is gone, but the session still selects it. Keep the fail-closed override.
            ctx.ui.notify("Could not clear the saved session selection. Choose an account from /accounts.", "error");
          }
        }
      }
      if (sharedRevision && (result.status !== "error" || result.code === "account_not_found")) {
        const latestShared = readSharedSelection(await store.readAsync(signal));
        if (!current()) return replacement();
        if (latestShared?.revision !== sharedRevision) {
          // A revoked login can switch to a provider already visited in this turn, or clear the pool.
          if (result.status === "error" && latestShared?.provider !== providerId) {
            const peer = openaiPoolProviders.find(({ id }) => id !== providerId);
            if (peer) await syncProvider(peer.id, ctx, owner, ownerSignal, model);
          }
          resync = true;
        }
      }
      if (resync) {
        // A chain of rejected grants may already have synced this provider again.
        const next = await (current() ? syncProvider(providerId, ctx, owner, ownerSignal, model) : replacement());
        return result.removedAccount ? { ...next, removedAccount: result.removedAccount } : next;
      }
      let identity: string | undefined;
      if (!current()) return replacement();
      try {
        identity = coordinator.getAppliedAuthIdentity(ctx, result);
        const previousIdentity = provider.appliedIdentity;
        if (previousIdentity !== identity && !(previousIdentity === undefined && identity === "default")) {
          await adapter.invalidateConnections?.(owner.sessionId);
          if (!current()) return replacement();
        }
        provider.appliedIdentity = identity;
      } catch (error) {
        if (!current()) return replacement();
        const credential = await selectedCredential(store, providerId, result, signal);
        if (!current()) return replacement();
        result = await coordinator.forceFailClosed(
          ctx,
          result.status === "inactive" ? "unknown" : result.accountName,
          error,
          credential,
        );
      }
      if (!current()) return replacement();
      coordinator.publishCredentialOffer(ctx, result, identity ?? "");
      provider.result = result;
      if (sharedRevision) provider.appliedSharedRevision = sharedRevision;
      updateStatus(ctx, owner.providers, adapters, model, hasEnvironmentSelection(owner));
      return result;
    })();
    provider.syncTask = task;
    provider.pendingSync = task;
    const clearPending = () => {
      if (provider.pendingSync === task) provider.pendingSync = undefined;
    };
    void task.then(clearPending, clearPending);
    return task;
  };

  const persistSelection: PersistSelection = async (owner, providerId, accountName, isCurrent) => {
    if (!isOwnerCurrent(owner) || !isCurrent() || owner.environmentAccount !== undefined || owner.environmentError) {
      return false;
    }
    const provider = owner.providers.get(providerId);
    if (!provider) return false;
    if (isOpenAIPoolProvider(providerId)) {
      const published = await sharedSelection.select(
        accountName === null ? null : { provider: providerId, account: accountName },
        owner.signal,
        () => isOwnerCurrent(owner) && isCurrent(),
      );
      if (!published || !isOwnerCurrent(owner) || !isCurrent()) return false;
      openaiRequests?.cancel(owner.context, true);
      for (const poolProvider of openaiPoolProviders) {
        const state = owner.providers.get(poolProvider.id);
        if (state) state.selectionRevision++;
      }
      const committedRevision = provider.selectionRevision;
      for (const poolProvider of openaiPoolProviders) {
        if (poolProvider.id === providerId) continue;
        await syncProvider(poolProvider.id, owner.context, owner);
        if (!isOwnerCurrent(owner) || provider.selectionRevision !== committedRevision) return false;
      }
      return true;
    }
    let selections = owner.error
      ? sessionProviders.reduce<ProviderAccountSelections>(
          (current, provider) => setAccountSelection(current, provider.id, null),
          cloneAccountSelections(Object.create(null) as ProviderAccountSelections),
        )
      : owner.selections;
    selections = setAccountSelection(selections, providerId, accountName);
    owner.sessionManager.appendCustomEntry(
      ACCOUNT_SELECTION_ENTRY_TYPE,
      createAccountSelectionEntryData(owner.sessionId, selections),
    );
    if (!isOwnerCurrent(owner) || !isCurrent()) return false;
    owner.selections = selections;
    provider.selectionRevision++;
    owner.error = undefined;
    return true;
  };

  const startupProvider = (
    providerId: AccountProviderId,
    ctx: ExtensionContext,
    owner: SessionSelectionOwner,
  ): Promise<EnsureActiveProviderAuthResult> => {
    const provider = owner.providers.get(providerId);
    if (!provider) return Promise.resolve(staleResult(providerId));
    if (provider.started) return Promise.resolve(provider.result ?? staleResult(providerId));
    if (provider.startupTask) return provider.startupTask;
    const task = syncProvider(providerId, ctx, owner).finally(() => {
      if (!isOwnerCurrent(owner) || provider.startupTask !== task) return;
      provider.startupTask = undefined;
      provider.started = true;
    });
    provider.startupTask = task;
    return task;
  };

  const syncAll = async (ctx: ExtensionContext, owner: SessionSelectionOwner): Promise<void> => {
    for (const provider of providers) {
      if (!isOwnerCurrent(owner)) return;
      const result = await startupProvider(provider.id, ctx, owner);
      if (!isOwnerCurrent(owner)) return;
      if (result.status === "error" && (!hasEnvironmentSelection(owner) || ctx.model?.provider === provider.id)) {
        ctx.ui.notify(
          hasEnvironmentSelection(owner)
            ? `${provider.displayName} account selected by PI_ACCOUNT failed closed. Check that the account exists and its authentication is valid.`
            : `${provider.displayName} account "${result.accountName}" failed closed: ${result.message}`,
          "error",
        );
      }
    }
    if (isOwnerCurrent(owner)) updateStatus(ctx, owner.providers, adapters, ctx.model, hasEnvironmentSelection(owner));
  };

  const waitForCurrentProvider = async (providerId: AccountProviderId, owner: SessionSelectionOwner): Promise<void> => {
    await owner.ready;
    if (!isOwnerCurrent(owner)) return;
    const provider = owner.providers.get(providerId);
    if (!provider) return;
    let pending =
      provider.pendingSync ??
      (provider.started
        ? syncProvider(providerId, owner.context, owner)
        : startupProvider(providerId, owner.context, owner));
    while (true) {
      let rejected = false;
      let failure: unknown;
      try {
        await pending;
      } catch (error) {
        rejected = true;
        failure = error;
      }
      if (!isOwnerCurrent(owner)) return;
      const latest = provider.syncTask;
      if (latest && latest !== pending) {
        pending = latest;
        continue;
      }
      if (rejected) throw failure;
      return;
    }
  };

  const startBackgroundSync = (ctx: ExtensionContext, owner: SessionSelectionOwner): void => {
    void (async () => {
      try {
        await owner.ready;
        if (!isOwnerCurrent(owner)) return;
        await syncAll(ctx, owner);
      } catch (error) {
        if (!isOwnerCurrent(owner)) return;
        try {
          ctx.ui.notify(`Account startup activation failed: ${redactTokenText(errorMessage(error))}`, "error");
        } catch {
          // Detached startup must stay handled if the UI disappears during replacement or reload.
        }
      }
    })();
  };

  if (openaiPoolProviders.length > 0) {
    openaiRequests = new OpenAIRequests(
      pi,
      store,
      recovery,
      adapters,
      async (ctx, signal, model) => {
        const owner = await ensureSessionOwner(ctx);
        for (let attempt = 0; attempt < 8; attempt++) {
          signal.throwIfAborted();
          const ensured = await sharedSelection.ensure(signal);
          if (!isOwnerCurrent(owner)) throw new Error("Accounts session was replaced before request capture.");
          if (ensured.account === null) {
            const candidateProviders: OpenAIPoolProviderId[] = [
              model.provider as OpenAIPoolProviderId,
              ...openaiPoolProviders
                .map((provider) => provider.id as OpenAIPoolProviderId)
                .filter((id) => id !== model.provider),
            ];
            let selectionChanged = false;
            for (const candidateProvider of candidateProviders) {
              if (!adapters.has(candidateProvider)) continue;
              const targetModel =
                candidateProvider === model.provider ? model : ctx.modelRegistry.find(candidateProvider, model.id);
              if (!targetModel || !isNativePoolModel(targetModel, candidateProvider)) continue;
              const result = await syncProvider(candidateProvider, ctx, owner, signal);
              if (!isOwnerCurrent(owner)) throw new Error("Accounts session was replaced before request capture.");
              if (result.status === "error") continue;
              for (const poolProvider of openaiPoolProviders) {
                if (poolProvider.id === candidateProvider) continue;
                if (owner.providers.get(poolProvider.id)?.result?.status === "active") {
                  await syncProvider(poolProvider.id, ctx, owner, signal);
                  if (!isOwnerCurrent(owner)) throw new Error("Accounts session was replaced before request capture.");
                }
              }
              const data = await store.readAsync(signal);
              const selection = readSharedSelection(data);
              if (!selection) throw new Error("Shared OpenAI account selection is unavailable.");
              if (selection.revision !== ensured.revision) {
                selectionChanged = true;
                break;
              }
              if (selection.account !== null) {
                selectionChanged = true;
                break;
              }
              const auth = await ctx.modelRegistry.getApiKeyAndHeaders(targetModel);
              const latest = await store.readAsync(signal);
              signal.throwIfAborted();
              if (!isOwnerCurrent(owner)) throw new Error("Accounts session was replaced before request capture.");
              if (readSharedSelection(latest)?.revision !== selection.revision) {
                selectionChanged = true;
                break;
              }
              if (auth.ok && auth.apiKey && auth.apiKey !== RUNTIME_FAIL_CLOSED_API_KEY) {
                const targetStream =
                  candidateProvider === model.provider
                    ? undefined
                    : owner.providers.get(candidateProvider)?.coordinator.getBaseStream();
                return {
                  selection,
                  credential: undefined,
                  auth,
                  targetProvider: candidateProvider,
                  targetModel,
                  targetStream,
                };
              }
            }
            if (selectionChanged) continue;
            throw new Error("No built-in OpenAI login is configured. Choose an account from /accounts or run /login.");
          }
          const targetProvider: OpenAIPoolProviderId = ensured.provider;
          if (!adapters.has(targetProvider)) {
            throw new Error(`Shared OpenAI target provider "${targetProvider}" is unavailable.`);
          }
          const result = await syncProvider(targetProvider, ctx, owner, signal);
          if (!isOwnerCurrent(owner) || result.status === "error") {
            if (result.status === "error" && result.locked) throw new Error(LOCK_HELD_MESSAGE);
            throw new Error("Shared OpenAI account activation failed.");
          }
          for (const poolProvider of openaiPoolProviders) {
            if (poolProvider.id === targetProvider) continue;
            if (owner.providers.get(poolProvider.id)?.result?.status === "active") {
              await syncProvider(poolProvider.id, ctx, owner, signal);
              if (!isOwnerCurrent(owner)) throw new Error("Accounts session was replaced before request capture.");
            }
          }
          const data = await store.readAsync(signal);
          const selection = readSharedSelection(data);
          if (!selection) throw new Error("Shared OpenAI account selection is unavailable.");
          if (selection.revision !== ensured.revision) continue;
          if (
            selection.account !== (result.status === "active" ? result.accountName : null) ||
            (selection.account !== null && selection.provider !== targetProvider)
          ) {
            continue;
          }
          const credential = selection.account === null ? undefined : getPoolCredential(data, selection);
          if (selection.account !== null && !credential) {
            throw new Error("Shared OpenAI account no longer exists.");
          }
          const targetModel =
            targetProvider === model.provider ? model : ctx.modelRegistry.find(targetProvider, model.id);
          if (!targetModel || !isNativePoolModel(targetModel, targetProvider)) {
            throw new Error(
              `${requireAdapter(adapters, targetProvider).displayName} account "${selection.account}" does not support model "${model.id}".`,
            );
          }
          const auth = await ctx.modelRegistry.getApiKeyAndHeaders(targetModel);
          const latest = await store.readAsync(signal);
          signal.throwIfAborted();
          if (!isOwnerCurrent(owner)) throw new Error("Accounts session was replaced before request capture.");
          if (readSharedSelection(latest)?.revision !== selection.revision) continue;
          if (
            credential &&
            selection.account !== null &&
            JSON.stringify(getPoolCredential(latest, selection)) !== JSON.stringify(credential)
          ) {
            continue;
          }
          if (
            !auth.ok ||
            auth.apiKey === RUNTIME_FAIL_CLOSED_API_KEY ||
            (credential && auth.apiKey !== credential.access)
          ) {
            throw new Error("Shared OpenAI account authentication conflicts with the effective request.");
          }
          const targetStream =
            targetProvider === model.provider
              ? undefined
              : owner.providers.get(targetProvider)?.coordinator.getBaseStream();
          return { selection, credential, auth, targetProvider, targetModel, targetStream };
        }
        throw new Error("Shared OpenAI selection kept changing; no request was sent.");
      },
      (ctx) => {
        const owner = sessionOwners.get(ctx.sessionManager);
        return owner !== undefined && isOwnerCurrent(owner);
      },
      () => readSharedSelection(store.readSnapshot()),
      dependencies.probe,
    );
    openaiRequests.registerLifecycle();
  }

  registerOAuthCredentialReadiness(pi, [
    {
      waitForCredential(data) {
        const request = parseCredentialReadinessRequest(data);
        if (!request) return;
        const owner = sessionOwners.get(request.session as ExtensionContext["sessionManager"]);
        const providerId = toProviderId(request.provider);
        if (!owner || !providerId) return;
        const pending = waitForCurrentProvider(providerId, owner);
        try {
          request.waitUntil(pending);
        } catch {
          void pending.catch(() => undefined);
        }
      },
    },
  ]);

  const activateAccount = createAccountActivation(
    store,
    adapters,
    (session) => sessionOwners.get(session as ExtensionContext["sessionManager"]),
    isOwnerCurrent,
    persistSelection,
    syncProvider,
  );

  registerAccountsProtocol(
    pi,
    async () => {
      const data = await store.readAsync();
      return {
        providers: providers.map((adapter) => {
          const state = data.providers[adapter.id];
          return {
            providerId: adapter.id,
            displayName: adapter.displayName,
            accounts: Object.entries(state?.accounts ?? {}).map(([name, credential]) => ({
              name,
              kind: credential.type,
            })),
            ...(state?.active ? { defaultAccount: state.active } : {}),
          };
        }),
      };
    },
    async (request) => {
      const result = await activateAccount(request);
      if (result.status !== "error") return result;
      return {
        status: result.status,
        providerId: result.providerId,
        accountName: result.accountName,
        code: result.code,
      };
    },
  );

  pi.registerCommand(
    "accounts",
    createAccountCommand(
      store,
      adapters,
      syncProvider,
      activateAccount,
      ensureSessionOwner,
      openaiPoolProviders,
      (owner) => {
        openaiRequests?.cancel(owner.context, true);
      },
      (owner) => ({
        signal: owner.signal,
        isCurrent: () => isOwnerCurrent(owner),
      }),
    ),
  );

  pi.on("session_start", (_event, ctx) => {
    const owner = startSessionOwner(ctx);
    openaiRequests?.bind(ctx);
    startBackgroundSync(ctx, owner);
  });

  pi.on("model_select", async (event, ctx) => {
    const owner = await ensureSessionOwner(ctx);
    if (!isOwnerCurrent(owner)) return;
    const providerId = toProviderId(event.model.provider);
    if (providerId && isOpenAIPoolProvider(providerId)) {
      let currentResult: EnsureActiveProviderAuthResult | undefined;
      for (const poolProvider of openaiPoolProviders) {
        if (!isOwnerCurrent(owner)) return;
        const result = await syncProvider(poolProvider.id, ctx, owner, undefined, event.model);
        if (poolProvider.id === providerId) currentResult = result;
      }
      if (isOwnerCurrent(owner) && currentResult?.status === "error" && hasEnvironmentSelection(owner)) {
        ctx.ui.notify(
          `${requireAdapter(adapters, providerId).displayName} account selected by PI_ACCOUNT failed closed. Check that the account exists and its authentication is valid.`,
          "error",
        );
      }
    } else if (providerId) {
      const result = await syncProvider(providerId, ctx, owner, undefined, event.model);
      if (isOwnerCurrent(owner) && result.status === "error" && hasEnvironmentSelection(owner)) {
        ctx.ui.notify(
          `${requireAdapter(adapters, providerId).displayName} account selected by PI_ACCOUNT failed closed. Check that the account exists and its authentication is valid.`,
          "error",
        );
      }
    } else updateStatus(ctx, owner.providers, adapters, event.model, hasEnvironmentSelection(owner));
  });

  pi.on("input", async (event, ctx) => {
    if (event.streamingBehavior) return;
    const providerId = toProviderId(ctx.model?.provider);
    if (!providerId) return;
    const owner = sessionOwners.get(ctx.sessionManager);
    if (!owner) return;
    const poolRequest = isOpenAIPoolProvider(providerId);
    const targetIds: AccountProviderId[] = poolRequest
      ? openaiPoolProviders.map((provider) => provider.id)
      : [providerId];
    let latestSharedRevision: string | undefined;
    if (poolRequest && !hasEnvironmentSelection(owner)) {
      try {
        latestSharedRevision = readSharedSelection(store.readSnapshot())?.revision;
      } catch {
        // Storage errors will surface during before_agent_start.
      }
    }
    // Pi validates authentication before before_agent_start. Join pending activation
    // and adopt cross-process OpenAI pool changes before Pi touches auth.json.
    for (const id of targetIds) {
      const provider = owner.providers.get(id);
      if (!provider) continue;
      if (!provider.started || provider.pendingSync) {
        await waitForCurrentProvider(id, owner);
      } else if (
        poolRequest &&
        latestSharedRevision !== undefined &&
        provider.appliedSharedRevision !== latestSharedRevision
      ) {
        await syncProvider(id, ctx, owner);
      }
    }
  });

  pi.on("before_agent_start", async (_event, ctx) => {
    // Preflight compaction may recover before this new user run. It already
    // proceeds under the replacement and must not acquire an extra continue.
    openaiRequests?.cancel(ctx);
    const owner = await ensureSessionOwner(ctx);
    for (const provider of owner.providers.values()) provider.abortTurn = undefined;
    if (!isOwnerCurrent(owner)) return;
    const providerId = toProviderId(ctx.model?.provider);
    if (!providerId) return;
    try {
      const poolRequest = isOpenAIPoolProvider(providerId);
      const targetIds: AccountProviderId[] = poolRequest
        ? openaiPoolProviders.map((provider) => provider.id)
        : [providerId];
      for (const id of targetIds) {
        if (owner.providers.get(id)?.started) await syncProvider(id, ctx, owner);
        else await startupProvider(id, ctx, owner);
        if (!isOwnerCurrent(owner)) return;
      }
      // Refresh may have removed the original target and activated a different provider.
      const shared =
        poolRequest && !hasEnvironmentSelection(owner) ? await sharedSelection.ensure(owner.signal) : undefined;
      if (!isOwnerCurrent(owner)) return;
      const id = shared?.provider ?? providerId;
      const currentProvider = owner.providers.get(providerId);
      const target = owner.providers.get(id);
      if (!currentProvider || !target) return;
      const result = target.result;
      if (result?.status === "error") currentProvider.abortTurn = result.locked ? "locked" : "blocked";
      if (result?.status === "active" && ctx.model && !target.coordinator.isModelAvailable(ctx.model.id)) {
        currentProvider.abortTurn = "blocked";
        ctx.ui.notify(
          hasEnvironmentSelection(owner)
            ? `${requireAdapter(adapters, id).displayName} model ${ctx.model.id} is not available to the account selected by PI_ACCOUNT.`
            : `${requireAdapter(adapters, id).displayName} model ${ctx.model.id} is not available to account "${result.accountName}".`,
          "error",
        );
      }
    } catch (error) {
      const provider = owner.providers.get(providerId);
      if (provider) provider.abortTurn = isAccountLockError(error) ? "locked" : "blocked";
      throw error;
    }
  });

  pi.on("turn_start", (_event, ctx) => {
    const owner = sessionOwners.get(ctx.sessionManager);
    if (!owner || !isOwnerCurrent(owner)) return;
    const providerId = toProviderId(ctx.model?.provider);
    const provider = providerId ? owner.providers.get(providerId) : undefined;
    if (isOpenAIPoolProvider(providerId)) openaiRequests?.beginTurn(ctx, provider?.abortTurn === "locked");
    if (!provider?.abortTurn) return;
    provider.abortTurn = undefined;
    ctx.abort();
  });

  pi.on("session_shutdown", async (_event, ctx) => {
    const owner = sessionOwners.get(ctx.sessionManager);
    if (!owner) {
      setStatus(ctx, undefined);
      return;
    }
    sessionOwners.delete(ctx.sessionManager);
    openaiRequests?.dispose(ctx);
    await owner.dispose(ctx, true);
    setStatus(ctx, undefined);
  });
}

function createAccountCommand(
  store: AccountStore,
  adapters: Map<AccountProviderId, AccountProviderAdapter>,
  syncProvider: SyncProvider,
  activateAccount: ActivateAccount,
  ensureSessionOwner: (ctx: ExtensionContext) => Promise<SessionSelectionOwner>,
  openaiPoolProviders: readonly AccountProviderAdapter[],
  cancelOpenAIRequests: (owner: SessionSelectionOwner) => void,
  getMenuOwner: (owner: SessionSelectionOwner) => { signal: AbortSignal; isCurrent(): boolean },
) {
  return {
    description: "Manage OAuth accounts. Use /accounts repair for Edge sign-in or /accounts github to share logins.",
    getArgumentCompletions: (prefix: string) => {
      const github = completeGitHubCommand(prefix);
      return process.platform === "win32" && "repair".startsWith(prefix)
        ? [
            { value: "repair", label: "repair", description: "Sign in again in a dedicated Edge profile" },
            ...(github ?? []),
          ]
        : github;
    },
    handler: async (args: string, ctx: ExtensionCommandContext) => {
      const owner = await ensureSessionOwner(ctx);
      const menuOwner = getMenuOwner(owner);
      if (!menuOwner.isCurrent()) return;
      const command = args.trim().replace(/\s+/g, " ");
      const repair = command === "repair" || command.startsWith("repair ");
      if (repair || command === "github" || command.startsWith("github ")) {
        if (menuOwner.isCurrent()) {
          const previousRevision = readSharedSelectionSnapshot(store);
          if (repair) {
            if (hasEnvironmentSelection(owner))
              return ctx.ui.notify("Unset PI_ACCOUNT before repairing an OpenAI login.", "warning");
            try {
              const { repairLogin } = await import("./edge-repair.ts");
              await repairLogin(ctx, store, openaiPoolProviders, menuOwner.signal, command.slice(7));
            } catch {
              if (menuOwner.isCurrent())
                ctx.ui.notify(
                  "Repair stopped. Check the login and close its Edge window. Run Pi without elevation if gsudo is unavailable.",
                  "error",
                );
              return;
            }
          } else {
            const { runGitHubCommand } = await import("./github/menu.ts");
            await runGitHubCommand(command, ctx, store, menuOwner.signal);
          }
          if (
            menuOwner.isCurrent() &&
            !hasEnvironmentSelection(owner) &&
            readSharedSelectionSnapshot(store) !== previousRevision
          ) {
            cancelOpenAIRequests(owner);
            for (const poolProvider of openaiPoolProviders) {
              await syncProvider(poolProvider.id, ctx, owner, menuOwner.signal);
              if (!menuOwner.isCurrent()) break;
            }
          }
        }
        return;
      }
      const { showAccountsMenu } = await import("./account-menu.ts");
      if (!menuOwner.isCurrent()) return;
      await showAccountsMenu(
        ctx,
        store,
        adapters,
        owner,
        {
          login: (adapter, name, signal, isCurrent) =>
            loginAccount(ctx, store, adapter, name, signal, syncProvider, activateAccount, owner, isCurrent),
          switch: (adapter, name, signal, isCurrent) =>
            switchAccount(ctx, adapter, name, signal, activateAccount, owner, isCurrent),
          remove: (adapter, name, signal, isCurrent) =>
            removeAccount(
              ctx,
              store,
              adapters,
              adapter,
              name,
              signal,
              syncProvider,
              activateAccount,
              owner,
              isCurrent,
              openaiPoolProviders,
              cancelOpenAIRequests,
            ),
        },
        menuOwner,
      );
    },
  };
}

async function loginAccount(
  ctx: ExtensionCommandContext,
  store: AccountStore,
  adapter: AccountProviderAdapter,
  nameArg: string,
  signal: AbortSignal,
  syncProvider: SyncProvider,
  activateAccount: ActivateAccount,
  session: SessionSelectionOwner,
  isCurrent: () => boolean,
): Promise<void> {
  const parsed = parseAccountName(nameArg);
  if (!parsed.ok) return ctx.ui.notify(parsed.error, "warning");
  if (isDefaultPiLoginArg(parsed.name)) {
    ctx.ui.notify('"default" is reserved for Pi\'s built-in login.', "warning");
    return;
  }
  if (!ctx.hasUI) {
    ctx.ui.notify("Account login requires interactive UI.", "error");
    return;
  }
  const state = await store.readProviderAsync(adapter.id);
  if (!isCurrent()) return;
  const existing = getOwnCredential(state.accounts, parsed.name);
  if (existing) {
    const confirmed = await ctx.ui.confirm(
      "Replace account",
      existing.piAccountsGitHub === undefined
        ? `${adapter.displayName} account "${parsed.name}" already exists. Replace it?`
        : `Replace "${parsed.name}" on this PC? Run /accounts github push to update the shared login.`,
    );
    if (!confirmed || !isCurrent()) return;
  }
  ctx.ui.notify(`Starting ${adapter.displayName} login for "${parsed.name}".`, "info");
  let credentialSaved = false;
  try {
    let credential = normalizeStoredCredential(await loginWithOAuthUI(ctx, adapter, signal), parsed.name);
    if (!isCurrent()) return;
    if (isOpenAIPoolProvider(adapter.id)) credential = { ...credential, piAccountsGeneration: randomUUID() };
    await store.updateProvider(adapter.id, (state) => {
      if (!isCurrent()) return state;
      setEdgeLink(state, parsed.name);
      return { ...state, accounts: defineOwn(state.accounts, parsed.name, credential) };
    });
    if (!isCurrent()) return;
    credentialSaved = true;
    const result = hasEnvironmentSelection(session)
      ? await syncProvider(adapter.id, ctx, session, signal)
      : await activateAccount({
          session: session.sessionManager,
          provider: adapter.id,
          account: parsed.name,
          signal,
          isCurrent,
        });
    if (!isCurrent() || result.removedAccount === parsed.name) return;
    ctx.ui.notify(
      hasEnvironmentSelection(session)
        ? `Saved ${adapter.displayName} account "${parsed.name}". PI_ACCOUNT still controls this process's selection.${result.status === "error" ? " Authentication failed closed; check the selected account." : ""}`
        : formatActivationMessage("Logged in", adapter, parsed.name, result),
      result.status === "error" ? "error" : "info",
    );
  } catch (error) {
    if (!isCurrent()) return;
    const message = redactTokenText(errorMessage(error));
    ctx.ui.notify(
      credentialSaved
        ? `${adapter.displayName} account "${parsed.name}" was saved, but this session could not select it: ${message}`
        : `${adapter.displayName} login failed: ${message}`,
      "error",
    );
  }
}

async function switchAccount(
  ctx: ExtensionCommandContext,
  adapter: AccountProviderAdapter,
  name: string,
  signal: AbortSignal,
  activateAccount: ActivateAccount,
  session: SessionSelectionOwner,
  isCurrent: () => boolean,
): Promise<void> {
  if (!isCurrent()) return;
  const account = name === "default" ? null : name;
  const result = await activateAccount({
    session: session.sessionManager,
    provider: adapter.id,
    account,
    signal,
    isCurrent,
  });
  if (!isCurrent() || result.removedAccount === name) return;
  if (result.status === "error" && result.code === "account_not_found") {
    ctx.ui.notify(`${adapter.displayName} account "${name}" was not found.`, "warning");
  } else if (result.status === "error" && result.code === "store_unavailable") {
    ctx.ui.notify(
      `Could not save ${adapter.displayName} selection for this session: ${result.message ?? result.code}`,
      "error",
    );
  } else if (account === null && result.status === "inactive") {
    ctx.ui.notify(`Using default Pi ${adapter.displayName} login.`, "info");
  } else if (account === null && result.status === "error" && result.code !== "activation_superseded") {
    ctx.ui.notify(
      `Could not restore default Pi ${adapter.displayName} login; requests will fail closed: ${result.message ?? result.code}`,
      "error",
    );
  } else if (
    result.status === "active" &&
    isOpenAIPoolProvider(adapter.id) &&
    ctx.model &&
    isNativePoolModel(ctx.model) &&
    adapter.id !== ctx.model.provider &&
    (() => {
      const targetModel = ctx.modelRegistry.find(adapter.id, ctx.model.id);
      return !targetModel || !isNativePoolModel(targetModel, adapter.id);
    })()
  ) {
    ctx.ui.notify(
      `Activated ${adapter.displayName} account "${name}", but current model "${ctx.model.id}" is not supported by ${adapter.displayName}. Switch models to use it.`,
      "warning",
    );
  } else {
    ctx.ui.notify(
      formatActivationMessage("Activated", adapter, name, result),
      result.status === "active" ? "info" : "error",
    );
  }
}

async function removeAccount(
  ctx: ExtensionCommandContext,
  store: AccountStore,
  adapters: Map<AccountProviderId, AccountProviderAdapter>,
  adapter: AccountProviderAdapter,
  nameArg: string,
  signal: AbortSignal,
  syncProvider: SyncProvider,
  activateAccount: ActivateAccount,
  session: SessionSelectionOwner,
  isCurrent: () => boolean,
  openaiPoolProviders: readonly AccountProviderAdapter[],
  cancelOpenAIRequests: (owner: SessionSelectionOwner) => void,
): Promise<void> {
  if (!isCurrent()) return;
  const parsed = parseAccountName(nameArg);
  if (!parsed.ok) return ctx.ui.notify(parsed.error, "warning");
  let removed = false;
  let nextPoolSelection: ReturnType<typeof readSharedSelection>;
  try {
    await store.updateAsync(async (data) => {
      if (!isCurrent()) return data;
      const outcome = removeStoredAccount(data, adapter.id, parsed.name);
      removed = outcome.removed;
      nextPoolSelection = outcome.nextSelection;
      return outcome.data;
    }, signal);
  } catch {
    if (isCurrent()) ctx.ui.notify("Could not remove the account. Check account storage and try again.", "error");
    return;
  }
  if (!isCurrent()) return;
  if (!removed) {
    ctx.ui.notify(`${adapter.displayName} account "${parsed.name}" was not found.`, "warning");
    return;
  }
  if (hasEnvironmentSelection(session)) {
    if (session.environmentAccount === parsed.name) {
      const result = await syncProvider(adapter.id, ctx, session, signal);
      if (!isCurrent()) return;
      ctx.ui.notify(
        `Removed ${adapter.displayName} account "${parsed.name}". PI_ACCOUNT still selects this name; ${result.status === "error" ? "requests will fail closed until the account is restored or Pi is restarted without PI_ACCOUNT." : "check the effective selection."}`,
        result.status === "error" ? "error" : "warning",
      );
    } else {
      ctx.ui.notify(
        `Removed ${adapter.displayName} account "${parsed.name}". PI_ACCOUNT still controls this process.`,
        "info",
      );
    }
    return;
  }
  const removedSelection = isOpenAIPoolProvider(adapter.id)
    ? nextPoolSelection !== undefined
    : !session.error && session.selections[adapter.id] === parsed.name;
  if (removedSelection) {
    // OpenAI pool deletion already atomically replaced its shared selection under the store lock.
    // Reconcile that selection instead of publishing over another process's newer choice.
    if (isOpenAIPoolProvider(adapter.id)) {
      cancelOpenAIRequests(session);
      const nextProvider = nextPoolSelection?.provider;
      const orderedProviders = nextProvider
        ? [
            ...openaiPoolProviders.filter((provider) => provider.id !== nextProvider),
            ...openaiPoolProviders.filter((provider) => provider.id === nextProvider),
          ]
        : openaiPoolProviders;
      let failedResult: EnsureActiveProviderAuthResult | undefined;
      for (const poolProvider of orderedProviders) {
        const result = await syncProvider(poolProvider.id, ctx, session, signal);
        if (!isCurrent()) return;
        if (result.status === "error") failedResult ??= result;
      }
      if (failedResult?.status === "error") {
        ctx.ui.notify(
          `Removed ${adapter.displayName} account "${parsed.name}", but replacement auth activation failed closed: ${failedResult.message}`,
          "error",
        );
        return;
      }
      const active = openaiPoolProviders
        .map(({ id }) => session.providers.get(id)?.result)
        .find((entry) => entry?.status === "active");
      if (active) {
        const nextName = requireAdapter(adapters, active.providerId).displayName;
        ctx.ui.notify(
          `Removed ${adapter.displayName} account "${parsed.name}". Switched to ${nextName} account "${active.accountName}".`,
          "info",
        );
        return;
      }
    } else {
      const result = await activateAccount({
        session: session.sessionManager,
        provider: adapter.id,
        account: null,
        signal,
        isCurrent,
      });
      if (result.status === "error" && result.code === "store_unavailable") {
        await syncProvider(adapter.id, ctx, session, signal);
        if (isCurrent())
          ctx.ui.notify(
            `Removed ${adapter.displayName} account "${parsed.name}", but this session could not save its default selection and will fail closed: ${result.message}`,
            "error",
          );
        return;
      }
      if (!isCurrent()) return;
      if (result.status === "error") {
        ctx.ui.notify(
          `Removed ${adapter.displayName} account "${parsed.name}", but default auth restoration failed closed: ${result.message}`,
          "error",
        );
        return;
      }
    }
  }
  ctx.ui.notify(`Removed ${adapter.displayName} account "${parsed.name}".`, "info");
}

function validateProviderSet(providers: readonly AccountProviderAdapter[], requireAll: boolean): void {
  const ids = new Set<AccountProviderId>();
  for (const provider of providers) {
    if (ids.has(provider.id)) throw new Error(`Duplicate account provider: ${provider.id}`);
    ids.add(provider.id);
  }
  if (!requireAll) return;
  for (const id of SUPPORTED_PROVIDER_IDS) {
    if (!ids.has(id)) throw new Error(`Missing required account provider: ${id}`);
  }
}

function requireAdapter(
  adapters: Map<AccountProviderId, AccountProviderAdapter>,
  providerId: AccountProviderId,
): AccountProviderAdapter {
  const adapter = adapters.get(providerId);
  if (!adapter) throw new Error(`Unsupported account provider: ${providerId}`);
  return adapter;
}

function toProviderId(value: string | undefined): AccountProviderId | undefined {
  return value && isAccountProviderId(value) ? value : undefined;
}

function isAccountProviderId(value: string): value is AccountProviderId {
  return (SUPPORTED_PROVIDER_IDS as readonly string[]).includes(value);
}

function isDefaultPiLoginArg(value: string): boolean {
  const normalized = value.trim().toLowerCase();
  return normalized === "default" || normalized === "--default" || normalized === DEFAULT_PI_LOGIN_LABEL;
}

function formatActivationMessage(
  action: "Logged in" | "Activated",
  adapter: AccountProviderAdapter,
  name: string,
  result: EnsureActiveProviderAuthResult | AccountActivationOutcome,
): string {
  if (result.status === "error" && result.code === "activation_superseded") {
    return `${action} ${adapter.displayName} account "${name}" was superseded before activation.`;
  }
  if (result.status !== "inactive" && result.accountName !== "unknown" && result.accountName !== name) {
    return `${action} ${adapter.displayName} account "${name}" was superseded by "${result.accountName}" before activation.`;
  }
  if (result.status === "error") {
    return `${action} ${adapter.displayName} account "${name}", but authentication failed; requests will fail closed: ${result.message ?? result.code ?? "activation_failed"}`;
  }
  if (result.status === "inactive") {
    return `${action} ${adapter.displayName} account "${name}" was superseded before activation.`;
  }
  return `${action} ${adapter.displayName} account "${name}".`;
}

async function selectedCredential(
  store: AccountStore,
  providerId: AccountProviderId,
  result: EnsureActiveProviderAuthResult,
  signal?: AbortSignal,
): Promise<StoredCredential | undefined> {
  if (result.status === "inactive") return undefined;
  try {
    const state = await store.readProviderAsync(providerId, signal);
    return getOwnCredential(state.accounts, result.accountName);
  } catch {
    return undefined;
  }
}

function updateStatus(
  ctx: ExtensionContext,
  providers: ReadonlyMap<AccountProviderId, ProviderSessionState>,
  adapters: ReadonlyMap<AccountProviderId, AccountProviderAdapter>,
  model = ctx.model,
  fromEnvironment = false,
): void {
  const providerId = toProviderId(model?.provider);
  if (!providerId) {
    setStatus(ctx, undefined);
    return;
  }
  const resolved = isOpenAIPoolProvider(providerId)
    ? resolveOpenAIPoolStatusResult(providers, providerId, fromEnvironment)
    : (() => {
        const result = providers.get(providerId)?.result;
        return result ? { providerId, result } : undefined;
      })();
  if (!resolved || resolved.result.status === "inactive") {
    setStatus(ctx, undefined);
    return;
  }
  const { providerId: resolvedProviderId, result } = resolved;
  if (fromEnvironment) {
    setStatus(ctx, result.status === "active" ? "account:PI_ACCOUNT" : "account:PI_ACCOUNT auth error");
    return;
  }
  const providerLabel = statusProviderLabel(resolvedProviderId, adapters);
  if (result.status === "active") {
    setStatus(ctx, `account:${result.accountName} (${providerLabel})`);
    return;
  }
  setStatus(ctx, `account:${result.accountName} (${providerLabel}) auth error`);
}

function statusProviderLabel(
  providerId: AccountProviderId,
  adapters: ReadonlyMap<AccountProviderId, AccountProviderAdapter>,
): string {
  if (providerId === "openai-codex") return "Codex";
  if (providerId === "openai") return "OpenAI";
  return adapters.get(providerId)?.displayName ?? providerId;
}

function resolveOpenAIPoolStatusResult(
  providers: ReadonlyMap<AccountProviderId, ProviderSessionState>,
  currentProviderId: OpenAIPoolProviderId,
  fromEnvironment: boolean,
): { providerId: OpenAIPoolProviderId; result: EnsureActiveProviderAuthResult } | undefined {
  const current = providers.get(currentProviderId)?.result;
  if (fromEnvironment && current?.status === "error") return { providerId: currentProviderId, result: current };
  for (const id of OPENAI_POOL_PROVIDERS) {
    const result = providers.get(id)?.result;
    if (result?.status === "active") return { providerId: id, result };
  }
  if (current?.status === "error") return { providerId: currentProviderId, result: current };
  for (const id of OPENAI_POOL_PROVIDERS) {
    const result = providers.get(id)?.result;
    if (result?.status === "error") return { providerId: id, result };
  }
  return current ? { providerId: currentProviderId, result: current } : undefined;
}

function readSharedSelectionSnapshot(store: AccountStore): string | undefined {
  try {
    return readSharedSelection(store.readSnapshot())?.revision;
  } catch {
    return undefined;
  }
}

function hasEnvironmentSelection(owner: SessionSelectionOwner): boolean {
  return owner.environmentAccount !== undefined || owner.environmentError !== undefined;
}

function readEnvironmentAccount(): { account?: string; error?: string } {
  const value = process.env.PI_ACCOUNT;
  if (value === undefined) return {};
  const parsed = parseAccountName(value);
  if (parsed.ok && !isDefaultPiLoginArg(parsed.name)) return { account: parsed.name };
  return {
    error:
      "PI_ACCOUNT must name a saved account (1-64 letters, numbers, dots, underscores, or hyphens; not default). Unset it and restart Pi to restore session selection.",
  };
}

function setStatus(ctx: ExtensionContext, value: string | undefined, key = ACCOUNTS_STATUS_KEY): void {
  try {
    ctx.ui.setStatus(key, value);
  } catch (error) {
    if (!isStaleContextError(error)) throw error;
  }
}

function isStaleContextError(error: unknown): boolean {
  return (
    error instanceof Error && error.message.includes("This extension ctx is stale after session replacement or reload")
  );
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
