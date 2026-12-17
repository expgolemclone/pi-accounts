import { randomUUID } from "node:crypto";
import {
  type AccountStore,
  type AccountsData,
  credentialGeneration,
  defineOwn,
  getOwnCredential,
  type StoredOAuthCredential,
} from "../account-store.js";
import {
  getPoolCredential,
  listOpenAIPoolAccounts,
  type OpenAIPoolCandidate,
  poolCandidateKey,
} from "../shared-selection.js";
import { DriveError, fileId, driveFiles as files } from "./files.js";
import { cachedCredential, claimCurrent, readLogin, type SharedLogin, stringifyLogin, transferable } from "./login.js";

export type LocalLogin = OpenAIPoolCandidate & { credential: StoredOAuthCredential };

export async function localLogins(store: AccountStore, signal: AbortSignal): Promise<LocalLogin[]> {
  return listOpenAIPoolAccounts(await store.readAsync(signal)).filter(
    (login): login is LocalLogin => login.credential.type === "oauth",
  );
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

export async function shareLogins(
  store: AccountStore,
  selected: LocalLogin[],
  signal: AbortSignal,
): Promise<{ shared: number; conflicts: number }> {
  const existing = await sharedLogins(signal);
  const published = new Set(existing.map(({ id }) => id));
  const names = new Set(existing.map(poolCandidateKey));
  signal.throwIfAborted();
  const fresh = selected.filter(
    (login) => login.credential.piAccountsDrive === undefined && !names.has(poolCandidateKey(login)),
  );
  const reserved: string[] = [];
  for (let remaining = fresh.length; remaining > 0; remaining -= 500) {
    signal.throwIfAborted();
    reserved.push(...(await files.allocate(Math.min(remaining, 500) * 2)));
  }
  let stagedIds: Promise<Set<string>> | undefined;
  let shared = 0;
  let conflicts = 0;
  await inBatches(selected, async (login) => {
    signal.throwIfAborted();
    const { credential, provider, account } = login;
    if (credential.piAccountsDrive !== undefined) {
      const id = fileId(credential.piAccountsDrive);
      if (published.has(id)) return;
      // Only resume this PC's interrupted publications, never resurrect a removed share.
      stagedIds ??= files.list(true).then((ids) => new Set(ids));
      if (!(await stagedIds).has(id)) {
        conflicts++;
        return;
      }
      const staged = await readLogin(id);
      if (poolCandidateKey(staged) !== poolCandidateKey(login)) throw new DriveError("Staged login mismatch.");
      await files.publish(id);
      shared++;
      return;
    }
    if (names.has(poolCandidateKey(login))) {
      conflicts++;
      return;
    }
    const [id, claim] = reserved.splice(0, 2);
    const record = { id, provider, account, credential: transferable(credential), claim };
    signal.throwIfAborted();
    try {
      await files.stage(id, stringifyLogin(record));
      await readLogin(id, record);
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
  });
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

// A committed restore must keep its refresh claim until Drive confirms deletion. The
// generation identifies this exact handoff on retry, even after a local token refresh.
function restoredGeneration(login: SharedLogin) {
  return `drive:${login.id}:${login.claim}`;
}

export async function stopSharing(store: AccountStore, logins: SharedLogin[], signal: AbortSignal) {
  const snapshot = await store.readAsync(signal);
  const isRestored = (data: AccountsData, login: SharedLogin) =>
    credentialGeneration(getPoolCredential(data, login)) === restoredGeneration(login);
  const acquired: SharedLogin[] = [];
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
      if (!(await claimCurrent(login)))
        throw new DriveError("Another PC claimed or updated a login. No logins deleted. Finish the update and retry.");
      acquired.push(login);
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
          if (!login || local.credential.type !== "oauth" || poolCandidateKey(local) !== poolCandidateKey(login))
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
    await inBatches(acquired, async (login) => {
      if (!isRestored(current, login)) await files.remove(login.claim).catch(() => undefined);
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
      if (isRestored(committed, login)) return;
    }
    await files.remove(login.claim).catch(() => undefined);
  });

  // A missing acknowledgement is not necessarily a failed deletion.
  let deleted = logins.length;
  if (uncertain.length) {
    const remaining = new Set(await files.list());
    await inBatches(uncertain, async (login) => {
      if (remaining.has(login.id)) deleted--;
      else if (isRestored(committed, login)) await files.remove(login.claim).catch(() => undefined);
    });
    if (deleted !== logins.length)
      throw new DriveError(
        `Deleted ${deleted} of ${logins.length} from Drive. Restored ${restored} locally. Retry on this PC.`,
      );
  }
  return { deleted, restored };
}
