import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { existsSync, mkdtempSync, readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { getAgentDir } from "@earendil-works/pi-coding-agent";
import { afterEach, beforeEach, test, vi } from "vitest";
import accountsExtension, {
  AccountStore,
  FAIL_CLOSED_API_KEY,
  InMemoryAccountStorageBackend,
} from "../src/accounts.js";
import { localLogins, pullLogins, pushLogins, sharedLogins, unshareLogins } from "../src/github/accounts.js";
import { githubActions } from "../src/github/actions.js";
import { DEFAULT_REPO_NAME, githubFiles } from "../src/github/files.js";
import { refreshGitHubAccount } from "../src/github/refresh.js";
import { refreshStoredAccountCredential } from "../src/runtime-auth.js";
import {
  createInteractiveAccountContext,
  createTestSessionManager,
  credential,
  fakeProvider,
  runtimeHarness,
} from "./accounts/fixtures.js";
import { isolateAccountEnvironment } from "./isolate-account-environment.js";
import { assertPrivateFile } from "./private-permissions.js";
import { createMockContext, createMockPi } from "./support.js";

isolateAccountEnvironment();
const signal = new AbortController().signal;
const root = getAgentDir();
const REPO = `alice/${DEFAULT_REPO_NAME}`;
const SESSION = { repo: REPO, token: "gho_test_token", exists: true };

type StoredFile = { sha: string; content: string };
let repoState: { exists: boolean; isPrivate: boolean } = { exists: false, isPrivate: true };
let injectBranchConflictOnce = false;
const files = new Map<string, StoredFile>();
const blobs = new Map<string, string>();
let writeSeq = 0;

function shaFor(content: string): string {
  return createHash("sha1").update(`${++writeSeq}:${content}`).digest("hex");
}

function putBlob(path: string, content: string): StoredFile {
  const sha = shaFor(content);
  const entry = { sha, content };
  files.set(path, entry);
  blobs.set(sha, content);
  return entry;
}

function jsonResponse(status: number, body: unknown, headers: Record<string, string> = {}): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json", ...headers },
  });
}

function fakeGitHubFetch(input: string | URL | Request, init?: RequestInit): Promise<Response> {
  const url = new URL(typeof input === "string" ? input : input instanceof URL ? input.href : input.url);
  assert.equal(url.origin, "https://api.github.com");
  const method = (init?.method ?? "GET").toUpperCase();
  const headers = new Headers(init?.headers);
  assert.equal(headers.get("authorization"), "Bearer gho_test_token");
  const body = init?.body ? (JSON.parse(String(init.body)) as Record<string, unknown>) : undefined;

  if (method === "GET" && url.pathname === "/user") {
    return Promise.resolve(jsonResponse(200, { login: "alice" }));
  }
  if (method === "POST" && url.pathname === "/user/repos") {
    assert.equal(body?.name, DEFAULT_REPO_NAME);
    assert.equal(body?.private, true);
    if (repoState.exists) return Promise.resolve(jsonResponse(422, { message: "name already exists" }));
    repoState = { exists: true, isPrivate: true };
    return Promise.resolve(jsonResponse(201, { full_name: REPO, private: true }));
  }
  if (method === "GET" && url.pathname === `/repos/${REPO}`) {
    if (!repoState.exists) return Promise.resolve(jsonResponse(404, { message: "Not Found" }));
    return Promise.resolve(jsonResponse(200, { full_name: REPO, private: repoState.isPrivate }));
  }
  if (method === "GET" && url.pathname === `/repos/${REPO}/git/trees/HEAD`) {
    if (!repoState.exists) return Promise.resolve(jsonResponse(404, { message: "Not Found" }));
    const tree = [...files.entries()].map(([path, entry]) => ({ path, sha: entry.sha, type: "blob" }));
    return Promise.resolve(jsonResponse(200, { truncated: false, tree }));
  }
  const blobMatch = new RegExp(`^/repos/${REPO}/git/blobs/([^/]+)$`).exec(url.pathname);
  if (method === "GET" && blobMatch) {
    const sha = decodeURIComponent(blobMatch[1] ?? "");
    const content = blobs.get(sha);
    if (content === undefined) return Promise.resolve(jsonResponse(404, { message: "Not Found" }));
    return Promise.resolve(
      jsonResponse(200, { sha, encoding: "base64", content: Buffer.from(content, "utf8").toString("base64") }),
    );
  }
  const contentsPrefix = `/repos/${REPO}/contents/`;
  if (url.pathname.startsWith(contentsPrefix)) {
    const path = url.pathname.slice(contentsPrefix.length).split("/").map(decodeURIComponent).join("/");
    if (!repoState.exists) return Promise.resolve(jsonResponse(404, { message: "Not Found" }));
    const existing = files.get(path);
    if (method === "GET") {
      if (!existing) return Promise.resolve(jsonResponse(404, { message: "Not Found" }));
      return Promise.resolve(
        jsonResponse(200, {
          type: "file",
          path,
          sha: existing.sha,
          encoding: "base64",
          content: Buffer.from(existing.content, "utf8").toString("base64"),
        }),
      );
    }
    if (method === "PUT") {
      if (injectBranchConflictOnce) {
        injectBranchConflictOnce = false;
        return Promise.resolve(jsonResponse(409, { message: "branch head moved" }));
      }
      const expectedSha = typeof body?.sha === "string" ? body.sha : undefined;
      if (expectedSha === undefined) {
        if (existing) return Promise.resolve(jsonResponse(422, { message: '"sha" wasn\'t supplied.' }));
      } else {
        if (!existing) return Promise.resolve(jsonResponse(404, { message: "Not Found" }));
        if (existing.sha !== expectedSha) return Promise.resolve(jsonResponse(409, { message: "sha mismatch" }));
      }
      const decoded = Buffer.from(String(body?.content ?? ""), "base64").toString("utf8");
      const saved = putBlob(path, decoded);
      return Promise.resolve(jsonResponse(expectedSha ? 200 : 201, { content: { path, sha: saved.sha } }));
    }
    if (method === "DELETE") {
      if (injectBranchConflictOnce) {
        injectBranchConflictOnce = false;
        return Promise.resolve(jsonResponse(409, { message: "branch head moved" }));
      }
      const expectedSha = typeof body?.sha === "string" ? body.sha : undefined;
      if (!existing) return Promise.resolve(jsonResponse(404, { message: "Not Found" }));
      if (existing.sha !== expectedSha) return Promise.resolve(jsonResponse(409, { message: "sha mismatch" }));
      files.delete(path);
      return Promise.resolve(jsonResponse(200, { commit: { sha: shaFor("deleted") } }));
    }
  }
  return Promise.resolve(jsonResponse(404, { message: `Unhandled ${method} ${url.pathname}` }));
}

beforeEach(() => {
  vi.stubEnv("PI_CODING_AGENT_DIR", mkdtempSync(join(root, "source-")));
  vi.spyOn(githubFiles, "getToken").mockResolvedValue(SESSION.token);
  vi.stubGlobal("fetch", vi.fn(fakeGitHubFetch));
  repoState = { exists: false, isPrivate: true };
  injectBranchConflictOnce = false;
  files.clear();
  blobs.clear();
  writeSeq = 0;
});

afterEach(() => {
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

async function expiredLogin() {
  repoState = { exists: true, isPrivate: true };
  const store = new AccountStore(new InMemoryAccountStorageBackend());
  await store.write({ version: 1, providers: { openai: { accounts: { work: credential("old", { expires: 1 }) } } } });
  await pushLogins(SESSION, store, await localLogins(store, signal), signal);
  return { store, path: "accounts/openai/work.json" };
}

function githubCommand(store: AccountStore) {
  const mock = createMockPi();
  accountsExtension(mock.pi, { store, providers: [fakeProvider("openai"), fakeProvider("openai-codex")] });
  const { registry, keys } = runtimeHarness(mock);
  const sessionManager = createTestSessionManager();
  const command = mock.commands.get("accounts");
  assert.ok(command);
  return async (args: string, options: { choice?: string; login?: string; confirm?: boolean } = {}) => {
    const selections = [];
    if (options.choice) {
      const action = githubActions.find(({ name }) => name === options.choice);
      assert.ok(action);
      selections.push(action.label);
    }
    if (options.login) selections.push(options.login);
    const ui = createInteractiveAccountContext(
      { modelRegistry: registry, sessionManager },
      { selections, confirms: [options.confirm ?? false] },
    );
    await command.handler(args, ui.ctx);
    assert.equal(ui.selectCalls.length, selections.length);
    assert.equal(ui.confirmCalls.length, options.confirm === undefined ? 0 : 1);
    assert.doesNotMatch(
      JSON.stringify([ui.notifications, ui.selectCalls, ui.confirmCalls]),
      /access-|refresh-|client-secret|gho_test/,
    );
    return { ...ui.notifications.at(-1), confirmation: ui.confirmCalls[0], keys };
  };
}

test("one-step GitHub transfers create the private repo, share only OpenAI OAuth fields, and preserve local state", async () => {
  const store = new AccountStore();
  const selection = { provider: "openai", account: "personal", revision: "source" };
  await store.write({
    version: 1,
    sharedSelection: selection,
    providers: {
      openai: {
        active: "personal",
        accounts: {
          personal: credential("openai", {
            clientId: "client-secret",
            scopes: ["resource.invoke"],
            other: "must-not-share",
          }),
        },
      },
      "openai-codex": { accounts: { legacy: credential("codex", { accountId: "codex-account-id" }) } },
      anthropic: { accounts: { other: credential("unrelated") } },
    },
  });
  const run = githubCommand(store);
  assert.match((await run("github pull"))?.message ?? "", /No shared logins on GitHub/);
  assert.equal(repoState.exists, false);

  const pushed = await run("github", { choice: "push" });
  assert.match(pushed?.message ?? "", /push: Added 2/);
  assert.equal(repoState.exists, true);
  assert.equal(files.size, 2);
  for (const [path, entry] of files) {
    const login = JSON.parse(entry.content);
    assert.equal(path, `accounts/${login.provider}/${login.account}.json`);
    assert.equal(login.claim, undefined);
    assert.equal(login.credential.refresh, login.provider === "openai" ? "refresh-openai" : "refresh-codex");
    assert.doesNotMatch(entry.content, /must-not-share|piAccountsGeneration|sharedSelection|unrelated/);
  }
  assert.deepEqual(store.read().sharedSelection, selection);
  assert.equal(store.read().providers.openai.accounts.personal.refresh, "");
  assert.equal(store.read().providers.openai.accounts.personal.piAccountsGitHub, REPO);
  assert.equal(store.read().providers.anthropic.accounts.other.refresh, "refresh-unrelated");
  assert.match((await run("github push"))?.message ?? "", /Unchanged 2/);

  vi.stubEnv("PI_CODING_AGENT_DIR", mkdtempSync(join(root, "other-")));
  const target = new AccountStore();
  const local = credential("local");
  await target.write({
    version: 1,
    sharedSelection: { account: null, revision: "other-pc" },
    providers: { openai: { accounts: { personal: local } } },
  });
  const other = githubCommand(target);
  const pulled = await other("github pull");
  assert.match(pulled?.message ?? "", /pull: Added 1.*Conflicts 1/);
  await other("github", { choice: "pull" });
  const data = target.read();
  assert.deepEqual(data.sharedSelection, { account: null, revision: "other-pc" });
  assert.deepEqual({ ...data.providers.openai.accounts.personal }, local);
  const linked = data.providers["openai-codex"].accounts.legacy;
  assert.equal(linked.accountId, "codex-account-id");
  assert.equal(linked.refresh, "");
  assert.equal(linked.piAccountsGitHub, REPO);
  assert.ok(linked.piAccountsGeneration);

  // Pulling onto an empty store with an auto-initialized null selection activates a pulled login.
  const freshStore = new AccountStore(new InMemoryAccountStorageBackend());
  await freshStore.write({ version: 1, sharedSelection: { account: null, revision: "empty-pc" }, providers: {} });
  const freshRun = githubCommand(freshStore);
  assert.match((await freshRun("github pull"))?.message ?? "", /pull: Added 2/);
  const freshSelection = freshStore.read().sharedSelection as { provider?: string; account?: string | null };
  assert.ok(freshSelection.account === "personal" || freshSelection.account === "legacy");

  for (const arg of ["github push --all", "github pull --mirror extra", "github unshare --all extra"]) {
    assert.equal((await other(arg))?.level, "error");
    assert.equal(files.size, 2);
  }
  const deleted = await other("github unshare --all");
  assert.match(deleted?.message ?? "", /Unshared 2.*Restored 1/);
  assert.equal(files.size, 0);
  assert.deepEqual({ ...target.read().providers.openai.accounts.personal }, local);
  assert.equal(target.read().providers["openai-codex"].accounts.legacy.refresh, "refresh-codex");
  assert.equal(target.read().providers["openai-codex"].accounts.legacy.piAccountsGitHub, undefined);
});

function putLogin(account: string, login = credential(account), provider = "openai") {
  repoState.exists = true;
  const path = `accounts/${provider}/${account}.json`;
  putBlob(path, JSON.stringify({ provider, account, credential: login }));
  return path;
}

test("push mirror previews the reviewed keys, replaces a different ID and prunes only GitHub extras", async () => {
  const store = new AccountStore(new InMemoryAccountStorageBackend());
  await store.write({
    version: 1,
    providers: {
      openai: { accounts: { work: credential("local", { accountId: "new" }) } },
      "openai-codex": { accounts: { new: credential("new") } },
      anthropic: { accounts: { other: credential("private") } },
    },
  });
  const run = githubCommand(store);
  const initial = store.read();
  const missing = await run("github push --mirror", { confirm: false });
  assert.match(missing.confirmation.message, /Create the private repository/);
  assert.equal(repoState.exists, false);
  const work = putLogin("work", credential("shared", { accountId: "old" }));
  const extra = putLogin("work", credential("extra"), "openai-codex");
  const unrelated = putBlob("README.md", "untouched");
  const before = new Map(files);
  const cancelled = await run("github push --mirror", { confirm: false });
  assert.match(cancelled.confirmation.title, /this PC .* alice\/pi-accounts-sync/);
  assert.match(cancelled.confirmation.message, /Add 1. Update 1. Delete 1./);
  assert.match(cancelled.confirmation.message, /Replace: openai:work/);
  assert.match(cancelled.confirmation.message, /Delete: openai-codex:work/);
  assert.deepEqual(files, before);
  assert.deepEqual(store.read(), initial);

  const result = await run("github", { choice: "push --mirror", confirm: true });
  assert.match(result.message ?? "", /Added 1.*Updated 1.*Deleted 1/);
  assert.equal(files.has(extra), false);
  assert.equal(files.get("README.md"), unrelated);
  const remote = await sharedLogins(SESSION, signal);
  assert.equal(remote.length, 2);
  assert.equal(remote.find((item) => item.path === work)?.credential.accountId, "new");
  assert.deepEqual(remote.map((item) => item.credential.refresh).sort(), ["refresh-local", "refresh-new"]);
  assert.ok(remote.every((item) => !item.claim));
  assert.ok((await localLogins(store, signal)).every((item) => !item.credential.refresh));
  assert.deepEqual(store.read().providers.anthropic, initial.providers.anthropic);

  const stable = new Map(files);
  const repeated = await run("github push --mirror", { confirm: true });
  assert.match(repeated.message ?? "", /Unchanged 2.*Deleted 0/);
  assert.deepEqual(files, stable);
  await run("github unshare", { login: "openai:work", confirm: true });
  assert.equal(store.read().providers.openai.accounts.work.refresh, "refresh-local");
  assert.equal(files.has(work), false);
  assert.equal(files.has("accounts/openai-codex/new.json"), true);
});

test("pull mirror atomically replaces even unshared logins, switches active runtime auth and clears the last selection", async () => {
  const store = new AccountStore(new InMemoryAccountStorageBackend());
  await store.write({
    version: 1,
    sharedSelection: { provider: "openai", account: "work", revision: "original" },
    providers: {
      openai: {
        active: "work",
        accounts: { work: credential("old", { accountId: "old" }), private: credential("only") },
      },
      anthropic: { active: "work", accounts: { work: credential("unrelated") } },
    },
  });
  const work = putLogin("work", credential("new", { accountId: "new" }));
  const codex = putLogin("work", credential("codex"), "openai-codex");
  const before = store.read();
  const shared = new Map(files);
  const run = githubCommand(store);
  const cancelled = await run("github", { choice: "pull --mirror", confirm: false });
  assert.match(cancelled.confirmation.title, /alice\/pi-accounts-sync .* this PC/);
  assert.match(cancelled.confirmation.message, /Add 1. Update 1. Delete 1./);
  assert.match(cancelled.confirmation.message, /Delete: openai:private/);
  assert.deepEqual(store.read(), before);
  const first = await run("github pull --mirror", { confirm: true });
  assert.match(first.message ?? "", /Added 1.*Updated 1.*Deleted 1/);
  assert.deepEqual(files, shared);
  const data = store.read();
  assert.equal(data.providers.openai.accounts.private, undefined);
  assert.equal(data.providers.openai.accounts.work.accountId, "new");
  assert.equal(data.providers.openai.accounts.work.refresh, "");
  assert.equal(data.providers.openai.accounts.work.piAccountsGitHub, REPO);
  assert.equal(first.keys.get("openai"), "access-new");
  assert.notDeepEqual(data.sharedSelection, before.sharedSelection);
  assert.deepEqual(data.providers.anthropic, before.providers.anthropic);
  const repeated = await run("github pull --mirror", { confirm: true });
  assert.match(repeated.message ?? "", /Unchanged 2.*Deleted 0/);
  assert.deepEqual(store.read(), data);

  files.delete(work);
  const switched = await run("github pull --mirror", { confirm: true });
  assert.equal(switched.keys.get("openai-codex"), "access-codex");
  assert.equal(store.read().providers["openai-codex"].active, "work");
  assert.equal(store.read().providers.openai.active, undefined);
  files.delete(codex);
  await run("github pull");
  assert.equal(store.read().providers["openai-codex"].active, "work");
  const cleared = await run("github pull --mirror", { confirm: true });
  assert.match(cleared.confirmation.message, /empty.*Delete ALL/);
  assert.equal((await localLogins(store, signal)).length, 0);
  assert.equal((store.read().sharedSelection as { account: string | null }).account, null);
  assert.equal(cleared.keys.get("openai-codex"), FAIL_CLOSED_API_KEY);
  assert.equal(cleared.keys.get("openai"), FAIL_CLOSED_API_KEY);
  assert.deepEqual(store.read().providers.anthropic, before.providers.anthropic);
});

test("an empty push mirror requires confirmation and never copies a GitHub-only grant to this PC", async () => {
  const store = new AccountStore(new InMemoryAccountStorageBackend());
  await store.write({ version: 1, providers: {} });
  const run = githubCommand(store);
  putLogin("remote");
  const before = store.read();
  await run("github push");
  const cancelled = await run("github push --mirror", { confirm: false });
  assert.match(cancelled.confirmation.message, /empty.*Delete ALL/);
  assert.equal(files.size, 1);
  const confirmed = await run("github push --mirror", { confirm: true });
  assert.match(confirmed.message ?? "", /Deleted 1/);
  assert.equal(files.size, 0);
  assert.deepEqual(store.read(), before);
});

test("a missing repository, failed or incomplete listing, and invalid login are not an empty pull mirror", async () => {
  const store = new AccountStore(new InMemoryAccountStorageBackend());
  await store.updateProvider("openai", () => ({ accounts: { local: credential("only") } }));
  const before = store.read();
  const run = githubCommand(store);
  assert.equal((await run("github pull --mirror")).level, "error");
  assert.equal(repoState.exists, false);
  repoState.exists = true;
  for (const response of [
    jsonResponse(404, {}),
    jsonResponse(409, {}),
    jsonResponse(200, { tree: [], truncated: true }),
    jsonResponse(200, { tree: [{ type: "blob", path: "accounts/openai/local.json" }], truncated: false }),
    jsonResponse(200, {
      tree: [{ type: "blob", path: "accounts/openai/invalid name.json", sha: "invalid" }],
      truncated: false,
    }),
  ]) {
    vi.mocked(fetch).mockImplementation((input, init) =>
      String(input).includes("/git/trees/") ? Promise.resolve(response) : fakeGitHubFetch(input, init),
    );
    assert.equal((await run("github pull --mirror")).level, "error");
    assert.deepEqual(store.read(), before);
  }
  vi.mocked(fetch).mockImplementation(fakeGitHubFetch);
  putBlob("accounts/openai/bad.json", "bad JSON with refresh-secret");
  assert.equal((await run("github pull --mirror")).level, "error");
  assert.deepEqual(store.read(), before);
});

test("mirror refuses changed sources and targets after confirmation without widening the approved deletion set", async () => {
  const store = new AccountStore(new InMemoryAccountStorageBackend());
  await store.updateProvider("openai", () => ({ accounts: { local: credential("private") } }));
  putLogin("remote");
  const before = store.read();
  const remote = await sharedLogins(SESSION, signal);
  await assert.rejects(
    pullLogins(SESSION, store, remote, signal, async () => {
      putLogin("remote", credential("rotated"));
      return true;
    }),
    /GitHub logins changed/,
  );
  assert.deepEqual(store.read(), before);
  const snapshot = new Map(files);
  await assert.rejects(
    pullLogins(SESSION, store, await sharedLogins(SESSION, signal), signal, async () => {
      await store.updateProvider("openai", () => ({ accounts: { local: credential("new") } }));
      return true;
    }),
    /Local logins changed/,
  );
  assert.equal(store.read().providers.openai.accounts.local.refresh, "refresh-new");
  await assert.rejects(
    pushLogins(SESSION, store, await localLogins(store, signal), signal, async () => {
      await store.updateProvider("openai", () => ({ accounts: { local: credential("latest") } }));
      return true;
    }),
    /Local logins changed/,
  );
  assert.deepEqual(files, snapshot);
  await assert.rejects(
    pushLogins(SESSION, store, await localLogins(store, signal), signal, async () => {
      putLogin("added-after-preview");
      return true;
    }),
    /GitHub logins changed/,
  );
  assert.equal(files.size, 2);
  await assert.rejects(
    pushLogins(SESSION, store, await localLogins(store, signal), signal, async () => {
      repoState.isPrivate = false;
      return true;
    }),
    /non-private/,
  );
  assert.equal(files.size, 2);
  assert.equal(store.read().providers.openai.accounts.local.refresh, "refresh-latest");
});

test("an interrupted cross-ID push mirror can resume its own handoff without pruning unrelated logins", async () => {
  const store = new AccountStore(new InMemoryAccountStorageBackend());
  await store.updateProvider("openai", () => ({
    accounts: { work: credential("replacement", { accountId: "different" }) },
  }));
  const work = putLogin("work", credential("old", { accountId: "old" }));
  const extra = putLogin("extra");
  const run = githubCommand(store);
  assert.match((await run("github push")).message ?? "", /Conflicts 1/);
  const update = githubFiles.update;
  const writes = vi.spyOn(githubFiles, "update").mockImplementation(async (...args) => {
    if (args[4] === "update login") throw new Error("offline refresh-secret");
    return update(...args);
  });
  const failed = await run("github push --mirror", { confirm: true });
  assert.equal(failed.level, "error");
  assert.match(failed.message ?? "", /Retry here/);
  assert.equal(files.has(extra), true);
  assert.equal(JSON.parse(files.get(work)?.content ?? "{}").claim.kind, "active");
  assert.equal((await run("github pull --mirror")).level, "error");
  const pending = await run("github push --mirror");
  assert.equal(pending.level, "error");
  assert.match(pending.message ?? "", /pending.*github push/i);
  writes.mockRestore();
  assert.match((await run("github push")).message ?? "", /Updated 1/);
  assert.equal(JSON.parse(files.get(work)?.content ?? "{}").credential.refresh, "refresh-replacement");
  assert.equal(files.has(extra), true);
  const retry = await run("github push --mirror", { confirm: true });
  assert.match(retry.message ?? "", /Unchanged 1.*Deleted 1/);
  assert.equal(files.has(extra), false);
});

test("push mirror leaves concurrent changes alone and never publishes a missing cache", async () => {
  const store = new AccountStore(new InMemoryAccountStorageBackend());
  const run = githubCommand(store);
  const keep = putLogin("keep");
  await run("github pull");
  const extra = putLogin("extra");
  const later = putLogin("later");
  const remove = githubFiles.remove;
  vi.spyOn(githubFiles, "remove").mockImplementationOnce(async (...args) => {
    putLogin("extra", credential("rotated"));
    return remove(...args);
  });
  const raced = await run("github push --mirror", { confirm: true });
  assert.equal(raced.level, "error");
  assert.match(raced.message ?? "", /Deleted 0 of 2/);
  assert.equal(JSON.parse(files.get(extra)?.content ?? "{}").credential.refresh, "refresh-rotated");
  assert.equal(files.has(later), true);
  files.delete(keep);
  const orphan = await run("github push --mirror");
  assert.equal(orphan.level, "error");
  assert.match(orphan.message ?? "", /openai:keep.*sign in again/);
  assert.equal(files.has(extra), true);
  assert.equal(files.has(keep), false);
});

test("refuses non-private GitHub repositories on push, pull, and refresh", async () => {
  repoState = { exists: true, isPrivate: false };
  const store = new AccountStore(new InMemoryAccountStorageBackend());
  await store.write({ version: 1, providers: { openai: { accounts: { work: credential("secret") } } } });
  const run = githubCommand(store);
  const pushed = await run("github push");
  assert.equal(pushed?.level, "error");
  assert.match(pushed?.message ?? "", /non-private/i);
  assert.equal(files.size, 0);
  assert.equal(store.read().providers.openai.accounts.work.refresh, "refresh-secret");

  const pulled = await run("github pull");
  assert.equal(pulled?.level, "error");
  assert.match(pulled?.message ?? "", /non-private/i);

  const refresh = vi.fn(async () => credential("never"));
  await assert.rejects(refreshGitHubAccount(REPO, "openai", "work", Date.now(), refresh), /non-private/i);
  assert.equal(refresh.mock.calls.length, 0);
});

test("re-login and push replace the shared login; peer pulls new grant and stale cache cannot write", async () => {
  repoState = { exists: true, isPrivate: true };
  const store = new AccountStore(new InMemoryAccountStorageBackend());
  const peer = new AccountStore(new InMemoryAccountStorageBackend());
  const before = credential("original", { clientId: "client-secret", expires: Date.now() + 900_000 });
  await store.updateProvider("openai", () => ({ accounts: { work: before } }));
  const runSource = githubCommand(store);
  const runPeer = githubCommand(peer);
  await runSource("github push");
  await runPeer("github pull");
  const initialPeer = peer.read().providers.openai.accounts.work;

  const mock = createMockPi();
  const provider = fakeProvider("openai");
  provider.oauth.login = async () => credential("replacement", { scopes: ["new"], other: "must-not-share" });
  accountsExtension(mock.pi, { store, providers: [provider] });
  const { registry } = runtimeHarness(mock);
  const ui = createInteractiveAccountContext(
    { modelRegistry: registry },
    { selections: ["Login new account", "OpenAI"], inputs: ["work"], confirms: [true] },
  );
  await mock.commands.get("accounts")?.handler("", ui.ctx);
  assert.equal(store.read().providers.openai.accounts.work.refresh, "refresh-replacement");

  const updates = vi.spyOn(githubFiles, "update");
  const result = await runSource("github push");
  assert.match(result?.message ?? "", /push: Added 0.*Updated 1.*Unchanged 0.*Conflicts 0/);
  const [updated] = await sharedLogins(SESSION, signal);
  assert.equal(updated.claim, undefined);
  assert.equal(updated.credential.refresh, "refresh-replacement");
  assert.deepEqual(updated.credential.scopes, ["new"]);
  assert.doesNotMatch(files.get(updated.path)?.content ?? "", /must-not-share|piAccounts|client-secret/);

  // Stale linked cache cannot publish even if its expiry looks later.
  const writeCountBefore = updates.mock.calls.length;
  await peer.updateProvider("openai", (state) => {
    state.accounts.work.expires = updated.credential.expires + 100_000;
    return state;
  });
  assert.match((await runPeer("github push"))?.message ?? "", /Updated 0.*Unchanged 1/);
  assert.match((await runPeer("github push --mirror", { confirm: true })).message ?? "", /Unchanged 1.*Deleted 0/);
  assert.equal(updates.mock.calls.length, writeCountBefore);

  const adopted = await runPeer("github", { choice: "pull" });
  assert.match(adopted?.message ?? "", /pull: Added 0.*Updated 1.*Unchanged 0.*Conflicts 0/);
  const linked = peer.read().providers.openai.accounts.work;
  assert.equal(linked.access, updated.credential.access);
  assert.equal(linked.refresh, "");
  assert.equal(linked.piAccountsGitHub, REPO);
  assert.notEqual(linked.piAccountsGeneration, initialPeer.piAccountsGeneration);
  assert.match((await runPeer("github pull"))?.message ?? "", /Updated 0.*Unchanged 1/);
});

test("two independent stores race to refresh; only one redeems the refresh token and branch-head 409 retries", async () => {
  const { store, path } = await expiredLogin();
  const peer = new AccountStore(new InMemoryAccountStorageBackend());
  await pullLogins(SESSION, peer, await sharedLogins(SESSION, signal), signal);
  injectBranchConflictOnce = true;

  const provider = fakeProvider("openai");
  const refresh = vi.spyOn(provider.oauth, "refresh").mockImplementation(async (current) => {
    assert.equal(current.refresh, "refresh-old");
    return credential("rotated");
  });
  const run = (target: AccountStore) =>
    refreshStoredAccountCredential(target, "openai", "work", provider, createMockContext().ctx, Date.now(), signal);
  const results = await Promise.all([run(store), run(peer)]);
  assert.equal(refresh.mock.calls.length, 1);
  for (const current of results) {
    assert.ok(current && current !== "removed");
    assert.equal(current.access, "access-rotated");
    assert.equal(current.refresh, "");
  }
  const [latest] = await sharedLogins(SESSION, signal);
  assert.equal(latest.claim, undefined);
  assert.equal(latest.credential.refresh, "refresh-rotated");
  assert.equal(files.get(path)?.sha, latest.sha);

  const reads = vi.spyOn(githubFiles, "read");
  await run(peer);
  assert.equal(reads.mock.calls.length, 0);
});

test("interrupted refresh and lost commit ack recover via private pending file without rolling back a later rotation", async () => {
  const { path } = await expiredLogin();
  const refresh = vi.fn(async () => credential("after"));
  const update = githubFiles.update;
  let call = 0;
  vi.spyOn(githubFiles, "update").mockImplementation(async (...args) => {
    call++;
    if (call === 2) throw new Error("network: refresh-private");
    return update(...args);
  });
  const run = () => refreshGitHubAccount(REPO, "openai", "work", Date.now(), refresh);
  await assert.rejects(run(), /Retry here/);
  const pendingName = readdirSync(getAgentDir()).find((name) => name.endsWith(".pending"));
  assert.ok(pendingName);
  const pendingFile = join(getAgentDir(), pendingName);
  assertPrivateFile(pendingFile);
  assert.equal(JSON.parse(readFileSync(pendingFile, "utf8")).credential.refresh, "refresh-after");

  const recovered = await run();
  assert.ok(recovered !== "revoked");
  assert.equal(recovered.access, "access-after");
  assert.equal(refresh.mock.calls.length, 1);
  assert.ok(!existsSync(pendingFile));
  assert.equal((await sharedLogins(SESSION, signal))[0]?.credential.refresh, "refresh-after");

  // Lost response after commit + another PC rotates further must adopt the newer rotation.
  const store = new AccountStore(new InMemoryAccountStorageBackend());
  await store.updateProvider("openai", () => ({ accounts: { work: credential("new", { expires: 1 }) } }));
  const push = () =>
    pushLogins(
      SESSION,
      store,
      [{ provider: "openai", account: "work", credential: store.read().providers.openai.accounts.work }],
      signal,
    );
  let pushCalls = 0;
  const pushUpdateSpy = vi.spyOn(githubFiles, "update").mockImplementation(async (...args) => {
    pushCalls++;
    const result = await update(...args);
    if (pushCalls === 2) throw new Error("lost response");
    return result;
  });
  await assert.rejects(push(), /Retry here/);
  const sourceDir = getAgentDir();
  vi.stubEnv("PI_CODING_AGENT_DIR", mkdtempSync(join(root, "other-")));
  pushUpdateSpy.mockRestore();
  await refreshGitHubAccount(REPO, "openai", "work", Date.now(), async (current) => {
    assert.equal(current.refresh, "refresh-new");
    return credential("latest");
  });
  vi.stubEnv("PI_CODING_AGENT_DIR", sourceDir);
  await push();
  assert.equal((await sharedLogins(SESSION, signal))[0]?.credential.refresh, "refresh-latest");
  assert.equal(store.read().providers.openai.accounts.work.access, "access-latest");
  assert.equal(
    readdirSync(sourceDir).some((name) => name.endsWith(".pending")),
    false,
  );
  assert.equal(files.get(path)?.sha, (await sharedLogins(SESSION, signal))[0]?.sha);
});

test("lost claim response releases only our own claim and leaves another PC's active claim untouched", async () => {
  const { store, path } = await expiredLogin();
  const [original] = await sharedLogins(SESSION, signal);
  await store.updateProvider("openai", () => ({ accounts: { work: credential("new") } }));
  const update = githubFiles.update;
  vi.spyOn(githubFiles, "update").mockImplementationOnce(async (...args) => {
    await update(...args);
    throw new Error("lost claim ack");
  });
  await assert.rejects(pushLogins(SESSION, store, await localLogins(store, signal), signal), /lost claim ack/);
  assert.equal(JSON.parse(files.get(path)?.content ?? "{}").claim, undefined);
  assert.equal(store.read().providers.openai.accounts.work.refresh, "refresh-new");

  // Put an external active claim on GitHub; push must report conflict without touching it.
  const external = { ...original, claim: { owner: "pi-accounts-peer", kind: "active" } };
  putBlob(path, JSON.stringify(external));
  assert.equal((await pushLogins(SESSION, store, await localLogins(store, signal), signal))?.conflicts, 1);
  assert.deepEqual(JSON.parse(files.get(path)?.content ?? "{}").claim, external.claim);
});

test("revoked grants cannot be pulled back after local removal and a new login can replace them", async () => {
  const { store, path } = await expiredLogin();
  const provider = fakeProvider("openai");
  provider.oauth.refresh = async () => {
    throw new Error('OpenAI OAuth token request failed (401): {"error":{"code":"refresh_token_expired"}}');
  };
  const run = () =>
    refreshStoredAccountCredential(store, "openai", "work", provider, createMockContext().ctx, Date.now(), signal);
  assert.equal(await run(), "removed");
  assert.equal(store.read().providers.openai.accounts.work, undefined);
  assert.equal(JSON.parse(files.get(path)?.content ?? "{}").claim.kind, "blocked");
  assert.equal((await pullLogins(SESSION, store, await sharedLogins(SESSION, signal), signal))?.conflicts, 1);
  assert.equal(store.read().providers.openai.accounts.work, undefined);
  await store.updateProvider("openai", () => ({ accounts: { work: credential("replacement") } }));
  assert.equal((await pushLogins(SESSION, store, await localLogins(store, signal), signal))?.updated, 1);
  assert.equal(JSON.parse(files.get(path)?.content ?? "{}").claim, undefined);
});

test("ambiguous error blocks reuse and allows delete", async () => {
  await expiredLogin();
  const renew = async () => {
    throw new Error("disclosed: refresh-old access-old");
  };
  await assert.rejects(refreshGitHubAccount(REPO, "openai", "work", Date.now(), renew), (error) => {
    assert.match(String(error), /Sign in again/);
    assert.doesNotMatch(String(error), /refresh-old|access-old/);
    return true;
  });
  const second = vi.fn(renew);
  await assert.rejects(refreshGitHubAccount(REPO, "openai", "work", Date.now(), second), /Sign in again/);
  assert.equal(second.mock.calls.length, 0);

  // Pushing the same refresh token conflicts, a fresh sign-in replaces it, and deleting a blocked login succeeds.
  const peer = new AccountStore(new InMemoryAccountStorageBackend());
  await peer.updateProvider("openai", () => ({ accounts: { work: credential("old", { access: "different" }) } }));
  assert.equal((await pushLogins(SESSION, peer, await localLogins(peer, signal), signal))?.conflicts, 1);

  const blockedDelete = await unshareLogins(SESSION, peer, await sharedLogins(SESSION, signal), signal);
  assert.deepEqual(blockedDelete, { deleted: 1, restored: 0 });
  assert.equal(files.size, 0);
});

test("unshare --all refuses active claim, restores linked grants atomically, and retries partial deletion safely", async () => {
  const { store } = await expiredLogin();
  const selection = { provider: "openai", account: "work", revision: "chosen" };
  await store.update((data) => {
    data.sharedSelection = selection;
    data.providers["openai-codex"] = { accounts: { work: credential("codex") } };
    return data;
  });
  const run = githubCommand(store);
  await run("github push");
  const remote = await sharedLogins(SESSION, signal);
  const codex = remote.find((login) => login.provider === "openai-codex");
  assert.ok(codex);

  // Active claim blocks unshare --all without changing local state.
  const keep = store.readSnapshot();
  putBlob(codex.path, JSON.stringify({ ...codex, claim: { owner: "pi-accounts-busy", kind: "active" } }));
  assert.equal((await run("github unshare --all"))?.level, "error");
  assert.equal(files.size, 2);
  assert.deepEqual(store.readSnapshot(), keep);
  putBlob(codex.path, JSON.stringify({ ...codex, claim: undefined }));

  // Partial delete restores all linked grants atomically and allows safe retry even after local refresh.
  const remove = githubFiles.remove;
  const removeSpy = vi.spyOn(githubFiles, "remove").mockImplementation(async (session, targetPath, sha, msg) => {
    if (targetPath === "accounts/openai/work.json") throw new Error("offline: refresh-old");
    await remove(session, targetPath, sha, msg);
    throw new Error("lost ack");
  });
  const partial = await run("github", { choice: "unshare --all" });
  assert.equal(partial?.level, "error");
  assert.match(partial?.message ?? "", /Deleted 1 of 2/);
  assert.equal(files.size, 1);
  const local = store.readSnapshot();
  assert.equal(local.providers.openai.accounts.work.refresh, "refresh-old");
  assert.equal(local.providers["openai-codex"].accounts.work.refresh, "refresh-codex");
  assert.equal(local.providers.openai.accounts.work.piAccountsGitHub, undefined);
  assert.deepEqual(local.sharedSelection, selection);

  // Pushing the restored login before finishing delete must conflict.
  const [remaining] = await sharedLogins(SESSION, signal);
  const restoredOpenAI = (await localLogins(store, signal)).filter((login) => login.provider === remaining.provider);
  assert.equal((await pushLogins(SESSION, store, restoredOpenAI, signal))?.conflicts, 1);

  removeSpy.mockRestore();
  await store.updateProvider("openai", (state) => {
    state.accounts.work = { ...state.accounts.work, ...credential("refreshed-locally") };
    return state;
  });
  const latest = store.readSnapshot();
  const retried = await run("github unshare --all");
  assert.equal(retried?.level, "info");
  assert.equal(files.size, 0);
  assert.deepEqual(store.readSnapshot(), latest);
});
