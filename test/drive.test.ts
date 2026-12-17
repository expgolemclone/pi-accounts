import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { getAgentDir } from "@earendil-works/pi-coding-agent";
import { afterEach, beforeEach, test, vi } from "vitest";
import accountsExtension, { AccountStore, InMemoryAccountStorageBackend } from "../src/accounts.js";
import { linkLogins, localLogins, sharedLogins, shareLogins, stopSharing } from "../src/drive/accounts.js";
import { DELETE_ALL, DOWNLOAD, UPLOAD } from "../src/drive/actions.js";
import { type DriveFiles, driveFiles } from "../src/drive/files.js";
import { refreshDriveAccount } from "../src/drive/refresh.js";
import { refreshStoredAccountCredential } from "../src/runtime-auth.js";
import { createInteractiveAccountContext, credential, fakeProvider, runtimeHarness } from "./accounts/fixtures.js";
import { isolateAccountEnvironment } from "./isolate-account-environment.js";
import { assertPrivateFile } from "./private-permissions.js";
import { createMockContext, createMockPi } from "./support.js";

// Never run the installed gws or touch the user's Drive from a test.
vi.mock("../src/drive/files.js", async (original) => ({ ...(await original<object>()), driveFiles: {} }));
isolateAccountEnvironment();
const signal = new AbortController().signal;
const root = getAgentDir();
const media = new Map<string, string>();
const published = new Set<string>();
const claims = new Set<string>();

beforeEach(() => {
  vi.stubEnv("PI_CODING_AGENT_DIR", mkdtempSync(join(root, "source-")));
  media.clear();
  published.clear();
  claims.clear();
  let sequence = 0;
  const files: DriveFiles = {
    list: async (staged) => (staged ? [...media.keys()].filter((id) => !published.has(id)) : [...published]),
    allocate: async (count) => Array.from({ length: count }, () => `allocated-${++sequence}`),
    async read(id) {
      const json = media.get(id);
      assert.ok(json);
      return json;
    },
    async stage(id, json) {
      assert.ok(!media.has(id));
      media.set(id, json);
    },
    async publish(id) {
      assert.ok(media.has(id));
      published.add(id);
    },
    async claim(id) {
      if (claims.has(id)) return false;
      claims.add(id);
      return true;
    },
    async replace(id, json) {
      assert.ok(media.has(id));
      media.set(id, json);
    },
    async remove(id) {
      media.delete(id);
      published.delete(id);
      claims.delete(id);
    },
  };
  Object.assign(driveFiles, files);
});

afterEach(() => vi.unstubAllEnvs());

async function expiredLogin() {
  const store = new AccountStore(new InMemoryAccountStorageBackend());
  await store.write({ version: 1, providers: { openai: { accounts: { work: credential("old", { expires: 1 }) } } } });
  await shareLogins(store, await localLogins(store, signal), signal);
  const [id] = published;
  return { store, id };
}

function driveCommand(store: AccountStore) {
  const mock = createMockPi();
  accountsExtension(mock.pi, { store, providers: [fakeProvider("openai"), fakeProvider("openai-codex")] });
  const { registry } = runtimeHarness(mock);
  const command = mock.commands.get("accounts");
  assert.ok(command);
  return async (args: string, choice?: string) => {
    const ui = createInteractiveAccountContext(
      { modelRegistry: registry },
      { selections: choice ? [choice] : [], confirms: [false] },
    );
    await command.handler(args, ui.ctx);
    assert.equal(ui.selectCalls.length, args === "drive" ? 1 : 0);
    assert.equal(ui.confirmCalls.length, 0);
    assert.doesNotMatch(
      JSON.stringify([ui.notifications, ui.selectCalls]),
      /private-api-key|access-|refresh-|client-secret/,
    );
    return ui.notifications.at(-1);
  };
}

test("one-step Drive transfers share only OpenAI OAuth fields and preserve local accounts and selections", async () => {
  const store = new AccountStore();
  const api = { type: "api_key" as const, key: "private-api-key" };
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
          api,
        },
      },
      "openai-codex": { accounts: { legacy: credential("codex", { accountId: "codex-account-id" }) } },
      anthropic: { accounts: { other: credential("unrelated") } },
    },
  });
  const run = driveCommand(store);
  await run("drive");
  assert.equal(media.size, 0);
  const result = await run("drive", UPLOAD);
  assert.match(result?.message ?? "", /Uploaded 2/);
  assert.equal(published.size, 2);
  for (const [id, json] of media) {
    const login = JSON.parse(json);
    assert.equal(login.id, id);
    assert.equal(login.credential.refresh, login.provider === "openai" ? "refresh-openai" : "refresh-codex");
    assert.doesNotMatch(json, /private-api-key|must-not-share|piAccountsGeneration|sharedSelection|unrelated/);
  }
  assert.deepEqual(store.read().sharedSelection, selection);
  assert.deepEqual({ ...store.read().providers.openai.accounts.api }, api);
  assert.equal(store.read().providers.openai.accounts.personal.refresh, "");
  assert.equal(store.read().providers.anthropic.accounts.other.refresh, "refresh-unrelated");
  await run("drive upload");
  assert.equal(published.size, 2);

  vi.stubEnv("PI_CODING_AGENT_DIR", mkdtempSync(join(root, "other-")));
  const target = new AccountStore();
  await target.write({
    version: 1,
    sharedSelection: { account: null, revision: "other-pc" },
    providers: { openai: { accounts: { personal: api } } },
  });
  const remote = await sharedLogins(signal);
  assert.equal(remote.find((login) => login.provider === "openai")?.credential.clientId, "client-secret");
  const other = driveCommand(target);
  const downloaded = await other("drive download");
  assert.match(downloaded?.message ?? "", /Downloaded 1.*conflicts: 1/);
  await other("drive", DOWNLOAD);
  const data = target.read();
  assert.deepEqual(data.sharedSelection, { account: null, revision: "other-pc" });
  assert.deepEqual({ ...data.providers.openai.accounts.personal }, api);
  const linked = data.providers["openai-codex"].accounts.legacy;
  assert.equal(linked.accountId, "codex-account-id");
  assert.equal(linked.refresh, "");
  assert.ok(linked.piAccountsGeneration);
  assert.equal(linked.piAccountsDrive, remote.find((login) => login.provider === "openai-codex")?.id);

  for (const arg of ["drive delete", "drive delete all extra"]) {
    assert.equal((await other(arg))?.level, "error");
    assert.equal(published.size, 2);
  }
  media.set("unpublished", "another PC is uploading");
  const resultDelete = await other("drive delete all");
  assert.match(resultDelete?.message ?? "", /Deleted 2.*Restored 1/);
  assert.deepEqual([...media.keys()], ["unpublished"]);
  assert.equal(claims.size, 0);
  assert.deepEqual({ ...target.read().providers.openai.accounts.personal }, api);
  assert.equal(target.read().providers["openai-codex"].accounts.legacy.refresh, "refresh-codex");
  assert.deepEqual(target.read().sharedSelection, data.sharedSelection);
});

test("swapped, malformed or mismatched Drive logins fail before OAuth without exposing tokens", async () => {
  const { id } = await expiredLogin();
  const record = JSON.parse(await driveFiles.read(id));
  const refresh = vi.fn(async () => credential("unexpected"));
  await assert.rejects(refreshDriveAccount(id, "openai", "other", Date.now(), refresh), /mismatch/);
  for (const json of [
    JSON.stringify({ ...record, id: "another-id" }),
    JSON.stringify({ ...record, credential: credential("old", { refresh: "" }) }),
    JSON.stringify({ ...record, claim: "../refresh-old" }),
    '{"credential": access-old, "refresh":"refresh-old"}',
  ]) {
    media.set(id, json);
    await assert.rejects(refreshDriveAccount(id, "openai", "work", Date.now(), refresh), (error) => {
      assert.match(String(error), /Invalid Google Drive login JSON/);
      assert.doesNotMatch(String(error), /refresh-old|access-old/);
      return true;
    });
  }
  assert.equal(refresh.mock.calls.length, 0);
  assert.equal(claims.size, 0);
});

test("a stale upload cannot replace a concurrently updated login and a failed publish resumes without a duplicate", async () => {
  const store = new AccountStore(new InMemoryAccountStorageBackend());
  await store.write({ version: 1, providers: { openai: { accounts: { work: credential("old") } } } });
  const old = await localLogins(store, signal);
  await store.updateProvider("openai", () => ({ accounts: { work: credential("new") } }));
  await assert.rejects(shareLogins(store, old, signal), /changed during upload/);
  assert.equal(media.size, 0);
  assert.equal(store.read().providers.openai.accounts.work.refresh, "refresh-new");
  const stage = driveFiles.stage;
  vi.spyOn(driveFiles, "stage").mockImplementationOnce(async (id, json) => {
    await stage(id, json);
    throw new Error("lost upload response");
  });
  await assert.rejects(shareLogins(store, await localLogins(store, signal), signal), /lost upload response/);
  assert.equal(media.size, 0);
  const read = driveFiles.read;
  const reads = vi.spyOn(driveFiles, "read");
  reads.mockImplementationOnce(async (id) => (await read(id)).replace("refresh-new", "refresh-wrong"));
  await assert.rejects(shareLogins(store, await localLogins(store, signal), signal), /verification failed/);
  assert.equal(media.size, 0);
  assert.equal(store.read().providers.openai.accounts.work.refresh, "refresh-new");
  reads.mockImplementationOnce(async (id) =>
    JSON.stringify(Object.fromEntries(Object.entries(JSON.parse(await read(id))).reverse())),
  );
  vi.spyOn(driveFiles, "publish").mockRejectedValueOnce(new Error("offline"));
  await assert.rejects(shareLogins(store, await localLogins(store, signal), signal), /offline/);
  assert.equal(published.size, 0);
  assert.equal(media.size, 1);
  assert.equal(store.read().providers.openai.accounts.work.refresh, "");
  await shareLogins(store, await localLogins(store, signal), signal);
  assert.equal((await sharedLogins(signal))[0]?.credential.refresh, "refresh-new");
  assert.equal(media.size, 1);
});

test("two independent stores race to refresh the same login; only one redeems the refresh token", async () => {
  const { store } = await expiredLogin();
  const peer = new AccountStore(new InMemoryAccountStorageBackend());
  await linkLogins(peer, await sharedLogins(signal), signal);
  const provider = fakeProvider("openai");
  const refresh = vi.spyOn(provider.oauth, "refresh").mockImplementation(async (current) => {
    assert.equal(current.refresh, "refresh-old");
    return credential("rotated");
  });
  const claim = vi.spyOn(driveFiles, "claim");
  const run = (target: AccountStore) =>
    refreshStoredAccountCredential(target, "openai", "work", provider, createMockContext().ctx, Date.now(), signal);
  const results = await Promise.all([run(store), run(peer)]);
  assert.equal(claim.mock.calls.length, 2);
  assert.equal(refresh.mock.calls.length, 1);
  for (const state of results) {
    assert.equal(state.accounts.work.access, "access-rotated");
    assert.equal(state.accounts.work.refresh, "");
  }
  assert.notEqual(results[0].accounts.work.piAccountsGeneration, results[1].accounts.work.piAccountsGeneration);
  assert.equal((await sharedLogins(signal))[0].credential.refresh, "refresh-rotated");
  const reads = vi.spyOn(driveFiles, "read");
  await run(peer);
  assert.equal(reads.mock.calls.length, 0);
});

test("an interrupted Drive write recovers the private JSON rotation without redeeming the old token again", async () => {
  const { id } = await expiredLogin();
  const refresh = vi.fn(async () => credential("after"));
  vi.spyOn(driveFiles, "replace").mockRejectedValueOnce(new Error("network: private-token"));
  const run = () => refreshDriveAccount(id, "openai", "work", Date.now(), refresh);
  await assert.rejects(run(), /Retry here/);
  const staged = readdirSync(getAgentDir()).find((name) => name.endsWith(".pending"));
  assert.ok(staged);
  const path = join(getAgentDir(), staged);
  assertPrivateFile(path);
  assert.equal(JSON.parse(readFileSync(path, "utf8")).credential.refresh, "refresh-after");
  assert.equal((await run()).access, "access-after");
  assert.equal(refresh.mock.calls.length, 1);
  assert.equal(claims.size, 0);
  assert.ok(!existsSync(path));
  assert.equal((await sharedLogins(signal))[0]?.credential.refresh, "refresh-after");
});

test("a lost response after committing a rotation does not cause a stale upload or another redemption", async () => {
  const { id } = await expiredLogin();
  const refresh = vi.fn(async () => credential("saved"));
  const replace = driveFiles.replace;
  const writes = vi.spyOn(driveFiles, "replace").mockImplementationOnce(async (remote, json) => {
    await replace(remote, json);
    throw new Error("missing acknowledgement");
  });
  const run = () => refreshDriveAccount(id, "openai", "work", Date.now(), refresh);
  await assert.rejects(run(), /Retry here/);
  assert.equal((await run()).access, "access-saved");
  assert.equal(refresh.mock.calls.length, 1);
  assert.equal(writes.mock.calls.length, 1);
  assert.equal(claims.size, 0);
});

test("stopping a share restores only the current grant locally and never deletes a newer rotation", async () => {
  const { store, id } = await expiredLogin();
  const [stale] = await sharedLogins(signal);
  const other = new AccountStore(new InMemoryAccountStorageBackend());
  await linkLogins(other, [stale], signal);
  await refreshDriveAccount(id, "openai", "work", Date.now(), async () => credential("new"));
  await assert.rejects(stopSharing(store, [stale], signal), /updated a login/);
  assert.equal(store.read().providers.openai.accounts.work.piAccountsDrive, id);
  const [current] = await sharedLogins(signal);
  assert.equal(current.credential.refresh, "refresh-new");
  const update = store.updateAsync.bind(store);
  vi.spyOn(store, "updateAsync").mockImplementationOnce((mutate, signal, options) =>
    update(
      async (state) => {
        await mutate(state);
        throw new Error("disk full");
      },
      signal,
      options,
    ),
  );
  await assert.rejects(stopSharing(store, [current], signal), /disk full/);
  assert.equal(media.size, 1);
  assert.equal(claims.size, 0);
  await stopSharing(store, [current], signal);
  const local = store.read().providers.openai.accounts.work;
  assert.equal(local.refresh, "refresh-new");
  assert.equal(local.piAccountsDrive, undefined);
  assert.deepEqual(await shareLogins(other, await localLogins(other, signal), signal), { shared: 0, conflicts: 1 });
  assert.equal(media.size, 0);
  assert.equal(claims.size, 0);
});

test("delete all refuses a busy grant, restores all linked grants atomically and can retry a partial deletion", async () => {
  const { store, id } = await expiredLogin();
  const selection = { provider: "openai", account: "work", revision: "chosen" };
  await store.update((data) => {
    data.sharedSelection = selection;
    data.providers["openai-codex"] = { accounts: { work: credential("codex") } };
    return data;
  });
  const run = driveCommand(store);
  await run("drive upload");
  const remote = await sharedLogins(signal);
  const busy = remote.find((login) => login.provider === "openai-codex");
  assert.ok(busy);
  const keep = store.readSnapshot();
  claims.add(busy.claim);
  const blocked = await run("drive delete all");
  assert.equal(blocked?.level, "error");
  assert.equal(published.size, 2);
  assert.deepEqual(store.readSnapshot(), keep);
  assert.deepEqual([...claims], [busy.claim]);
  claims.clear();

  await refreshDriveAccount(id, "openai", "work", Date.now(), async () => credential("new"));
  const remove = driveFiles.remove;
  const calls = vi.spyOn(driveFiles, "remove").mockImplementation(async (fileId) => {
    if (fileId === id) throw new Error("offline: refresh-new");
    await remove(fileId);
    if (fileId === busy.id) throw new Error("lost acknowledgement");
  });
  const partial = await run("drive", DELETE_ALL);
  assert.equal(partial?.level, "error");
  assert.match(partial?.message ?? "", /Deleted 1 of 2/);
  assert.deepEqual([...published], [id]);
  const local = store.readSnapshot();
  assert.equal(local.providers.openai.accounts.work.refresh, "refresh-new");
  assert.equal(local.providers["openai-codex"].accounts.work.refresh, "refresh-codex");
  assert.equal(local.providers.openai.accounts.work.piAccountsDrive, undefined);
  assert.equal(local.providers["openai-codex"].accounts.work.piAccountsDrive, undefined);
  assert.deepEqual(local.sharedSelection, selection);
  assert.equal(claims.size, 1);
  calls.mockRestore();
  await store.updateProvider("openai", (state) => {
    state.accounts.work = { ...state.accounts.work, ...credential("refreshed-locally") };
    return state;
  });
  const latest = store.readSnapshot();
  const retried = await run("drive delete all");
  assert.equal(retried?.level, "info");
  assert.equal(media.size, 0);
  assert.equal(claims.size, 0);
  assert.deepEqual(store.readSnapshot(), latest);
});

test("provider errors do not expose tokens or allow a second client to retry an ambiguous rotation", async () => {
  const { id } = await expiredLogin();
  const renew = async () => {
    throw new Error("disclosed: refresh-old access-old");
  };
  await assert.rejects(refreshDriveAccount(id, "openai", "work", Date.now(), renew), (error) => {
    assert.match(String(error), /Sign in again/);
    assert.doesNotMatch(String(error), /refresh-old|access-old/);
    return true;
  });
  const login = (await sharedLogins(signal))[0];
  assert.equal(await driveFiles.claim(login.claim), false);
});
