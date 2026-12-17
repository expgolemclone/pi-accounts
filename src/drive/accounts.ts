import { randomUUID } from "node:crypto";
import { type AccountStore, defineOwn, getOwnCredential, type StoredOAuthCredential } from "../account-store.js";
import {
  getPoolCredential,
  listOpenAIPoolAccounts,
  type OpenAIPoolCandidate,
  poolCandidateKey,
} from "../shared-selection.js";
import { DriveError, fileId, driveFiles as files } from "./files.js";
import { cachedCredential, claimCurrent, type DriveAccount, open, pairingKey, seal, transferable } from "./vault.js";

export type SharedLogin = DriveAccount & { id: string };
export type LocalLogin = OpenAIPoolCandidate & { credential: StoredOAuthCredential };

export async function localLogins(store: AccountStore, signal: AbortSignal): Promise<LocalLogin[]> {
  return listOpenAIPoolAccounts(await store.readAsync(signal)).filter(
    (login): login is LocalLogin => login.credential.type === "oauth",
  );
}

export async function sharedLogins(signal: AbortSignal): Promise<SharedLogin[]> {
  const ids = await files.list();
  if (!ids.length) return [];
  const key = pairingKey();
  const logins: SharedLogin[] = [];
  for (const id of ids) {
    signal.throwIfAborted();
    logins.push({ id, ...open(key, id, await files.read(id)) });
  }
  return logins;
}

export async function shareLogins(
  store: AccountStore,
  selected: LocalLogin[],
  signal: AbortSignal,
): Promise<{ shared: number; conflicts: number }> {
  const existing = await sharedLogins(signal);
  const published = new Set(existing.map(({ id }) => id));
  const names = new Set(existing.map(poolCandidateKey));
  signal.throwIfAborted();
  const key = pairingKey(
    !existing.length && selected.every(({ credential }) => credential.piAccountsDrive === undefined),
  );
  let remaining = selected.filter(
    (login) => login.credential.piAccountsDrive === undefined && !names.has(poolCandidateKey(login)),
  ).length;
  let stagedIds: Set<string> | undefined;
  let reserved: string[] = [];
  let shared = 0;
  let conflicts = 0;
  for (const login of selected) {
    signal.throwIfAborted();
    const { credential, provider, account } = login;
    if (credential.piAccountsDrive !== undefined) {
      const id = fileId(credential.piAccountsDrive);
      if (published.has(id)) continue;
      // Only resume this PC's interrupted publications, never resurrect a removed share.
      stagedIds ??= new Set(await files.list(true));
      if (!stagedIds.has(id)) {
        conflicts++;
        continue;
      }
      const staged = open(key, id, await files.read(id));
      if (poolCandidateKey(staged) !== poolCandidateKey(login)) throw new DriveError("Staged login mismatch.");
      await files.publish(id);
      shared++;
      continue;
    }
    if (names.has(poolCandidateKey(login))) {
      conflicts++;
      continue;
    }
    if (!reserved.length) reserved = await files.allocate(Math.min(remaining, 500) * 2);
    remaining--;
    const [id, claim] = reserved.splice(0, 2);
    const bytes = seal(key, id, { provider, account, credential: transferable(credential), claim });
    signal.throwIfAborted();
    await files.stage(id, bytes);
    try {
      const stored = await files.read(id);
      if (!stored.equals(bytes)) throw new DriveError("Google Drive upload verification failed.");
      open(pairingKey(), id, stored);
      // Keep the staged file undiscoverable until a verified local commit disables local rotation.
      await store.updateProviderAsync(
        provider,
        async (state) => {
          const current = getOwnCredential(state.accounts, account);
          if (JSON.stringify(current) !== JSON.stringify(credential)) {
            throw new DriveError("Local login changed during upload. Retry sharing.");
          }
          const linked = { ...cachedCredential(id, credential), piAccountsGeneration: randomUUID() };
          return { ...state, accounts: defineOwn(state.accounts, account, linked) };
        },
        signal,
        { commitAfterLock: true },
      );
    } catch (error) {
      // A filesystem lock error can arrive just after the atomic rename.
      if (getPoolCredential(store.readSnapshot(), login)?.piAccountsDrive !== id) {
        await files.remove(id).catch(() => undefined);
      }
      throw error;
    }
    await files.publish(id);
    shared++;
  }
  return { shared, conflicts };
}

export async function linkLogins(store: AccountStore, logins: SharedLogin[], signal: AbortSignal) {
  let added = 0;
  let conflicts = 0;
  await store.updateAsync(async (data) => {
    for (const { id, provider, account, credential } of logins) {
      const state = data.providers[provider] ?? { accounts: {} };
      const existing = getOwnCredential(state.accounts, account);
      if (existing) {
        if (existing.piAccountsDrive !== id) conflicts++;
        continue;
      }
      const linked = { ...cachedCredential(id, credential), piAccountsGeneration: randomUUID() };
      data.providers[provider] = { ...state, accounts: defineOwn(state.accounts, account, linked) };
      added++;
    }
    return data;
  }, signal);
  return { added, conflicts };
}

export async function stopSharing(store: AccountStore, login: SharedLogin, keepLocal: boolean, signal: AbortSignal) {
  const { id, provider, account, credential, claim } = login;
  signal.throwIfAborted();
  if (keepLocal) {
    // First transfer exclusive refresh ownership back to the local store. Never delete its
    // only recoverable copy before the private local write has completed.
    let held = false;
    try {
      await store.updateProviderAsync(
        provider,
        async (state) => {
          if (getOwnCredential(state.accounts, account)?.piAccountsDrive !== id) {
            throw new DriveError("The local login changed. Retry from /accounts drive.");
          }
          held = await claimCurrent(pairingKey(), id, login);
          if (!held)
            throw new DriveError("Another PC claimed or updated this login. Finish the update there and retry.");
          const local = { ...credential, piAccountsGeneration: randomUUID() };
          return { ...state, accounts: defineOwn(state.accounts, account, local) };
        },
        signal,
        { commitAfterLock: true },
      );
    } catch (error) {
      if (held && getPoolCredential(store.readSnapshot(), login)?.piAccountsDrive === id) {
        await files.remove(claim).catch(() => undefined);
      }
      throw error;
    }
  } else if (getPoolCredential(await store.readAsync(signal), login)?.piAccountsDrive === id) {
    throw new DriveError("The login is now linked on this PC. Retry from /accounts drive.");
  }
  try {
    await files.remove(id);
  } catch (error) {
    if (!keepLocal) throw error;
    throw new DriveError("Login restored locally. Retry removing the Drive copy from /accounts drive.");
  }
  if (keepLocal) await files.remove(claim).catch(() => undefined);
}
