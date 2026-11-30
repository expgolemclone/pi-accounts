import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { getPackageDir } from "@earendil-works/pi-coding-agent";
import { test } from "vitest";

test("Pi CLI chooses the configured OpenAI model before session_start without auth.json", async () => {
  const directory = await mkdtemp(join(tmpdir(), "accounts-startup-"));
  const token = `header.${Buffer.from(JSON.stringify({ "https://api.openai.com/auth": { chatgpt_account_id: "fixture" } })).toString("base64url")}.signature`;
  try {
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
    const env: NodeJS.ProcessEnv = { ...process.env, PI_CODING_AGENT_DIR: directory, PI_OFFLINE: "1" };
    delete env.PI_ACCOUNT;
    delete env.OPENAI_API_KEY;
    const child = spawn(
      process.execPath,
      [
        join(getPackageDir(), "dist", "bundle", "cli.js"),
        "--mode",
        "rpc",
        "--no-session",
        "-ne",
        "-e",
        resolve("dist/index.ts"),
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
    child.stdout.setEncoding("utf8").on("data", (chunk: string) => {
      stdout += chunk;
    });
    child.stderr.setEncoding("utf8").on("data", (chunk: string) => {
      stderr += chunk;
    });
    const timer = setTimeout(() => child.kill(), 20_000);
    const closed = once(child, "close");
    child.stdin.end(`${JSON.stringify({ type: "get_state", id: "state" })}\n`);
    const [code] = await closed;
    clearTimeout(timer);
    assert.equal(code, 0, stderr);
    const response = stdout
      .split("\n")
      .filter(Boolean)
      .map((line) => JSON.parse(line))
      .find((entry) => entry.id === "state");
    assert.equal(response?.success, true);
    assert.equal(response.data.model.provider, "openai");
    assert.equal(response.data.model.id, "gpt-5.5");
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});
