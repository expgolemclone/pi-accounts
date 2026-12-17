import { existsSync, rmSync } from "node:fs";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { getAgentDir } from "@earendil-works/pi-coding-agent";
import { readPrivateFileSync, writePrivateFileSync } from "@expgolemclone/pi-private-files";
import type { StoredOAuthCredential } from "../account-store.js";
import type { AccountProviderId } from "../oauth.js";
import { DriveError, fileId, driveFiles as files } from "./files.js";
import {
  cachedCredential,
  claimCurrent,
  parseLogin,
  readLogin,
  type SharedLogin,
  stringifyLogin,
  transferable,
} from "./login.js";

// Called under AccountStore's local lock, including during a quota probe.
export async function refreshDriveAccount(
  reference: unknown,
  provider: AccountProviderId,
  account: string,
  expiresBefore: number,
  refresh: (credential: StoredOAuthCredential) => Promise<StoredOAuthCredential>,
): Promise<StoredOAuthCredential> {
  const id = fileId(reference);
  const pending = join(getAgentDir(), `pi-accounts-drive-${id}.pending`);
  const checked = (record: SharedLogin) => {
    if (record.provider !== provider || record.account !== account)
      throw new DriveError("Google Drive login mismatch.");
    return record;
  };
  const commit = async (next: SharedLogin) => {
    try {
      await files.replace(id, stringifyLogin(next));
      await readLogin(id, next);
    } catch {
      throw new DriveError("The new login is saved on this PC. Retry here to finish the Google Drive update.");
    }
    rmSync(pending, { force: true });
    if (next.previous) await files.remove(next.previous).catch(() => undefined);
  };

  let current = checked(await readLogin(id));
  if (existsSync(pending)) {
    const next = checked(parseLogin(id, readPrivateFileSync(pending)));
    // A lost response may have been followed by another PC's successful refresh. Never roll it back.
    if (current.claim === next.previous) {
      await commit(next);
      current = next;
    } else {
      rmSync(pending);
      if (next.previous) await files.remove(next.previous).catch(() => undefined);
    }
  }
  if (current.credential.expires > expiresBefore) return cachedCredential(id, current.credential);

  const [successor] = await files.allocate(1);
  if (!(await claimCurrent(current))) {
    for (const wait of [250, 500, 1000, 2000, 3000]) {
      await delay(wait);
      const latest = checked(await readLogin(id));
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
  writePrivateFileSync(pending, stringifyLogin(next));
  await commit(next);
  return cachedCredential(id, credential);
}
