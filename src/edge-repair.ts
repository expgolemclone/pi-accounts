import { execFile } from "node:child_process";
import { randomUUID } from "node:crypto";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { isDeepStrictEqual } from "node:util";
import { type ExtensionCommandContext, getAgentDir } from "@earendil-works/pi-coding-agent";
import {
  type AccountStore,
  defineOwn,
  emailPattern,
  getOwnCredential,
  loginEmail,
  normalizeStoredCredential,
  parseAccountName,
  setEdgeLink,
} from "./account-store.ts";
import { type AccountProviderAdapter, loginWithOAuthUI } from "./oauth.ts";
import { runtimeRequire } from "./runtime-dependencies.ts";
import {
  isOpenAIPoolProvider,
  listOpenAIPoolAccounts,
  poolCandidateKey,
  readSharedSelection,
  samePoolCandidate,
  syncPoolProviders,
} from "./shared-selection.ts";

type EdgeProfile = { id: string; name: string };

// The installed Windows CLI is a .cmd shim. No account names, tokens or OAuth URLs in shell arguments.
function cli(command: "profiles --json" | "profiles authorize", signal: AbortSignal, input?: string): Promise<string> {
  return new Promise((resolve, reject) => {
    const failed = () => reject(new Error("Check chatgpt-cli and close the dedicated Edge profile before retrying."));
    const koffi: typeof import("koffi") = runtimeRequire("koffi");
    const elevated = koffi.load("shell32.dll").func("int __stdcall IsUserAnAdmin()")();
    const args = ["/d", "/c", `chatgpt-cli ${command}`];
    const child = execFile(
      elevated ? "gsudo.exe" : "cmd.exe",
      elevated ? ["-i", "Medium", "-d", "cmd.exe", ...args] : args,
      { cwd: getAgentDir(), windowsHide: true, signal, timeout: 90_000 },
      (error, stdout) => (error ? failed() : resolve(stdout)),
    );
    child.stdin?.on("error", failed);
    if (!input || !child.stdout) child.stdin?.end();
    else {
      // Do not authorize a window after Escape, even if the .cmd child is still checking the profile.
      child.stdin?.write(`${input}\n`);
      createInterface({ input: child.stdout }).once("line", (line) => {
        if (!signal.aborted && line === "verified") child.stdin?.end("open\n");
        else child.stdin?.destroy();
      });
      const cancel = () => child.stdin?.destroy();
      signal.addEventListener("abort", cancel, { once: true });
      child.once("exit", () => {
        signal.removeEventListener("abort", cancel);
        cancel();
      });
    }
  });
}

export const edgeBrowser = {
  async profiles(signal: AbortSignal): Promise<EdgeProfile[]> {
    const entries: unknown = JSON.parse(await cli("profiles --json", signal));
    if (!Array.isArray(entries)) throw new Error("Invalid chatgpt-cli profile list.");
    return entries.filter(
      (p) =>
        typeof p?.id === "string" &&
        /^[a-f0-9]{32}$/.test(p.id) &&
        typeof p.name === "string" &&
        emailPattern.test(p.name),
    );
  },
  async authorize(profile: EdgeProfile, url: string, signal: AbortSignal) {
    await cli("profiles authorize", signal, JSON.stringify({ id: profile.id, name: profile.name, url }));
  },
};

export async function repairLogin(
  ctx: ExtensionCommandContext,
  store: AccountStore,
  providers: readonly AccountProviderAdapter[],
  signal: AbortSignal,
  name = "",
) {
  if (ctx.mode !== "tui" || process.platform !== "win32") {
    return ctx.ui.notify("Edge repair requires the interactive Windows terminal.", "warning");
  }
  const data = await store.readAsync(signal);
  const choices = providers
    .flatMap((adapter) => {
      const provider = adapter.id;
      if (!isOpenAIPoolProvider(provider)) return [];
      const state = data.providers[provider];
      if (!state) return [];
      const names = new Set([...Object.keys(state.edgeProfiles ?? {}), ...Object.keys(state.accounts)]);
      return [...names].flatMap((account) => {
        if (!parseAccountName(account).ok) return [];
        const current = getOwnCredential(state.accounts, account);
        const link = state.edgeProfiles?.[account];
        const label = `${provider}:${account}${current ? "" : " - sign-in required"}`;
        return [{ adapter, provider, account, current, link, label }];
      });
    })
    .sort((a, b) => Number(!!a.current) - Number(!!b.current));
  if (!choices.length) return ctx.ui.notify("No saved or expired OpenAI logins.", "info");
  const label =
    name ||
    (await ctx.ui.select(
      "Repair login",
      choices.map((c) => c.label),
      { signal },
    ));
  const target = choices.find((c) => (name ? poolCandidateKey(c) === name : c.label === label));
  if (name && !target) return ctx.ui.notify("Unknown login. Use /accounts repair to choose one.", "warning");
  if (!target || signal.aborted) return;
  const { adapter, provider, account, current, link } = target;
  const profiles = await edgeBrowser.profiles(signal);
  const email = loginEmail(current) ?? link?.email;
  const candidates = profiles.filter(
    (p) => (!email || p.name.toLowerCase() === email) && (!link?.id || p.id === link.id),
  );
  if (!candidates.length) {
    return ctx.ui.notify(
      "No matching dedicated Edge profile. Check chatgpt-cli usage or sign in via /accounts.",
      "warning",
    );
  }
  const selected =
    email && candidates.length === 1
      ? candidates[0].name
      : await ctx.ui.select(
          `Edge profile for ${provider}:${account}`,
          candidates.map((p) => p.name),
          { signal },
        );
  const profile = candidates.find((p) => p.name === selected);
  if (
    !profile ||
    signal.aborted ||
    !(await ctx.ui.confirm(
      "Repair login",
      `Sign in to ${provider}:${account} as ${profile.name} in Edge and replace only this PC's login?`,
      { signal },
    ))
  )
    return;
  signal.throwIfAborted();
  // Both SDKs use the same loopback callback port. Never let a second session take the manual-code path.
  const lockfile: typeof import("proper-lockfile") = runtimeRequire("proper-lockfile");
  const owner = new AbortController();
  const release = await lockfile
    .lock(join(getAgentDir(), "pi-accounts-repair"), {
      realpath: false,
      stale: 30_000,
      onCompromised: () => owner.abort(),
    })
    .catch((error: NodeJS.ErrnoException) => {
      if (error.code !== "ELOCKED") throw error;
    });
  if (!release) return ctx.ui.notify("Another Pi session is already signing in.", "warning");
  try {
    signal = AbortSignal.any([signal, owner.signal]);
    signal.throwIfAborted();
    const credential = normalizeStoredCredential(
      await loginWithOAuthUI(ctx, adapter, signal, (url, active) => edgeBrowser.authorize(profile, url, active)),
      account,
    );
    const actual = loginEmail(credential);
    if (actual && actual !== profile.name.toLowerCase()) throw new Error("Different ChatGPT login.");
    await store.updateAsync(async (latest) => {
      signal.throwIfAborted();
      const state = latest.providers[provider];
      if (
        !state ||
        !isDeepStrictEqual(getOwnCredential(state.accounts, account), current) ||
        !isDeepStrictEqual(state.edgeProfiles?.[account], link)
      )
        throw new Error("Login changed during repair.");
      const selection = readSharedSelection(latest);
      const empty = !listOpenAIPoolAccounts(latest).length;
      state.accounts = defineOwn(state.accounts, account, { ...credential, piAccountsGeneration: randomUUID() });
      setEdgeLink(state, account, { id: profile.id, email: profile.name.toLowerCase() });
      // A repair must not displace the login that resumed the user's work.
      if (
        samePoolCandidate(selection, target) ||
        (empty && selection?.revision === readSharedSelection(data)?.revision)
      ) {
        return syncPoolProviders(latest, { provider, account, revision: randomUUID() }, true);
      }
      return latest;
    }, signal);
    ctx.ui.notify(
      `Repaired ${provider}:${account} on this PC. Use /accounts github push to update a shared login.`,
      "info",
    );
  } finally {
    await release().catch(() => {});
  }
}
