import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { getAgentDir } from "@earendil-works/pi-coding-agent";
import { afterEach, beforeEach, test, vi } from "vitest";
import accountsExtension, { AccountStore, InMemoryAccountStorageBackend } from "../src/accounts.js";
import { linkLogins, localLogins, sharedLogins, shareLogins, stopSharing } from "../src/drive/accounts.js";
import { DELETE_ALL, DOWNLOAD, UPLOAD } from "../src/drive/actions.js";
import { driveFiles } from "../src/drive/files.js";
import { refreshDriveAccount } from "../src/drive/refresh.js";
import { refreshStoredAccountCredential } from "../src/runtime-auth.js";
import { createInteractiveAccountContext, credential, fakeProvider, runtimeHarness } from "./accounts/fixtures.js";
import { isolateAccountEnvironment } from "./isolate-account-environment.js";
import { assertPrivateFile } from "./private-permissions.js";
import { createMockContext, createMockPi } from "./support.js";

// Exercise the actual Drive requests and error handling without ever starting gws.
vi.mock("node:child_process", async (original) => ({
  ...(await original<object>()),
  execFile(
    command: string,
    args: string[],
    { cwd }: { cwd: string },
    done: (error: unknown, result?: { stdout: string }) => void,
  ) {
    try {
      assert.equal(command, "gws");
      done(null, { stdout: driveRequest(args, cwd) });
    } catch (error) {
      done(error);
    }
  },
}));
isolateAccountEnvironment();
const signal = new AbortController().signal;
const root = getAgentDir();
const media = new Map<string, string>();
const published = new Set<string>();
const claims = new Map<string, Record<string, string>>();
const lockFiles = new Map<string, string>();
const usedIds = new Set<string>();
let sequence = 0;

function failure(code: number, reason: string): never {
  throw { stdout: JSON.stringify({ error: { code, reason, message: "refresh-private" } }) };
}

function driveRequest(args: string[], cwd: string): string {
  const method = args[2];
  const params = JSON.parse(args[args.indexOf("--params") + 1]);
  const meta = args.includes("--json") ? JSON.parse(args[args.indexOf("--json") + 1]) : {};
  const upload = args.includes("--upload")
    ? readFileSync(join(cwd, args[args.indexOf("--upload") + 1]), "utf8")
    : undefined;
  const id = meta.id ?? params.fileId;
  switch (method) {
    case "list": {
      const ids = params.q.includes("staging") ? [...media.keys()].filter((id) => !published.has(id)) : [...published];
      return JSON.stringify({ files: ids.map((id) => ({ id })) });
    }
    case "generateIds":
      return JSON.stringify({ ids: Array.from({ length: params.count }, () => `allocated-${++sequence}`) });
    case "create":
      if (media.has(id) || lockFiles.has(id)) failure(409, "fileIdInUse");
      if (usedIds.has(id)) failure(400, "invalid");
      usedIds.add(id);
      if (upload === undefined) lockFiles.set(id, meta.name);
      else media.set(id, upload);
      return JSON.stringify({ id });
    case "get":
      if (!media.has(id) && !lockFiles.has(id)) failure(404, "notFound");
      return params.alt === "media" ? (media.get(id) ?? "") : JSON.stringify({ id, name: lockFiles.get(id) });
    case "update": {
      if (!media.has(id)) failure(404, "notFound");
      if (meta.name) published.add(id);
      if (upload !== undefined) media.set(id, upload);
      const properties = { ...claims.get(id), ...meta.appProperties };
      for (const key of Object.keys(properties)) if (properties[key] === null) delete properties[key];
      if (Object.keys(properties).length) claims.set(id, properties);
      else claims.delete(id);
      return JSON.stringify({ id, appProperties: properties });
    }
    case "delete":
      media.delete(id);
      published.delete(id);
      claims.delete(id);
      lockFiles.delete(id);
      return "";
    default:
      throw new Error("Unexpected Drive request");
  }
}

beforeEach(() => {
  vi.stubEnv("PI_CODING_AGENT_DIR", mkdtempSync(join(root, "source-")));
  media.clear();
  published.clear();
  claims.clear();
  lockFiles.clear();
  usedIds.clear();
  sequence = 0;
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
    assert.doesNotMatch(JSON.stringify([ui.notifications, ui.selectCalls]), /access-|refresh-|client-secret/);
    return ui.notifications.at(-1);
  };
}

test("one-step Drive transfers share only OpenAI OAuth fields and preserve local accounts and selections", async () => {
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
    assert.doesNotMatch(json, /must-not-share|piAccountsGeneration|sharedSelection|unrelated/);
  }
  assert.deepEqual(store.read().sharedSelection, selection);
  assert.equal(store.read().providers.openai.accounts.personal.refresh, "");
  assert.equal(store.read().providers.anthropic.accounts.other.refresh, "refresh-unrelated");
  await run("drive upload");
  assert.equal(published.size, 2);

  vi.stubEnv("PI_CODING_AGENT_DIR", mkdtempSync(join(root, "other-")));
  const target = new AccountStore();
  const local = credential("local");
  await target.write({
    version: 1,
    sharedSelection: { account: null, revision: "other-pc" },
    providers: { openai: { accounts: { personal: local } } },
  });
  const remote = await sharedLogins(signal);
  assert.equal(remote.find((login) => login.provider === "openai")?.credential.clientId, "client-secret");
  const other = driveCommand(target);
  const downloaded = await other("drive download");
  assert.match(downloaded?.message ?? "", /Downloaded 1.*Conflicts 1/);
  await other("drive", DOWNLOAD);
  const data = target.read();
  assert.deepEqual(data.sharedSelection, { account: null, revision: "other-pc" });
  assert.deepEqual({ ...data.providers.openai.accounts.personal }, local);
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
  assert.deepEqual({ ...target.read().providers.openai.accounts.personal }, local);
  assert.equal(target.read().providers["openai-codex"].accounts.legacy.refresh, "refresh-codex");
  assert.deepEqual(target.read().sharedSelection, data.sharedSelection);
});

test("re-login and upload replace the same Drive file; a linked PC downloads the new grant without rotating it", async () => {
  const store = new AccountStore(new InMemoryAccountStorageBackend());
  const peer = new AccountStore(new InMemoryAccountStorageBackend());
  const before = credential("original", { clientId: "client-secret", expires: Date.now() + 900_000 });
  await store.updateProvider("openai", () => ({ accounts: { work: before } }));
  const upload = driveCommand(store);
  const download = driveCommand(peer);
  await upload("drive upload");
  const [original] = await sharedLogins(signal);
  await download("drive download");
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
  assert.equal((await sharedLogins(signal))[0].credential.refresh, before.refresh);
  const selection = store.read().sharedSelection;
  const writes = vi.spyOn(driveFiles, "replace");
  const result = await upload("drive upload");
  assert.match(result?.message ?? "", /Uploaded 0.*Updated 1.*Unchanged 0.*Conflicts 0/);
  const [updated] = await sharedLogins(signal);
  assert.deepEqual([...published], [original.id]);
  assert.equal(updated.id, original.id);
  assert.equal(updated.previous, original.claim);
  assert.notEqual(updated.claim, original.claim);
  assert.equal(updated.credential.refresh, "refresh-replacement");
  assert.equal(updated.credential.access, "access-replacement");
  assert.deepEqual(updated.credential.scopes, ["new"]);
  assert.doesNotMatch(await driveFiles.read(original.id), /must-not-share|piAccounts|client-secret/);
  assert.deepEqual(store.read().sharedSelection, selection);
  const local = store.read().providers.openai.accounts.work;
  assert.equal(local.piAccountsDrive, original.id);
  assert.equal(local.refresh, "");
  assert.equal(claims.size, 0);

  // A stale linked cache cannot publish even if its expiry on this PC seems later.
  await peer.updateProvider("openai", (state) => {
    state.accounts.work.expires = updated.credential.expires + 100_000;
    return state;
  });
  assert.match((await download("drive upload"))?.message ?? "", /Updated 0.*Unchanged 1/);
  assert.equal(writes.mock.calls.length, 1);
  const adopted = await download("drive", DOWNLOAD);
  assert.match(adopted?.message ?? "", /Downloaded 0.*Updated 1.*Unchanged 0.*Conflicts 0/);
  const linked = peer.read().providers.openai.accounts.work;
  assert.equal(linked.access, updated.credential.access);
  assert.equal(linked.refresh, "");
  assert.equal(linked.clientId, undefined);
  assert.deepEqual(linked.scopes, ["new"]);
  assert.equal(linked.piAccountsDrive, original.id);
  assert.notEqual(linked.piAccountsGeneration, initialPeer.piAccountsGeneration);
  assert.match((await download("drive download"))?.message ?? "", /Updated 0.*Unchanged 1/);
  assert.deepEqual(peer.read().providers.openai.accounts.work, linked);
  assert.match((await upload("drive", UPLOAD))?.message ?? "", /Updated 0.*Unchanged 1/);
  assert.equal(writes.mock.calls.length, 1);

  await refreshDriveAccount(original.id, "openai", "work", updated.credential.expires, async (current) => {
    assert.equal(current.refresh, "refresh-replacement");
    return credential("rotated");
  });
  assert.equal((await sharedLogins(signal))[0].credential.refresh, "refresh-rotated");
});

test("Drive replacement refuses ambiguous names, wrong account IDs, busy claims and stale local snapshots", async () => {
  const store = new AccountStore(new InMemoryAccountStorageBackend());
  const old = credential("old", { accountId: "account-1", expires: 100 });
  await store.updateProvider("openai-codex", () => ({ accounts: { work: old } }));
  const upload = async () => shareLogins(store, await localLogins(store, signal), signal);
  await upload();
  const [original] = await sharedLogins(signal);
  const writes = vi.spyOn(driveFiles, "replace");
  const setLocal = (name: string, accountId = "account-1") =>
    store.updateProvider("openai-codex", () => ({ accounts: { work: credential(name, { accountId }) } }));
  await setLocal("other", "account-2");
  assert.equal((await upload()).conflicts, 1);
  await setLocal("new");
  claims.set(original.id, { peer: original.claim });
  assert.equal((await upload()).conflicts, 1);
  assert.deepEqual([...claims], [[original.id, { peer: original.claim }]]);
  claims.clear();
  media.set("duplicate", JSON.stringify({ ...original, id: "duplicate", claim: "duplicate-claim" }));
  published.add("duplicate");
  assert.equal((await upload()).conflicts, 1);
  const peer = new AccountStore(new InMemoryAccountStorageBackend());
  assert.equal((await linkLogins(peer, await sharedLogins(signal), signal)).conflicts, 2);
  assert.equal(peer.read().providers["openai-codex"], undefined);
  await driveFiles.remove("duplicate");
  const stale = await localLogins(store, signal);
  await setLocal("latest");
  await assert.rejects(shareLogins(store, stale, signal), /changed during upload/);
  assert.equal(store.read().providers["openai-codex"].accounts.work.refresh, "refresh-latest");
  assert.equal(writes.mock.calls.length, 0);
  assert.equal(claims.size, 0);
  assert.deepEqual(await sharedLogins(signal), [original]);
});

test("a missing claim acknowledgement releases only that attempt and leaves the grant untouched", async () => {
  const { store, id } = await expiredLogin();
  const [original] = await sharedLogins(signal);
  claims.set(id, { peer: original.claim });
  await store.updateProvider("openai", () => ({ accounts: { work: credential("new") } }));
  const setClaim = driveFiles.setClaim;
  vi.spyOn(driveFiles, "setClaim").mockImplementationOnce(async (...args) => {
    await setClaim(...args);
    throw new Error("lost response");
  });
  const upload = async () => shareLogins(store, await localLogins(store, signal), signal);
  await assert.rejects(upload(), /lost response/);
  assert.deepEqual(claims.get(id), { peer: original.claim });
  assert.equal((await upload()).conflicts, 1);
  assert.deepEqual(await sharedLogins(signal), [original]);
  assert.equal(store.read().providers.openai.accounts.work.refresh, "refresh-new");
  assert.equal(
    readdirSync(getAgentDir()).some((name) => name.endsWith(".pending")),
    false,
  );
});

test("an interrupted same-ID upload resumes on this PC and never publishes two rotating copies", async () => {
  const { store, id } = await expiredLogin();
  const [original] = await sharedLogins(signal);
  const run = driveCommand(store);
  const replace = driveFiles.replace;
  const writes = vi.spyOn(driveFiles, "replace");
  for (const lostAck of [false, true]) {
    const name = lostAck ? "committed" : "offline";
    await store.updateProvider("openai", () => ({ accounts: { work: credential(name) } }));
    writes.mockImplementationOnce(async (remote, json, owner) => {
      if (lostAck) await replace(remote, json, owner);
      throw new Error("network: refresh-private");
    });
    const failure = await run("drive upload");
    assert.equal(failure?.level, "error");
    assert.match(failure?.message ?? "", /Retry here/);
    assert.equal(store.read().providers.openai.accounts.work.refresh, "");
    assert.equal(store.read().providers.openai.accounts.work.piAccountsDrive, id);
    const pending = join(getAgentDir(), `pi-accounts-drive-${id}.pending`);
    assertPrivateFile(pending);
    assert.equal(JSON.parse(readFileSync(pending, "utf8")).credential.refresh, `refresh-${name}`);
    assert.equal(claims.size, lostAck ? 0 : 1);
    if (!lostAck) {
      assert.deepEqual(await sharedLogins(signal), [original]);
      await run("drive download");
      assert.equal(store.read().providers.openai.accounts.work.access, "access-offline");
    }
    const retried = await run("drive upload");
    assert.equal(retried?.level, "info");
    assert.equal((await sharedLogins(signal))[0].credential.refresh, `refresh-${name}`);
    assert.equal(media.size, 1);
    assert.equal(claims.size, 0);
    assert.ok(!existsSync(pending));
  }
  assert.equal(writes.mock.calls.length, 3);
});

test("a failed local commit can retry a spent Drive ID and then link an identical grant without a write", async () => {
  const { store, id } = await expiredLogin();
  const original = { ...(await sharedLogins(signal))[0], claim: "legacy-id" };
  media.set(id, JSON.stringify(original));
  const upload = async () => shareLogins(store, await localLogins(store, signal), signal);
  const next = credential("next", { expires: original.credential.expires });
  await store.updateProvider("openai", () => ({ accounts: { work: next } }));
  const update = store.updateAsync.bind(store);
  vi.spyOn(store, "updateAsync").mockImplementationOnce((mutate, signal, options) =>
    update(
      async (data) => {
        await mutate(data);
        throw new Error("local write failed");
      },
      signal,
      options,
    ),
  );
  const writes = vi.spyOn(driveFiles, "replace");
  await assert.rejects(upload(), /local write failed/);
  assert.ok(usedIds.has(original.claim));
  assert.equal(lockFiles.size, 0);
  assert.equal(store.read().providers.openai.accounts.work.refresh, next.refresh);
  assert.equal(claims.size, 0);
  assert.ok(!existsSync(join(getAgentDir(), `pi-accounts-drive-${id}.pending`)));
  assert.deepEqual(await sharedLogins(signal), [original]);
  // Drive rejects re-creating this ID with 400 even though a direct get returns 404.
  assert.equal((await upload()).updated, 1);
  assert.deepEqual([...published], [id]);
  assert.equal(claims.size, 0);
  assert.equal(lockFiles.size, 0);
  await store.updateProvider("openai", () => ({ accounts: { work: { ...next, custom: true } } }));
  assert.equal((await upload()).unchanged, 1);
  assert.equal(store.read().providers.openai.accounts.work.refresh, "");
  assert.equal(store.read().providers.openai.accounts.work.piAccountsDrive, id);
  assert.equal(writes.mock.calls.length, 1);
});

test("a concurrent rotation wins over both a paused upload and a stale download", async () => {
  const { store, id } = await expiredLogin();
  const [stale] = await sharedLogins(signal);
  const peer = new AccountStore(new InMemoryAccountStorageBackend());
  await linkLogins(peer, [stale], signal);
  await store.updateProvider("openai", () => ({ accounts: { work: credential("local") } }));
  const setClaim = driveFiles.setClaim;
  vi.spyOn(driveFiles, "setClaim").mockImplementationOnce(async (...args) => {
    await refreshDriveAccount(id, "openai", "work", Date.now(), async () => credential("remote"));
    return setClaim(...args);
  });
  assert.equal((await shareLogins(store, await localLogins(store, signal), signal)).conflicts, 1);
  assert.equal(store.read().providers.openai.accounts.work.refresh, "refresh-local");
  assert.equal(claims.size, 0);
  const [fresh] = await sharedLogins(signal);
  assert.equal(fresh.credential.refresh, "refresh-remote");
  await linkLogins(peer, [fresh], signal);
  const current = peer.read();
  await linkLogins(peer, [stale], signal);
  assert.deepEqual(peer.read(), current);
});

test("a lost upload response cannot roll back another PC's later rotation", async () => {
  const { store, id } = await expiredLogin();
  const upload = async () => shareLogins(store, await localLogins(store, signal), signal);
  const fresh = credential("new", { piAccountsDrive: id, expires: 1 });
  await store.updateProvider("openai", () => ({ accounts: { work: fresh } }));
  const replace = driveFiles.replace;
  const writes = vi.spyOn(driveFiles, "replace").mockImplementationOnce(async (file, json, owner) => {
    await replace(file, json, owner);
    throw new Error("lost response");
  });
  await assert.rejects(upload(), /Retry here/);
  const source = getAgentDir();
  vi.stubEnv("PI_CODING_AGENT_DIR", mkdtempSync(join(root, "other-")));
  await refreshDriveAccount(id, "openai", "work", Date.now(), async (current) => {
    assert.equal(current.refresh, "refresh-new");
    return credential("latest");
  });
  vi.stubEnv("PI_CODING_AGENT_DIR", source);
  await upload();
  assert.equal(writes.mock.calls.length, 2);
  assert.equal((await sharedLogins(signal))[0].credential.refresh, "refresh-latest");
  assert.equal(store.read().providers.openai.accounts.work.access, "access-latest");
  assert.equal(claims.size, 0);
  assert.ok(!existsSync(join(source, `pi-accounts-drive-${id}.pending`)));
});

test("a later re-login can still be shared after an interrupted upload on the same PC", async () => {
  const { store, id } = await expiredLogin();
  const upload = async () => shareLogins(store, await localLogins(store, signal), signal);
  await store.updateProvider("openai", () => ({ accounts: { work: credential("first") } }));
  vi.spyOn(driveFiles, "replace").mockRejectedValueOnce(new Error("offline"));
  await assert.rejects(upload(), /Retry here/);
  await store.updateProvider("openai", () => ({ accounts: { work: credential("second") } }));
  assert.equal((await upload()).updated, 1);
  assert.equal((await sharedLogins(signal))[0].credential.refresh, "refresh-second");
  assert.equal(store.read().providers.openai.accounts.work.refresh, "");
  assert.deepEqual([...published], [id]);
  assert.equal(claims.size, 0);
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
  const run = driveCommand(store);
  const allocate = vi.spyOn(driveFiles, "allocate").mockResolvedValueOnce([...usedIds]);
  const result = await run("drive upload");
  assert.equal(result?.level, "error");
  assert.match(result.message, /Google Drive create failed: HTTP 400/);
  media.set("in-use", "another PC's staged upload");
  allocate.mockResolvedValueOnce(["in-use"]);
  assert.match((await run("drive upload"))?.message ?? "", /create failed: HTTP 409/);
  assert.equal(media.get("in-use"), "another PC's staged upload");
  media.delete("in-use");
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

test("two independent stores recover a deleted Drive lock; only one redeems the refresh token", async () => {
  const { store, id } = await expiredLogin();
  const legacy = { ...(await sharedLogins(signal))[0], claim: "deleted-id" };
  media.set(id, JSON.stringify(legacy));
  usedIds.add(legacy.claim);
  const peer = new AccountStore(new InMemoryAccountStorageBackend());
  await linkLogins(peer, await sharedLogins(signal), signal);
  const provider = fakeProvider("openai");
  const refresh = vi.spyOn(provider.oauth, "refresh").mockImplementation(async (current) => {
    assert.equal(current.refresh, "refresh-old");
    return credential("rotated");
  });
  const claimsBeforeRace = new Set(usedIds);
  const run = (target: AccountStore) =>
    refreshStoredAccountCredential(target, "openai", "work", provider, createMockContext().ctx, Date.now(), signal);
  const results = await Promise.all([run(store), run(peer)]);
  assert.deepEqual(usedIds, claimsBeforeRace);
  assert.equal(claims.size, 0);
  assert.equal(refresh.mock.calls.length, 1);
  for (const current of results) {
    assert.ok(current && current !== "removed");
    assert.equal(current.access, "access-rotated");
    assert.equal(current.refresh, "");
  }
  assert.notEqual(
    store.read().providers.openai.accounts.work.piAccountsGeneration,
    peer.read().providers.openai.accounts.work.piAccountsGeneration,
  );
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
  const result = await run();
  assert.ok(result !== "revoked");
  assert.equal(result.access, "access-after");
  assert.equal(refresh.mock.calls.length, 1);
  assert.equal(claims.size, 0);
  assert.ok(!existsSync(path));
  assert.equal((await sharedLogins(signal))[0]?.credential.refresh, "refresh-after");
});

test("a lost response after committing a rotation does not cause a stale upload or another redemption", async () => {
  const { id } = await expiredLogin();
  const refresh = vi.fn(async () => credential("saved"));
  const replace = driveFiles.replace;
  const writes = vi.spyOn(driveFiles, "replace").mockImplementationOnce(async (remote, json, owner) => {
    await replace(remote, json, owner);
    throw new Error("missing acknowledgement");
  });
  const run = () => refreshDriveAccount(id, "openai", "work", Date.now(), refresh);
  await assert.rejects(run(), /Retry here/);
  const result = await run();
  assert.ok(result !== "revoked");
  assert.equal(result.access, "access-saved");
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
  assert.deepEqual(await shareLogins(other, await localLogins(other, signal), signal), {
    added: 0,
    updated: 0,
    unchanged: 0,
    conflicts: 1,
  });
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
  busy.claim = "legacy-busy";
  media.set(busy.id, JSON.stringify(busy));
  usedIds.add(busy.claim);
  lockFiles.set(busy.claim, "pi-accounts-refresh");
  const blocked = await run("drive delete all");
  assert.equal(blocked?.level, "error");
  assert.equal(published.size, 2);
  assert.deepEqual(store.readSnapshot(), keep);
  assert.equal(claims.size, 0);
  assert.equal(lockFiles.get(busy.claim), "pi-accounts-refresh");
  lockFiles.delete(busy.claim);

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
  const [remaining] = await sharedLogins(signal);
  const restored = (await localLogins(store, signal)).filter((login) => login.provider === remaining.provider);
  assert.equal((await shareLogins(store, restored, signal)).conflicts, 1);
  assert.deepEqual(store.readSnapshot(), local);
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

test("a rejected Drive grant removes only the local link and leaves the share manageable", async () => {
  const { store, id } = await expiredLogin();
  const original = media.get(id);
  const provider = fakeProvider("openai");
  provider.oauth.refresh = async () => {
    throw new Error('OpenAI OAuth token request failed (401): {"error":{"code":"refresh_token_expired"}}');
  };
  const run = () =>
    refreshStoredAccountCredential(store, "openai", "work", provider, createMockContext().ctx, Date.now(), signal);
  vi.spyOn(driveFiles, "read").mockRejectedValueOnce(new Error("invalid_grant"));
  await assert.rejects(run(), /invalid_grant/);
  assert.equal(store.read().providers.openai.accounts.work.piAccountsDrive, id);
  assert.equal(await run(), "removed");
  assert.equal(store.read().providers.openai.accounts.work, undefined);
  assert.equal(media.get(id), original);
  assert.ok(published.has(id));
  assert.equal(claims.size, 0);
  await store.updateProvider("openai", () => ({ accounts: { work: credential("new-grant") } }));
  assert.equal((await shareLogins(store, await localLogins(store, signal), signal)).updated, 1);
  assert.equal((await sharedLogins(signal))[0].credential.refresh, "refresh-new-grant");
  assert.deepEqual([...published], [id]);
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
  const second = vi.fn(renew);
  await assert.rejects(refreshDriveAccount(id, "openai", "work", Date.now(), second), /Sign in again/);
  assert.equal(second.mock.calls.length, 0);
  const peer = new AccountStore(new InMemoryAccountStorageBackend());
  await peer.updateProvider("openai", () => ({ accounts: { work: credential("old", { access: "different" }) } }));
  const upload = async () => shareLogins(peer, await localLogins(peer, signal), signal);
  assert.equal((await upload()).conflicts, 1);
  await peer.updateProvider("openai", () => ({ accounts: { work: credential("signed-in") } }));
  assert.equal((await upload()).updated, 1);
  assert.equal((await sharedLogins(signal))[0].credential.refresh, "refresh-signed-in");
  assert.deepEqual([...published], [id]);
  assert.equal(claims.size, 0);
  const current = await refreshDriveAccount(id, "openai", "work", Date.now(), renew);
  assert.ok(current !== "revoked");
  assert.equal(current.access, "access-signed-in");
});
