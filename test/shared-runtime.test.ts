import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { InMemoryCredentialStore, InMemoryModelsStore, type ProviderStreams } from "@earendil-works/pi-ai";
import {
  createAgentSession,
  createEventBus,
  DefaultResourceLoader,
  type ExtensionAPI,
  ModelRuntime,
  SessionManager,
  SettingsManager,
} from "@earendil-works/pi-coding-agent";
import { test, vi } from "vitest";
import { AccountStore } from "../src/account-store.js";
import accountsExtension, { type AccountsDependencies } from "../src/accounts.js";
import type { AccountProviderAdapter } from "../src/oauth.js";
import { OPENAI_QUOTA_MESSAGE } from "../src/quota-errors.js";
import { QuotaRecoveryError } from "../src/quota-failure.js";
import { probeAccount } from "../src/quota-probe.js";
import { QuotaRecovery } from "../src/quota-recovery.js";
import { OpenAISelection } from "../src/shared-selection.js";
import { FileAccountStorageBackend } from "../src/storage.js";
import { completed, streamed } from "./fixtures/openai-stream.js";
import { isolateAccountEnvironment } from "./isolate-account-environment.js";

isolateAccountEnvironment();
function toolCall() {
  const item = {
    type: "function_call",
    id: "fc-offline",
    call_id: "call-offline",
    name: "switch_fixture",
    arguments: "{}",
    status: "completed",
  };
  return streamed([
    { type: "response.output_item.done", output_index: 0, item },
    { type: "response.completed", response: { status: "completed", output: [item] } },
  ]);
}
const provider: AccountProviderAdapter = {
  id: "openai",
  displayName: "OpenAI",
  requiresApiKeyBridge: false,
  runtimeAuthMode: "api-key",
  oauth: {
    login: async () => {
      throw new Error("No login in offline fixture");
    },
    refresh: async (credential) => ({
      ...credential,
      access: `${credential.access}-refreshed`,
      expires: Date.now() + 3_600_000,
    }),
    toAuth: async (credential) => ({ apiKey: credential.access }),
  },
};

type Fixture = Awaited<ReturnType<typeof fixture>>;
async function fixture(
  fetch: typeof globalThis.fetch,
  probe: AccountsDependencies["probe"],
  extra?: (pi: ExtensionAPI, selection: OpenAISelection) => void,
  names: readonly string[] = ["a", "b"],
) {
  const originalFetch = globalThis.fetch;
  globalThis.fetch = fetch;
  const directory = await mkdtemp(join(tmpdir(), "accounts-shared-runtime-"));
  const store = new AccountStore(new FileAccountStorageBackend(join(directory, "accounts.json")));
  const selection = new OpenAISelection(store);
  const recoveryBackend = new FileAccountStorageBackend(join(directory, "recovery.json"));
  const recovery = new QuotaRecovery(store, selection, recoveryBackend);
  await store.updateProvider("openai", () => ({
    active: "a",
    accounts: Object.fromEntries(
      names.map((name) => [
        name,
        {
          type: "oauth",
          access: `offline-${name}`,
          refresh: `refresh-${name}`,
          expires: Date.now() + 3_600_000,
        },
      ]),
    ),
  }));
  const eventBus = createEventBus();
  const settings = SettingsManager.inMemory({
    retry: { enabled: true, maxRetries: 2, baseDelayMs: 1 },
    compaction: { enabled: false, reserveTokens: 0, keepRecentTokens: 0 },
  });
  const moduleId = "@earendil-works/pi-ai/api/openai-responses";
  const native = (await import(moduleId)) as ProviderStreams;
  const loader = new DefaultResourceLoader({
    cwd: directory,
    agentDir: directory,
    settingsManager: settings,
    noExtensions: true,
    noSkills: true,
    noThemes: true,
    noPromptTemplates: true,
    noContextFiles: true,
    eventBus,
    extensionFactories: [
      (pi) => {
        pi.registerProvider("openai", {
          api: "openai-responses",
          streamSimple: (model, context, options) =>
            native.streamSimple(model, context, { ...options, fetch: options?.fetch ?? fetch }),
        });
        accountsExtension(pi, {
          store,
          recoveryBackend,
          providers: [provider],
          probe,
        });
        extra?.(pi, selection);
      },
    ],
  });
  await loader.reload();
  assert.deepEqual(loader.getExtensions().errors, []);
  const runtime = await ModelRuntime.create({
    credentials: new InMemoryCredentialStore(),
    modelsStore: new InMemoryModelsStore(),
    modelsPath: null,
    refreshOnCreate: false,
  });
  const model = runtime.getModel("openai", "gpt-4o");
  assert.ok(model);
  const manager = SessionManager.inMemory(directory);
  const { session } = await createAgentSession({
    cwd: directory,
    agentDir: directory,
    model,
    modelRuntime: runtime,
    resourceLoader: loader,
    settingsManager: settings,
    sessionManager: manager,
    tools: extra ? ["switch_fixture"] : [],
    noTools: extra ? undefined : "all",
  });
  const errors: unknown[] = [];
  await session.bindExtensions({
    onError: (error) => {
      errors.push(error);
    },
  });
  const pending: Promise<unknown>[] = [];
  eventBus.emit("oauth:credential-readiness:v1", {
    session: manager,
    provider: "openai",
    waitUntil: (promise: Promise<unknown>) => pending.push(promise),
  });
  await Promise.all(pending);
  return {
    store,
    directory,
    selection,
    recovery,
    recoveryBackend,
    session,
    manager,
    runtime,
    errors,
    cleanup: async () => {
      session.dispose();
      globalThis.fetch = originalFetch;
      await rm(directory, { recursive: true, force: true });
    },
  };
}
async function use(h: Fixture, run: (h: Fixture) => Promise<void>) {
  try {
    await run(h);
    assert.deepEqual(h.errors, []);
  } finally {
    await h.cleanup();
  }
}

test("exact message-only quota recovers once and sends literal continue through the real actionable boundary", async () => {
  const keys: string[] = [];
  const inputs: string[] = [];
  let probes = 0;
  const h = await fixture(
    async (input, init) => {
      const request = new Request(input, init);
      const key = request.headers.get("authorization");
      assert.ok(key);
      keys.push(key);
      inputs.push(await request.text());
      if (key === "Bearer offline-a")
        return new Response(JSON.stringify({ error: { message: OPENAI_QUOTA_MESSAGE } }), {
          status: 429,
          headers: { "content-type": "application/json" },
        });
      return completed("recovered");
    },
    async () => {
      probes++;
      return "pong";
    },
  );
  await use(h, async ({ session, manager, selection }) => {
    await session.prompt("original offline request");
    assert.equal(probes, 2);
    assert.deepEqual(keys, ["Bearer offline-a", "Bearer offline-b"]);
    assert.equal((await selection.ensure()).account, "b");
    const continuations = manager
      .getEntries()
      .filter((entry) => entry.type === "custom_message" && entry.customType === "accounts:quota-continue");
    assert.equal(continuations.length, 1);
    assert.ok(continuations[0]?.type === "custom_message");
    assert.equal(continuations[0].content, "continue");
    assert.match(inputs[1] ?? "", /continue/);
    assert.equal(session.getLastAssistantText(), "recovered");
    assert.equal(session.isIdle, true);
  });
});

test("recovery skips a transient refresh failure but removes a revoked candidate before continuing", async () => {
  const requests: string[] = [];
  const probes: string[] = [];
  const refresh = vi
    .spyOn(provider.oauth, "refresh")
    .mockRejectedValueOnce(new Error("refresh-token-rejected private-refresh-token"))
    .mockRejectedValueOnce(new Error('OpenAI OAuth token request failed (400): {"error":"invalid_grant"}'));
  const h = await fixture(
    async (input, init) => {
      const request = new Request(input, init);
      const name = request.headers.get("authorization")?.replace("Bearer offline-", "") ?? "";
      if ((await request.text()).includes('"ping"')) {
        probes.push(name);
        return completed("pong");
      }
      requests.push(name);
      if (name === "d") return completed("recovered past expired credential");
      return new Response(JSON.stringify({ error: { message: OPENAI_QUOTA_MESSAGE } }), { status: 429 });
    },
    probeAccount,
    undefined,
    ["a", "b", "c", "d"],
  );
  await use(h, async ({ session, store, selection, directory, manager }) => {
    await store.updateProvider("openai", (state) => {
      for (const name of ["b", "c"]) {
        state.accounts[name].expires = 0;
      }
      return state;
    });
    await session.prompt("try the account after the expired credential");
    assert.equal(refresh.mock.calls.length, 2);
    assert.deepEqual(probes.sort(), ["a", "d"]);
    assert.deepEqual(requests, ["a", "d"]);
    assert.equal((await selection.ensure()).account, "d");
    assert.equal(session.getLastAssistantText(), "recovered past expired credential");
    assert.equal(session.isIdle, true);
    assert.equal(
      manager
        .getEntries()
        .filter((entry) => entry.type === "custom_message" && entry.customType === "accounts:quota-continue").length,
      1,
    );
    assert.doesNotMatch(await readFile(join(directory, "recovery.json"), "utf8"), /private-refresh-token/);
    const { accounts } = await store.readProviderAsync("openai");
    assert.equal(accounts.b?.expires, 0);
    assert.equal(accounts.c, undefined);
    assert.ok(accounts.a);
  });
});

test("manual shared switch is adopted by a nested request without reload or another user turn", async () => {
  const keys: string[] = [];
  const h = await fixture(
    async (input, init) => {
      keys.push(new Request(input, init).headers.get("authorization") ?? "");
      return completed("ok");
    },
    async () => {
      throw new Error("No quota probes expected");
    },
  );
  await use(h, async ({ session, selection, runtime }) => {
    await session.prompt("first");
    await selection.select({ provider: "openai", account: "b" });
    const model = runtime.getModel("openai", "gpt-4o");
    assert.ok(model);
    const result = await runtime.completeSimple(model, {
      messages: [{ role: "user", content: "nested", timestamp: 0 }],
    });
    assert.equal(result.stopReason, "stop");
    assert.deepEqual(keys, ["Bearer offline-a", "Bearer offline-b"]);
  });
});

test("tool continuation adopts a shared manual switch and preserves the completed tool result", async () => {
  const keys: string[] = [];
  const inputs: string[] = [];
  const h = await fixture(
    async (input, init) => {
      const request = new Request(input, init);
      keys.push(request.headers.get("authorization") ?? "");
      inputs.push(await request.text());
      if (keys.length > 1) return completed("tool result preserved");
      return toolCall();
    },
    async () => {
      throw new Error("No quota expected");
    },
    (pi, selection) => {
      pi.registerTool({
        name: "switch_fixture",
        label: "Switch fixture",
        description: "Offline fixture",
        parameters: { type: "object", properties: {} },
        execute: async () => {
          await selection.select({ provider: "openai", account: "b" });
          return { content: [{ type: "text", text: "COMPLETED_TOOL_RESULT" }], details: {} };
        },
      });
    },
  );
  await use(h, async ({ session }) => {
    await session.prompt("call the fixture");
    assert.deepEqual(keys, ["Bearer offline-a", "Bearer offline-b"]);
    assert.match(inputs[1] ?? "", /COMPLETED_TOOL_RESULT/);
    assert.equal(session.getLastAssistantText(), "tool result preserved");
  });
});

test("native manual compaction reconciles the shared identity without reload", async () => {
  const keys: string[] = [];
  const h = await fixture(
    async (input, init) => {
      keys.push(new Request(input, init).headers.get("authorization") ?? "");
      return completed("offline summary");
    },
    async () => {
      throw new Error("No quota expected");
    },
  );
  await use(h, async ({ session, selection }) => {
    await session.prompt("first offline turn");
    await selection.select({ provider: "openai", account: "b" });
    const result = await session.compact();
    assert.match(result.summary, /offline summary$/);
    assert.deepEqual(keys, ["Bearer offline-a", "Bearer offline-b"]);
  });
});

test.each([{ names: ["a", "b"] }, { names: ["a", "b", "c"] }])(
  "quota during overflow compaction uses one sweep without a false successful compaction: $names",
  async ({ names }) => {
    const keys: string[] = [];
    let probes = 0;
    const h = await fixture(
      async (input, init) => {
        keys.push(new Request(input, init).headers.get("authorization") ?? "");
        if (keys.length === 2)
          return new Response(JSON.stringify({ error: { message: "maximum context length exceeded" } }), {
            status: 400,
          });
        if (keys.length >= 3 && keys.at(-1) !== `Bearer offline-${names.at(-1)}`)
          return new Response(JSON.stringify({ error: { message: OPENAI_QUOTA_MESSAGE } }), { status: 429 });
        return completed("finished");
      },
      async () => {
        probes++;
        return "pong";
      },
      undefined,
      names,
    );
    await use(h, async ({ session, manager }) => {
      await session.prompt("seed context");
      session.setAutoCompactionEnabled(true);
      await session.prompt("trigger offline overflow");
      assert.equal(probes, names.length * (names.length - 1));
      assert.deepEqual(keys, [
        "Bearer offline-a",
        "Bearer offline-a",
        ...names.map((name) => `Bearer offline-${name}`),
      ]);
      assert.equal(manager.getEntries().filter((entry) => entry.type === "compaction").length, 0);
      assert.equal(
        manager
          .getEntries()
          .filter((entry) => entry.type === "custom_message" && entry.customType === "accounts:quota-continue").length,
        names.length - 1,
      );
      assert.equal(session.getLastAssistantText(), "finished");
    });
  },
);

test("new user work cancels pending verification and cannot inherit an automatic continue", async () => {
  let entered!: () => void;
  const started = new Promise<void>((resolve) => {
    entered = resolve;
  });
  let probes = 0;
  let requests = 0;
  const h = await fixture(
    async () => {
      requests++;
      return new Response(JSON.stringify({ error: { message: OPENAI_QUOTA_MESSAGE } }), { status: 429 });
    },
    async (_store, _adapter, _ctx, _model, _name, _credential, signal) => {
      if (++probes > 1) return "quota";
      entered();
      await new Promise<void>((resolve) => {
        signal.addEventListener("abort", () => resolve(), { once: true });
      });
      return "pong";
    },
  );
  await use(h, async ({ session, manager, selection }) => {
    const original = session.prompt("original");
    await started;
    await session.prompt("unrelated new work", { streamingBehavior: "followUp" });
    await original;
    assert.equal(probes, 4);
    assert.equal(requests, 2);
    assert.equal((await selection.ensure()).account, "a");
    assert.equal(
      manager
        .getEntries()
        .filter((entry) => entry.type === "custom_message" && entry.customType === "accounts:quota-continue").length,
      0,
    );
  });
});

test("an unconfigured explicit built-in login does not prevent adopting a later shared saved account", async () => {
  const keys: string[] = [];
  const h = await fixture(
    async (input, init) => {
      keys.push(new Request(input, init).headers.get("authorization") ?? "");
      return completed("adopted");
    },
    async () => {
      throw new Error("No quota expected");
    },
  );
  await use(h, async ({ selection, runtime, session }) => {
    const model = runtime.getModel("openai", "gpt-4o");
    assert.ok(model);
    await selection.select(null);
    const unavailable = await runtime.completeSimple(model, {
      messages: [{ role: "user", content: "no login", timestamp: 0 }],
    });
    assert.equal(unavailable.stopReason, "error");
    assert.deepEqual(keys, []);
    await selection.select({ provider: "openai", account: "b" });
    await session.prompt("adopt later selection");
    assert.deepEqual(keys, ["Bearer offline-b"]);
    assert.equal(session.getLastAssistantText(), "adopted");
  });
});

test("contradictory SSE codes cannot enter recovery even when the SDK strips the code", async () => {
  let probes = 0;
  const h = await fixture(
    async () =>
      new Response(
        `event: error\ndata: ${JSON.stringify({ type: "error", code: "invalid_api_key", message: OPENAI_QUOTA_MESSAGE })}\n\n`,
        {
          headers: { "content-type": "text/event-stream" },
        },
      ),
    async () => {
      probes++;
      return "pong";
    },
  );
  await use(h, async ({ session }) => {
    await session.prompt("conflicting native code");
    assert.equal(probes, 0);
  });
});

test("an idle nested call can lose a revoked login, recover from quota and never send continue", async () => {
  const keys: string[] = [];
  const probes: string[] = [];
  const h = await fixture(
    async (input, init) => {
      keys.push(new Request(input, init).headers.get("authorization") ?? "");
      return new Response(JSON.stringify({ error: { message: OPENAI_QUOTA_MESSAGE } }), { status: 429 });
    },
    async (_store, _adapters, _ctx, _model, candidate) => {
      probes.push(candidate.account);
      return "pong";
    },
    undefined,
    ["a", "b", "c"],
  );
  await use(h, async ({ runtime, selection, manager, store }) => {
    await store.updateProvider("openai", (state) => {
      state.accounts.a.expires = 0;
      return state;
    });
    vi.spyOn(provider.oauth, "refresh").mockRejectedValue(
      new Error('OpenAI OAuth token request failed (400): {"error":"invalid_grant"}'),
    );
    const model = runtime.getModel("openai", "gpt-4o");
    assert.ok(model);
    const result = await runtime.completeSimple(model, {
      messages: [{ role: "user", content: "nested", timestamp: 0 }],
    });
    assert.equal(result.stopReason, "error");
    assert.deepEqual(keys, ["Bearer offline-b"]);
    assert.deepEqual(probes, ["b", "c"]);
    assert.equal((await selection.ensure()).account, "c");
    assert.equal(manager.getEntries().filter((entry) => entry.type === "custom_message").length, 0);
  });
});

test("unrelated native errors retain normal Pi retries and never create cooldown or probe", async () => {
  let calls = 0;
  let probes = 0;
  const h = await fixture(
    async () => {
      calls++;
      return new Response(JSON.stringify({ error: { message: "server unavailable" } }), { status: 503 });
    },
    async () => {
      probes++;
      return "pong";
    },
  );
  await use(h, async ({ session }) => {
    await session.prompt("transient error fixture");
    assert.equal(calls, 3);
    assert.equal(probes, 0);
  });
});

test("Escape during verification cancels the probe but not subsequent manual compaction", async () => {
  let entered!: () => void;
  const started = new Promise<void>((resolve) => {
    entered = resolve;
  });
  let requests = 0;
  const h = await fixture(
    async () => {
      if (++requests !== 2) return completed("offline summary");
      return new Response(JSON.stringify({ error: { message: OPENAI_QUOTA_MESSAGE } }), { status: 429 });
    },
    async (_store, _adapter, _ctx, _model, _name, _credential, signal) => {
      entered();
      await new Promise<void>((resolve) => {
        signal.addEventListener("abort", () => resolve(), { once: true });
      });
      return "pong";
    },
  );
  await use(h, async ({ session, manager, selection }) => {
    await session.prompt("seed context");
    fakeRetryClock();
    const run = session.prompt("cancel verification");
    await started;
    await session.abort();
    await run;
    await vi.advanceTimersByTimeAsync(3_600_000);
    assert.equal(requests, 2);
    assert.equal((await selection.ensure()).account, "a");
    assert.match((await session.compact()).summary, /offline summary/);
    assert.equal(
      manager
        .getEntries()
        .filter((entry) => entry.type === "custom_message" && entry.customType === "accounts:quota-continue").length,
      0,
    );
  });
});

test.each([
  JSON.stringify({ version: 1, accounts: { a: { generation: "old", revision: "old", retryAt: 9_000_000_000_000 } } }),
  "malformed legacy cooldown data",
])("legacy cooldown records never veto a manual retry and remain untouched: %s", async (legacy) => {
  const keys: string[] = [];
  let available = false;
  let probes = 0;
  const h = await fixture(
    async (input, init) => {
      const key = new Request(input, init).headers.get("authorization") ?? "";
      keys.push(key);
      if (key === "Bearer offline-a" && !available)
        return new Response(JSON.stringify({ error: { message: OPENAI_QUOTA_MESSAGE } }), { status: 429 });
      return completed("available");
    },
    async () => {
      probes++;
      return "pong";
    },
  );
  await use(h, async ({ session, selection, directory, store }) => {
    const state = await store.readProviderAsync("openai");
    const raw = legacy.startsWith("{")
      ? legacy.replace('"generation":"old"', `"generation":${JSON.stringify(state.accounts.a?.piAccountsGeneration)}`)
      : legacy;
    const legacyDirectory = join(directory, "extensions", "accounts");
    await mkdir(legacyDirectory, { recursive: true });
    const path = join(legacyDirectory, "cooldowns.json");
    await writeFile(path, raw);
    await session.prompt("original request");
    assert.equal((await selection.ensure()).account, "b");
    available = true;
    await selection.select({ provider: "openai", account: "a" });
    await session.prompt("manual retry");
    assert.deepEqual(keys, ["Bearer offline-a", "Bearer offline-b", "Bearer offline-a"]);
    assert.equal(probes, 2);
    assert.equal(session.getLastAssistantText(), "available");
    assert.equal(await readFile(path, "utf8"), raw);
  });
});

test("a temporary provider error and a wrong reply recover without user input or replaying the failed login", async () => {
  const requests: string[] = [];
  const probes: string[] = [];
  const h = await fixture(
    async (input, init) => {
      const request = new Request(input, init);
      const name = request.headers.get("authorization")?.replace("Bearer offline-", "") ?? "";
      const body = await request.text();
      if (body.includes('"ping"')) {
        probes.push(name);
        assert.doesNotMatch(body, /original work/);
        if (name === "b") return completed(probes.filter((key) => key === name).length === 1 ? "not pong" : "pong");
        if (name === "c") return new Response("unavailable", { status: 503 });
      } else {
        requests.push(name);
        if (name === "b") return completed("recovered automatically");
      }
      return new Response(JSON.stringify({ error: { message: OPENAI_QUOTA_MESSAGE } }), { status: 429 });
    },
    probeAccount,
    undefined,
    ["a", "b", "c"],
  );
  await use(h, async ({ session, manager }) => {
    await session.prompt("original work");
    assert.deepEqual(probes.sort(), ["a", "b", "b", "c", "c"]);
    assert.deepEqual(requests, ["a", "b"]);
    assert.equal(session.getLastAssistantText(), "recovered automatically");
    assert.equal(manager.getEntries().filter((entry) => entry.type === "custom_message").length, 1);
  });
});

// Shared deadlines use the wall clock, including across processes.
function fakeRetryClock() {
  vi.useFakeTimers({ toFake: ["Date", "setTimeout", "clearTimeout"] });
}

async function resumeAfter(session: Fixture["session"], delay: number) {
  const settled = new Promise<void>((resolve) => {
    const off = session.subscribe((event) => {
      if (event.type !== "agent_settled") return;
      off();
      resolve();
    });
  });
  await vi.advanceTimersByTimeAsync(delay);
  await settled;
}

test("exhausted accounts resume every 20 minutes until a fresh request succeeds", async () => {
  const inputs: string[] = [];
  let probes = 0;
  const h = await fixture(
    async (input, init) => {
      inputs.push(await new Request(input, init).text());
      if (inputs.length === 3) return completed("quota reset");
      return new Response(JSON.stringify({ error: { message: OPENAI_QUOTA_MESSAGE } }), { status: 429 });
    },
    async () => {
      probes++;
      return "quota";
    },
  );
  await use(h, async ({ session, manager }) => {
    fakeRetryClock();
    const start = Date.now();
    await session.prompt("finish when quota returns");
    for (let attempt = 1; attempt <= 2; attempt++) {
      const quota = h.recoveryBackend.readSnapshot((raw) => JSON.parse(raw ?? "{}").quota);
      assert.equal(quota.sentAt, start + (attempt - 1) * 1_200_000);
      assert.equal(quota.at, start + attempt * 1_200_000);
      assert.equal(session.isIdle, true);
      await vi.advanceTimersByTimeAsync(1_199_999);
      assert.equal(inputs.length, attempt);
      assert.equal(probes, attempt * 2);
      await resumeAfter(session, 1);
      assert.match(inputs[attempt], /"continue"/);
    }
    assert.equal(session.getLastAssistantText(), "quota reset");
    assert.equal((await h.recovery.requestState(await h.selection.ensure())).waitId, undefined);
    await vi.advanceTimersByTimeAsync(7_200_000);
    assert.equal(inputs.length, 3);
    assert.equal(
      manager.getEntries().filter((e) => e.type === "custom_message" && e.customType === "accounts:quota-continue")
        .length,
      2,
    );
  });
});

test("mixed usage limit and rejected probe still schedules a 20-minute retry", async () => {
  const inputs: string[] = [];
  let probes = 0;
  const h = await fixture(
    async (input, init) => {
      inputs.push(await new Request(input, init).text());
      if (inputs.length === 2) return completed("recovered after rejected");
      return new Response(JSON.stringify({ error: { message: OPENAI_QUOTA_MESSAGE } }), { status: 429 });
    },
    async (_store, _adapter, _ctx, _model, candidate) => {
      probes++;
      if (inputs.length === 1 && candidate.account === "b") throw new QuotaRecoveryError("rejected");
      return "quota";
    },
  );
  await use(h, async ({ session }) => {
    fakeRetryClock();
    await session.prompt("finish despite rejected probe");
    assert.equal(session.isIdle, true);
    assert.equal(probes, 2);
    await vi.advanceTimersByTimeAsync(1_199_999);
    assert.equal(inputs.length, 1);
    await resumeAfter(session, 1);
    assert.equal(inputs.length, 2);
    assert.match(inputs[1] ?? "", /"continue"/);
    assert.equal(session.getLastAssistantText(), "recovered after rejected");
  });
});

test.each(["lost", "duplicate", "draft"])("%s wakeup never runs over user input or sends twice", async (mode) => {
  let calls = 0;
  const h = await fixture(
    async () =>
      ++calls === 1
        ? new Response(JSON.stringify({ error: { message: OPENAI_QUOTA_MESSAGE } }), { status: 429 })
        : completed("resumed"),
    async () => "quota",
  );
  await use(h, async ({ session, selection, recovery, recoveryBackend }) => {
    const stop = vi.fn();
    const watch = vi.spyOn(recoveryBackend, "watch").mockReturnValue(stop);
    fakeRetryClock();
    await session.prompt("wait for someone else");
    const notify = watch.mock.calls[0][0];
    const current = await selection.ensure();
    const { waitId } = await recovery.requestState(current);
    assert.ok(waitId);
    if (mode === "draft") {
      const runner = session.extensionRunner;
      runner.setUIContext({ ...runner.getUIContext(), getEditorText: () => "unsent" }, "tui");
    }
    await recovery.resume(waitId, current.revision, new AbortController().signal);
    if (mode === "duplicate") {
      const resumed = resumeAfter(session, 0);
      notify();
      notify();
      await resumed;
    } else if (mode === "lost") {
      await resumeAfter(session, 1_200_000);
    } else {
      notify();
    }
    await vi.advanceTimersByTimeAsync(1_200_000);
    assert.equal(calls, mode === "draft" ? 1 : 2);
    assert.equal(stop.mock.calls.length, 1);
  });
});

test("account lock aborts at activation retry in ten minutes, including another locked turn", async () => {
  let calls = 0;
  const h = await fixture(async () => {
    calls++;
    return completed("account unlocked");
  }, undefined);
  await use(h, async ({ store, session }) => {
    const locked = Object.assign(new Error("busy"), { code: "ELOCKED" });
    vi.spyOn(store, "readProviderAsync").mockRejectedValueOnce(locked).mockRejectedValueOnce(locked);
    const send = vi.spyOn(session, "sendUserMessage");
    fakeRetryClock();
    await session.prompt("finish after activation");
    for (let attempt = 0; attempt < 2; attempt++) {
      await vi.advanceTimersByTimeAsync(599_999);
      assert.equal(calls, 0);
      assert.equal(send.mock.calls.length, attempt);
      await resumeAfter(session, 1);
      assert.equal(send.mock.calls[attempt][0], "continue");
    }
    assert.equal(session.getLastAssistantText(), "account unlocked");
    await vi.advanceTimersByTimeAsync(3_600_000);
    assert.equal(calls, 1);
    assert.equal(send.mock.calls.length, 2);
  });
});

test.each(["lock", "provider abort", "abort error"])(
  "%s resumes only the interrupted request after ten minutes",
  async (failure) => {
    const h = await fixture(async () => completed("resumed"), undefined);
    await use(h, async ({ session }) => {
      vi.spyOn(session.agent, "streamFunction").mockImplementationOnce(() => {
        if (failure === "provider abort") {
          session.agent.abort();
          throw new Error("cancelled upstream");
        }
        throw new Error(failure === "lock" ? "Lock file is already being held" : "aborted");
      });
      const send = vi.spyOn(session, "sendUserMessage");
      fakeRetryClock();
      await session.prompt("interrupted");
      await vi.advanceTimersByTimeAsync(599_999);
      assert.equal(send.mock.calls.length, 0);
      await resumeAfter(session, 1);
      assert.equal(send.mock.calls[0][0], "continue");
      assert.equal(session.getLastAssistantText(), "resumed");
      await vi.advanceTimersByTimeAsync(3_600_000);
      assert.equal(send.mock.calls.length, 1);
    });
  },
);

test.each(["Escape", "shutdown"])(
  "%s while waiting disarms the timer and releases the input listener",
  async (action) => {
    const h = await fixture(
      async () => new Response(JSON.stringify({ error: { message: OPENAI_QUOTA_MESSAGE } }), { status: 429 }),
      async () => "quota",
    );
    await use(h, async ({ session }) => {
      const runner = session.extensionRunner;
      let key: ((data: string) => unknown) | undefined;
      const notify = vi.fn();
      runner.setUIContext(
        {
          ...runner.getUIContext(),
          notify,
          onTerminalInput(handler) {
            key = handler;
            return () => {
              key = undefined;
            };
          },
        },
        "tui",
      );
      const send = vi.spyOn(session, "sendCustomMessage");
      fakeRetryClock();
      await session.prompt("wait for quota");
      assert.ok(key);
      assert.match(notify.mock.calls.at(-1)?.[0], /Quota check scheduled.*Escape/);
      if (action === "Escape") key("\x1b");
      else await runner.emit({ type: "session_shutdown", reason: "quit" });
      assert.equal(key, undefined);
      await vi.advanceTimersByTimeAsync(3_600_000);
      assert.equal(send.mock.calls.length, 0);
    });
  },
);

test("new input retries a stopped recovery immediately without reload or account switching", async () => {
  let probes = 0;
  let requests = 0;
  let quota = true;
  const h = await fixture(
    async (input, init) => {
      requests++;
      const key = new Request(input, init).headers.get("authorization");
      if (!quota && key === "Bearer offline-b") return completed("recovered on explicit retry");
      return new Response(JSON.stringify({ error: { message: OPENAI_QUOTA_MESSAGE } }), { status: 429 });
    },
    async () => {
      probes++;
      return quota ? "quota" : "pong";
    },
  );
  await use(h, async ({ session, selection, manager }) => {
    fakeRetryClock();
    await session.prompt("first request");
    assert.equal(probes, 2);
    assert.equal(requests, 1);
    assert.equal((await selection.ensure()).account, "a");
    quota = false;
    await session.prompt("continue");
    await vi.advanceTimersByTimeAsync(3_600_000);
    assert.equal(probes, 4);
    assert.equal(requests, 3);
    assert.equal((await selection.ensure()).account, "b");
    assert.equal(session.getLastAssistantText(), "recovered on explicit retry");
    assert.equal((await h.recovery.requestState(await selection.ensure())).waitId, undefined);
    assert.equal(
      manager
        .getEntries()
        .filter((entry) => entry.type === "custom_message" && entry.customType === "accounts:quota-continue").length,
      1,
    );
  });
});

const threeAccounts = ["a", "b", "c"];

test.each([
  {
    name: "all real requests limited",
    available: undefined,
    limitedProbe: undefined,
    requests: ["a", "b", "c"],
    continues: 2,
  },
  {
    name: "last real request succeeds",
    available: "c",
    limitedProbe: undefined,
    requests: ["a", "b", "c"],
    continues: 2,
  },
  { name: "a limited probe is not selected", available: "c", limitedProbe: "b", requests: ["a", "c"], continues: 1 },
])("one three-account sweep: $name", async ({ available, limitedProbe, requests: expected, continues }) => {
  const requests: string[] = [];
  const probes: string[] = [];
  const h = await fixture(
    async (input, init) => {
      const name = new Request(input, init).headers.get("authorization")?.replace("Bearer offline-", "") ?? "";
      requests.push(name);
      if (name === available) return completed("recovered");
      return new Response(JSON.stringify({ error: { message: OPENAI_QUOTA_MESSAGE } }), { status: 429 });
    },
    async (_store, _adapter, _ctx, _model, name) => {
      probes.push(name.account);
      return name.account === limitedProbe ? "quota" : "pong";
    },
    undefined,
    threeAccounts,
  );
  await use(h, async ({ session, manager }) => {
    await session.prompt("try every account once");
    assert.deepEqual(requests, expected);
    const checks = expected.filter((name) => name !== available).flatMap(() => threeAccounts);
    assert.deepEqual(probes, checks);
    assert.equal(session.isIdle, true);
    assert.equal(
      manager
        .getEntries()
        .filter((entry) => entry.type === "custom_message" && entry.customType === "accounts:quota-continue").length,
      continues,
    );
    if (available) {
      assert.equal(session.getLastAssistantText(), "recovered");
    } else {
      await session.prompt("explicit new sweep");
      assert.deepEqual(requests, ["a", "b", "c", "c", "a", "b"]);
      assert.deepEqual(probes, [...checks, ...checks]);
    }
  });
});

test.each([false, true])(
  "a lagging session adopts the same sweep after another representative advances it; success=%s",
  async (succeeds) => {
    const requests: string[] = [];
    const probes: string[] = [];
    let advanced = false;
    const h = await fixture(
      async (input, init) => {
        const name = new Request(input, init).headers.get("authorization")?.replace("Bearer offline-", "") ?? "";
        requests.push(name);
        if (succeeds && requests.length === 2) return toolCall();
        if (succeeds && requests.length === 4) return completed("fresh sweep recovered");
        return new Response(JSON.stringify({ error: { message: OPENAI_QUOTA_MESSAGE } }), { status: 429 });
      },
      async (_store, _adapter, _ctx, _model, name) => {
        probes.push(name.account);
        return "pong";
      },
      (pi) => {
        pi.registerTool({
          name: "switch_fixture",
          label: "Fixture",
          description: "Offline fixture",
          parameters: { type: "object", properties: {} },
          execute: async () => ({ content: [{ type: "text", text: "COMPLETED_TOOL_RESULT" }], details: {} }),
        });
        pi.on("agent_before_settle", async (event, ctx) => {
          const entry = event.entries.find(
            (item) => item.type === "custom_message" && item.customType === "accounts:quota-continue",
          );
          if (advanced || entry?.type !== "custom_message") return;
          advanced = true;
          const { failedRevision } = entry.details as { failedRevision: string };
          // Another process exhausts B while this session is about to continue on it.
          const ready = await h.recovery.recover(
            await h.selection.ensure(),
            async (name) => {
              probes.push(name.account);
              return "pong";
            },
            ctx.signal ?? new AbortController().signal,
            undefined,
            failedRevision,
          );
          assert.equal(ready.status, "ready");
        });
      },
      threeAccounts,
    );
    await use(h, async ({ session }) => {
      await session.prompt("adopt the shared continuation without restarting the sweep");
      assert.deepEqual(requests, succeeds ? ["a", "c", "c", "a"] : ["a", "c"]);
      assert.deepEqual(probes, [...threeAccounts, ...threeAccounts, ...threeAccounts]);
      assert.equal(session.isIdle, true);
      if (succeeds) assert.equal(session.getLastAssistantText(), "fresh sweep recovered");
    });
  },
);

test("a successful real tool response ends the sweep before another quota in the same user run", async () => {
  const requests: string[] = [];
  const inputs: string[] = [];
  const probes: string[] = [];
  const h = await fixture(
    async (input, init) => {
      const request = new Request(input, init);
      requests.push(request.headers.get("authorization") ?? "");
      inputs.push(await request.text());
      if (requests.length === 2) return toolCall();
      if (requests.length === 4) return completed("second sweep recovered");
      return new Response(JSON.stringify({ error: { message: OPENAI_QUOTA_MESSAGE } }), { status: 429 });
    },
    async (_store, _adapter, _ctx, _model, name) => {
      probes.push(name.account);
      return "pong";
    },
    (pi) => {
      pi.registerTool({
        name: "switch_fixture",
        label: "Fixture",
        description: "Offline fixture",
        parameters: { type: "object", properties: {} },
        execute: async () => ({ content: [{ type: "text", text: "COMPLETED_TOOL_RESULT" }], details: {} }),
      });
    },
    threeAccounts,
  );
  await use(h, async ({ session }) => {
    await session.prompt("finish both recoveries");
    assert.deepEqual(requests, ["Bearer offline-a", "Bearer offline-b", "Bearer offline-b", "Bearer offline-c"]);
    assert.deepEqual(probes, [...threeAccounts, ...threeAccounts]);
    assert.match(inputs[3] ?? "", /COMPLETED_TOOL_RESULT/);
    assert.equal(session.getLastAssistantText(), "second sweep recovered");
  });
});

test("an account used earlier in the session remains eligible for a later quota sweep", async () => {
  const requests: string[] = [];
  const probes: string[] = [];
  const h = await fixture(
    async (input, init) => {
      const key = new Request(input, init).headers.get("authorization") ?? "";
      requests.push(key);
      if (key === "Bearer offline-a") return completed("available");
      return new Response(JSON.stringify({ error: { message: OPENAI_QUOTA_MESSAGE } }), { status: 429 });
    },
    async (_store, _adapter, _ctx, _model, name) => {
      probes.push(name.account);
      return "pong";
    },
  );
  await use(h, async ({ session, selection }) => {
    await session.prompt("use a normally");
    await selection.select({ provider: "openai", account: "b" });
    await session.prompt("a is still eligible");
    assert.deepEqual(requests, ["Bearer offline-a", "Bearer offline-b", "Bearer offline-a"]);
    assert.deepEqual(probes, ["a", "b"]);
    assert.equal(session.getLastAssistantText(), "available");
  });
});

test("when every real request hits quota despite successful pings, a 20-minute retry starts a fresh sweep", async () => {
  let probes = 0;
  let requests = 0;
  const h = await fixture(
    async () => {
      requests++;
      return new Response(JSON.stringify({ error: { message: OPENAI_QUOTA_MESSAGE } }), { status: 429 });
    },
    async () => {
      probes++;
      return "pong";
    },
  );
  await use(h, async ({ session, manager }) => {
    fakeRetryClock();
    await session.prompt("first run");
    assert.equal(probes, 4);
    assert.equal(requests, 2);
    assert.equal(session.isIdle, true);
    await vi.advanceTimersByTimeAsync(1_199_999);
    assert.equal(requests, 2);
    await resumeAfter(session, 1);
    assert.equal(probes, 8);
    assert.equal(requests, 4);
    assert.equal(session.isIdle, true);
    assert.equal(
      manager
        .getEntries()
        .filter((entry) => entry.type === "custom_message" && entry.customType === "accounts:quota-continue").length,
      3,
    );
  });
});

test("Escape during a later check stops the sweep and new input can reuse earlier accounts", async () => {
  let entered!: () => void;
  const started = new Promise<void>((resolve) => {
    entered = resolve;
  });
  const requests: string[] = [];
  const probes: string[] = [];
  let retrying = false;
  const h = await fixture(
    async (input, init) => {
      const name = new Request(input, init).headers.get("authorization")?.replace("Bearer offline-", "") ?? "";
      requests.push(name);
      if (retrying && name === "a") return completed("recovered after cancellation");
      return new Response(JSON.stringify({ error: { message: OPENAI_QUOTA_MESSAGE } }), { status: 429 });
    },
    async (_store, _adapter, _ctx, _model, name, _credential, signal) => {
      probes.push(name.account);
      if (!retrying && requests.length === 2 && name.account === "c") {
        entered();
        await new Promise<void>((resolve) => signal.addEventListener("abort", () => resolve(), { once: true }));
      }
      return "pong";
    },
    undefined,
    threeAccounts,
  );
  await use(h, async ({ session, selection }) => {
    const run = session.prompt("cancel the second candidate");
    await started;
    await session.abort();
    await run;
    assert.deepEqual(requests, ["a", "b"]);
    assert.deepEqual(probes, [...threeAccounts, ...threeAccounts]);
    assert.equal((await selection.ensure()).account, "b");
    retrying = true;
    await session.prompt("start a new sweep");
    assert.deepEqual(requests, ["a", "b", "b", "c", "a"]);
    assert.deepEqual(probes, [...threeAccounts, ...threeAccounts, ...threeAccounts, ...threeAccounts]);
    assert.equal(session.getLastAssistantText(), "recovered after cancellation");
  });
});

test("a settled non-quota failure discards the sweep before an independent idle request", async () => {
  const requests: string[] = [];
  const probes: string[] = [];
  let nextRequest = false;
  const h = await fixture(
    async (input, init) => {
      const name = new Request(input, init).headers.get("authorization")?.replace("Bearer offline-", "") ?? "";
      requests.push(name);
      if (name === "a" || nextRequest)
        return new Response(JSON.stringify({ error: { message: OPENAI_QUOTA_MESSAGE } }), { status: 429 });
      return new Response(JSON.stringify({ error: { message: "server unavailable" } }), { status: 503 });
    },
    async (_store, _adapter, _ctx, _model, name) => {
      probes.push(name.account);
      return "pong";
    },
    undefined,
    threeAccounts,
  );
  await use(h, async ({ session, runtime, selection }) => {
    await session.prompt("quota then unrelated native failure");
    assert.deepEqual(requests, ["a", "b", "b", "b"]);
    assert.deepEqual(probes, threeAccounts);
    assert.equal(session.isIdle, true);
    nextRequest = true;
    const model = runtime.getModel("openai", "gpt-4o");
    assert.ok(model);
    const result = await runtime.completeSimple(model, {
      messages: [{ role: "user", content: "independent idle request", timestamp: 0 }],
    });
    assert.equal(result.stopReason, "error");
    assert.deepEqual(probes, [...threeAccounts, ...threeAccounts]);
    assert.equal((await selection.ensure()).account, "c");
    assert.equal(session.isIdle, true);
  });
});

test.each([true, false])("a reconfirmed original login can resume only once; success=%s", async (recovers) => {
  let requests = 0;
  let probes = 0;
  const h = await fixture(
    async () => {
      if (++requests === 2 && recovers) return completed("available again");
      return new Response(JSON.stringify({ error: { message: OPENAI_QUOTA_MESSAGE } }), { status: 429 });
    },
    async () => {
      probes++;
      return "pong";
    },
    undefined,
    ["a"],
  );
  await use(h, async ({ session, manager }) => {
    await session.prompt("limited request");
    assert.equal(requests, 2);
    assert.equal(probes, recovers ? 2 : 3);
    assert.equal(session.isIdle, true);
    const messages = manager.getEntries().filter((entry) => entry.type === "custom_message");
    assert.equal(messages.length, 1);
    assert.equal(messages[0]?.customType, "accounts:quota-continue");
    if (recovers) assert.equal(session.getLastAssistantText(), "available again");
  });
});

test("a manual shared selection wins while the representative is verifying", async () => {
  let entered!: () => void;
  const started = new Promise<void>((resolve) => {
    entered = resolve;
  });
  let requests = 0;
  const h = await fixture(
    async () => {
      requests++;
      return new Response(JSON.stringify({ error: { message: OPENAI_QUOTA_MESSAGE } }), { status: 429 });
    },
    async (_store, _adapter, _ctx, _model, _name, _credential, signal) => {
      entered();
      await new Promise<void>((resolve) => {
        signal.addEventListener("abort", () => resolve(), { once: true });
      });
      return "pong";
    },
  );
  await use(h, async ({ session, manager, selection }) => {
    const run = session.prompt("manual selection during verification");
    await started;
    const manual = await selection.select({ provider: "openai", account: "b" });
    await run;
    assert.equal(requests, 1);
    assert.deepEqual(await selection.ensure(), manual);
    assert.equal(
      manager
        .getEntries()
        .filter((entry) => entry.type === "custom_message" && entry.customType === "accounts:quota-continue").length,
      0,
    );
  });
});
