import { createHash } from "node:crypto";
import { existsSync, rmSync } from "node:fs";
import { join } from "node:path";
import { getAgentDir } from "@earendil-works/pi-coding-agent";
import { readPrivateFileSync, writePrivateFileSync } from "@expgolemclone/pi-private-files";
import type { StoredCredential } from "../account-store.js";
import { isOpenAIPoolProvider, type OpenAIPoolProviderId, samePoolCandidate } from "../shared-selection.js";
import { GitHubError, type GitHubSession, githubFiles, loginPath, parseRepo } from "./files.js";
import { type SharedLogin, stringifyLogin, transferable } from "./login.js";

export type PendingHandoff = {
  repo: string;
  path: string;
  owner: string;
  provider: OpenAIPoolProviderId;
  account: string;
  credential: StoredCredential;
};

function pendingPath(repo: string, provider: OpenAIPoolProviderId, account: string): string {
  const digest = createHash("sha256").update(`${repo}\0${provider}\0${account}`).digest("hex").slice(0, 32);
  return join(getAgentDir(), `pi-accounts-github-${digest}.pending`);
}

function parsePending(raw: string, expectedRepo: string, expectedPath: string): PendingHandoff {
  try {
    const data = JSON.parse(raw) as Record<string, unknown>;
    if (
      !data ||
      typeof data !== "object" ||
      Array.isArray(data) ||
      parseRepo(data.repo) !== expectedRepo ||
      data.path !== expectedPath ||
      typeof data.owner !== "string" ||
      !data.owner.startsWith("pi-accounts-") ||
      !isOpenAIPoolProvider(typeof data.provider === "string" ? data.provider : undefined) ||
      typeof data.account !== "string" ||
      loginPath(data.provider as OpenAIPoolProviderId, data.account) !== expectedPath
    ) {
      throw new Error();
    }
    return {
      repo: expectedRepo,
      path: expectedPath,
      owner: data.owner,
      provider: data.provider as OpenAIPoolProviderId,
      account: data.account,
      credential: transferable(data.credential),
    };
  } catch {
    throw new GitHubError("Invalid pending GitHub login handoff.");
  }
}

export function hasPending(repo: string, provider: OpenAIPoolProviderId, account: string): boolean {
  return existsSync(pendingPath(repo, provider, account));
}

export function readPending(repo: string, provider: OpenAIPoolProviderId, account: string): PendingHandoff | undefined {
  const file = pendingPath(repo, provider, account);
  if (!existsSync(file)) return undefined;
  return parsePending(readPrivateFileSync(file), repo, loginPath(provider, account));
}

export function savePending(pending: PendingHandoff): void {
  writePrivateFileSync(
    pendingPath(pending.repo, pending.provider, pending.account),
    `${JSON.stringify(
      {
        repo: pending.repo,
        path: pending.path,
        owner: pending.owner,
        provider: pending.provider,
        account: pending.account,
        credential: transferable(pending.credential),
      },
      null,
      2,
    )}\n`,
  );
}

export function discardPending(repo: string, provider: OpenAIPoolProviderId, account: string): void {
  rmSync(pendingPath(repo, provider, account), { force: true });
}

// Both token rotation and explicit push/re-login transfer a single-use grant. Call under the
// local account lock using a fresh GitHub read on retry, never a stale listing.
export async function finishPending(
  session: GitHubSession,
  current: SharedLogin,
  local?: StoredCredential,
): Promise<SharedLogin> {
  const pending = readPending(session.repo, current.provider, current.account);
  const ownsClaim = pending && current.claim?.owner === pending.owner;
  // A mirror can replace another account ID. Only our own staged grant may supersede the ID on GitHub.
  const grant = ownsClaim ? pending.credential : current.credential;
  if (local && grant.accountId !== local.accountId) throw new GitHubError("GitHub login mismatch.");
  if (!pending) return current;
  if (current.repo !== pending.repo || current.path !== pending.path || !samePoolCandidate(current, pending)) {
    throw new GitHubError("GitHub login mismatch.");
  }
  if (ownsClaim) {
    const committed: SharedLogin = {
      repo: current.repo,
      path: current.path,
      sha: current.sha,
      provider: current.provider,
      account: current.account,
      credential: pending.credential,
    };
    try {
      const { sha } = await githubFiles.update(
        session,
        current.path,
        current.sha,
        stringifyLogin(committed),
        "update login",
      );
      current = { ...committed, sha };
    } catch {
      throw new GitHubError("The new login is saved on this PC. Retry here to finish the GitHub update.");
    }
  }
  // If claim.owner is no longer ours, our commit already landed (and another PC may have rotated it further).
  discardPending(session.repo, current.provider, current.account);
  return current;
}
