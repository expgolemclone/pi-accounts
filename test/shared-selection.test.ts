import assert from "node:assert/strict";
import { test } from "vitest";
import {
  AccountStore,
  type AccountsData,
  credentialGeneration,
  defineOwn,
  type StoredCredential,
} from "../src/account-store.js";
import {
  chooseOpenAIAccount,
  OpenAISelection,
  poolCandidateKey,
  readSharedSelection,
  shouldPreconfigureOpenAIPool,
} from "../src/shared-selection.js";
import { InMemoryAccountStorageBackend } from "../src/storage.js";

const credential = (id: string): StoredCredential => ({
  type: "oauth",
  access: `access-${id}`,
  refresh: `refresh-${id}`,
  expires: 2_000_000_000_000,
  piAccountsGeneration: id,
});

const poolData = (
  openaiAccounts: Record<string, StoredCredential>,
  codexAccounts: Record<string, StoredCredential> = {},
): AccountsData => ({
  version: 1,
  providers: {
    openai: { accounts: openaiAccounts },
    ...(Object.keys(codexAccounts).length > 0 ? { "openai-codex": { accounts: codexAccounts } } : {}),
  },
});

test("random indexing spans OpenAI and Codex OAuth accounts, excluding API keys and attempted candidates", () => {
  const data = poolData(
    {
      a: credential("a"),
      b: credential("b"),
      key: { type: "api_key", key: "sk-offline" },
    },
    {
      c: credential("c"),
    },
  );
  const draws: number[] = [];
  assert.deepEqual(
    chooseOpenAIAccount(data, new Set([poolCandidateKey({ provider: "openai", account: "a" })]), (max) => {
      draws.push(max);
      return 1;
    }),
    { provider: "openai-codex", account: "c" },
  );
  assert.deepEqual(draws, [2]);
  assert.deepEqual(
    chooseOpenAIAccount(
      data,
      new Set([
        poolCandidateKey({ provider: "openai", account: "a" }),
        poolCandidateKey({ provider: "openai", account: "b" }),
      ]),
      () => 0,
    ),
    { provider: "openai-codex", account: "c" },
  );
  assert.equal(
    chooseOpenAIAccount(
      data,
      new Set([
        poolCandidateKey({ provider: "openai", account: "a" }),
        poolCandidateKey({ provider: "openai", account: "b" }),
        poolCandidateKey({ provider: "openai-codex", account: "c" }),
      ]),
    ),
    undefined,
  );
  assert.equal(chooseOpenAIAccount(poolData({})), undefined);
  assert.deepEqual(
    chooseOpenAIAccount(data, undefined, () => 0),
    { provider: "openai", account: "a" },
  );
  assert.deepEqual(chooseOpenAIAccount(poolData(defineOwn({}, "__proto__", credential("g")))), {
    provider: "openai",
    account: "__proto__",
  });
});

test("concurrent first initialization has one shared winner across OpenAI and Codex; builtin selection is explicit", async () => {
  const store = new AccountStore(new InMemoryAccountStorageBackend());
  await store.write({
    version: 1,
    providers: {
      openai: { accounts: { a: credential("a") } },
      "openai-codex": { accounts: { b: credential("b") } },
    },
  });
  const first = new OpenAISelection(store);
  const second = new OpenAISelection(store);
  const selections = await Promise.all([first.ensure(), second.ensure()]);
  assert.deepEqual(selections[0], selections[1]);
  const initial = selections[0];
  assert.ok(initial?.account);
  assert.ok(
    (initial.provider === "openai" && initial.account === "a") ||
      (initial.provider === "openai-codex" && initial.account === "b"),
  );
  const selected = await first.select(null);
  assert.ok(selected);
  assert.equal(selected.account, null);
  assert.notEqual(selected.revision, initial.revision);
  assert.deepEqual(await second.ensure(), selected);
  assert.equal((await store.readProviderAsync("openai")).active, undefined);
  assert.equal((await store.readProviderAsync("openai-codex")).active, undefined);
});

test("manual selection wins over conditional recovery; legacy migration, cross-provider sync, and generations persist", async () => {
  const store = new AccountStore(new InMemoryAccountStorageBackend());
  await store.write({
    version: 1,
    providers: {
      openai: {
        active: "work",
        future: "keep",
        accounts: {
          work: { type: "oauth", access: "a", refresh: "r", expires: 2_000_000_000_000 },
          other: credential("other"),
        },
      },
      "openai-codex": {
        accounts: {
          codex: { type: "oauth", access: "c", refresh: "rc", expires: 2_000_000_000_000 },
        },
      },
    },
  });
  const selection = new OpenAISelection(store);
  const original = await selection.ensure();
  assert.equal(original.account, "work");
  assert.equal(original.account !== null && original.provider, "openai");
  const dataAfterEnsure = await store.readAsync();
  assert.ok(credentialGeneration(dataAfterEnsure.providers.openai?.accounts.work));
  assert.ok(credentialGeneration(dataAfterEnsure.providers["openai-codex"]?.accounts.codex));
  assert.equal(dataAfterEnsure.providers.openai?.future, "keep");

  const manual = await selection.select({ provider: "openai-codex", account: "codex" });
  assert.ok(manual && manual.account === "codex" && manual.provider === "openai-codex");
  assert.equal((await store.readProviderAsync("openai")).active, undefined);
  assert.equal((await store.readProviderAsync("openai-codex")).active, "codex");
  assert.equal(
    await selection.select({ provider: "openai", account: "work" }, undefined, () => true, original.revision),
    undefined,
  );
  assert.deepEqual(await selection.ensure(), manual);

  await store.updateProvider("openai", (latest) => ({
    ...latest,
    accounts: defineOwn(latest.accounts, "work", credential("replacement")),
  }));
  assert.equal(credentialGeneration((await store.readProviderAsync("openai")).accounts.work), "replacement");
  assert.equal(
    await selection.select(
      { provider: "openai", account: "work" },
      undefined,
      () => true,
      manual.revision,
      String(dataAfterEnsure.providers.openai?.accounts.work?.piAccountsGeneration),
    ),
    undefined,
  );
  assert.deepEqual(readSharedSelection(await store.readAsync()), manual);
});

test("a legacy selection written by an older process supersedes an earlier migrated selection", async () => {
  const store = new AccountStore(new InMemoryAccountStorageBackend());
  await store.write({
    version: 1,
    sharedSelection: { provider: "openai-codex", account: "codex", revision: "new" },
    providers: {
      openai: {
        active: "work",
        sharedSelection: { account: "work", revision: "legacy-newer" },
        accounts: { work: credential("work") },
      },
      "openai-codex": { accounts: { codex: credential("codex") } },
    },
  });
  const selection = await new OpenAISelection(store).ensure();
  assert.deepEqual(selection, { provider: "openai", account: "work", revision: "legacy-newer" });
  const data = await store.readAsync();
  assert.equal(data.providers.openai?.sharedSelection, undefined);
  assert.deepEqual(data.sharedSelection, selection);
});

test("legacy providers.openai.sharedSelection migrates cleanly to root sharedSelection", async () => {
  const store = new AccountStore(new InMemoryAccountStorageBackend());
  await store.write({
    version: 1,
    providers: {
      openai: {
        active: "fuji",
        sharedSelection: { account: "fuji", revision: "legacy-rev" },
        accounts: { fuji: credential("fuji") },
      },
      "openai-codex": {
        accounts: { sajob: credential("sajob") },
      },
    },
  });
  assert.equal(shouldPreconfigureOpenAIPool(store.read()), true);
  const selection = new OpenAISelection(store);
  const ensured = await selection.ensure();
  assert.deepEqual(ensured, { provider: "openai", account: "fuji", revision: "legacy-rev" });
  const migrated = await store.readAsync();
  assert.deepEqual(readSharedSelection(migrated), ensured);
  assert.equal(Object.hasOwn(migrated.providers.openai ?? {}, "sharedSelection"), false);

  await selection.select(null);
  assert.equal(shouldPreconfigureOpenAIPool(store.read()), false);
});
