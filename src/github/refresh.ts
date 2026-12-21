import { setTimeout as delay } from "node:timers/promises";
import type { StoredCredential } from "../account-store.ts";
import type { AccountProviderId } from "../oauth.ts";
import { isOpenAIPoolProvider } from "../shared-selection.ts";
import { GitHubError, githubFiles, loginPath, parseRepo } from "./files.ts";
import { cachedCredential, claimLogin, readLogin, restoreClaimState, stringifyLogin, transferable } from "./login.ts";
import { finishPending, savePending } from "./pending.ts";

const RELOGIN = "GitHub login refresh failed. Sign in again before sharing a replacement.";
const POLL_WAIT_MS = [250, 500, 1000, 2000, 3000];

// Called under AccountStore's local lock, including during a quota probe.
export async function refreshGitHubAccount(
  reference: unknown,
  provider: AccountProviderId,
  account: string,
  expiresBefore: number,
  refresh: (credential: StoredCredential) => Promise<StoredCredential | "revoked">,
): Promise<StoredCredential | "revoked"> {
  if (!isOpenAIPoolProvider(provider)) throw new GitHubError("GitHub login mismatch.");
  const repo = parseRepo(reference);
  const path = loginPath(provider, account);
  const session = { repo, token: await githubFiles.getToken() };
  await githubFiles.verifyPrivateRepo(session);
  const readCurrent = () => readLogin(session, path);

  const current = await finishPending(session, await readCurrent());
  if (current.claim?.kind === "blocked") throw new GitHubError(RELOGIN);
  if (!current.claim && current.credential.expires > expiresBefore) {
    return cachedCredential(session.repo, current.credential);
  }

  const claimed = current.claim ? undefined : await claimLogin(session, current);
  if (!claimed) {
    for (const wait of POLL_WAIT_MS) {
      await delay(wait);
      const latest = await readCurrent();
      if (latest.claim?.kind === "blocked") throw new GitHubError(RELOGIN);
      if (!latest.claim && latest.credential.expires > expiresBefore) {
        return cachedCredential(session.repo, latest.credential);
      }
    }
    throw new GitHubError("Another PC claimed this login. Retry on that PC or sign in again. No token was reused.");
  }

  let credential: StoredCredential;
  try {
    const refreshed = await refresh(claimed.credential);
    if (refreshed === "revoked") {
      // No rotation occurred. Release our claim without altering the shared login.
      await restoreClaimState(session, claimed, undefined).catch(() => undefined);
      return refreshed;
    }
    credential = transferable(refreshed);
  } catch {
    // Persist the re-login requirement before releasing the possibly consumed token.
    const blocked = { ...claimed, claim: { owner: claimed.claim.owner, kind: "blocked" as const } };
    await githubFiles.update(session, claimed.path, claimed.sha, stringifyLogin(blocked), "block failed login refresh");
    throw new GitHubError(RELOGIN);
  }

  savePending({
    repo: session.repo,
    path: claimed.path,
    owner: claimed.claim.owner,
    provider,
    account,
    credential,
  });
  const committed = await finishPending(session, claimed);
  return cachedCredential(session.repo, committed.credential);
}
