import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { DefaultResourceLoader, getAgentDir, SettingsManager } from "@earendil-works/pi-coding-agent";
import { test } from "vitest";
import { ensurePrivateDirectorySync, writePrivateFileSync } from "../src/private-files/index.ts";
import { isolateAccountEnvironment } from "./isolate-account-environment.ts";

isolateAccountEnvironment();

test("Pi loads the extension and its on-demand account menus", async () => {
  const agentDir = getAgentDir();
  ensurePrivateDirectorySync(agentDir);
  const loader = new DefaultResourceLoader({
    cwd: agentDir,
    agentDir,
    settingsManager: SettingsManager.inMemory({}),
    additionalExtensionPaths: [resolve(".")],
  });
  await loader.reload();
  const loaded = loader.getExtensions();
  assert.deepEqual(loaded.errors, []);
  assert.equal(loaded.extensions.length, 1);
  const extension = loaded.extensions[0];
  assert.ok(extension?.commands.has("accounts"));
  assert.ok(extension?.handlers.has("session_start"));
  assert.ok(extension?.handlers.has("session_shutdown"));

  const notifications: string[] = [];
  const sessionId = "extension-session";
  const ctx = {
    hasUI: false,
    model: undefined,
    modelRegistry: {},
    sessionManager: {
      getSessionId: () => sessionId,
      getEntries: () => [
        {
          type: "custom",
          customType: "pi-accounts-selection",
          data: {
            version: 1,
            sessionId,
            providers: {
              anthropic: null,
              "github-copilot": null,
              "kimi-coding": null,
              "openai-codex": null,
              openrouter: null,
              radius: null,
              xai: null,
            },
          },
        },
      ],
    },
    ui: {
      notify(message: string) {
        notifications.push(message);
      },
    },
  };
  const command = extension?.commands.get("accounts");
  assert.ok(command);
  await command.handler("github", ctx as never);
  assert.match(notifications.at(-1) ?? "", /github requires interactive UI/iu);
  await command.handler("", ctx as never);
  assert.match(notifications.at(-1) ?? "", /requires interactive UI/iu);

  const accountsFile = join(agentDir, "pi-accounts.json");
  writePrivateFileSync(
    accountsFile,
    JSON.stringify({
      version: 1,
      providers: {
        anthropic: {
          accounts: {
            work: {
              type: "oauth",
              access: "fixture-access",
              refresh: "fixture-refresh",
              expires: 2_000_000_000_000,
            },
          },
        },
      },
    }),
  );
  const choices = ["Set default account", "Anthropic", "work"];
  await command.handler("", {
    ...ctx,
    mode: "rpc",
    hasUI: true,
    ui: { ...ctx.ui, select: async () => choices.shift() },
  } as never);
  assert.equal(choices.length, 0);
  assert.equal(JSON.parse(await readFile(accountsFile, "utf8")).providers.anthropic.active, "work");
  assert.match(notifications.at(-1) ?? "", /new sessions: work.*unchanged/u);
});
