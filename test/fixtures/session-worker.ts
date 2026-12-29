import { join } from "node:path";
import { mock } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { InMemoryCredentialStore, InMemoryModelsStore, type ProviderStreams } from "@earendil-works/pi-ai";
import {
  createAgentSession,
  createEventBus,
  DefaultResourceLoader,
  ModelRuntime,
  SessionManager,
  SettingsManager,
} from "@earendil-works/pi-coding-agent";
import { AccountStore } from "../../src/account-store.js";
import accountsExtension from "../../src/accounts.js";
import { OPENAI_QUOTA_MESSAGE } from "../../src/quota-errors.js";
import { QuotaRecoveryError } from "../../src/quota-failure.js";
import { FileAccountStorageBackend } from "../../src/storage.js";
import { completed } from "./openai-stream.js";

const send = (message: unknown) => process.send?.(message);
let release!: () => void;
const released = new Promise<void>((resolve) => {
  release = resolve;
});
process.on("message", (message) => {
  if (message === "release") release();
});
process.once("message", async (directory: string) => {
  let session: Awaited<ReturnType<typeof createAgentSession>>["session"] | undefined;
  try {
    const store = new AccountStore(new FileAccountStorageBackend(join(directory, "accounts.json")));
    const settings = SettingsManager.inMemory({
      retry: { enabled: true, maxRetries: 2, baseDelayMs: 1 },
      compaction: { enabled: false },
    });
    const manager = SessionManager.inMemory(directory);
    const events = createEventBus();
    const moduleId = "@earendil-works/pi-ai/api/openai-responses";
    const native = (await import(moduleId)) as ProviderStreams;
    const keys: string[] = [];
    let checkedB = false;
    let exhaustPool = false;
    let holdRetry = false;
    globalThis.fetch = async (input, init) => {
      const key = new Request(input, init).headers.get("authorization") === "Bearer offline-a" ? "a" : "b";
      keys.push(key);
      send({ kind: "request", key });
      if (exhaustPool && keys.length > 1) {
        mock.timers.reset();
        if (holdRetry) await new Promise(() => {});
        return completed("quota reset");
      }
      if (key === "a") {
        await released;
        return new Response(JSON.stringify({ error: { message: OPENAI_QUOTA_MESSAGE } }), { status: 429 });
      }
      return completed("recovered");
    };
    const loader = new DefaultResourceLoader({
      cwd: directory,
      agentDir: directory,
      settingsManager: settings,
      noExtensions: true,
      noSkills: true,
      noThemes: true,
      noPromptTemplates: true,
      noContextFiles: true,
      eventBus: events,
      extensionFactories: [
        (pi) => {
          pi.registerProvider("openai", { api: "openai-responses", streamSimple: native.streamSimple });
          pi.on("agent_settled", () => {
            // Advance only the waiting session, after the initial sweep has released its locks.
            if (exhaustPool && keys.length === 1) mock.timers.enable({ apis: ["Date", "setTimeout"], now: Date.now() });
          });
          accountsExtension(pi, {
            store,
            recoveryBackend: new FileAccountStorageBackend(join(directory, "recovery.json")),
            providers: [
              {
                id: "openai",
                displayName: "OpenAI",
                requiresApiKeyBridge: false,
                runtimeAuthMode: "api-key",
                oauth: {
                  login: async () => {
                    throw new Error("No login");
                  },
                  refresh: async (credential) => credential,
                  toAuth: async (credential) => ({ apiKey: credential.access }),
                },
              },
            ],
            probe: async (_store, _adapters, _ctx, _model, candidate) => {
              send({ kind: "probe" });
              await delay(50);
              if (exhaustPool || candidate.account === "a") return "quota";
              if (!checkedB) {
                checkedB = true;
                throw new QuotaRecoveryError("transport");
              }
              return "pong";
            },
          });
        },
      ],
    });
    await loader.reload();
    if (loader.getExtensions().errors.length) throw new Error("Loader failed");
    const runtime = await ModelRuntime.create({
      credentials: new InMemoryCredentialStore(),
      modelsStore: new InMemoryModelsStore(),
      modelsPath: null,
      refreshOnCreate: false,
    });
    const model = runtime.getModel("openai", "gpt-4o");
    if (!model) throw new Error("Model unavailable");
    ({ session } = await createAgentSession({
      cwd: directory,
      agentDir: directory,
      modelRuntime: runtime,
      model,
      resourceLoader: loader,
      sessionManager: manager,
      settingsManager: settings,
      tools: [],
      noTools: "all",
    }));
    await session.bindExtensions({
      mode: "tui",
      uiContext: {
        ...session.extensionRunner.getUIContext(),
        setStatus(key, status) {
          if (key === "accounts-quota") send({ kind: "quota", status });
        },
      },
      onError: () => {
        throw new Error("Extension failed");
      },
    });
    const ready: Promise<unknown>[] = [];
    events.emit("oauth:credential-readiness:v1", {
      session: manager,
      provider: "openai",
      waitUntil: (promise: Promise<unknown>) => ready.push(promise),
    });
    await Promise.all(ready);
    send({ kind: "ready" });
    await new Promise<void>((resolve) =>
      process.on("message", (message) => {
        if (message === "wait") exhaustPool = true;
        if (message === "run" || message === "wait") resolve();
      }),
    );
    await session.prompt("offline original");
    if (exhaustPool) {
      const active = session;
      await new Promise<void>((resolve, reject) => {
        active.subscribe((event) => {
          if (event.type === "agent_settled") resolve();
        });
        process.on("message", (command) => {
          if (command === "manual") void active.prompt("continue").catch(reject);
          if (command === "hold" || command === "takeover") {
            holdRetry = command === "hold";
            mock.timers.tick(holdRetry ? 1_200_000 : 2_401_000);
          }
        });
        send({ kind: "waiting" });
      });
    }
    const continuations = manager
      .getEntries()
      .filter((entry) => entry.type === "custom_message" && entry.customType === "accounts:quota-continue").length;
    send({ kind: "result", keys, continuations, text: session.getLastAssistantText() });
    session.dispose();
    session = undefined;
    process.disconnect?.();
  } catch {
    session?.dispose();
    process.send?.({ kind: "failed" }, () => process.disconnect?.());
  }
});
send({ kind: "boot" });
