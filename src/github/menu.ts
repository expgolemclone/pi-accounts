import type { ExtensionCommandContext } from "@earendil-works/pi-coding-agent";
import type { AccountStore } from "../account-store.js";
import { poolCandidateKey } from "../shared-selection.js";
import { linkLogins, localLogins, sharedLogins, shareLogins, stopSharing, type TransferCounts } from "./accounts.js";
import { DELETE_ALL, DOWNLOAD, githubActions, UPLOAD } from "./actions.js";
import { GitHubError, githubFiles } from "./files.js";

const STOP = "Stop sharing one login";
const STATUS = "accounts-github";

export async function runGitHubCommand(
  command: string,
  ctx: ExtensionCommandContext,
  store: AccountStore,
  signal: AbortSignal,
) {
  const notify = (message: string, level: "info" | "error" = "info") => {
    if (!signal.aborted) ctx.ui.notify(message, level);
  };
  const report = (action: string, { added, updated, unchanged, conflicts }: TransferCounts) =>
    notify(`${action} ${added}. Updated ${updated}. Unchanged ${unchanged}. Conflicts ${conflicts}.`);
  if (signal.aborted) return;
  if (!ctx.hasUI) return notify("/accounts github requires interactive UI.", "error");
  try {
    const choice =
      command === "github"
        ? await ctx.ui.select(
            "GitHub · private repository via gh\nDelete all removes every shared login. Other PCs will need to sign in again.",
            [DOWNLOAD, UPLOAD, STOP, DELETE_ALL],
            { signal },
          )
        : githubActions.find(({ value }) => value === command)?.label;
    if (signal.aborted) return;
    if (!choice && command === "github") return;
    if (choice === UPLOAD) {
      ctx.ui.setStatus(STATUS, "GitHub: uploading logins…");
      const selected = await localLogins(store, signal);
      if (!selected.length) return notify("No OpenAI OAuth logins on this PC.");
      const session = await githubFiles.resolveRepo({ createIfMissing: true }, signal);
      if (!session || signal.aborted) return;
      return report("Uploaded", await shareLogins(session, store, selected, signal));
    }
    if (choice !== DOWNLOAD && choice !== DELETE_ALL && choice !== STOP) {
      return notify("Use /accounts github upload, download or delete all.", "error");
    }
    ctx.ui.setStatus(STATUS, "GitHub: reading logins…");
    const session = await githubFiles.resolveRepo({ createIfMissing: false }, signal);
    if (signal.aborted) return;
    if (!session) return notify("No shared logins in GitHub.");
    const logins = await sharedLogins(session, signal);
    if (signal.aborted) return;
    if (!logins.length) return notify("No shared logins in GitHub.");
    if (choice === DOWNLOAD) {
      return report("Downloaded", await linkLogins(session, store, logins, signal));
    }
    let selected = logins;
    if (choice === STOP) {
      const name = await ctx.ui.select(STOP, logins.map(poolCandidateKey), { signal });
      const login = logins.find((item) => poolCandidateKey(item) === name);
      if (!login || signal.aborted) return;
      const confirmed = await ctx.ui.confirm(
        "Delete this login from GitHub?",
        `Remove ${name} from GitHub. If linked here, keep it on this PC. Other linked PCs must sign in again.`,
        { signal },
      );
      if (!confirmed || signal.aborted) return;
      selected = [login];
    }
    ctx.ui.setStatus(STATUS, `GitHub: removing ${selected.length} login(s)…`);
    const { deleted, restored } = await stopSharing(session, store, selected, signal);
    notify(`Deleted ${deleted} from GitHub. Restored ${restored} locally. Other PCs must sign in again.`);
  } catch (error) {
    notify(
      error instanceof GitHubError ? error.message : "GitHub operation failed. Check the private local account files.",
      "error",
    );
  } finally {
    ctx.ui.setStatus(STATUS, undefined);
  }
}
