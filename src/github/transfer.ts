import { isDeepStrictEqual } from "node:util";
import type { StoredCredential } from "../account-store.js";
import { type OpenAIPoolCandidate, poolCandidateKey } from "../shared-selection.js";
import { GitHubError, type GitHubSession, githubFiles, loginPath } from "./files.js";
import { matchesCache, type SharedLogin, transferable } from "./login.js";
import { hasPending } from "./pending.js";

export type LocalLogin = OpenAIPoolCandidate & { credential: StoredCredential };
export type Change = "added" | "updated" | "unchanged" | "conflicts";
export type TransferCounts = Record<Change | "deleted", number>;
export type ConfirmMirror = (preview: {
  added: number;
  updated: string[];
  deleted: string[];
  emptySource: boolean;
}) => Promise<boolean>;

export function planTransfer<S extends OpenAIPoolCandidate, T extends OpenAIPoolCandidate>(
  source: S[],
  target: T[],
  compare: (source: S, target?: T) => Change,
) {
  const remaining = new Map(target.map((item) => [poolCandidateKey(item), item]));
  const steps = source.map((item) => {
    const key = poolCandidateKey(item);
    const existing = remaining.get(key);
    remaining.delete(key);
    return { item, existing, change: compare(item, existing) };
  });
  return { steps, extra: [...remaining.values()] };
}

export function pushChange(repo: string, local: LocalLogin, remote: SharedLogin | undefined, mirror: boolean): Change {
  const { provider, account, credential } = local;
  const reference = credential.piAccountsGitHub;
  if (reference !== undefined && reference !== repo) return "conflicts";
  if (!mirror && hasPending(repo, provider, account)) return remote ? "updated" : "conflicts";
  if (!remote) return reference === undefined && credential.refresh ? "added" : "conflicts";
  if (remote.claim?.kind === "active") return "conflicts";
  if (credential.accountId !== remote.credential.accountId && (!mirror || !credential.refresh)) return "conflicts";
  // A linked PC holds only an access cache, never a grant to publish, even when mirroring.
  if (!credential.refresh) return reference === repo && !remote.claim ? "unchanged" : "conflicts";
  if (remote.claim?.kind === "blocked" && credential.refresh === remote.credential.refresh) return "conflicts";
  return isDeepStrictEqual(transferable(credential), remote.credential) ? "unchanged" : "updated";
}

export function pullChange(repo: string, remote: SharedLogin, local: LocalLogin | undefined, mirror: boolean): Change {
  if (remote.claim || (!mirror && hasPending(repo, remote.provider, remote.account))) return "conflicts";
  if (!local) return "added";
  const { credential } = local;
  if (
    credential.piAccountsGitHub !== repo ||
    credential.refresh ||
    credential.accountId !== remote.credential.accountId
  ) {
    return mirror ? "updated" : "conflicts";
  }
  return matchesCache(credential, remote.credential) ? "unchanged" : "updated";
}

export function tally(results: Change[], deleted = 0): TransferCounts {
  const counts = { added: 0, updated: 0, unchanged: 0, conflicts: 0, deleted };
  for (const result of results) counts[result]++;
  return counts;
}

export function mirrorPreview({
  steps,
  extra,
}: {
  steps: Array<{ item: OpenAIPoolCandidate; change: Change }>;
  extra: OpenAIPoolCandidate[];
}) {
  const conflict = steps.find(({ change }) => change === "conflicts");
  if (conflict) {
    throw new GitHubError(`Cannot mirror ${poolCandidateKey(conflict.item)}. Finish the update or sign in again.`);
  }
  return {
    added: steps.filter(({ change }) => change === "added").length,
    updated: steps.filter(({ change }) => change === "updated").map(({ item }) => poolCandidateKey(item)),
    deleted: extra.map(poolCandidateKey),
    emptySource: steps.length === 0,
  };
}

export function checkHandoffs(repo: string, local: LocalLogin[], remote: SharedLogin[]) {
  const byKey = new Map([...remote, ...local].map((login) => [poolCandidateKey(login), login]));
  for (const [key, { provider, account, credential }] of byKey) {
    loginPath(provider, account);
    const reference = credential.piAccountsGitHub;
    if (
      hasPending(repo, provider, account) ||
      (typeof reference === "string" && reference !== repo && hasPending(reference, provider, account))
    ) {
      throw new GitHubError(`Pending update for ${key}. Run /accounts github push on this PC before mirroring.`);
    }
  }
  const busy = remote.find((login) => login.claim?.kind === "active");
  if (busy) throw new GitHubError(`Another PC claimed ${poolCandidateKey(busy)}. Finish the update before mirroring.`);
}

// The confirmation authorizes specific revisions, not a new diff calculated after the user responds.
export async function checkRemote(session: GitHubSession, expected: SharedLogin[], signal: AbortSignal) {
  const entries = await githubFiles.list(session, signal);
  const shas = new Map(expected.map(({ path, sha }) => [path, sha]));
  if (entries.length !== shas.size || entries.some(({ path, sha }) => shas.get(path) !== sha)) {
    throw new GitHubError("GitHub logins changed. Review the mirror again.");
  }
}

export function checkLocal(current: LocalLogin[], expected: LocalLogin[]) {
  if (!isDeepStrictEqual(current, expected)) throw new GitHubError("Local logins changed. Review the mirror again.");
}
