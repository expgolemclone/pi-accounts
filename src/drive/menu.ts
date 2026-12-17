import { type ExtensionCommandContext, getAgentDir } from "@earendil-works/pi-coding-agent";
import type { AccountStore } from "../account-store.js";
import { getPoolCredential, poolCandidateKey } from "../shared-selection.js";
import { linkLogins, localLogins, sharedLogins, shareLogins, stopSharing } from "./accounts.js";
import { DriveError } from "./files.js";
import { KEY_FILE } from "./vault.js";

const SHARE = "Share OpenAI logins from this PC";
const LINK = "Add logins from Google Drive";
const STOP = "Stop sharing a Google Drive login";

export async function showDriveMenu(ctx: ExtensionCommandContext, store: AccountStore, signal: AbortSignal) {
  if (signal.aborted) return;
  if (!ctx.hasUI) {
    ctx.ui.notify("/accounts drive requires interactive UI.", "error");
    return;
  }
  const notify = (message: string, level: "info" | "error" = "info") => {
    if (!signal.aborted) ctx.ui.notify(message, level);
  };
  try {
    const choice = await ctx.ui.select("Google Drive · private app data via gws", [SHARE, LINK, STOP], { signal });
    if (!choice || signal.aborted) return;
    if (choice === SHARE) {
      const selected = await localLogins(store, signal);
      if (!selected.length) return notify("No OpenAI OAuth logins on this PC.");
      const count = selected.filter(({ credential }) => credential.piAccountsDrive === undefined).length;
      const confirmed = await ctx.ui.confirm(
        "Share OpenAI logins?",
        `Upload ${count} new OpenAI / Codex OAuth login(s) encrypted to the current gws account and finish any pending shares. Refresh will require Drive. Copy ${KEY_FILE} from ${getAgentDir()} to the other PC separately, never via Drive.`,
        { signal },
      );
      if (!confirmed || signal.aborted) return;
      const { shared, conflicts } = await shareLogins(store, selected, signal);
      notify(
        `Shared ${shared} login(s). Skipped ${conflicts} conflicting or unavailable login(s). Use /accounts drive on the other PC.`,
      );
      return;
    }
    const logins = await sharedLogins(signal);
    if (signal.aborted) return;
    if (!logins.length)
      return notify("No shared logins. Use the same Google account and gws OAuth app as the sharing PC.");
    if (choice === LINK) {
      const confirmed = await ctx.ui.confirm(
        "Add shared logins?",
        `Add up to ${logins.length} OpenAI / Codex logins. Existing accounts and selections will not be replaced.`,
        { signal },
      );
      if (!confirmed || signal.aborted) return;
      const { added, conflicts } = await linkLogins(store, logins, signal);
      notify(`Added ${added} login(s). Skipped ${conflicts} name conflict(s). Select a login with /accounts.`);
    } else if (choice === STOP) {
      const name = await ctx.ui.select("Stop sharing", logins.map(poolCandidateKey), { signal });
      const login = logins.find((item) => poolCandidateKey(item) === name);
      if (!login || signal.aborted) return;
      const keepLocal = getPoolCredential(await store.readAsync(signal), login)?.piAccountsDrive === login.id;
      const confirmed = await ctx.ui.confirm(
        keepLocal ? "Make this login local again?" : "Permanently delete the Drive copy?",
        `${keepLocal ? "Keep this login on this PC and remove it from Drive." : "This PC is not linked. Delete only the Drive copy."} Other linked PCs will need to sign in again for ${name}. Existing access tokens are not revoked.`,
        { signal },
      );
      if (!confirmed || signal.aborted) return;
      await stopSharing(store, login, keepLocal, signal);
      notify(
        keepLocal ? "Login restored locally and removed from Drive." : "Drive copy deleted. Local accounts unchanged.",
      );
    }
  } catch (error) {
    notify(
      error instanceof DriveError
        ? error.message
        : "Google Drive operation failed. Check the private local account files.",
      "error",
    );
  }
}
