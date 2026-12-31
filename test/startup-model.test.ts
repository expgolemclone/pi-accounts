import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { getAgentDir, getPackageDir } from "@earendil-works/pi-coding-agent";
import { beforeAll, test } from "vitest";
import { stageExtension } from "./support.ts";

const directory = getAgentDir();
let lockPath: string;
let initialLock: string;
let initial: Awaited<ReturnType<typeof start>>[];

async function start(cache?: string) {
  const env: NodeJS.ProcessEnv = { ...process.env, PI_CODING_AGENT_DIR: directory, PI_OFFLINE: "1" };
  delete env.PI_ACCOUNT;
  delete env.OPENAI_API_KEY;
  if (cache) env.npm_config_cache = cache;
  const child = spawn(
    process.execPath,
    [
      join(getPackageDir(), "dist", "bundle", "cli.js"),
      "--mode",
      "rpc",
      "--no-session",
      "--no-mcp",
      "--no-approve",
      "-ns",
      "-np",
      "--no-themes",
      "-nc",
      "-nt",
      "--offline",
    ],
    { cwd: directory, env, stdio: ["pipe", "pipe", "pipe"], windowsHide: true },
  );
  let stdout = "";
  let stderr = "";
  child.stdout.setEncoding("utf8").on("data", (chunk) => {
    stdout += chunk;
  });
  child.stderr.setEncoding("utf8").on("data", (chunk) => {
    stderr += chunk;
  });
  const timer = setTimeout(() => child.kill(), 20_000);
  const closed = once(child, "close");
  child.stdin.end('{"type":"get_commands","id":"commands"}\n{"type":"get_state","id":"state"}\n');
  const [code] = await closed;
  clearTimeout(timer);
  assert.equal(code, 0, stderr);
  const responses = stdout
    .split("\n")
    .filter(Boolean)
    .map((line) => JSON.parse(line));
  const commands = responses.find((entry) => entry.id === "commands")?.data.commands;
  assert.ok(
    commands?.some((command: { name: string }) => command.name === "accounts"),
    stderr,
  );
  return responses.find((entry) => entry.id === "state")?.data.model;
}

beforeAll(async () => {
  const checkout = await stageExtension(directory);
  lockPath = join(checkout, "package-lock.json");
  initialLock = await readFile(lockPath, "utf8");
  const token = `header.${Buffer.from(JSON.stringify({ "https://api.openai.com/auth": { chatgpt_account_id: "fixture" } })).toString("base64url")}.signature`;
  await writeFile(
    join(directory, "settings.json"),
    JSON.stringify({ defaultProvider: "openai", defaultModel: "gpt-5.5" }),
  );
  await writeFile(
    join(directory, "pi-accounts.json"),
    JSON.stringify({
      version: 1,
      providers: {
        "openai-codex": {
          active: "codex",
          accounts: {
            codex: { type: "oauth", access: token, refresh: "synthetic", expires: Date.now() + 3_600_000 },
          },
        },
      },
    }),
  );
  initial = await Promise.all([start(), start()]);
});

test("concurrent Pi CLIs discover a fresh checkout and select OpenAI without auth.json", () => {
  for (const model of initial) {
    assert.equal(model.provider, "openai");
    assert.equal(model.id, "gpt-5.5");
  }
});

async function startOfflineWithChange(dependency: string) {
  const lock = JSON.parse(initialLock);
  lock.packages[`node_modules/${dependency}`].version = "0.0.0";
  await writeFile(lockPath, JSON.stringify(lock));
  return start(join(directory, "empty-cache"));
}

test("offline starts reuse the runtime after a development dependency change", async () => {
  assert.equal((await startOfflineWithChange("typescript")).provider, "openai");
});

test("offline starts reject a stale runtime after a production dependency change", async () => {
  await assert.rejects(startOfflineWithChange("proper-lockfile"), /Pi Accounts could not install/);
});
