import { existsSync, rmSync } from "node:fs";
import { join } from "node:path";
import { isDeepStrictEqual } from "node:util";
import { getAgentDir } from "@earendil-works/pi-coding-agent";
import { readPrivateFileSync, writePrivateFileSync } from "@expgolemclone/pi-private-files";
import { samePoolCandidate } from "../shared-selection.js";
import { DriveError, fileId, driveFiles as files } from "./files.js";
import { isFileClaim, parseLogin, readLogin, type SharedLogin, stringifyLogin } from "./login.js";

function pendingPath(id: string) {
  return join(getAgentDir(), `pi-accounts-drive-${fileId(id)}.pending`);
}

export function hasPending(id: string) {
  return existsSync(pendingPath(id));
}

export function readPending(id: string): SharedLogin | undefined {
  return hasPending(id) ? parseLogin(id, readPrivateFileSync(pendingPath(id))) : undefined;
}

export function savePending(next: SharedLogin) {
  writePrivateFileSync(pendingPath(next.id), stringifyLogin(next));
}

export function discardPending(id: string) {
  rmSync(pendingPath(id), { force: true });
}

// Both token rotation and explicit re-login transfer a single-use grant. Call under the local
// account lock, using a fresh Drive read on retry, never a listing from before the lock.
export async function finishPending(current: SharedLogin): Promise<SharedLogin> {
  const pending = readPending(current.id);
  if (!pending) return current;
  // A recovery lock belongs to the old grant, never to its successor.
  const { replacementClaim, ...next } = pending;
  if (!next.previous || !samePoolCandidate(current, next)) throw new DriveError("Google Drive login mismatch.");
  if (current.claim === next.previous) {
    if (current.replacementClaim !== replacementClaim) throw new DriveError("Google Drive claim mismatch.");
    try {
      await files.replace(next.id, stringifyLogin(next), next.claim);
      await readLogin(next.id, next);
    } catch {
      throw new DriveError("The new login is saved on this PC. Retry here to finish the Google Drive update.");
    }
    current = next;
  } else if (current.claim === next.claim && !isDeepStrictEqual(current.credential, next.credential)) {
    throw new DriveError("Google Drive upload verification failed.");
  }
  // A lost acknowledgement may have been followed by another PC's successful rotation.
  // Its newer grant must win, even if our pending file is still present.
  discardPending(current.id);
  // A handoff or failed refresh started before the upgrade can still hold file locks.
  if (isFileClaim(replacementClaim ?? next.claim)) await files.removeOldClaim(next.previous).catch(() => undefined);
  if (replacementClaim && isFileClaim(next.claim)) await files.removeOldClaim(replacementClaim).catch(() => undefined);
  return current;
}
