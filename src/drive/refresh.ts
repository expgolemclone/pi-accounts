import { existsSync, rmSync } from "node:fs";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { getAgentDir } from "@earendil-works/pi-coding-agent";
import { readPrivateFileSync, writePrivateFileSync } from "@expgolemclone/pi-private-files";
import type { StoredOAuthCredential } from "../account-store.js";
import type { AccountProviderId } from "../oauth.js";
import { DriveError, fileId, driveFiles as files } from "./files.js";
import { cachedCredential, claimCurrent, type DriveAccount, open, pairingKey, seal, transferable } from "./vault.js";

// Called under AccountStore's local lock, including during a quota probe.
export async function refreshDriveAccount(
  reference: unknown,
  provider: AccountProviderId,
  account: string,
  expiresBefore: number,
  refresh: (credential: StoredOAuthCredential) => Promise<StoredOAuthCredential>,
): Promise<StoredOAuthCredential> {
  const id = fileId(reference);
  const key = pairingKey();
  const pending = join(getAgentDir(), `pi-accounts-drive-${id}.pending`);
  const decode = (bytes: Buffer) => {
    const record = open(key, id, bytes);
    if (record.provider !== provider || record.account !== account)
      throw new DriveError("Google Drive login mismatch.");
    return record;
  };
  const read = async () => decode(await files.read(id));
  const commit = async (next: DriveAccount, bytes: Buffer) => {
    try {
      await files.replace(id, bytes);
      if (!(await files.read(id)).equals(bytes)) throw new Error("Unverified rotation.");
    } catch {
      throw new DriveError("The new login is saved on this PC. Retry here to finish the Google Drive update.");
    }
    rmSync(pending, { force: true });
    if (next.previous) await files.remove(next.previous).catch(() => undefined);
  };

  let current = await read();
  if (existsSync(pending)) {
    const bytes = Buffer.from(readPrivateFileSync(pending), "base64url");
    const next = decode(bytes);
    // A lost response may have been followed by another PC's successful refresh. Never roll it back.
    if (current.claim === next.previous) {
      await commit(next, bytes);
      current = next;
    } else {
      rmSync(pending);
      if (next.previous) await files.remove(next.previous).catch(() => undefined);
    }
  }
  if (current.credential.expires > expiresBefore) return cachedCredential(id, current.credential);

  const [successor] = await files.allocate(1);
  if (!(await claimCurrent(key, id, current))) {
    for (const wait of [250, 500, 1000, 2000, 3000]) {
      await delay(wait);
      const latest = await read();
      if (latest.claim !== current.claim && latest.credential.expires > expiresBefore) {
        return cachedCredential(id, latest.credential);
      }
    }
    throw new DriveError("Another PC claimed this login. Retry on that PC or sign in again. No token was reused.");
  }
  let credential: StoredOAuthCredential;
  try {
    credential = transferable(await refresh(current.credential));
  } catch {
    // Whether the provider consumed the token is unknown. Do not free the claim or forward its response.
    throw new DriveError("Google Drive login refresh failed. Sign in again before sharing a replacement.");
  }
  const next = { ...current, credential, previous: current.claim, claim: successor };
  const bytes = seal(key, id, next);
  writePrivateFileSync(pending, bytes.toString("base64url"));
  await commit(next, bytes);
  return cachedCredential(id, credential);
}
