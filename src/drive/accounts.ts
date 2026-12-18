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
  getPoolCredential,
  listOpenAIPoolAccounts,
  type OpenAIPoolCandidate,
  poolCandidateKey,
} from "../shared-selection.js";
import { DriveError, fileId, driveFiles as files } from "./files.js";
import {
  cachedCredential,
  claimCurrent,
  matchesCache,
  newClaim,
  readLogin,
  type SharedLogin,
  stringifyLogin,
  transferable,
} from "./login.js";
import { discardPending, finishPending, hasPending, readPending, savePending } from "./pending.js";

export type LocalLogin = OpenAIPoolCandidate & { credential: StoredCredential };

export async function localLogins(store: AccountStore, signal: AbortSignal): Promise<LocalLogin[]> {
  return listOpenAIPoolAccounts(await store.readAsync(signal));
}

// Each operation starts gws. Wait for the whole batch before cleaning up any claims.
const BATCH_SIZE = 4;
async function inBatches<T, R>(items: T[], run: (item: T) => Promise<R>): Promise<R[]> {
  const output: R[] = [];
  for (let i = 0; i < items.length; i += BATCH_SIZE) {
    const batch = await Promise.allSettled(items.slice(i, i + BATCH_SIZE).map(run));
    for (const result of batch) {
      if (result.status === "rejected") throw result.reason;
      output.push(result.value);
    }
  }
  return output;
}

export async function sharedLogins(signal: AbortSignal): Promise<SharedLogin[]> {
  return inBatches(await files.list(), async (id) => {
    signal.throwIfAborted();
    return readLogin(id);
  });
}

export type TransferCounts = { added: number; updated: number; unchanged: number; conflicts: number };

function tally(results: (keyof TransferCounts)[]): TransferCounts {
  const counts = { added: 0, updated: 0, unchanged: 0, conflicts: 0 };
  for (const result of results) counts[result]++;
  return counts;
}

function byName(logins: SharedLogin[]) {
  const names = new Map<string, SharedLogin | null>();
  for (const login of logins) {
    const key = poolCandidateKey(login);
    names.set(key, names.has(key) ? null : login);
  }
  return names;
}

function linkedCredential(id: string, credential: StoredCredential) {
  return { ...cachedCredential(id, credential), piAccountsGeneration: randomUUID() };
}

// Disable local rotation before publishing a new file or replacing an existing one.
// A replacement must survive a crash between the local commit and Drive acknowledgement.
async function linkLocal(
  store: AccountStore,
  login: LocalLogin,
  id: string,
  signal: AbortSignal,
  replacement?: SharedLogin,
) {
  const { provider, account, credential } = login;
  const linked = linkedCredential(id, credential);
  let saved = false;
  try {
    await store.updateProviderAsync(
      provider,
      async (state) => {
        if (!isDeepStrictEqual(getOwnCredential(state.accounts, account), credential))
          throw new DriveError("Local login changed during upload. Retry sharing.");
        if (replacement) {
          savePending(replacement);
          saved = true;
        }
        return { ...state, accounts: defineOwn(state.accounts, account, linked) };
      },
      signal,
      { commitAfterLock: true },
    );
  } catch (error) {
    // A lock error may arrive after the atomic rename. Keep the claim for a committed handoff.
    if (
      replacement?.previous &&
      credentialGeneration(getPoolCredential(store.readSnapshot(), login)) !== linked.piAccountsGeneration
    ) {
      if (saved) discardPending(id);
      await files.setClaim(id, replacement.claim, null).catch(() => undefined);
    }
    throw error;
  }
}

async function finishUpload(store: AccountStore, login: SharedLogin, selected?: LocalLogin) {
  const { provider, account, id } = login;
  let latest = login;
  // Serialize with runtime refresh, which can also finish the same pending handoff.
  await store.updateProviderAsync(provider, async (state) => {
    const local = getOwnCredential(state.accounts, account);
    if (!local || (local.refresh ? !isDeepStrictEqual(local, selected?.credential) : local.piAccountsDrive !== id))
      throw new DriveError("Local login changed during upload. Retry sharing.");
    const current = await readLogin(id);
    if (poolCandidateKey(current) !== poolCandidateKey(login) || current.credential.accountId !== local.accountId)
      throw new DriveError("Google Drive login mismatch.");
    latest = await finishPending(current);
    // A later sign-in may already be waiting to replace this grant. Never discard it.
    if (local.refresh || matchesCache(local, latest.credential)) return state;
    return { ...state, accounts: defineOwn(state.accounts, account, linkedCredential(id, latest.credential)) };
  });
  return latest;
}

async function updateSharedLogin(
  store: AccountStore,
  login: LocalLogin,
  remote: SharedLogin,
  signal: AbortSignal,
): Promise<keyof TransferCounts> {
  const { credential } = login;
  const { id } = remote;
  const reference = credential.piAccountsDrive;
  if (
    (reference !== undefined && reference !== id) ||
    credential.accountId !== remote.credential.accountId ||
    credentialGeneration(credential) === restoredGeneration(remote)
  )
    return "conflicts";

  if (hasPending(id)) {
    // A crash before the local rename can leave the staged token in both private files.
    const sameGrant = credential.refresh && readPending(id)?.credential.refresh === credential.refresh;
    if (sameGrant) await linkLocal(store, login, id, signal);
    remote = await finishUpload(store, remote, login);
    if (sameGrant || !credential.refresh) return "updated";
  }
  // Linked PCs hold only an access cache. It is never a source for a Drive write.
  if (reference === id && !credential.refresh) return remote.replacementClaim ? "conflicts" : "unchanged";
  const grant = transferable(credential);
  if (remote.replacementClaim && grant.refresh === remote.credential.refresh) return "conflicts";
  if (isDeepStrictEqual(grant, remote.credential)) {
    await linkLocal(store, login, id, signal);
    return "unchanged";
  }
  signal.throwIfAborted();
  const claim = await claimCurrent(remote);
  if (!claim) return "conflicts";
  const next = { ...remote, credential: grant, previous: remote.claim, claim };
  await linkLocal(store, login, id, signal, next);
  await finishUpload(store, remote);
  return "updated";
}

export async function shareLogins(
  store: AccountStore,
  selected: LocalLogin[],
  signal: AbortSignal,
): Promise<TransferCounts> {
  const names = byName(await sharedLogins(signal));
  signal.throwIfAborted();
  const fresh = selected.filter(
    (login) => login.credential.piAccountsDrive === undefined && !names.has(poolCandidateKey(login)),
  );
  const reserved: string[] = [];
  for (let remaining = fresh.length; remaining > 0; remaining -= 1000) {
    signal.throwIfAborted();
    reserved.push(...(await files.allocate(Math.min(remaining, 1000))));
  }
  let stagedIds: Promise<Set<string>> | undefined;
  const results = await inBatches(selected, async (login): Promise<keyof TransferCounts> => {
    signal.throwIfAborted();
    const { credential, provider, account } = login;
    const remote = names.get(poolCandidateKey(login));
    if (remote === null) return "conflicts";
    if (remote) return updateSharedLogin(store, login, remote, signal);
    const reference = credential.piAccountsDrive;
    if (reference !== undefined) {
      const id = fileId(reference);
      // Only resume this PC's interrupted publications, never resurrect a removed share.
      stagedIds ??= files.list(true).then((ids) => new Set(ids));
      if (!(await stagedIds).has(id)) return "conflicts";
      const staged = await readLogin(id);
      if (poolCandidateKey(staged) !== poolCandidateKey(login)) throw new DriveError("Staged login mismatch.");
      await files.publish(id);
      return "added";
    }
    const [id] = reserved.splice(0, 1);
    const record = { id, provider, account, credential: transferable(credential), claim: newClaim() };
    signal.throwIfAborted();
    try {
      await files.stage(id, stringifyLogin(record));
      await readLogin(id, record);
      await linkLocal(store, login, id, signal);
    } catch (error) {
      // A rejected ID is not ours to delete, unlike an upload with a lost response.
      if (error instanceof DriveError && (error.reason === "invalid" || error.reason === "fileIdInUse")) throw error;
      if (getPoolCredential(store.readSnapshot(), login)?.piAccountsDrive !== id) {
        await files.remove(id).catch(() => undefined);
      }
      throw error;
    }
    await files.publish(id);
    return "added";
  });
  return tally(results);
}

export async function linkLogins(
  store: AccountStore,
  logins: SharedLogin[],
  signal: AbortSignal,
): Promise<TransferCounts> {
  const names = byName(logins);
  let results: (keyof TransferCounts)[] = [];
  await store.updateAsync(async (data) => {
    results = await inBatches(logins, async (login): Promise<keyof TransferCounts> => {
      signal.throwIfAborted();
      const { id, provider, account, credential } = login;
      const existing = getPoolCredential(data, login);
      if (
        names.get(poolCandidateKey(login)) === null ||
        login.replacementClaim ||
        hasPending(id) ||
        (existing &&
          (existing.piAccountsDrive !== id || existing.refresh || existing.accountId !== credential.accountId))
      ) {
        return "conflicts";
      }
      if (existing) {
        if (matchesCache(existing, credential)) return "unchanged";
        // The listing may predate a token rotation that completed while waiting for this lock.
        if (!isDeepStrictEqual(await readLogin(id), login)) return "conflicts";
      }
      const state = data.providers[provider] ?? { accounts: {} };
      data.providers[provider] = {
        ...state,
        accounts: defineOwn(state.accounts, account, linkedCredential(id, credential)),
      };
      return existing ? "updated" : "added";
    });
    return data;
  }, signal);
  return tally(results);
}

// A committed restore must keep its refresh claim until Drive confirms deletion. The
// generation identifies this exact handoff on retry, even after a local token refresh.
function restoredGeneration(login: SharedLogin) {
  return `drive:${login.id}:${login.claim}`;
}

export async function stopSharing(store: AccountStore, logins: SharedLogin[], signal: AbortSignal) {
  const snapshot = await store.readAsync(signal);
  const isRestored = (data: AccountsData, login: SharedLogin) =>
    credentialGeneration(getPoolCredential(data, login)) === restoredGeneration(login);
  const acquired = new Map<SharedLogin, string>();
  const selected = new Map(logins.map((login) => [login.id, login]));
  let restored = 0;
  let committed: AccountsData;
  try {
    // If a login is being refreshed, leave the whole selection untouched.
    await inBatches(logins, async (login) => {
      signal.throwIfAborted();
      if (isRestored(snapshot, login)) {
        await readLogin(login.id, login);
        return;
      }
      const owner = login.replacementClaim ? undefined : await claimCurrent(login);
      if (!owner)
        throw new DriveError("Another PC claimed or updated a login. No logins deleted. Finish the update and retry.");
      acquired.set(login, owner);
    });

    // Save all linked grants in one atomic write before removing any Drive copy.
    committed = await store.readAsync(signal);
    const linked = listOpenAIPoolAccounts(committed).filter(
      ({ credential }) => typeof credential.piAccountsDrive === "string" && selected.has(credential.piAccountsDrive),
    );
    if (linked.length) {
      committed = await store.updateAsync(async (data) => {
        for (const local of linked) {
          const login = selected.get(fileId(local.credential.piAccountsDrive));
          if (!login || poolCandidateKey(local) !== poolCandidateKey(login))
            throw new DriveError("Google Drive login mismatch.");
          if (getPoolCredential(data, login)?.piAccountsDrive !== login.id)
            throw new DriveError("Local login changed. No logins deleted. Retry on this PC.");
          const state = data.providers[login.provider];
          state.accounts = defineOwn(state.accounts, login.account, {
            ...login.credential,
            piAccountsGeneration: restoredGeneration(login),
          });
          restored++;
        }
        return data;
      }, signal);
    }
  } catch (error) {
    // A lock error can arrive after the store rename. Never enable a second rotation.
    const current = store.readSnapshot();
    await inBatches([...acquired], async ([login, owner]) => {
      if (!isRestored(current, login)) await files.setClaim(login.id, owner, null).catch(() => undefined);
    });
    throw error;
  }

  // Once the local transfer is committed, finish even if the calling UI closes.
  const uncertain: SharedLogin[] = [];
  await inBatches(logins, async (login) => {
    try {
      await files.remove(login.id);
    } catch {
      uncertain.push(login);
      const owner = acquired.get(login);
      if (owner && !isRestored(committed, login)) await files.setClaim(login.id, owner, null).catch(() => undefined);
    }
  });

  // A missing acknowledgement is not necessarily a failed deletion.
  let deleted = logins.length;
  if (uncertain.length) {
    const remaining = new Set(await files.list());
    for (const login of uncertain) if (remaining.has(login.id)) deleted--;
    if (deleted !== logins.length)
      throw new DriveError(
        `Deleted ${deleted} of ${logins.length} from Drive. Restored ${restored} locally. Retry on this PC.`,
      );
  }
  return { deleted, restored };
}
