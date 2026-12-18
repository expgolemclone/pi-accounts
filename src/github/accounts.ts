import { randomUUID } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import {
  type AccountStore,
  type AccountsData,
  credentialGeneration,
  defineOwn,
  getOwnCredential,
  type StoredCredential,
} from "../account-store.js";
import {
  chooseOpenAIAccount,
  getPoolCredential,
  listOpenAIPoolAccounts,
  type OpenAIPoolCandidate,
  poolCandidateKey,
  readSharedSelection,
  syncPoolProviders,
} from "../shared-selection.js";
import { GitHubError, type GitHubSession, githubFiles, loginPath } from "./files.js";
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
} from "./login.js";
import { discardPending, finishPending, hasPending, type PendingHandoff, readPending, savePending } from "./pending.js";

export type LocalLogin = OpenAIPoolCandidate & { credential: StoredCredential };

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

export type TransferCounts = { added: number; updated: number; unchanged: number; conflicts: number };

function tally(results: Array<keyof TransferCounts>): TransferCounts {
  const counts = { added: 0, updated: 0, unchanged: 0, conflicts: 0 };
  for (const result of results) counts[result]++;
  return counts;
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
): Promise<void> {
  const { provider, account, credential } = login;
  const linked = linkedCredential(session.repo, credential);
  let saved = false;
  try {
    await store.updateProviderAsync(
      provider,
      async (state) => {
        if (!isDeepStrictEqual(getOwnCredential(state.accounts, account), credential)) {
          throw new GitHubError("Local login changed during upload. Retry sharing.");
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

async function finishUpload(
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
      throw new GitHubError("Local login changed during upload. Retry sharing.");
    }
    const current = await readLogin(session, path);
    if (poolCandidateKey(current) !== poolCandidateKey(login) || current.credential.accountId !== local.accountId) {
      throw new GitHubError("GitHub login mismatch.");
    }
    latest = await finishPending(session, current);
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

async function updateSharedLogin(
  session: GitHubSession,
  store: AccountStore,
  login: LocalLogin,
  remote: SharedLogin,
  signal: AbortSignal,
): Promise<keyof TransferCounts> {
  const { provider, account, credential } = login;
  const reference = credential.piAccountsGitHub;
  if (
    (reference !== undefined && reference !== session.repo) ||
    credential.accountId !== remote.credential.accountId ||
    (restoredGeneration(remote) !== undefined && credentialGeneration(credential) === restoredGeneration(remote))
  ) {
    return "conflicts";
  }

  if (hasPending(session.repo, provider, account)) {
    // A crash before the local rename can leave the staged token in both private files.
    const sameGrant = Boolean(
      credential.refresh && readPending(session.repo, provider, account)?.credential.refresh === credential.refresh,
    );
    if (sameGrant) await linkLocal(session, store, login, signal);
    remote = await finishUpload(session, store, remote, login);
    if (sameGrant || !credential.refresh) return "updated";
  }
  // Linked PCs hold only an access cache. It is never a source for a GitHub write.
  if (reference === session.repo && !credential.refresh) return remote.claim ? "conflicts" : "unchanged";

  const grant = transferable(credential);
  if (remote.claim?.kind === "active") return "conflicts";
  if (remote.claim?.kind === "blocked" && grant.refresh === remote.credential.refresh) return "conflicts";
  if (!remote.claim && isDeepStrictEqual(grant, remote.credential)) {
    await linkLocal(session, store, login, signal);
    return "unchanged";
  }

  signal.throwIfAborted();
  const claimed = await claimLogin(session, remote, signal);
  if (!claimed) return "conflicts";
  const pending: PendingHandoff = {
    repo: session.repo,
    path: claimed.path,
    owner: claimed.claim.owner,
    provider,
    account,
    credential: grant,
  };
  await linkLocal(session, store, login, signal, pending, {
    kind: "claimed",
    claimed,
    previousClaim: remote.claim,
  });
  await finishUpload(session, store, claimed);
  return "updated";
}

export async function shareLogins(
  session: GitHubSession,
  store: AccountStore,
  selected: LocalLogin[],
  signal: AbortSignal,
): Promise<TransferCounts> {
  const remoteByKey = new Map((await sharedLogins(session, signal)).map((login) => [poolCandidateKey(login), login]));
  signal.throwIfAborted();

  // Sequential writes avoid self-inflicted branch-head 409 conflicts on the default branch.
  const results: Array<keyof TransferCounts> = [];
  for (const login of selected) {
    signal.throwIfAborted();
    const { provider, account, credential } = login;
    const remote = remoteByKey.get(poolCandidateKey(login));
    if (remote) {
      results.push(await updateSharedLogin(session, store, login, remote, signal));
      continue;
    }
    if (credential.piAccountsGitHub !== undefined) {
      results.push("conflicts");
      continue;
    }
    const grant = transferable(credential);
    const path = loginPath(provider, account);
    const owner = newClaimOwner();
    const stagedPayload = {
      repo: session.repo,
      path,
      provider,
      account,
      credential: grant,
      claim: { owner, kind: "active" as const },
    };
    let createdSha: string;
    try {
      ({ sha: createdSha } = await githubFiles.create(
        session,
        path,
        stringifyLogin(stagedPayload),
        "share login",
        signal,
      ));
    } catch (error) {
      if (error instanceof GitHubError && error.reason === "alreadyExists") {
        results.push("conflicts");
        continue;
      }
      await readLogin(session, path)
        .then(async (current) => {
          if (current.claim?.owner === owner) {
            await githubFiles.remove(session, path, current.sha, "abort share");
          }
        })
        .catch(() => undefined);
      throw error;
    }
    const claimed: SharedLogin & { claim: LoginClaim } = { ...stagedPayload, sha: createdSha };
    const pending: PendingHandoff = {
      repo: session.repo,
      path,
      owner,
      provider,
      account,
      credential: grant,
    };
    await linkLocal(session, store, login, signal, pending, { kind: "created", claimed });
    await finishUpload(session, store, claimed);
    results.push("added");
  }
  return tally(results);
}

export async function linkLogins(
  session: GitHubSession,
  store: AccountStore,
  logins: SharedLogin[],
  signal: AbortSignal,
): Promise<TransferCounts> {
  let results: Array<keyof TransferCounts> = [];
  await store.updateAsync(async (data) => {
    const hadPoolAccounts = listOpenAIPoolAccounts(data).length > 0;
    results = await inReadBatches(logins, async (login): Promise<keyof TransferCounts> => {
      signal.throwIfAborted();
      const { provider, account, credential, path } = login;
      const existing = getPoolCredential(data, login);
      if (
        login.claim ||
        hasPending(session.repo, provider, account) ||
        (existing &&
          (existing.piAccountsGitHub !== session.repo ||
            existing.refresh ||
            existing.accountId !== credential.accountId))
      ) {
        return "conflicts";
      }
      if (existing) {
        if (matchesCache(existing, credential)) return "unchanged";
        // The listing may predate a token rotation that completed while waiting for this lock.
        if ((await readLogin(session, path, signal)).sha !== login.sha) return "conflicts";
      }
      const state = data.providers[provider] ?? { accounts: {} };
      data.providers[provider] = {
        ...state,
        accounts: defineOwn(state.accounts, account, linkedCredential(session.repo, credential)),
      };
      return existing ? "updated" : "added";
    });
    if (!hadPoolAccounts && results.includes("added")) {
      const currentSelection = readSharedSelection(data);
      if (!currentSelection || currentSelection.account === null) {
        const chosen = chooseOpenAIAccount(data);
        if (chosen) {
          return syncPoolProviders(data, { ...chosen, revision: randomUUID() }, true);
        }
      }
    }
    return data;
  }, signal);
  return tally(results);
}

export async function stopSharing(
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
        const fresh = await readLogin(session, login.path, signal);
        toDelete.push(fresh);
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
  const acquiredByPath = new Map(acquired.map((item) => [item.path, item]));
  const uncertain: SharedLogin[] = [];
  for (const item of toDelete) {
    try {
      await githubFiles.remove(session, item.path, item.sha, "delete shared login");
    } catch {
      uncertain.push(item);
      const claimed = acquiredByPath.get(item.path);
      if (claimed && !isRestored(committed, claimed)) {
        await restoreClaimState(session, claimed, undefined).catch(() => undefined);
      }
    }
  }

  // A missing acknowledgement is not necessarily a failed deletion.
  let deleted = toDelete.length;
  if (uncertain.length) {
    const remaining = new Set((await githubFiles.list(session)).map((entry) => entry.path));
    for (const item of uncertain) if (remaining.has(item.path)) deleted--;
    if (deleted !== toDelete.length) {
      throw new GitHubError(
        `Deleted ${deleted} of ${toDelete.length} from GitHub. Restored ${restored} locally. Retry on this PC.`,
      );
    }
  }
  return { deleted, restored };
}
