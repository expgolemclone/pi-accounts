import { randomUUID } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import {
  type AccountStore,
  type AccountsData,
  credentialGeneration,
  defineOwn,
  getOwnCredential,
  type StoredCredential,
  setEdgeLink,
} from "../account-store.ts";
import {
  chooseOpenAIAccount,
  getPoolCredential,
  listOpenAIPoolAccounts,
  poolCandidateKey,
  readSharedSelection,
  removeStoredAccount,
  samePoolCandidate,
  syncPoolProviders,
} from "../shared-selection.ts";
import { GitHubError, type GitHubRepository, type GitHubSession, githubFiles, loginPath } from "./files.ts";
import {
  cachedCredential,
  claimLogin,
  type LoginClaim,
  matchesCache,
  newClaimOwner,
  parseLogin,
  readLogin,
  restoreClaimState,
  type SharedLogin,
  stringifyLogin,
  transferable,
} from "./login.ts";
import { discardPending, finishPending, hasPending, type PendingHandoff, readPending, savePending } from "./pending.ts";
import {
  type Change,
  type ConfirmMirror,
  checkHandoffs,
  checkLocal,
  checkRemote,
  type LocalLogin,
  mirrorPreview,
  planTransfer,
  pullChange,
  pushChange,
  type TransferCounts,
  tally,
} from "./transfer.ts";

export async function localLogins(store: AccountStore, signal: AbortSignal): Promise<LocalLogin[]> {
  return listOpenAIPoolAccounts(await store.readAsync(signal));
}

const READ_BATCH_SIZE = 4;
async function inReadBatches<T, R>(items: T[], run: (item: T) => Promise<R>): Promise<R[]> {
  const output: R[] = [];
  for (let i = 0; i < items.length; i += READ_BATCH_SIZE) {
    const batch = await Promise.allSettled(items.slice(i, i + READ_BATCH_SIZE).map(run));
    for (const result of batch) {
      if (result.status === "rejected") throw result.reason;
      output.push(result.value);
    }
  }
  return output;
}

export async function sharedLogins(session: GitHubSession, signal: AbortSignal): Promise<SharedLogin[]> {
  const entries = await githubFiles.list(session, signal);
  return inReadBatches(entries, async (entry) => {
    signal.throwIfAborted();
    const json = await githubFiles.readBlob(session, entry.sha, signal);
    return parseLogin(session.repo, entry.path, entry.sha, json);
  });
}

function linkedCredential(repo: string, credential: StoredCredential): StoredCredential {
  return { ...cachedCredential(repo, credential), piAccountsGeneration: randomUUID() };
}

type LocalLinkCleanup =
  | { kind: "created"; claimed: SharedLogin & { claim: LoginClaim } }
  | { kind: "claimed"; claimed: SharedLogin & { claim: LoginClaim }; previousClaim?: LoginClaim };

// Disable local rotation before finishing a remote create or replacement.
// A handoff must survive a crash between the local commit and GitHub acknowledgement.
async function linkLocal(
  session: GitHubSession,
  store: AccountStore,
  login: LocalLogin,
  signal: AbortSignal,
  pending?: PendingHandoff,
  cleanup?: LocalLinkCleanup,
): Promise<LocalLogin> {
  const { provider, account, credential } = login;
  const linked = linkedCredential(session.repo, credential);
  let saved = false;
  try {
    const updated = await store.updateProviderAsync(
      provider,
      async (state) => {
        if (!isDeepStrictEqual(getOwnCredential(state.accounts, account), credential)) {
          throw new GitHubError("Local login changed during push. Retry sharing.");
        }
        if (pending) {
          savePending(pending);
          saved = true;
        }
        return { ...state, accounts: defineOwn(state.accounts, account, linked) };
      },
      signal,
      { commitAfterLock: true },
    );
    return { provider, account, credential: updated.accounts[account] };
  } catch (error) {
    // A lock error may arrive after the atomic rename. Keep the claim for a committed handoff.
    if (credentialGeneration(getPoolCredential(store.readSnapshot(), login)) !== linked.piAccountsGeneration) {
      if (saved) discardPending(session.repo, provider, account);
      if (cleanup?.kind === "created") {
        await githubFiles
          .remove(session, cleanup.claimed.path, cleanup.claimed.sha, "abort share")
          .catch(() => undefined);
      } else if (cleanup?.kind === "claimed") {
        await restoreClaimState(session, cleanup.claimed, cleanup.previousClaim).catch(() => undefined);
      }
    }
    throw error;
  }
}

async function finishPush(
  session: GitHubSession,
  store: AccountStore,
  login: SharedLogin,
  selected?: LocalLogin,
): Promise<SharedLogin> {
  const { provider, account, path } = login;
  let latest = login;
  // Serialize with runtime refresh, which can also finish the same pending handoff.
  await store.updateProviderAsync(provider, async (state) => {
    const local = getOwnCredential(state.accounts, account);
    if (
      !local ||
      (local.refresh ? !isDeepStrictEqual(local, selected?.credential) : local.piAccountsGitHub !== session.repo)
    ) {
      throw new GitHubError("Local login changed during push. Retry sharing.");
    }
    const current = await readLogin(session, path);
    if (!samePoolCandidate(current, login)) throw new GitHubError("GitHub login mismatch.");
    latest = await finishPending(session, current, local);
    // A later sign-in may already be waiting to replace this grant. Never discard it.
    if (local.refresh || matchesCache(local, latest.credential)) return state;
    return {
      ...state,
      accounts: defineOwn(state.accounts, account, linkedCredential(session.repo, latest.credential)),
    };
  });
  return latest;
}

function restoredGeneration(login: SharedLogin): string | undefined {
  if (login.claim?.kind !== "active") return undefined;
  return `github:${login.repo}:${login.path}:${login.claim.owner}`;
}

async function stagePush(
  session: GitHubSession,
  login: LocalLogin,
  remote: SharedLogin | undefined,
  grant: StoredCredential,
  signal: AbortSignal,
): Promise<LocalLinkCleanup | undefined> {
  if (remote) {
    const claimed = await claimLogin(session, remote, signal);
    return claimed && { kind: "claimed", claimed, previousClaim: remote.claim };
  }
  const { provider, account } = login;
  const path = loginPath(provider, account);
  const owner = newClaimOwner();
  const staged = {
    repo: session.repo,
    path,
    provider,
    account,
    credential: grant,
    claim: { owner, kind: "active" as const },
  };
  try {
    const { sha } = await githubFiles.create(session, path, stringifyLogin(staged), "share login", signal);
    return { kind: "created", claimed: { ...staged, sha } };
  } catch (error) {
    if (error instanceof GitHubError && error.reason === "alreadyExists") return undefined;
    await readLogin(session, path)
      .then(async (current) => {
        if (current.claim?.owner === owner) await githubFiles.remove(session, path, current.sha, "abort share");
      })
      .catch(() => undefined);
    throw error;
  }
}

const PUSH_CONFLICT = "GitHub login changed during push. No logins deleted. Retry mirroring.";

export async function pushLogins(
  session: GitHubRepository,
  store: AccountStore,
  selected: LocalLogin[],
  signal: AbortSignal,
  confirmMirror?: ConfirmMirror,
): Promise<TransferCounts | undefined> {
  const remote = session.exists ? await sharedLogins(session, signal) : [];
  const plan = planTransfer(selected, remote, (item, existing) =>
    pushChange(session.repo, item, existing, Boolean(confirmMirror)),
  );
  signal.throwIfAborted();
  if (confirmMirror) {
    checkHandoffs(session.repo, selected, remote);
    if (!(await confirmMirror(mirrorPreview(plan)))) return;
    signal.throwIfAborted();
    if (session.exists) {
      await githubFiles.verifyPrivateRepo(session, signal);
      await checkRemote(session, remote, signal);
    }
    checkLocal(await localLogins(store, signal), selected);
    checkHandoffs(session.repo, selected, remote);
  }
  if (!session.exists && plan.steps.some(({ change }) => change === "added")) {
    await githubFiles.createRepo(session, signal);
  }

  // Sequential writes avoid self-inflicted branch-head 409 conflicts on the default branch.
  const results: Change[] = [];
  const linked: LocalLogin[] = [];
  const kept: SharedLogin[] = [];
  for (const step of plan.steps) {
    signal.throwIfAborted();
    const { item: login } = step;
    const { provider, account, credential } = login;
    let { existing, change } = step;
    if (!confirmMirror && existing && change !== "conflicts" && hasPending(session.repo, provider, account)) {
      // A crash before the local rename can leave the staged token in both private files.
      const sameGrant = Boolean(
        credential.refresh && readPending(session.repo, provider, account)?.credential.refresh === credential.refresh,
      );
      if (sameGrant) await linkLocal(session, store, login, signal);
      existing = await finishPush(session, store, existing, login);
      if (sameGrant || !credential.refresh) {
        results.push("updated");
        continue;
      }
      change = pushChange(session.repo, login, existing, false);
    }
    if (change === "conflicts") {
      results.push(change);
      continue;
    }
    if (change === "unchanged" && existing) {
      linked.push(credential.refresh ? await linkLocal(session, store, login, signal) : login);
      kept.push(existing);
      results.push(change);
      continue;
    }

    const grant = transferable(credential);
    const staged = await stagePush(session, login, existing, grant, signal);
    if (!staged) {
      if (confirmMirror) throw new GitHubError(PUSH_CONFLICT);
      results.push("conflicts");
      continue;
    }
    const { claimed } = staged;
    const pending: PendingHandoff = {
      repo: session.repo,
      path: claimed.path,
      owner: claimed.claim.owner,
      provider,
      account,
      credential: grant,
    };
    linked.push(await linkLocal(session, store, login, signal, pending, staged));
    const latest = await finishPush(session, store, claimed);
    if (confirmMirror && (latest.claim || !isDeepStrictEqual(latest.credential, grant))) {
      throw new GitHubError(PUSH_CONFLICT);
    }
    kept.push(latest);
    results.push(change);
  }
  if (!confirmMirror) return tally(results);
  if (plan.extra.length) {
    // These are remote-only grants. A conditional delete protects them from concurrent rotation without
    // first publishing a claim which no PC could recover if this process exited.
    const expected = [...kept, ...plan.extra];
    await checkRemote(session, expected, signal);
    checkLocal(await localLogins(store, signal), linked);
    checkHandoffs(session.repo, linked, expected);
    await deleteLogins(session, plan.extra, { signal });
  }
  if (plan.extra.length || results.includes("added") || results.includes("updated")) {
    await checkRemote(session, kept, signal);
    checkLocal(await localLogins(store, signal), linked);
  }
  return tally(results, plan.extra.length);
}

export async function pullLogins(
  session: GitHubSession,
  store: AccountStore,
  logins: SharedLogin[],
  signal: AbortSignal,
  confirmMirror?: ConfirmMirror,
): Promise<TransferCounts | undefined> {
  const planFor = (local: LocalLogin[]) =>
    planTransfer(logins, local, (item, existing) => pullChange(session.repo, item, existing, Boolean(confirmMirror)));
  let mirror: { local: LocalLogin[]; plan: ReturnType<typeof planFor> } | undefined;
  if (confirmMirror) {
    const local = await localLogins(store, signal);
    checkHandoffs(session.repo, local, logins);
    const plan = planFor(local);
    if (!(await confirmMirror(mirrorPreview(plan)))) return;
    await githubFiles.verifyPrivateRepo(session, signal);
    mirror = { local, plan };
  }
  let counts: TransferCounts | undefined;
  await store.updateAsync(async (data) => {
    const local = listOpenAIPoolAccounts(data);
    if (mirror) {
      checkLocal(local, mirror.local);
      await checkRemote(session, logins, signal);
      checkHandoffs(session.repo, local, logins);
    }
    const { steps, extra } = mirror?.plan ?? planFor(local);
    const selection = readSharedSelection(data);
    let replacedSelection = false;
    const results = await inReadBatches(steps, async ({ item: login, existing, change }): Promise<Change> => {
      signal.throwIfAborted();
      if (change === "conflicts" || change === "unchanged") return change;
      const { provider, account, credential, path } = login;
      // A normal pull has no mirror-wide SHA check. Do not roll back a rotation completed while waiting for the lock.
      if (!mirror && existing && (await readLogin(session, path, signal)).sha !== login.sha) return "conflicts";
      const state = data.providers[provider] ?? { accounts: {} };
      // A shared name can be replaced by a different person on another PC.
      setEdgeLink(state, account);
      data.providers[provider] = {
        ...state,
        accounts: defineOwn(state.accounts, account, linkedCredential(session.repo, credential)),
      };
      if (samePoolCandidate(selection, login)) replacedSelection = true;
      return change;
    });
    if (mirror) {
      // Add replacements first so a removed selection can move directly to a newly linked login.
      for (const { provider, account } of extra) data = removeStoredAccount(data, provider, account).data;
    }
    counts = tally(results, mirror ? extra.length : 0);
    if (selection && replacedSelection) {
      return syncPoolProviders(data, { ...selection, revision: randomUUID() }, true);
    }
    if (!local.length && results.includes("added") && (!selection || selection.account === null)) {
      const chosen = chooseOpenAIAccount(data);
      if (chosen) return syncPoolProviders(data, { ...chosen, revision: randomUUID() }, true);
    }
    return data;
  }, signal);
  return counts;
}

export async function unshareLogins(
  session: GitHubSession,
  store: AccountStore,
  logins: SharedLogin[],
  signal: AbortSignal,
): Promise<{ deleted: number; restored: number }> {
  const snapshot = await store.readAsync(signal);
  const isRestored = (data: AccountsData, login: SharedLogin) => {
    const generation = restoredGeneration(login);
    return generation !== undefined && credentialGeneration(getPoolCredential(data, login)) === generation;
  };
  const acquired: Array<SharedLogin & { claim: LoginClaim }> = [];
  const toDelete: SharedLogin[] = [];
  const restorable = new Map<string, SharedLogin & { claim: LoginClaim }>();
  let restored = 0;
  let committed: AccountsData;

  try {
    // Claim all unblocked logins first. If any is actively claimed by another PC, leave all untouched.
    for (const login of logins) {
      signal.throwIfAborted();
      if (login.claim?.kind === "blocked") {
        toDelete.push(login);
        continue;
      }
      if (isRestored(snapshot, login)) {
        // Retry only the claim we observed, never a newer login written at the same path.
        toDelete.push(login);
        continue;
      }
      if (login.claim?.kind === "active") {
        throw new GitHubError("Another PC claimed or updated a login. No logins deleted. Finish the update and retry.");
      }
      const claimed = await claimLogin(session, login, signal);
      if (!claimed) {
        throw new GitHubError("Another PC claimed or updated a login. No logins deleted. Finish the update and retry.");
      }
      acquired.push(claimed);
      toDelete.push(claimed);
      restorable.set(poolCandidateKey(claimed), claimed);
    }

    // Save all linked unblocked grants in one atomic write before removing any GitHub copy.
    committed = await store.readAsync(signal);
    const linked = listOpenAIPoolAccounts(committed).filter(
      (local) => local.credential.piAccountsGitHub === session.repo && restorable.has(poolCandidateKey(local)),
    );
    if (linked.length) {
      committed = await store.updateAsync(async (data) => {
        for (const local of linked) {
          const claimed = restorable.get(poolCandidateKey(local));
          if (!claimed) throw new GitHubError("GitHub login mismatch.");
          if (getPoolCredential(data, claimed)?.piAccountsGitHub !== session.repo) {
            throw new GitHubError("Local login changed. No logins deleted. Retry on this PC.");
          }
          const generation = restoredGeneration(claimed);
          const state = data.providers[claimed.provider];
          state.accounts = defineOwn(state.accounts, claimed.account, {
            ...claimed.credential,
            ...(generation ? { piAccountsGeneration: generation } : {}),
          });
          restored++;
        }
        return data;
      }, signal);
    }
  } catch (error) {
    // A lock error can arrive after the store rename. Never enable a second rotation.
    const current = store.readSnapshot();
    for (const claimed of acquired) {
      if (!isRestored(current, claimed)) {
        await restoreClaimState(session, claimed, undefined).catch(() => undefined);
      }
    }
    throw error;
  }

  // Once the local transfer is committed, finish even if the calling UI closes.
  const release = new Map(acquired.filter((item) => !isRestored(committed, item)).map((item) => [item.path, item]));
  await deleteLogins(session, toDelete, { restored, release });
  return { deleted: toDelete.length, restored };
}

async function deleteLogins(
  session: GitHubSession,
  logins: SharedLogin[],
  options: { signal: AbortSignal } | { restored: number; release: Map<string, SharedLogin & { claim: LoginClaim }> },
) {
  const signal = "signal" in options ? options.signal : undefined;
  const uncertain: SharedLogin[] = [];
  let attempted = 0;
  for (const item of logins) {
    signal?.throwIfAborted();
    attempted++;
    try {
      await githubFiles.remove(session, item.path, item.sha, "delete shared login", signal);
    } catch {
      uncertain.push(item);
      // A mirror has no grants to restore; stop pruning at the first unconfirmed deletion.
      if ("signal" in options) break;
      const claimed = options.release.get(item.path);
      if (claimed) await restoreClaimState(session, claimed, undefined).catch(() => undefined);
    }
  }

  // A missing acknowledgement is not necessarily a failed deletion.
  if (!uncertain.length) return;
  const remaining = new Set((await githubFiles.list(session, signal)).map((entry) => entry.path));
  const deleted = attempted - uncertain.filter((item) => remaining.has(item.path)).length;
  if (deleted !== logins.length) {
    const detail = "restored" in options ? ` Restored ${options.restored} locally.` : "";
    throw new GitHubError(`Deleted ${deleted} of ${logins.length} from GitHub.${detail} Retry on this PC.`);
  }
}
