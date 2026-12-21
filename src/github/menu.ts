import type { ExtensionCommandContext } from "@earendil-works/pi-coding-agent";
import type { AccountStore } from "../account-store.ts";
import { poolCandidateKey } from "../shared-selection.ts";
import { localLogins, pullLogins, pushLogins, sharedLogins, unshareLogins } from "./accounts.ts";
import { githubActions } from "./actions.ts";
import { GitHubError, githubFiles } from "./files.ts";
import type { ConfirmMirror, TransferCounts } from "./transfer.ts";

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
  if (signal.aborted) return;
  if (!ctx.hasUI) return notify("/accounts github requires interactive UI.", "error");
  try {
    let action = githubActions.find(({ value }) => value === command);
    if (command === "github") {
      const choice = await ctx.ui.select(
        "OpenAI and Codex · private GitHub repository via gh\nAfter unsharing, other linked PCs must sign in again.",
        githubActions.map(({ label }) => label),
        { signal },
      );
      if (!choice || signal.aborted) return;
      action = githubActions.find(({ label }) => label === choice);
    }
    if (!action) {
      return notify(`Use /accounts github with: ${githubActions.map(({ name }) => name).join(", ")}.`, "error");
    }

    const { name, verb, flag } = action;
    const push = verb === "push";
    const mirror = flag === "--mirror";
    ctx.ui.setStatus(STATUS, "GitHub: reading logins…");
    const local = push ? await localLogins(store, signal) : [];
    if (push && !mirror && !local.length) return notify("No OpenAI OAuth logins on this PC.");
    const session = await githubFiles.resolveRepo(signal);
    if (signal.aborted) return;
    if (!session.exists && !push) {
      if (mirror) return notify("GitHub repository not found. No local logins changed.", "error");
      return notify("No shared logins on GitHub.");
    }
    const confirmMirror: ConfirmMirror = async ({ added, updated, deleted, emptySource }) => {
      const source = push ? "this PC" : session.repo;
      const target = push ? session.repo : "this PC";
      const lines = [
        `Add ${added}. Update ${updated.length}. Delete ${deleted.length}.`,
        push
          ? "OpenAI and Codex logins are shared as plain JSON in a private repository."
          : "This includes unshared OpenAI and Codex logins on this PC.",
      ];
      if (!session.exists && added) lines.push(`Create the private repository ${session.repo}.`);
      if (emptySource && deleted.length)
        lines.push(`The source is empty. Delete ALL named OpenAI and Codex logins from ${target}.`);
      if (updated.length) lines.push(`Replace: ${updated.join(", ")}`);
      if (deleted.length) lines.push(`Delete: ${deleted.join(", ")}`);
      if (push && deleted.length) lines.push("Other PCs linked to deleted logins must sign in again.");
      const confirmed = await ctx.ui.confirm(`Mirror ${source} → ${target}?`, lines.join("\n"), { signal });
      if (!confirmed || signal.aborted) return false;
      ctx.ui.setStatus(STATUS, `GitHub: ${name}…`);
      return true;
    };
    const report = (counts: TransferCounts | undefined) => {
      if (!counts) return;
      const { added, updated, unchanged, conflicts, deleted } = counts;
      notify(
        `${name}: Added ${added}. Updated ${updated}. Unchanged ${unchanged}. Conflicts ${conflicts}.` +
          (mirror ? ` Deleted ${deleted}.` : ""),
      );
    };
    if (push) {
      if (!mirror) ctx.ui.setStatus(STATUS, "GitHub: pushing logins…");
      return report(await pushLogins(session, store, local, signal, mirror ? confirmMirror : undefined));
    }
    const logins = await sharedLogins(session, signal);
    if (signal.aborted) return;
    if (!mirror && !logins.length) return notify("No shared logins on GitHub.");
    if (verb === "pull") {
      return report(await pullLogins(session, store, logins, signal, mirror ? confirmMirror : undefined));
    }
    let selected = logins;
    if (flag !== "--all") {
      const key = await ctx.ui.select("Unshare one login", logins.map(poolCandidateKey), { signal });
      const login = logins.find((item) => poolCandidateKey(item) === key);
      if (!login || signal.aborted) return;
      const confirmed = await ctx.ui.confirm(
        "Unshare this login?",
        `Remove ${key} from GitHub. If linked here, keep it on this PC. Other linked PCs must sign in again.`,
        { signal },
      );
      if (!confirmed || signal.aborted) return;
      selected = [login];
    }
    ctx.ui.setStatus(STATUS, `GitHub: unsharing ${selected.length} login(s)…`);
    const { deleted, restored } = await unshareLogins(session, store, selected, signal);
    notify(`Unshared ${deleted} from GitHub. Restored ${restored} locally. Other linked PCs must sign in again.`);
  } catch (error) {
    notify(
      error instanceof GitHubError ? error.message : "GitHub operation failed. Check the private local account files.",
      "error",
    );
  } finally {
    ctx.ui.setStatus(STATUS, undefined);
  }
}
