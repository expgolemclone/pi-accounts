import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { InMemoryCredentialStore } from "@earendil-works/pi-ai";
import { initTheme, ModelRegistry, ModelRuntime, SessionManager } from "@earendil-works/pi-coding-agent";
import { beforeAll, test } from "vitest";
import accountsExtension, { AccountStore, FAIL_CLOSED_API_KEY } from "../../src/accounts.js";
import { ACCOUNT_SELECTION_ENTRY_TYPE } from "../../src/session-selection.js";
import { InMemoryAccountStorageBackend } from "../../src/storage.js";
import { isolateAccountEnvironment } from "../isolate-account-environment.js";
import { createMockPi } from "../support.js";

import {
  createInteractiveAccountContext,
  createMockContext,
  createTestSessionManager,
  credential,
  fakeProvider,
  latestSessionSelections,
  runtimeHarness,
  startSessionAndWaitForCurrentProvider,
} from "./fixtures.js";

isolateAccountEnvironment();
beforeAll(() => initTheme("dark", false));

test("accounts registers only the interactive /accounts command and lifecycle hooks", () => {
  const mock = createMockPi();
  accountsExtension(mock.pi, {
    store: new AccountStore(new InMemoryAccountStorageBackend()),
    providers: [fakeProvider("openai-codex"), fakeProvider("anthropic"), fakeProvider("github-copilot")],
  });

  assert.deepEqual([...mock.commands.keys()].sort(), ["accounts"]);
  assert.deepEqual([...mock.events.keys()].sort(), [
    "agent_before_settle",
    "agent_end",
    "agent_settled",
    "before_agent_start",
    "input",
    "model_select",
    "session_compact_failed",
    "session_shutdown",
    "session_start",
    "turn_start",
  ]);
});

test("accounts command ignores arguments but requires interactive UI", async () => {
  const mock = createMockPi();
  accountsExtension(mock.pi, {
    store: new AccountStore(new InMemoryAccountStorageBackend()),
    providers: [fakeProvider("openai-codex"), fakeProvider("anthropic"), fakeProvider("github-copilot")],
  });
  const { ctx, notifications } = createMockContext({ hasUI: false });

  await mock.commands.get("accounts")?.handler("switch anthropic work", ctx);

  assert.match(notifications.at(-1)?.message ?? "", /requires interactive UI/);
  assert.equal(notifications.at(-1)?.level, "error");
});

for (const providerId of ["anthropic", "openai"] as const) {
  for (const mode of ["tui", "rpc"] as const) {
    test(`${mode} ${providerId} activation rejects an account removed after menu selection`, async () => {
      const store = new AccountStore(new InMemoryAccountStorageBackend());
      await store.updateProvider(providerId, () => ({
        active: "initial",
        accounts: { initial: credential("initial"), removed: credential("removed") },
      }));
      const provider = fakeProvider(providerId);
      const mock = createMockPi();
      accountsExtension(mock.pi, { store, providers: [provider] });
      const runtime = await ModelRuntime.create({
        credentials: new InMemoryCredentialStore(),
        modelsPath: null,
        refreshOnCreate: false,
      });
      const registry = new ModelRegistry(runtime);
      const removedLabel = providerId === "openai" ? "removed (OpenAI)" : "removed";
      const choices = [`Switch ${provider.displayName} account`, removedLabel];
      const sessionManager = createTestSessionManager();
      const { ctx, notifications } = createMockContext({
        mode,
        hasUI: true,
        sessionManager,
        model: registry.getAll().find((model) => model.provider === providerId),
        modelRegistry: registry,
        select: async (_title: string, options: string[]) => {
          const choice = choices.shift();
          assert.ok(choice && options.includes(choice));
          if (choice === removedLabel) {
            await store.updateProvider(providerId, (state) => ({
              ...state,
              accounts: { initial: credential("initial") },
            }));
          }
          return choice;
        },
      });
      await startSessionAndWaitForCurrentProvider(mock, ctx);
      try {
        await mock.commands.get("accounts")?.handler("", ctx);
        assert.match(notifications.at(-1)?.message ?? "", /was not found/u);
        assert.equal(await registry.getApiKeyForProvider(providerId), "access-initial");
        assert.equal((await store.readProviderAsync(providerId)).active, "initial");
        if (providerId !== "openai") assert.equal(latestSessionSelections(sessionManager)[providerId], "initial");
      } finally {
        await mock.events.get("session_shutdown")?.[0]?.({}, ctx);
      }
    });
  }
}

test("accounts menu summarizes all supported providers and prioritizes current provider switch", async () => {
  const store = new AccountStore(new InMemoryAccountStorageBackend());
  await store.write({
    version: 1,
    providers: {
      anthropic: {
        active: "work",
        accounts: { personal: credential("personal"), work: credential("work") },
      },
      "openai-codex": { accounts: { codex: credential("codex") } },
    },
  });
  const mock = createMockPi();
  accountsExtension(mock.pi, {
    store,
    providers: [
      fakeProvider("openai-codex"),
      fakeProvider("anthropic"),
      fakeProvider("github-copilot"),
      fakeProvider("kimi-coding"),
      fakeProvider("meta"),
      fakeProvider("openai"),
      fakeProvider("openrouter"),
      fakeProvider("radius"),
      fakeProvider("xai"),
    ],
  });
  const { registry } = runtimeHarness(mock);
  const { ctx, selectCalls } = createInteractiveAccountContext({
    model: { provider: "anthropic", id: "claude" },
    modelRegistry: registry,
  });

  await mock.commands.get("accounts")?.handler("ignored", ctx);

  assert.match(selectCalls[0]?.title ?? "", /Current model:\nAnthropic \/ claude/);
  assert.match(selectCalls[0]?.title ?? "", /Anthropic: work/);
  assert.doesNotMatch(selectCalls[0]?.title ?? "", /OpenAI Codex:/);
  assert.match(selectCalls[0]?.title ?? "", /GitHub Copilot: default/);
  assert.match(selectCalls[0]?.title ?? "", /Kimi For Coding: default/);
  assert.match(selectCalls[0]?.title ?? "", /Meta: default/);
  assert.match(selectCalls[0]?.title ?? "", /OpenAI: default/);
  assert.match(selectCalls[0]?.title ?? "", /OpenRouter: default/);
  assert.match(selectCalls[0]?.title ?? "", /Radius: default/);
  assert.match(selectCalls[0]?.title ?? "", /xAI: default/);
  assert.deepEqual(selectCalls[0]?.options, [
    "Switch Anthropic account",
    "Login new account",
    "Remove account",
    "Switch another provider’s account",
    "Set default account",
  ]);
});

test("accounts recovery routes to the invalid provider without dead current-provider actions", async () => {
  const store = new AccountStore(new InMemoryAccountStorageBackend());
  const mock = createMockPi();
  accountsExtension(mock.pi, {
    store,
    providers: [fakeProvider("openai-codex"), fakeProvider("anthropic"), fakeProvider("github-copilot")],
  });
  const sessionManager = SessionManager.inMemory(process.cwd(), { id: randomUUID() });
  sessionManager.appendCustomEntry(ACCOUNT_SELECTION_ENTRY_TYPE, {
    version: 1,
    sessionId: sessionManager.getSessionId(),
    providers: {
      anthropic: null,
      "github-copilot": "missing",
    },
  });
  const { registry } = runtimeHarness(mock);
  const { ctx, selectCalls } = createInteractiveAccountContext({
    model: { provider: "anthropic", id: "claude" },
    modelRegistry: registry,
    sessionManager,
  });

  await mock.commands.get("accounts")?.handler("ignored", ctx);

  assert.match(selectCalls[0]?.title ?? "", /selected account is no longer available/iu);
  assert.deepEqual(selectCalls[0]?.options, [
    "Login new account",
    "Switch another provider’s account",
    "Set default account",
  ]);
});

test("accounts menu uses generic provider switch for unsupported current models", async () => {
  const store = new AccountStore(new InMemoryAccountStorageBackend());
  await store.write({
    version: 1,
    providers: { anthropic: { accounts: { work: credential("work") } } },
  });
  const mock = createMockPi();
  accountsExtension(mock.pi, {
    store,
    providers: [fakeProvider("openai-codex"), fakeProvider("anthropic"), fakeProvider("github-copilot")],
  });
  const { registry } = runtimeHarness(mock);
  const { ctx, selectCalls } = createInteractiveAccountContext({
    model: { provider: "google\u202e", id: "gemini\u001b[31m" },
    modelRegistry: registry,
  });

  await mock.commands.get("accounts")?.handler("ignored", ctx);

  assert.match(selectCalls[0]?.title ?? "", /google \/ gemini/u);
  assert.equal((selectCalls[0]?.title ?? "").includes("\u001b"), false);
  assert.equal((selectCalls[0]?.title ?? "").includes("\u202e"), false);
  assert.deepEqual(selectCalls[0]?.options, [
    "Login new account",
    "Switch provider account",
    "Remove account",
    "Set default account",
  ]);
});

test("switch another provider account selects unified OpenAI pool and lists OpenAI and Codex accounts side by side", async () => {
  const store = new AccountStore(new InMemoryAccountStorageBackend());
  await store.write({
    version: 1,
    providers: {
      openai: { active: "alpha", accounts: { alpha: credential("openai-alpha") } },
      "openai-codex": { accounts: { work: credential("codex") } },
    },
  });
  const mock = createMockPi();
  accountsExtension(mock.pi, {
    store,
    providers: [
      fakeProvider("openai"),
      fakeProvider("openai-codex"),
      fakeProvider("anthropic"),
      fakeProvider("github-copilot"),
    ],
  });
  const { registry, keys } = runtimeHarness(mock);
  const sessionManager = createTestSessionManager();
  const { ctx, selectCalls } = createInteractiveAccountContext(
    {
      model: { provider: "anthropic", id: "claude" },
      modelRegistry: registry,
      sessionManager,
    },
    { selections: ["Switch another provider’s account", "OpenAI", "work (Codex)"] },
  );

  await mock.commands.get("accounts")?.handler("ignored", ctx);

  assert.equal((await store.readProviderAsync("openai")).active, undefined);
  assert.equal((await store.readProviderAsync("openai-codex")).active, "work");
  assert.equal(keys.get("openai-codex"), "access-codex");
  assert.deepEqual(selectCalls[1]?.options, ["OpenAI"]);
  assert.deepEqual(selectCalls[2]?.options, ["alpha (OpenAI)", "work (Codex)"]);
});

test("unified OpenAI switch menu appears at top for both openai and openai-codex models with all pool accounts side by side", async () => {
  for (const currentModel of [
    { provider: "openai", id: "gpt-5.5" },
    { provider: "openai-codex", id: "codex" },
  ]) {
    const store = new AccountStore(new InMemoryAccountStorageBackend());
    await store.write({
      version: 1,
      providers: {
        openai: {
          active: "fuji",
          accounts: { ayaka: credential("ayaka"), fuji: credential("fuji") },
        },
        "openai-codex": {
          accounts: { sajob: credential("sajob") },
        },
      },
    });
    const mock = createMockPi();
    accountsExtension(mock.pi, {
      store,
      providers: [fakeProvider("openai"), fakeProvider("openai-codex"), fakeProvider("anthropic")],
    });
    const { registry, keys } = runtimeHarness(mock);
    const sessionManager = createTestSessionManager();
    const { ctx, selectCalls } = createInteractiveAccountContext(
      {
        model: currentModel,
        modelRegistry: registry,
        sessionManager,
      },
      { selections: ["Switch OpenAI account", "sajob (Codex)"] },
    );

    await startSessionAndWaitForCurrentProvider(mock, ctx);
    await mock.commands.get("accounts")?.handler("ignored", ctx);

    assert.match(selectCalls[0]?.title ?? "", /OpenAI: fuji \(OpenAI\)/);
    assert.doesNotMatch(selectCalls[0]?.title ?? "", /OpenAI Codex:/);
    assert.equal(selectCalls[0]?.options[0], "Switch OpenAI account");
    assert.deepEqual(selectCalls[1]?.options, ["ayaka (OpenAI)", "sajob (Codex)", "default"]);
    assert.equal(keys.get("openai-codex"), "access-sajob");
    assert.equal((await store.readProviderAsync("openai-codex")).active, "sajob");
    assert.equal((await store.readProviderAsync("openai")).active, undefined);
  }
});

test("remove account confirms and active removal restores default provider auth", async () => {
  const store = new AccountStore(new InMemoryAccountStorageBackend());
  await store.write({
    version: 1,
    providers: {
      anthropic: {
        active: "work",
        accounts: { personal: credential("personal"), work: credential("work") },
      },
      "openai-codex": { accounts: { codex: credential("codex") } },
    },
  });
  const mock = createMockPi();
  accountsExtension(mock.pi, {
    store,
    providers: [fakeProvider("openai-codex"), fakeProvider("anthropic"), fakeProvider("github-copilot")],
  });
  const { registry, keys } = runtimeHarness(mock);
  const { ctx, confirmCalls } = createInteractiveAccountContext(
    {
      model: { provider: "anthropic", id: "claude" },
      modelRegistry: registry,
    },
    { selections: ["Remove account", "Anthropic · work"], confirms: [true] },
  );

  await startSessionAndWaitForCurrentProvider(mock, ctx);
  assert.equal(keys.get("anthropic"), "access-work");
  await mock.commands.get("accounts")?.handler("ignored", ctx);

  const state = await store.readProviderAsync("anthropic");
  assert.equal(state.active, undefined);
  assert.equal(state.accounts.work, undefined);
  assert.equal(state.accounts.personal?.access, "access-personal");
  assert.equal(keys.has("anthropic"), false);
  assert.match(confirmCalls[0]?.message ?? "", /Remove Anthropic account "work"/);
});

test("manual switch to OpenAI Codex warns when the current native OpenAI model is unsupported by Codex", async () => {
  const store = new AccountStore(new InMemoryAccountStorageBackend());
  await store.write({
    version: 1,
    providers: {
      openai: { active: "oai", accounts: { oai: credential("oai") } },
      "openai-codex": { accounts: { cx: credential("cx") } },
    },
  });
  const mock = createMockPi();
  accountsExtension(mock.pi, {
    store,
    providers: [fakeProvider("openai"), fakeProvider("openai-codex")],
  });
  const { registry } = runtimeHarness(mock);
  const sessionManager = createTestSessionManager();
  const openaiOnlyModel = {
    provider: "openai",
    id: "gpt-openai-only",
    api: "openai-responses",
    baseUrl: "https://api.openai.com/v1",
  };
  const { ctx, notifications } = createInteractiveAccountContext(
    {
      model: openaiOnlyModel,
      modelRegistry: registry,
      sessionManager,
    },
    { selections: ["Switch OpenAI account", "cx (Codex)"] },
  );

  await startSessionAndWaitForCurrentProvider(mock, ctx);
  await mock.commands.get("accounts")?.handler("ignored", ctx);

  const warning = notifications.at(-1);
  assert.equal(warning?.level, "warning");
  assert.match(warning?.message ?? "", /not supported by OpenAI Codex/i);
});

test("removing the active OpenAI pool account switches to the next round-robin account and removing the last falls back to default", async () => {
  const store = new AccountStore(new InMemoryAccountStorageBackend());
  await store.write({
    version: 1,
    providers: {
      openai: { active: "alpha", accounts: { alpha: credential("alpha"), beta: credential("beta") } },
      "openai-codex": { accounts: { gamma: credential("gamma") } },
    },
  });
  const mock = createMockPi();
  accountsExtension(mock.pi, {
    store,
    providers: [fakeProvider("openai"), fakeProvider("openai-codex")],
  });
  const { registry, keys } = runtimeHarness(mock);
  const sessionManager = createTestSessionManager();

  const removeAlpha = createInteractiveAccountContext(
    {
      model: { provider: "openai", id: "gpt-5.5" },
      modelRegistry: registry,
      sessionManager,
    },
    { selections: ["Remove account", "OpenAI · alpha"], confirms: [true] },
  );
  await startSessionAndWaitForCurrentProvider(mock, removeAlpha.ctx);
  await mock.commands.get("accounts")?.handler("ignored", removeAlpha.ctx);
  assert.equal((await store.readProviderAsync("openai")).active, "beta");
  assert.equal(keys.get("openai"), "access-beta");
  assert.match(removeAlpha.notifications.at(-1)?.message ?? "", /Switched to OpenAI account "beta"/);

  const removeBeta = createInteractiveAccountContext(
    {
      model: { provider: "openai", id: "gpt-5.5" },
      modelRegistry: registry,
      sessionManager,
    },
    { selections: ["Remove account", "OpenAI · beta"], confirms: [true] },
  );
  await mock.commands.get("accounts")?.handler("ignored", removeBeta.ctx);
  assert.equal((await store.readProviderAsync("openai-codex")).active, "gamma");
  assert.equal(keys.get("openai-codex"), "access-gamma");
  assert.match(removeBeta.notifications.at(-1)?.message ?? "", /Switched to OpenAI Codex account "gamma"/);

  const removeGamma = createInteractiveAccountContext(
    {
      model: { provider: "openai", id: "gpt-5.5" },
      modelRegistry: registry,
      sessionManager,
    },
    { selections: ["Remove account", "OpenAI Codex · gamma"], confirms: [true] },
  );
  await mock.commands.get("accounts")?.handler("ignored", removeGamma.ctx);
  assert.equal((await store.readProviderAsync("openai-codex")).active, undefined);
  assert.equal(keys.get("openai-codex"), FAIL_CLOSED_API_KEY);
  assert.match(removeGamma.notifications.at(-1)?.message ?? "", /Removed OpenAI Codex account "gamma"/);
});
