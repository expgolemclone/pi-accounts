import { isDeepStrictEqual } from "node:util";
import { normalizeStoredCredential, parseAccountName, type StoredOAuthCredential } from "../account-store.js";
import { isOpenAIPoolProvider, type OpenAIPoolCandidate } from "../shared-selection.js";
import { DriveError, driveFiles, fileId } from "./files.js";

export type SharedLogin = OpenAIPoolCandidate & {
  id: string;
  credential: StoredOAuthCredential;
  claim: string;
  previous?: string;
};

// Keep provider extensions, local selection and generation metadata off Drive.
export function transferable(value: unknown): StoredOAuthCredential {
  const { access, refresh, expires, clientId, scopes, accountId } = normalizeStoredCredential(value, "Google Drive");
  if (!refresh) throw new DriveError("This login has no refresh token. Sign in again before sharing.");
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
export async function claimCurrent(observed: SharedLogin): Promise<boolean> {
  if (!(await driveFiles.claim(observed.claim))) return false;
  let held = false;
  try {
    held = isDeepStrictEqual(observed, await readLogin(observed.id));
    return held;
  } finally {
    if (!held) await driveFiles.remove(observed.claim).catch(() => undefined);
  }
}

export function cachedCredential(id: string, credential: StoredOAuthCredential): StoredOAuthCredential {
  // The rotating token is authoritative on Drive. Older Pi processes must not rotate a cached copy.
  return { ...credential, refresh: "", piAccountsDrive: id };
}
