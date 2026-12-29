import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, test, vi } from "vitest";
import { AccountStore } from "../src/account-store.js";
import { FileAccountStorageBackend } from "../src/storage.js";

type Result = { kind: string; keys: string[]; continuations: number; text: string };
const deferred = <T>() => {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((done) => {
    resolve = done;
  });
  return { promise, resolve };
};

async function fixture() {
  const directory = await mkdtemp(join(tmpdir(), "accounts-live-sessions-"));
  const worker = fileURLToPath(new URL("./fixtures/session-worker.ts", import.meta.url));
  const store = new AccountStore(new FileAccountStorageBackend(join(directory, "accounts.json")));
  await store.updateProvider("openai", () => ({
    active: "a",
    accounts: Object.fromEntries(
      ["a", "b"].map((name) => [
        name,
        {
          type: "oauth",
          access: `offline-${name}`,
          refresh: `offline-refresh-${name}`,
          expires: Date.now() + 3_600_000,
        },
      ]),
    ),
  }));
  let probes = 0;
  const actors = Array.from({ length: 4 }, () => {
    const child = spawn(process.execPath, ["--import", "tsx", worker], {
      stdio: ["ignore", "ignore", "ignore", "ipc"],
      windowsHide: true,
      env: { ...process.env, PI_ACCOUNT: undefined },
    });
    const closed = once(child, "close");
    const ready = deferred<void>();
    const request = deferred<void>();
    const waiting = deferred<void>();
    const retried = deferred<void>();
    const result = deferred<Result>();
    let failure: Error | undefined;
    child.on("error", (error) => {
      failure = error;
      ready.resolve();
      request.resolve();
      result.resolve({ kind: "failed", keys: [], continuations: 0, text: "" });
    });
    let requests = 0;
    let quota: string | undefined;
    child.on("message", (value: unknown) => {
      const message = value as Result & { key?: string; status?: string };
      if (message.kind === "boot") child.send(directory);
      else if (message.kind === "ready") ready.resolve();
      else if (message.kind === "waiting") waiting.resolve();
      else if (message.kind === "quota") quota = message.status;
      else if (message.kind === "request" && message.key === "a") {
        request.resolve();
        if (++requests === 2) retried.resolve();
      } else if (message.kind === "probe") probes++;
      else if (message.kind === "result" || message.kind === "failed") result.resolve(message);
    });
    return {
      child,
      closed,
      ready: ready.promise,
      request: request.promise,
      waiting: waiting.promise,
      retried: retried.promise,
      quota: () => quota,
      requests: () => requests,
      result: result.promise,
      check: () => {
        if (failure) throw failure;
      },
    };
  });
  return {
    actors,
    store,
    probes: () => probes,
    cleanup: async () => {
      for (const actor of actors)
        if (actor.child.exitCode === null && actor.child.signalCode === null) actor.child.kill();
      await Promise.all(actors.map((actor) => actor.closed));
      await rm(directory, { recursive: true, force: true });
    },
  };
}

let h: Awaited<ReturnType<typeof fixture>>;
beforeEach(async () => {
  h = await fixture();
  await Promise.all(h.actors.map((actor) => actor.ready));
  for (const actor of h.actors) actor.check();
});
afterEach(async () => {
  await h?.cleanup();
});

test("independent Pi sessions share one transient recheck; late failures resume and idle sessions only adopt", async () => {
  const { actors } = h;
  const affected = actors.slice(0, 3);
  for (const actor of affected) actor.child.send("run");
  await Promise.all(affected.map((actor) => actor.request));
  affected[0]?.child.send("release");
  affected[1]?.child.send("release");
  const early = await Promise.all(affected.slice(0, 2).map((actor) => actor.result));
  assert.equal(h.probes(), 3);
  for (const result of early) {
    assert.equal(result.kind, "result");
    assert.deepEqual(result.keys, ["a", "b"]);
    assert.equal(result.continuations, 1);
    assert.equal(result.text, "recovered");
  }
  // A different process may already be refreshing another login when the late
  // quota error arrives. Its write lock must not block the committed selection.
  await h.store.updateProviderAsync("openai", async (state) => {
    affected[2]?.child.send("release");
    const late = await affected[2]?.result;
    assert.deepEqual(late?.keys, ["a", "b"]);
    assert.equal(late?.continuations, 1);
    assert.equal(late?.text, "recovered");
    return state;
  });
  assert.equal(h.probes(), 3);
  const idle = actors[3];
  assert.ok(idle);
  idle.child.send("run");
  const adopted = await idle.result;
  assert.deepEqual(adopted.keys, ["b"]);
  assert.equal(adopted.continuations, 0);
  assert.equal(h.probes(), 3);
  await Promise.all(actors.map((actor) => actor.closed));
});

test.each(["manual", "takeover"])("%s success wakes every waiting process exactly once", async (mode) => {
  const actors = [...h.actors];
  const idle = mode === "takeover" ? actors.pop() : undefined;
  for (const actor of actors) actor.child.send("wait");
  await Promise.all(actors.map((actor) => actor.request));
  for (const actor of actors) actor.child.send("release");
  await Promise.all(actors.map((actor) => actor.waiting));
  assert.equal(h.probes(), 2);

  if (idle) {
    const leader = actors.shift();
    assert.ok(leader);
    const synced = (previous?: string[]) =>
      vi.waitFor(
        () => {
          const status = idle.quota();
          const times = status?.match(/\d\d:\d\d:\d\d/g);
          assert.ok(times && times.length === 2);
          assert.ok(times.every((time, i) => time !== previous?.[i]));
          assert.ok(h.actors.every((actor) => actor.quota() === status));
          return times;
        },
        { timeout: 1_800 },
      );
    const initial = await synced();
    leader.child.send("hold");
    await leader.retried;
    // The representative has sent the request but hasn't received any response.
    await synced(initial);
    leader.child.kill();
    await leader.closed;
  }
  // Nobody advances the clocks in the other processes. Only the shared success can wake them.
  actors[0].child.send(mode);
  const results = await Promise.all(actors.map((actor) => actor.result));
  for (const [i, result] of results.entries()) {
    assert.equal(result.kind, "result");
    assert.deepEqual(result.keys, ["a", "a"]);
    assert.equal(result.continuations, mode === "manual" && i === 0 ? 0 : 1);
    assert.equal(result.text, "quota reset");
  }
  if (idle) {
    await vi.waitFor(() => assert.equal(idle.quota(), undefined), { timeout: 1_800 });
    assert.equal(idle.requests(), 0);
  }
  assert.equal(h.probes(), 2);
});
