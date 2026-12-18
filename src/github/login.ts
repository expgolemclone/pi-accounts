import { randomUUID } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import { normalizeStoredCredential, parseAccountName, type StoredCredential } from "../account-store.js";
import { isOpenAIPoolProvider, type OpenAIPoolCandidate } from "../shared-selection.js";
import { GitHubError, type GitHubSession, githubFiles, parseLoginPath } from "./files.js";

const CLAIM_PREFIX = "pi-accounts-";
const CLAIM_OWNER_RE = /^pi-accounts-[A-Za-z0-9_-]{1,100}$/;

export type LoginClaim = {
  owner: string;
  kind: "active" | "blocked";
};

export type SharedLogin = OpenAIPoolCandidate & {
  repo: string;
  path: string;
  sha: string;
  credential: StoredCredential;
  claim?: LoginClaim;
};

type StoredLoginPayload = {
  provider: OpenAIPoolCandidate["provider"];
  account: string;
  credential: StoredCredential;
  claim?: LoginClaim;
};

// Keep provider extensions, local selection and generation metadata off GitHub.
function oauthFields(value: unknown): StoredCredential {
  const { access, refresh, expires, clientId, scopes, accountId } = normalizeStoredCredential(value, "GitHub");
  return {
    type: "oauth",
    access,
    refresh,
    expires,
    ...(typeof clientId === "string" ? { clientId } : {}),
    ...(Array.isArray(scopes) && scopes.every((scope) => typeof scope === "string") ? { scopes } : {}),
    ...(typeof accountId === "string" ? { accountId } : {}),
  };
}

export function transferable(value: unknown): StoredCredential {
  const grant = oauthFields(value);
  if (!grant.refresh) throw new GitHubError("This login has no refresh token. Sign in again before sharing.");
  return grant;
}

export function matchesCache(local: StoredCredential, remote: StoredCredential): boolean {
  return isDeepStrictEqual(oauthFields(local), { ...remote, refresh: "" });
}

export function newClaimOwner(): string {
  return CLAIM_PREFIX + randomUUID();
}

export function stringifyLogin(login: Pick<SharedLogin, "provider" | "account" | "credential" | "claim">): string {
  const payload: StoredLoginPayload = {
    provider: login.provider,
    account: login.account,
    credential: transferable(login.credential),
    ...(login.claim ? { claim: login.claim } : {}),
  };
  return `${JSON.stringify(payload, null, 2)}\n`;
}

function parseClaim(value: unknown): LoginClaim | undefined {
  if (value === undefined) return undefined;
  if (!value || typeof value !== "object" || Array.isArray(value)) throw new Error();
  const { owner, kind } = value as { owner?: unknown; kind?: unknown };
  if (typeof owner !== "string" || !CLAIM_OWNER_RE.test(owner)) throw new Error();
  if (kind !== "active" && kind !== "blocked") throw new Error();
  return { owner, kind };
}

export function parseLogin(repo: string, path: string, sha: string, json: string): SharedLogin {
  const expected = parseLoginPath(path);
  if (!expected) throw new GitHubError("Invalid GitHub login path.");
  try {
    const data = JSON.parse(json) as Record<string, unknown>;
    const account = typeof data.account === "string" ? parseAccountName(data.account) : { ok: false as const };
    if (
      !data ||
      typeof data !== "object" ||
      Array.isArray(data) ||
      !account.ok ||
      account.name !== data.account ||
      /^(--)?default$/i.test(account.name) ||
      !isOpenAIPoolProvider(typeof data.provider === "string" ? data.provider : undefined) ||
      data.provider !== expected.provider ||
      account.name !== expected.account
    ) {
      throw new Error();
    }
    const claim = parseClaim(data.claim);
    return {
      repo,
      path,
      sha,
      provider: expected.provider,
      account: expected.account,
      credential: transferable(data.credential),
      ...(claim ? { claim } : {}),
    };
  } catch {
    // JSON.parse errors can contain a fragment of the login.
    throw new GitHubError("Invalid GitHub login JSON or mismatched path.");
  }
}

export async function readLogin(session: GitHubSession, path: string, signal?: AbortSignal): Promise<SharedLogin> {
  const file = await githubFiles.read(session, path, signal);
  return parseLogin(session.repo, path, file.sha, file.content);
}

export async function claimLogin(
  session: GitHubSession,
  observed: SharedLogin,
  signal?: AbortSignal,
): Promise<(SharedLogin & { claim: LoginClaim }) | undefined> {
  const claim: LoginClaim = { owner: newClaimOwner(), kind: "active" };
  const next: SharedLogin & { claim: LoginClaim } = { ...observed, claim };
  try {
    const { sha } = await githubFiles.update(
      session,
      observed.path,
      observed.sha,
      stringifyLogin(next),
      "claim login",
      signal,
    );
    return { ...next, sha };
  } catch (error) {
    if (error instanceof GitHubError && (error.reason === "conflict" || error.reason === "notFound")) {
      return undefined;
    }
    // A lost response may have committed our claim on GitHub. Release only if we own it.
    await readLogin(session, observed.path)
      .then(async (current) => {
        if (current.claim?.owner === claim.owner) {
          await githubFiles.update(
            session,
            current.path,
            current.sha,
            stringifyLogin({ ...current, claim: observed.claim }),
            "release claim",
          );
        }
      })
      .catch(() => undefined);
    throw error;
  }
}

export async function restoreClaimState(
  session: GitHubSession,
  claimed: SharedLogin & { claim: LoginClaim },
  previousClaim?: LoginClaim,
  signal?: AbortSignal,
): Promise<void> {
  await githubFiles.update(
    session,
    claimed.path,
    claimed.sha,
    stringifyLogin({ ...claimed, claim: previousClaim }),
    previousClaim ? "restore claim" : "release claim",
    signal,
  );
}

export function cachedCredential(repo: string, credential: StoredCredential): StoredCredential {
  // The rotating token is authoritative on GitHub. Older Pi processes must not rotate a cached copy.
  return { ...credential, refresh: "", piAccountsGitHub: repo };
}
