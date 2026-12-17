import type { ExtensionCommandContext } from "@earendil-works/pi-coding-agent";
import type { AccountStore } from "../account-store.js";
import { poolCandidateKey } from "../shared-selection.js";
import { linkLogins, localLogins, sharedLogins, shareLogins, stopSharing } from "./accounts.js";
import { DELETE_ALL, DOWNLOAD, driveActions, UPLOAD } from "./actions.js";
import { DriveError } from "./files.js";

const STOP = "Stop sharing one login";
const STATUS = "accounts-drive";

export async function runDriveCommand(
  command: string,
  ctx: ExtensionCommandContext,
  store: AccountStore,
  signal: AbortSignal,
) {
  const notify = (message: string, level: "info" | "error" = "info") => {
    if (!signal.aborted) ctx.ui.notify(message, level);
  };
  if (signal.aborted) return;
  if (!ctx.hasUI) return notify("/accounts drive requires interactive UI.", "error");
  try {
    const choice =
      command === "drive"
        ? await ctx.ui.select(
            "Google Drive · private app data via gws\nDelete all removes every shared login. Other PCs will need to sign in again.",
            [DOWNLOAD, UPLOAD, STOP, DELETE_ALL],
            { signal },
          )
        : driveActions.find(({ value }) => value === command)?.label;
    if (signal.aborted) return;
    if (!choice && command === "drive") return;
    if (choice === UPLOAD) {
      ctx.ui.setStatus(STATUS, "Drive: uploading logins…");
      const selected = await localLogins(store, signal);
      if (!selected.length) return notify("No OpenAI OAuth logins on this PC.");
      const { shared, conflicts } = await shareLogins(store, selected, signal);
      return notify(
        `Uploaded ${shared}. Already shared: ${selected.length - shared - conflicts}. Skipped: ${conflicts}.`,
      );
    }
    if (choice !== DOWNLOAD && choice !== DELETE_ALL && choice !== STOP) {
      return notify("Use /accounts drive upload, download or delete all.", "error");
    }
    ctx.ui.setStatus(STATUS, "Drive: reading logins…");
    const logins = await sharedLogins(signal);
    if (signal.aborted) return;
    if (!logins.length) return notify("No shared logins in Google Drive.");
    if (choice === DOWNLOAD) {
      const { added, conflicts } = await linkLogins(store, logins, signal);
      return notify(
        `Downloaded ${added}. Already linked: ${logins.length - added - conflicts}. Name conflicts: ${conflicts}.`,
      );
    }
    let selected = logins;
    if (choice === STOP) {
      const name = await ctx.ui.select(STOP, logins.map(poolCandidateKey), { signal });
      const login = logins.find((item) => poolCandidateKey(item) === name);
      if (!login || signal.aborted) return;
      const confirmed = await ctx.ui.confirm(
        "Delete this login from Drive?",
        `Remove ${name} from Drive. If linked here, keep it on this PC. Other linked PCs must sign in again.`,
        { signal },
      );
      if (!confirmed || signal.aborted) return;
      selected = [login];
    }
    ctx.ui.setStatus(STATUS, `Drive: removing ${selected.length} login(s)…`);
    const { deleted, restored } = await stopSharing(store, selected, signal);
    notify(`Deleted ${deleted} from Drive. Restored ${restored} locally. Other PCs must sign in again.`);
  } catch (error) {
    notify(
      error instanceof DriveError
        ? error.message
        : "Google Drive operation failed. Check the private local account files.",
      "error",
    );
  } finally {
    ctx.ui.setStatus(STATUS, undefined);
  }
}
