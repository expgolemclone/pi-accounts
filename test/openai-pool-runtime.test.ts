import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { zstdDecompressSync } from "node:zlib";
import { InMemoryCredentialStore, InMemoryModelsStore, type ProviderStreams } from "@earendil-works/pi-ai";
import {
  createAgentSession,
  createEventBus,
  DefaultResourceLoader,
  ModelRuntime,
  SessionManager,
  SettingsManager,
} from "@earendil-works/pi-coding-agent";
import { test } from "vitest";
import { AccountStore } from "../src/account-store.js";
import accountsExtension from "../src/accounts.js";
import type { AccountProviderAdapter } from "../src/oauth.js";
import { OPENAI_QUOTA_MESSAGE, OPENAI_WORKPLACE_QUOTA_CODE } from "../src/quota-errors.js";
import { type OpenAIPoolCandidate, OpenAISelection } from "../src/shared-selection.js";
import { FileAccountStorageBackend } from "../src/storage.js";
import { completed } from "./fixtures/openai-stream.js";
import { isolateAccountEnvironment } from "./isolate-account-environment.js";

isolateAccountEnvironment();

const codexAccess = `header.${Buffer.from(JSON.stringify({ "https://api.openai.com/auth": { chatgpt_account_id: "offline-codex" } })).toString("base64url")}.signature`;
const adapter = (id: OpenAIPoolCandidate["provider"]): AccountProviderAdapter => ({
  id,
  displayName: id,
  requiresApiKeyBridge: id === "openai-codex",
  runtimeAuthMode: "api-key",
  oauth: {
    login: async () => {
      throw new Error("Offline fixture");
    },
    refresh: async (value) => value,
    toAuth: async (value) => ({ apiKey: value.access }),
  },
});
const credentials = (access: string) => ({
  type: "oauth" as const,
  access,
  refresh: "offline-refresh",
  expires: Date.now() + 3_600_000,
});

type RequestRecord = {
  provider: OpenAIPoolCandidate["provider"];
  account: string;
  authorization: string | null;
  accountId: string | null;
  body: string;
};
type FixtureOptions = {
  includeSecond?: boolean;
  modelId?: string;
  builtinCredentials?: InMemoryCredentialStore;
  errorResponse?: (
    provider: OpenAIPoolCandidate["provider"],
    account: string,
    requestCount: number,
  ) => Response | undefined | Promise<Response | undefined>;
};

async function fixture(
  initial: OpenAIPoolCandidate | null,
  modelProvider: OpenAIPoolCandidate["provider"],
  limited: ReadonlySet<string>,
  options: boolean | FixtureOptions = false,
) {
  const resolved: FixtureOptions = typeof options === "boolean" ? { includeSecond: options } : options;
  const includeSecond = resolved.includeSecond ?? false;
  const directory = await mkdtemp(join(tmpdir(), "accounts-pool-runtime-"));
  const store = new AccountStore(new FileAccountStorageBackend(join(directory, "accounts.json")));
  await store.write({
    version: 1,
    providers: {
      openai: { accounts: { a: credentials("offline-a"), ...(includeSecond ? { b: credentials("offline-b") } : {}) } },
      "openai-codex": { accounts: { z: credentials(codexAccess) } },
    },
  });
  const providers = { openai: adapter("openai"), "openai-codex": adapter("openai-codex") };
  const selection = new OpenAISelection(store);
  await selection.select(initial);
  const requests: RequestRecord[] = [];
  const probes: RequestRecord[] = [];
  const fetch: typeof globalThis.fetch = async (input, init) => {
    const request = new Request(input, init);
    const authorization = request.headers.get("authorization");
    const provider = new URL(request.url).host === "chatgpt.com" ? "openai-codex" : "openai";
    const account = provider === "openai-codex" ? "z" : (authorization ?? "").replace("Bearer offline-", "");
    const record: RequestRecord = {
      provider,
      account,
      authorization,
      accountId: request.headers.get("chatgpt-account-id"),
      body:
        request.headers.get("content-encoding") === "zstd"
          ? zstdDecompressSync(await request.arrayBuffer()).toString()
          : await request.text(),
    };
    if (record.body.includes('"ping"')) {
      probes.push(record);
      return completed("pong");
    }
    requests.push(record);
    const custom = await resolved.errorResponse?.(provider, account, requests.length);
    if (custom) return custom;
    if (limited.has(`${provider}:${account}`)) {
      const error =
        provider === "openai"
          ? { message: OPENAI_QUOTA_MESSAGE }
          : { code: "usage_limit_reached", message: "The usage limit has been reached" };
      return new Response(JSON.stringify({ error }), { status: 429, headers: { "content-type": "application/json" } });
    }
    return completed();
  };
  const originalFetch = globalThis.fetch;
  globalThis.fetch = fetch;
  const openaiId = "@earendil-works/pi-ai/api/openai-responses";
  const codexId = "@earendil-works/pi-ai/api/openai-codex-responses";
  const openai = (await import(openaiId)) as ProviderStreams;
  const codex = (await import(codexId)) as ProviderStreams;
  const eventBus = createEventBus();
  const settings = SettingsManager.inMemory({
    retry: { enabled: false },
    compaction: { enabled: false, keepRecentTokens: 0 },
  });
  const loader = new DefaultResourceLoader({
    cwd: directory,
    agentDir: directory,
    settingsManager: settings,
    eventBus,
    noExtensions: true,
    noSkills: true,
    noThemes: true,
    noPromptTemplates: true,
    noContextFiles: true,
    extensionFactories: [
      (pi) => {
        pi.registerProvider("openai", {
          api: "openai-responses",
          streamSimple: (model, context, options) =>
            openai.streamSimple(model, context, { ...options, fetch: options?.fetch ?? fetch }),
        });
        pi.registerProvider("openai-codex", {
          api: "openai-codex-responses",
          streamSimple: (model, context, options) =>
            codex.streamSimple(model, context, { ...options, fetch: options?.fetch ?? fetch, transport: "sse" }),
        });
        accountsExtension(pi, {
          store,
          recoveryBackend: new FileAccountStorageBackend(join(directory, "recovery.json")),
          providers: Object.values(providers),
        });
      },
    ],
  });
  await loader.reload();
  assert.deepEqual(loader.getExtensions().errors, []);
  const runtime = await ModelRuntime.create({
    credentials: resolved.builtinCredentials ?? new InMemoryCredentialStore(),
    modelsStore: new InMemoryModelsStore(),
    modelsPath: null,
    refreshOnCreate: false,
  });
  const model = runtime.getModel(modelProvider, resolved.modelId ?? "gpt-5.5");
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
    noTools: "all",
  });
  const errors: unknown[] = [];
  await session.bindExtensions({ onError: (error) => errors.push(error) });
  return {
    store,
    providers,
    session,
    manager,
    selection,
    requests,
    probes,
    errors,
    cleanup: async () => {
      session.dispose();
      globalThis.fetch = originalFetch;
      await rm(directory, { recursive: true, force: true });
    },
  };
}

const pair = ["openai-codex:z", "openai:a"];
const probeKeys = (records: RequestRecord[]) => records.map(({ provider, account }) => `${provider}:${account}`).sort();

const routes = [
  { source: "openai", initial: { provider: "openai", account: "a" }, target: "openai-codex", targetAccount: "z" },
  { source: "openai-codex", initial: { provider: "openai-codex", account: "z" }, target: "openai", targetAccount: "a" },
] as const;

test.each(routes)(
  "a revoked $source login sends the original request once through $target",
  async ({ source, initial, target, targetAccount }) => {
    const h = await fixture(initial, source, new Set());
    try {
      await h.session.prompt("first");
      h.providers[source].oauth.refresh = async () => {
        throw { status: 400, error: "invalid_grant" };
      };
      await h.store.updateProvider(source, (state) => {
        state.accounts[initial.account].expires = 0;
        return state;
      });
      await h.session.prompt("second");
      assert.deepEqual(
        h.requests.map(({ provider, account }) => [provider, account]),
        [
          [source, initial.account],
          [target, targetAccount],
        ],
      );
      assert.equal(h.requests[1].authorization, target === "openai" ? "Bearer offline-a" : `Bearer ${codexAccess}`);
      assert.equal(h.requests[1].accountId, target === "openai" ? null : "offline-codex");
      assert.equal((await h.store.readProviderAsync(source)).accounts[initial.account], undefined);
      assert.equal((await h.selection.ensure()).account, targetAccount);
      assert.equal(h.manager.getEntries().filter((entry) => entry.type === "custom_message").length, 0);
      assert.equal(h.session.getLastAssistantText(), "pool-ok");
      assert.deepEqual(h.probes, []);
      assert.deepEqual(h.errors, []);
    } finally {
      await h.cleanup();
    }
  },
);

test.each(routes)(
  "Pi compacts and retries an overflow routed from $source to $target",
  async ({ source, target, targetAccount }) => {
    const h = await fixture({ provider: target, account: targetAccount }, source, new Set(), {
      errorResponse: (_provider, _account, count) => {
        if (count === 2) {
          return new Response(JSON.stringify({ error: { message: "maximum context length exceeded" } }), {
            status: 400,
            headers: { "content-type": "application/json" },
          });
        }
      },
    });
    try {
      await h.session.prompt("seed context");
      assert.equal(h.session.model?.provider, source);
      h.session.setAutoCompactionEnabled(true);
      const level = h.session.thinkingLevel;
      await h.session.prompt("overflow on the other provider");
      assert.equal(h.manager.getEntries().filter((entry) => entry.type === "compaction").length, 1);
      assert.ok(h.requests.every((request) => request.provider === target));
      assert.equal(h.session.thinkingLevel, level);
      assert.equal(h.session.getLastAssistantText(), "pool-ok");
      assert.deepEqual(h.probes, []);
      assert.deepEqual(h.errors, []);
    } finally {
      await h.cleanup();
    }
  },
);

test.each(routes)(
  "quota auto-continues across providers from $source to $target through native streams",
  async ({ source, initial, target, targetAccount }) => {
    const h = await fixture(initial, source, new Set([`${initial.provider}:${initial.account}`]));
    try {
      await h.session.prompt("original prompt");
      assert.deepEqual(
        h.requests.map(({ provider, account }) => `${provider}:${account}`),
        [`${initial.provider}:${initial.account}`, `${target}:${targetAccount}`],
      );
      assert.deepEqual(probeKeys(h.probes), pair);
      for (const probe of h.probes) {
        const codex = probe.provider === "openai-codex";
        assert.equal(probe.authorization, codex ? `Bearer ${codexAccess}` : "Bearer offline-a");
        assert.equal(probe.accountId, codex ? "offline-codex" : null);
        assert.doesNotMatch(probe.body, /original prompt|AGENTS|powershell/);
        assert.equal(JSON.parse(probe.body).tools, undefined);
      }
      assert.equal(h.session.getLastAssistantText(), "pool-ok");
      const continuations = h.manager
        .getEntries()
        .filter((entry) => entry.type === "custom_message" && entry.customType === "accounts:quota-continue");
      assert.equal(continuations.length, 1);
      const codexRequest = h.requests.find((request) => request.provider === "openai-codex");
      const openaiRequest = h.requests.find((request) => request.provider === "openai");
      assert.equal(codexRequest?.authorization, `Bearer ${codexAccess}`);
      assert.equal(codexRequest?.accountId, "offline-codex");
      assert.equal(openaiRequest?.authorization, "Bearer offline-a");
      assert.equal(openaiRequest?.accountId, null);
      assert.deepEqual(h.errors, []);
    } finally {
      await h.cleanup();
    }
  },
);

test("a missing Codex catalog entry permits a ping but only the reconfirmed OpenAI login can resume", async () => {
  const h = await fixture({ provider: "openai", account: "a" }, "openai", new Set(), {
    modelId: "gpt-4o",
    errorResponse: (_provider, _account, count) =>
      count === 1
        ? new Response(JSON.stringify({ error: { message: OPENAI_QUOTA_MESSAGE } }), { status: 429 })
        : undefined,
  });
  try {
    await h.session.prompt("do not replay on an unsupported model");
    assert.deepEqual(probeKeys(h.probes), [...pair, "openai:a"]);
    assert.ok(h.probes.every(({ body }) => JSON.parse(body).model === "gpt-4o"));
    assert.deepEqual(
      h.requests.map(({ account }) => account),
      ["a", "a"],
    );
    assert.equal(h.session.getLastAssistantText(), "pool-ok");
    assert.equal((await h.selection.ensure()).account, "a");
    assert.deepEqual(h.errors, []);
  } finally {
    await h.cleanup();
  }
});

test("each real quota failure pings all logins but only sends the conversation once per account", async () => {
  const h = await fixture(
    { provider: "openai", account: "a" },
    "openai",
    new Set(["openai:a", "openai:b", "openai-codex:z"]),
    true,
  );
  try {
    await h.session.prompt("all limited");
    assert.deepEqual(
      h.requests.map(({ provider, account }) => `${provider}:${account}`),
      ["openai:a", "openai:b", "openai-codex:z"],
    );
    assert.equal(h.probes.length, 9);
    for (let offset = 0; offset < h.probes.length; offset += 3) {
      assert.deepEqual(probeKeys(h.probes.slice(offset, offset + 3)), [...pair, "openai:b"]);
    }
    assert.equal(
      h.manager
        .getEntries()
        .filter((entry) => entry.type === "custom_message" && entry.customType === "accounts:quota-continue").length,
      2,
    );
    assert.equal(h.session.isIdle, true);
    assert.deepEqual(h.errors, []);
  } finally {
    await h.cleanup();
  }
});

test("default selection dispatches an openai-codex model to built-in openai login when Codex has no built-in login", async () => {
  const builtinCredentials = new InMemoryCredentialStore();
  await builtinCredentials.modify("openai", async () => ({ type: "api_key", key: "offline-builtin-openai" }));
  const h = await fixture(null, "openai-codex", new Set(), { builtinCredentials });
  try {
    await h.session.prompt("use default openai fallback");
    assert.equal(h.requests.length, 1);
    assert.equal(h.requests[0]?.provider, "openai");
    assert.equal(h.requests[0]?.authorization, "Bearer offline-builtin-openai");
    assert.equal(h.session.getLastAssistantText(), "pool-ok");
    assert.deepEqual(h.errors, []);
  } finally {
    await h.cleanup();
  }
});

test.each([false, true])(
  "403 access_denied rotates once per login even when all pings succeed, allDenied=%s",
  async (allDenied) => {
    const h = await fixture({ provider: "openai", account: "a" }, "openai", new Set(), {
      includeSecond: true,
      errorResponse: (provider) =>
        provider === "openai" || allDenied
          ? Response.json({ detail: { error_code: "access_denied" } }, { status: 403 })
          : undefined,
    });
    try {
      await h.session.prompt("resume after denial");
      assert.deepEqual(
        h.requests.map((r) => r.account),
        ["a", "b", "z"],
      );
      assert.equal(
        h.manager.getEntries().filter((e) => e.type === "custom_message" && e.customType === "accounts:quota-continue")
          .length,
        2,
      );
      if (!allDenied) assert.equal(h.session.getLastAssistantText(), "pool-ok");
      assert.equal((await h.selection.ensure()).account, "z");
      assert.deepEqual(h.errors, []);
    } finally {
      await h.cleanup();
    }
  },
);

test("deactivated_workspace on Codex triggers automatic pool recovery", async () => {
  const h = await fixture({ provider: "openai-codex", account: "z" }, "openai-codex", new Set(), {
    errorResponse: (provider) =>
      provider === "openai-codex"
        ? new Response(JSON.stringify({ detail: { code: "deactivated_workspace" } }), {
            status: 402,
            headers: { "content-type": "application/json" },
          })
        : undefined,
  });
  try {
    await h.session.prompt("recover from deactivated workspace");
    assert.deepEqual(
      h.requests.map(({ provider, account }) => `${provider}:${account}`),
      ["openai-codex:z", "openai:a"],
    );
    assert.deepEqual(probeKeys(h.probes), pair);
    assert.equal(h.session.getLastAssistantText(), "pool-ok");
    assert.deepEqual(h.errors, []);
  } finally {
    await h.cleanup();
  }
});

test("workplace individual usage limit on OpenAI triggers automatic pool recovery", async () => {
  const h = await fixture({ provider: "openai", account: "a" }, "openai", new Set(), {
    errorResponse: (provider) =>
      provider === "openai"
        ? new Response(
            JSON.stringify({
              error: { code: OPENAI_WORKPLACE_QUOTA_CODE, message: "Workspace individual limit exceeded" },
            }),
            {
              status: 429,
              headers: { "content-type": "application/json" },
            },
          )
        : undefined,
  });
  try {
    await h.session.prompt("recover from workplace limit");
    assert.deepEqual(
      h.requests.map(({ provider, account }) => `${provider}:${account}`),
      ["openai:a", "openai-codex:z"],
    );
    assert.deepEqual(probeKeys(h.probes), pair);
    assert.equal(h.session.getLastAssistantText(), "pool-ok");
    assert.deepEqual(h.errors, []);
  } finally {
    await h.cleanup();
  }
});

test("queued followUp sent during streaming does not suppress quota recovery", async () => {
  let markFirstInFlight!: () => void;
  const firstInFlight = new Promise<void>((resolve) => {
    markFirstInFlight = resolve;
  });
  let releaseFirstError!: () => void;
  const firstErrorReleased = new Promise<void>((resolve) => {
    releaseFirstError = resolve;
  });
  const h = await fixture({ provider: "openai", account: "a" }, "openai", new Set(), {
    errorResponse: async (provider, _account, count) => {
      if (provider === "openai" && count === 1) {
        markFirstInFlight();
        await firstErrorReleased;
        return new Response(JSON.stringify({ error: { message: OPENAI_QUOTA_MESSAGE } }), {
          status: 429,
          headers: { "content-type": "application/json" },
        });
      }
      return undefined;
    },
  });
  try {
    const firstTurn = h.session.prompt("first turn");
    await firstInFlight;
    await h.session.prompt("queued follow-up", { streamingBehavior: "followUp" });
    releaseFirstError();
    await firstTurn;
    assert.deepEqual(
      h.requests.map(({ provider, account }) => `${provider}:${account}`),
      ["openai:a", "openai-codex:z"],
    );
    assert.deepEqual(probeKeys(h.probes), pair);
    assert.equal((await h.selection.ensure()).provider, "openai-codex");
    assert.equal(h.session.getLastAssistantText(), "pool-ok");
    assert.deepEqual(h.errors, []);
  } finally {
    await h.cleanup();
  }
});

test("active Codex pool account dispatches an openai model without refreshing an expired built-in openai auth.json entry", async () => {
  const builtinCredentials = new InMemoryCredentialStore();
  await builtinCredentials.modify("openai", async () => ({
    type: "oauth",
    access: "expired-builtin-openai-access",
    refresh: "invalidated-builtin-openai-refresh",
    expires: 1,
  }));
  const h = await fixture({ provider: "openai-codex", account: "z" }, "openai", new Set(), { builtinCredentials });
  try {
    await h.session.prompt("cross-provider dispatch with broken built-in openai oauth");
    assert.deepEqual(
      h.requests.map(({ provider, account }) => `${provider}:${account}`),
      ["openai-codex:z"],
    );
    assert.equal(h.session.getLastAssistantText(), "pool-ok");
    assert.deepEqual(h.errors, []);
  } finally {
    await h.cleanup();
  }
});

test("cross-process switch from default to Codex updates inactive openai runtime auth before Pi validates auth.json", async () => {
  const builtinCredentials = new InMemoryCredentialStore();
  await builtinCredentials.modify("openai", async () => ({
    type: "oauth",
    access: "expired-builtin-openai-access",
    refresh: "invalidated-builtin-openai-refresh",
    expires: 1,
  }));
  const h = await fixture(null, "openai", new Set(), { builtinCredentials });
  try {
    await h.selection.select({ provider: "openai-codex", account: "z" });
    await h.session.prompt("adopt cross-process codex selection before auth.json refresh");
    assert.deepEqual(
      h.requests.map(({ provider, account }) => `${provider}:${account}`),
      ["openai-codex:z"],
    );
    assert.equal(h.session.getLastAssistantText(), "pool-ok");
    assert.deepEqual(h.errors, []);
  } finally {
    await h.cleanup();
  }
});
