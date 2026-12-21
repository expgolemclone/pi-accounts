import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import { mkdir, mkdtemp, rename, rm, writeFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { dirname, join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";

const root = fileURLToPath(new URL("../", import.meta.url));
const manifest = readFileSync(join(root, "package.json"), "utf8");
const lockfile = readFileSync(join(root, "package-lock.json"), "utf8");
const { packages }: { packages: Record<string, { dev?: boolean; peer?: boolean }> } = JSON.parse(lockfile);
const production = Object.entries(packages).filter(([path, pkg]) => path && !pkg.dev && !pkg.peer);
const key = createHash("sha256")
  .update(JSON.stringify([JSON.parse(manifest).dependencies, production]))
  .digest("hex");
const cache = join(root, ".runtime");
const directory = join(cache, `${process.platform}-${process.arch}-${key}`);
const modules = join(directory, "node_modules");

async function install() {
  const staging = await mkdtemp(join(cache, ".install-"));
  try {
    await writeFile(join(staging, "package.json"), manifest);
    await writeFile(join(staging, "package-lock.json"), lockfile);
    const [command, ...args] =
      process.platform === "win32"
        ? [process.execPath, join(dirname(process.execPath), "node_modules/npm/bin/npm-cli.js")]
        : ["npm"];
    const run = promisify(execFile);
    const options = { cwd: staging, windowsHide: true, timeout: 90_000 };
    const offline = process.env.PI_OFFLINE === "1";
    await run(
      command,
      [
        ...args,
        "ci",
        "--omit=dev",
        "--omit=peer",
        "--include=optional",
        "--ignore-scripts",
        "--no-audit",
        "--no-fund",
        offline ? "--offline" : "--prefer-offline",
      ],
      options,
    );
    // npm can skip an optional native binary. Check it in a child so Windows can rename the directory.
    if (process.platform === "win32") await run(process.execPath, ["-e", 'require("./node_modules/koffi")'], options);
    await mkdir(directory, { recursive: true });
    await rename(join(staging, "node_modules"), modules);
  } catch (error) {
    const retry =
      process.env.PI_OFFLINE === "1" ? "Start Pi online to fill the npm cache." : "Check npm and run /reload.";
    throw new Error(`Pi Accounts could not install its locked dependencies. ${retry}`, { cause: error });
  } finally {
    await rm(staging, { recursive: true, force: true });
  }
}

if (!existsSync(modules)) {
  // Use SQLite's process lock without storing data. The OS releases it even after a crash.
  const { DatabaseSync } = await import("node:sqlite");
  const SQLITE_BUSY = 5;
  await mkdir(cache, { recursive: true });
  const lock = new DatabaseSync(join(cache, "install.lock"));
  try {
    const signal = AbortSignal.timeout(100_000);
    for (;;) {
      try {
        lock.exec("BEGIN IMMEDIATE");
        break;
      } catch (error) {
        if ((error as { errcode?: number }).errcode !== SQLITE_BUSY) throw error;
        await delay(100, undefined, { signal });
      }
    }
    if (!existsSync(modules)) await install();
  } finally {
    lock.close();
  }
}

export const runtimeRequire = createRequire(join(directory, "package.json"));
