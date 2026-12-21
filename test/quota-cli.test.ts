import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { getAgentDir, getPackageDir } from "@earendil-works/pi-coding-agent";
import { beforeAll, test } from "vitest";
import { stageExtension } from "./support.ts";

let output: string;
let requests: { login: string; ping: boolean; body: string }[];

beforeAll(async () => {
  const directory = getAgentDir();
  const staged = await stageExtension(directory);
  const accounts = Object.fromEntries(
    ["a", "b", "c"].map((name) => [
      name,
      { type: "oauth", access: `offline-${name}`, refresh: "synthetic", expires: Date.now() + 3_600_000 },
    ]),
  );
  await writeFile(
    join(directory, "pi-accounts.json"),
    JSON.stringify({ version: 1, providers: { openai: { active: "a", accounts } } }),
  );
  const hostRoot = getPackageDir();
  const host = JSON.parse(await readFile(join(hostRoot, "package.json"), "utf8"));
  const cli = promisify(execFile)(
    process.execPath,
    [
      // --offline disables startup traffic, not inference. Disable sockets as well.
      "--permission",
      "--allow-fs-read=*",
      `--allow-fs-write=${directory}`,
      "--allow-child-process",
      "--allow-worker",
      "--allow-addons",
      "--allow-ffi",
      join(hostRoot, host.bin.pi),
      "--offline",
      "--no-extensions",
      "--no-skills",
      "--no-prompt-templates",
      "--no-themes",
      "--no-context-files",
      "--no-mcp",
      "--no-session",
      "--no-tools",
      "--no-approve",
      "-e",
      fileURLToPath(new URL("./fixtures/quota-cli-provider.ts", import.meta.url)),
      "-e",
      join(staged, "src/index.ts"),
      "--model",
      "openai/gpt-5.5",
      "-p",
      "original conversation",
    ],
    {
      cwd: directory,
      env: {
        ...process.env,
        PI_ACCOUNT: undefined,
        OPENAI_API_KEY: undefined,
        OPENAI_CODEX_API_KEY: undefined,
        PI_OFFLINE: "1",
      },
      timeout: 20_000,
      windowsHide: true,
    },
  );
  cli.child.stdin?.end();
  output = (await cli).stdout;
  requests = (await readFile(join(directory, "requests.jsonl"), "utf8"))
    .trim()
    .split("\n")
    .map((line) => JSON.parse(line));
});

test("a cold bundled CLI checks every login and resumes without manual input or extension-local Pi peers", () => {
  const probes = requests.filter((request) => request.ping);
  assert.deepEqual(probes.map(({ login }) => login).sort(), ["a", "b", "c"]);
  for (const { body } of probes) {
    assert.doesNotMatch(body, /AGENTS|PLAN|original conversation|powershell/u);
    assert.equal(JSON.parse(body).tools, undefined);
  }
  const real = requests.filter((request) => !request.ping);
  assert.deepEqual(
    real.map(({ login }) => login),
    ["a", "b"],
  );
  assert.match(real[1].body, /"continue"/);
  assert.match(output, /resumed/);
});
