import { createCipheriv, createDecipheriv, randomBytes } from "node:crypto";
import { existsSync } from "node:fs";
import { join } from "node:path";
import { getAgentDir } from "@earendil-works/pi-coding-agent";
import { ensurePrivateDirectorySync, readPrivateFileSync, writePrivateFileSync } from "@expgolemclone/pi-private-files";
import { normalizeStoredCredential, parseAccountName, type StoredOAuthCredential } from "../account-store.js";
import { isOpenAIPoolProvider, type OpenAIPoolCandidate, samePoolCandidate } from "../shared-selection.js";
import { DriveError, driveFiles, fileId } from "./files.js";

export const KEY_FILE = "pi-accounts-drive.key";
export type DriveAccount = OpenAIPoolCandidate & {
  credential: StoredOAuthCredential;
  claim: string;
  previous?: string;
};

export function pairingKey(create = false): Buffer {
  const directory = getAgentDir();
  const path = join(directory, KEY_FILE);
  if (!existsSync(path)) {
    if (!create)
      throw new DriveError(`Copy ${KEY_FILE} to ${directory} from the sharing PC over a separate secure channel.`);
    ensurePrivateDirectorySync(directory);
    writePrivateFileSync(path, `${randomBytes(32).toString("base64url")}\n`);
  }
  const value = readPrivateFileSync(path, 128).trim();
  const key = Buffer.from(value, "base64url");
  if (key.length !== 32 || key.toString("base64url") !== value) throw new DriveError(`Invalid ${KEY_FILE}.`);
  return key;
}

// Never serialize arbitrary provider extensions, local selection, or generation metadata.
export function transferable(credential: StoredOAuthCredential): StoredOAuthCredential {
  const { access, refresh, expires, clientId, scopes, accountId } = credential;
  if (!refresh) throw new DriveError("This login has no refresh token. Sign in again before sharing.");
  return normalizeStoredCredential(
    {
      type: "oauth",
      access,
      refresh,
      expires,
      ...(typeof clientId === "string" ? { clientId } : {}),
      ...(Array.isArray(scopes) && scopes.every((scope) => typeof scope === "string") ? { scopes } : {}),
      ...(typeof accountId === "string" ? { accountId } : {}),
    },
    "Google Drive",
  );
}

// Drive returns 409 to the losing creator of a pre-generated ID. Re-read after acquiring it:
// a paused reader can resume after the previous writer has cleaned up an obsolete claim.
export async function claimCurrent(key: Buffer, id: string, observed: DriveAccount): Promise<boolean> {
  if (!(await driveFiles.claim(observed.claim))) return false;
  let held = false;
  try {
    const latest = open(key, id, await driveFiles.read(id));
    held = samePoolCandidate(observed, latest) && latest.claim === observed.claim;
    return held;
  } finally {
    if (!held) await driveFiles.remove(observed.claim).catch(() => undefined);
  }
}

export function cachedCredential(id: string, credential: StoredOAuthCredential): StoredOAuthCredential {
  // The rotating token is authoritative on Drive. Older Pi processes must not rotate a cached copy.
  return { ...credential, refresh: "", piAccountsDrive: id };
}

function context(id: string): Buffer {
  return Buffer.from(`pi-accounts:drive:v1:${fileId(id)}`);
}

export function seal(key: Buffer, id: string, account: DriveAccount): Buffer {
  const nonce = randomBytes(12);
  const cipher = createCipheriv("aes-256-gcm", key, nonce);
  cipher.setAAD(context(id));
  const body = cipher.update(JSON.stringify(account), "utf8");
  return Buffer.concat([nonce, body, cipher.final(), cipher.getAuthTag()]);
}

export function open(key: Buffer, id: string, sealed: Buffer): DriveAccount {
  try {
    const decipher = createDecipheriv("aes-256-gcm", key, sealed.subarray(0, 12));
    decipher.setAAD(context(id));
    decipher.setAuthTag(sealed.subarray(-16));
    const bytes = Buffer.concat([decipher.update(sealed.subarray(12, -16)), decipher.final()]);
    const data = JSON.parse(bytes.toString("utf8"));
    const name = parseAccountName(data.account);
    if (
      !name.ok ||
      name.name !== data.account ||
      /^(--)?default$/i.test(name.name) ||
      !isOpenAIPoolProvider(data.provider)
    ) {
      throw new Error();
    }
    return {
      provider: data.provider,
      account: name.name,
      credential: transferable(normalizeStoredCredential(data.credential, "Google Drive")),
      claim: fileId(data.claim),
      previous: data.previous === undefined ? undefined : fileId(data.previous),
    };
  } catch {
    throw new DriveError(`Cannot authenticate the Google Drive login. Check ${KEY_FILE} and the file integrity.`);
  }
}
