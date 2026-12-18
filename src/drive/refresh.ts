import { setTimeout as delay } from "node:timers/promises";
import type { StoredCredential } from "../account-store.js";
import type { AccountProviderId } from "../oauth.js";
import { DriveError, fileId, driveFiles as files } from "./files.js";
import { cachedCredential, claimCurrent, readLogin, type SharedLogin, stringifyLogin, transferable } from "./login.js";
import { finishPending, savePending } from "./pending.js";

const RELOGIN = "Google Drive login refresh failed. Sign in again before sharing a replacement.";

// Called under AccountStore's local lock, including during a quota probe.
export async function refreshDriveAccount(
  reference: unknown,
  provider: AccountProviderId,
  account: string,
  expiresBefore: number,
  refresh: (credential: StoredCredential) => Promise<StoredCredential | "revoked">,
): Promise<StoredCredential | "revoked"> {
  const id = fileId(reference);
  const checked = (record: SharedLogin) => {
    if (record.provider !== provider || record.account !== account)
      throw new DriveError("Google Drive login mismatch.");
    return record;
  };
  const current = await finishPending(checked(await readLogin(id)));
  if (current.replacementClaim) throw new DriveError(RELOGIN);
  if (current.credential.expires > expiresBefore) return cachedCredential(id, current.credential);

  const [successor] = await files.allocate(1);
  if (!(await claimCurrent(current))) {
    for (const wait of [250, 500, 1000, 2000, 3000]) {
      await delay(wait);
      const latest = checked(await readLogin(id));
      if (latest.replacementClaim) throw new DriveError(RELOGIN);
      if (latest.claim !== current.claim && latest.credential.expires > expiresBefore) {
        return cachedCredential(id, latest.credential);
      }
    }
    throw new DriveError("Another PC claimed this login. Retry on that PC or sign in again. No token was reused.");
  }
  let credential: StoredCredential;
  try {
    const refreshed = await refresh(current.credential);
    if (refreshed === "revoked") {
      // No rotation occurred. Release our claim without altering the shared login.
      await files.remove(current.claim).catch(() => undefined);
      return refreshed;
    }
    credential = transferable(refreshed);
  } catch {
    // Never free a possibly consumed token. Advertise a separate claim for re-login only;
    // a busy refresher has no such claim and cannot be displaced by an upload.
    const blocked = { ...current, replacementClaim: successor };
    await files.replace(id, stringifyLogin(blocked));
    await readLogin(id, blocked);
    throw new DriveError(RELOGIN);
  }
  const next = { ...current, credential, previous: current.claim, claim: successor };
  savePending(next);
  await finishPending(current);
  return cachedCredential(id, credential);
}
