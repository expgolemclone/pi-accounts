import { isDeepStrictEqual } from "node:util";
import { normalizeStoredCredential, parseAccountName, type StoredCredential } from "../account-store.js";
import { isOpenAIPoolProvider, type OpenAIPoolCandidate } from "../shared-selection.js";
import { DriveError, driveFiles, fileId } from "./files.js";

export type SharedLogin = OpenAIPoolCandidate & {
  id: string;
  credential: StoredCredential;
  claim: string;
  previous?: string;
  // A failed redemption keeps claim locked. Only a different grant can take this second lock.
  replacementClaim?: string;
};

// Keep provider extensions, local selection and generation metadata off Drive.
function oauthFields(value: unknown): StoredCredential {
  const { access, refresh, expires, clientId, scopes, accountId } = normalizeStoredCredential(value, "Google Drive");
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
  if (!grant.refresh) throw new DriveError("This login has no refresh token. Sign in again before sharing.");
  return grant;
}

export function matchesCache(local: StoredCredential, remote: StoredCredential) {
  return isDeepStrictEqual(oauthFields(local), { ...remote, refresh: "" });
}

export function stringifyLogin(login: SharedLogin): string {
  return `${JSON.stringify(login, null, 2)}\n`;
}

export function parseLogin(id: string, json: string): SharedLogin {
  try {
    const data = JSON.parse(json);
    const name = parseAccountName(data.account);
    if (
      data.id !== id ||
      !name.ok ||
      name.name !== data.account ||
      /^(--)?default$/i.test(name.name) ||
      !isOpenAIPoolProvider(data.provider)
    ) {
      throw new Error();
    }
    return {
      id,
      provider: data.provider,
      account: name.name,
      credential: transferable(data.credential),
      claim: fileId(data.claim),
      ...(data.previous === undefined ? {} : { previous: fileId(data.previous) }),
      ...(data.replacementClaim === undefined ? {} : { replacementClaim: fileId(data.replacementClaim) }),
    };
  } catch {
    // JSON.parse errors can contain a fragment of the login.
    throw new DriveError("Invalid Google Drive login JSON or mismatched file ID.");
  }
}

export async function readLogin(id: string, expected?: SharedLogin): Promise<SharedLogin> {
  const login = parseLogin(id, await driveFiles.read(id));
  // gws reformats JSON responses and can reorder object keys.
  if (expected && !isDeepStrictEqual(login, expected)) throw new DriveError("Google Drive upload verification failed.");
  return login;
}

// Drive returns 409 to the losing creator of a pre-generated ID. Re-read after acquiring it:
// a paused reader can resume after the previous writer has cleaned up an obsolete claim.
export async function claimCurrent(observed: SharedLogin, claim = observed.claim): Promise<boolean> {
  if (!(await driveFiles.claim(claim))) return false;
  let held = false;
  try {
    held = isDeepStrictEqual(observed, await readLogin(observed.id));
    return held;
  } finally {
    if (!held) await driveFiles.remove(claim).catch(() => undefined);
  }
}

export function cachedCredential(id: string, credential: StoredCredential): StoredCredential {
  // The rotating token is authoritative on Drive. Older Pi processes must not rotate a cached copy.
  return { ...credential, refresh: "", piAccountsDrive: id };
}
