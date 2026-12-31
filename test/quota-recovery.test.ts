import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, vi } from "vitest";
import { AccountStore, type StoredCredential } from "../src/account-store.js";
import { QuotaRecoveryError } from "../src/quota-failure.js";
import { QuotaRecovery } from "../src/quota-recovery.js";
import { type OpenAIPoolCandidate, OpenAISelection } from "../src/shared-selection.js";
import { FileAccountStorageBackend, InMemoryAccountStorageBackend } from "../src/storage.js";

const credential = (id: string): StoredCredential => ({
  type: "oauth",
  access: `access-${id}`,
  refresh: `refresh-${id}`,
  expires: 2_000_000_000_000,
  piAccountsGeneration: id,
});
const deferred = <T>() => {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((done) => {
    resolve = done;
  });
  return { promise, resolve };
};

async function fixture(run: (context: Awaited<ReturnType<typeof harness>>) => Promise<void>) {
  const dir = await mkdtemp(join(tmpdir(), "accounts-recovery-"));
  try {
    await run(await harness(dir));
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}
async function harness(dir: string) {
  const store = new AccountStore(new FileAccountStorageBackend(join(dir, "accounts.json")));
  const selection = new OpenAISelection(store);
  await store.updateProvider("openai", () => ({
    active: "failed",
    accounts: {
      failed: credential("failed"),
      first: credential("first"),
      second: credential("second"),
    },
  }));
  const failed = await selection.ensure();
  const recoveryFile = join(dir, "recovery.json");
  const createRecovery = (timeout?: number) =>
    new QuotaRecovery(store, selection, new FileAccountStorageBackend(recoveryFile), timeout);
  return { store, selection, failed, createRecovery, recoveryFile };
}

test("reading a missing recovery token creates no runtime file or directory", async () =>
  fixture(async (h) => {
    const path = join(h.recoveryFile, "missing", "recovery.json");
    const recovery = new QuotaRecovery(h.store, h.selection, new FileAccountStorageBackend(path));
    assert.equal((await recovery.requestState(h.failed)).retryToken, undefined);
    assert.equal(existsSync(h.recoveryFile), false);
  }));

const fullPool = ["failed", "first", "second"];

test("one representative waits for every ping and selects by rotation, not response speed", async () =>
  fixture(async (h) => {
    const started = deferred<void>();
    const release = deferred<"pong">();
    const probes: string[] = [];
    const probe = async (candidate: OpenAIPoolCandidate) => {
      probes.push(candidate.account);
      if (candidate.account === "second") started.resolve();
      return candidate.account === "first" ? release.promise : ("pong" as const);
    };
    const signal = new AbortController().signal;
    const leader = h.createRecovery().recover(h.failed, probe, signal);
    await started.promise;
    const waiter = h.createRecovery().recover(h.failed, probe, signal);
    assert.equal((await h.selection.ensure()).revision, h.failed.revision);
    release.resolve("pong");
    const [a, b] = await Promise.all([leader, waiter]);
    assert.deepEqual(a, b);
    assert.equal(a.status, "ready");
    assert.deepEqual(probes, fullPool);
    assert.deepEqual(await h.createRecovery().recover(h.failed, probe, signal), a);
    assert.deepEqual(probes, fullPool);
    assert.equal((await h.selection.ensure()).account, "first");
    if (a.status === "ready") assert.equal((await h.selection.ensure()).revision, a.revision);
  }));

test("even the failed account gets a ping and no reset time is inferred", async () =>
  fixture(async (h) => {
    const attempted: string[] = [];
    const result = await h.createRecovery().recover(
      h.failed,
      async (candidate) => {
        attempted.push(candidate.account);
        return "quota";
      },
      new AbortController().signal,
    );
    assert.equal(result.status, "stopped");
    assert.deepEqual(attempted, fullPool);
    assert.equal((await h.selection.ensure()).revision, h.failed.revision);
    assert.match(result.message, /Usage limit confirmed: 3\/3/);
    assert.equal(result.retry, "quota");
    assert.doesNotMatch(JSON.stringify(result), /eligible at|hours|retryAt/);
  }));

test("one real request per interval, even across repeated limits and a missing representative", async () =>
  fixture(async (h) => {
    const backend = new InMemoryAccountStorageBackend();
    const recovery = () => new QuotaRecovery(h.store, h.selection, backend);
    const signal = new AbortController().signal;
    const exhausted = await recovery().recover(h.failed, async () => "quota", signal);
    assert.ok(exhausted.status === "stopped" && exhausted.wait);
    const wait = exhausted.wait;
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(wait.at - 1);
    assert.equal(await recovery().claimRetry(wait, signal), wait.at);
    const elect = async (now: number) => {
      vi.setSystemTime(now);
      const claims = await Promise.all(Array.from({ length: 5 }, () => recovery().claimRetry(wait, signal)));
      assert.equal(claims.filter((at) => at === undefined).length, 1);
      assert.ok(claims.every((at) => at === undefined || at === now + 1_200_000));
    };
    const snapshot = () => backend.readSnapshot((raw) => JSON.parse(raw ?? "{}").quota);
    await elect(wait.at);
    assert.equal(snapshot().sentAt, undefined);
    await recovery().recordSent(wait.id, wait.at + 250, signal);
    await recovery().recordSent(wait.id, wait.at, signal);
    assert.equal(snapshot().sentAt, wait.at + 250);
    const started = deferred<void>();
    const release = deferred<"quota">();
    const abandoned = recovery().recover(
      h.failed,
      async () => {
        started.resolve();
        return release.promise;
      },
      signal,
      (await recovery().requestState(h.failed)).retryToken,
    );
    await started.promise;
    await elect(wait.at + 1_200_000);
    assert.equal(snapshot().sentAt, wait.at + 250);
    release.resolve("quota");
    assert.equal((await abandoned).status, "stopped");

    const { retryToken } = await recovery().requestState(h.failed);
    assert.equal(retryToken, undefined);
    const ready = await recovery().recover(h.failed, async () => "pong", signal, retryToken);
    assert.equal(ready.status, "ready");
    const selected = await h.selection.ensure();
    // Neither a ping nor a late success on the superseded login wakes anyone.
    await recovery().resume(wait.id, h.failed.revision, signal);
    assert.equal((await recovery().requestState(selected)).waitId, wait.id);
    await recovery().resume(wait.id, selected.revision, signal);
    assert.equal(await recovery().claimRetry(wait, signal), undefined);

    const again = await recovery().recover(selected, async () => "quota", signal);
    assert.ok(again.status === "stopped" && again.wait);
    assert.notEqual(again.wait.id, wait.id);
    await recovery().recordSent(wait.id, Date.now(), signal);
    assert.equal(snapshot().sentAt, undefined);
    await recovery().resume(wait.id, selected.revision, signal);
    assert.equal((await recovery().requestState(selected)).waitId, again.wait.id);
  }));

test("the sweep deadline reserves time for every candidate in a larger pool", async () =>
  fixture(async (h) => {
    await h.store.updateProvider("openai-codex", () => ({
      accounts: { a: credential("a"), b: credential("b"), c: credential("c") },
    }));
    const started = deferred<void>();
    const controller = new AbortController();
    const result = h.createRecovery().recover(
      h.failed,
      async (_candidate, _credential, signal) => {
        started.resolve();
        await new Promise<void>((_resolve, reject) => {
          signal.addEventListener("abort", () => reject(signal.reason), { once: true });
        });
        return "pong";
      },
      controller.signal,
    );
    await started.promise;
    const data = JSON.parse(await readFile(h.recoveryFile, "utf8"));
    const round = data.rounds[h.failed.revision];
    assert.equal(round.remaining.length, 5);
    assert.ok(round.deadline - round.startedAt >= 600_000);
    assert.doesNotMatch(JSON.stringify(data), /access-|refresh-|piAccountsGeneration/);
    controller.abort();
    assert.equal((await result).status, "stopped");
  }));

test("an unexpected probe failure cannot prevent a verified account from being selected", async () =>
  fixture(async (h) => {
    const attempted: string[] = [];
    const result = await h.createRecovery().recover(
      h.failed,
      async (candidate) => {
        attempted.push(candidate.account);
        if (candidate.account === "first") throw new Error("unexpected failure");
        return "pong";
      },
      new AbortController().signal,
    );
    assert.deepEqual(attempted, fullPool);
    assert.equal(result.status, "ready");
    assert.equal((await h.selection.ensure()).account, "second");
  }));

for (const reason of [
  "locked",
  "credential",
  "authentication",
  "provider",
  "reply",
  "transport",
  "inference_timeout",
] as const) {
  const retryable = ["provider", "reply", "transport", "inference_timeout"].includes(reason);
  test(`a candidate's ${reason} failure does not prevent trying the remaining accounts`, async () =>
    fixture(async (h) => {
      const attempted: string[] = [];
      const signal = new AbortController().signal;
      const probe = async (candidate: OpenAIPoolCandidate) => {
        attempted.push(candidate.account);
        if (candidate.account === "first") throw new QuotaRecoveryError(reason);
        return "pong" as const;
      };
      const ready = await h.createRecovery().recover(h.failed, probe, signal);
      assert.equal(ready.status, "ready");
      assert.deepEqual(attempted, fullPool);
      assert.equal((await h.selection.ensure()).account, "second");
      if (ready.status !== "ready") return;
      const stopped = await h
        .createRecovery()
        .recover(await h.selection.ensure(), probe, signal, undefined, ready.round);
      assert.equal(stopped.status, "stopped");
      assert.deepEqual(attempted, [...fullPool, ...fullPool, ...(retryable ? ["first"] : [])]);
    }));

  test(`all candidates with ${reason} failures finish one sweep and late failures do not probe again`, async () =>
    fixture(async (h) => {
      const attempted: string[] = [];
      const signal = new AbortController().signal;
      const probe = async (candidate: OpenAIPoolCandidate) => {
        attempted.push(candidate.account);
        throw new QuotaRecoveryError(reason);
      };
      const recovery = h.createRecovery();
      const stopped = await recovery.recover(h.failed, probe, signal);
      assert.equal(stopped.status, "stopped");
      assert.equal(stopped.retry, reason === "locked" ? "locked" : "quota");
      const expected = retryable ? [...fullPool, "first", "second", "failed"] : fullPool;
      assert.deepEqual(attempted, expected);
      assert.deepEqual(await h.createRecovery().recover(h.failed, probe, signal), stopped);
      assert.deepEqual(attempted, expected);
      const token = (await recovery.requestState(h.failed, signal)).retryToken;
      assert.ok(token);
      assert.equal((await recovery.recover(h.failed, async () => "pong", signal, token)).status, "ready");
    }));

  test(`a candidate's ${reason} failure cannot swallow cancellation`, async () =>
    fixture(async (h) => {
      const attempted: string[] = [];
      const controller = new AbortController();
      const stopped = await h.createRecovery().recover(
        h.failed,
        async (candidate) => {
          attempted.push(candidate.account);
          controller.abort();
          throw new QuotaRecoveryError(reason);
        },
        controller.signal,
      );
      assert.equal(stopped.status, "stopped");
      assert.deepEqual(attempted, ["failed"]);
      assert.equal((await h.selection.ensure()).revision, h.failed.revision);
    }));
}

test("permanent probe failures are counted once and shared with late waiters", async () =>
  fixture(async (h) => {
    const attempted: string[] = [];
    const probe = async ({ account }: OpenAIPoolCandidate) => {
      attempted.push(account);
      if (account === "first") throw new QuotaRecoveryError("restricted");
      if (account === "second") throw new QuotaRecoveryError("rejected");
      throw new QuotaRecoveryError("modules");
    };
    const signal = new AbortController().signal;
    const result = await h.createRecovery().recover(h.failed, probe, signal);
    assert.equal(result.status, "stopped");
    assert.equal(result.retry, "quota");
    assert.ok(result.wait);
    assert.match(result.message, /Automatic retry scheduled - /);
    assert.match(result.message, /probe modules unavailable in Pi: 1/);
    assert.match(result.message, /plan or workspace restrictions: 1/);
    assert.match(result.message, /request rejected: 1/);
    assert.deepEqual(await h.createRecovery().recover(h.failed, probe, signal), result);
    assert.deepEqual(attempted, fullPool);
    assert.equal((await h.selection.ensure()).revision, h.failed.revision);
  }));

test("all accounts are probed while the real retry starts after the failed account", async () =>
  fixture(async (h) => {
    await h.store.write({
      version: 1,
      providers: {
        openai: {
          accounts: {
            a: credential("a"),
            b: credential("b"),
            c: credential("c"),
          },
        },
        "openai-codex": {
          accounts: {
            d: credential("d"),
          },
        },
      },
    });
    const failed = await h.selection.select({ provider: "openai", account: "b" });
    assert.ok(failed);
    const attempted: string[] = [];
    const ready = await h.createRecovery().recover(
      failed,
      async (candidate) => {
        attempted.push(`${candidate.provider}:${candidate.account}`);
        return "pong";
      },
      new AbortController().signal,
    );
    assert.equal(ready.status, "ready");
    assert.deepEqual(attempted, ["openai:a", "openai:b", "openai:c", "openai-codex:d"]);
    assert.equal((await h.selection.ensure()).account, "c");
  }));

test("unexpected probe exceptions cannot leak credentials or terminal controls into shared results", async () =>
  fixture(async (h) => {
    const result = await h.createRecovery().recover(
      h.failed,
      async () => {
        throw new Error("Bearer access-secret rt.refresh-secret \u001b[31m private-response");
      },
      new AbortController().signal,
    );
    assert.equal(result.status, "stopped");
    assert.doesNotMatch(JSON.stringify(result), /access-secret|refresh-secret|private-response|31m/);
    assert.doesNotMatch(await readFile(h.recoveryFile, "utf8"), /access-secret|refresh-secret|private-response|31m/);
  }));

test("newer manual selection wins over an in-flight successful probe", async () =>
  fixture(async (h) => {
    const started = deferred<void>();
    const release = deferred<"pong">();
    const task = h.createRecovery().recover(
      h.failed,
      async () => {
        started.resolve();
        return release.promise;
      },
      new AbortController().signal,
    );
    await started.promise;
    const manual = await h.selection.select(null);
    release.resolve("pong");
    assert.equal((await task).status, "stopped");
    assert.deepEqual(await h.selection.ensure(), manual);
  }));

test("cancellation reaches every in-flight probe and is published to waiters", async () =>
  fixture(async (h) => {
    const started = deferred<void>();
    const controller = new AbortController();
    const aborted: string[] = [];
    const task = h.createRecovery().recover(
      h.failed,
      async (candidate, _credential, signal) => {
        started.resolve();
        await new Promise<void>((_resolve, reject) => {
          signal.addEventListener(
            "abort",
            () => {
              aborted.push(candidate.account);
              reject(new Error("aborted"));
            },
            { once: true },
          );
        });
        return "pong";
      },
      controller.signal,
    );
    await started.promise;
    const waiter = h.createRecovery().recover(
      h.failed,
      async () => {
        throw new Error("must not probe");
      },
      new AbortController().signal,
    );
    controller.abort();
    assert.equal((await task).status, "stopped");
    assert.equal((await waiter).status, "stopped");
    assert.deepEqual(aborted, fullPool);
  }));

test("a rechecked alternative wins over the original login and reports only final results if it too fails", async () =>
  fixture(async (h) => {
    const attempts: string[] = [];
    const signal = new AbortController().signal;
    const result = await h.createRecovery().recover(
      h.failed,
      async ({ account }) => {
        attempts.push(account);
        if (account === "second") throw new QuotaRecoveryError("authentication");
        if (account === "first" && attempts.length <= fullPool.length) throw new QuotaRecoveryError("transport");
        return "pong";
      },
      signal,
    );
    assert.equal(result.status, "ready");
    assert.deepEqual(attempts, [...fullPool, "first", "failed"]);
    const selected = await h.selection.ensure();
    assert.equal(selected.account, "first");

    const stopped = await h.createRecovery().recover(
      selected,
      async ({ account }) => {
        attempts.push(account);
        if (account === "second") throw new QuotaRecoveryError("authentication");
        return account === "failed" ? "pong" : "quota";
      },
      signal,
      undefined,
      result.round,
    );
    assert.equal(stopped.status, "stopped");
    assert.deepEqual(attempts, [...fullPool, "first", "failed", ...fullPool]);
    assert.match(stopped.message, /usage limit: 1/);
    assert.equal(stopped.retry, "quota");
    assert.match(stopped.message, /authentication failed: 1/);
    assert.match(stopped.message, /verified but skipped: 1/);
  }));

test("a cancelled recheck never publishes a selection", async () =>
  fixture(async (h) => {
    const controller = new AbortController();
    const started = deferred<void>();
    const attempts: string[] = [];
    const task = h.createRecovery().recover(
      h.failed,
      async ({ account }, _credential, signal) => {
        attempts.push(account);
        if (account !== "failed") return "quota";
        if (attempts.length === 1) return "pong";
        started.resolve();
        await new Promise<void>((done) => signal.addEventListener("abort", () => done(), { once: true }));
        return "pong";
      },
      controller.signal,
    );
    await started.promise;
    controller.abort();
    assert.equal((await task).status, "stopped");
    assert.deepEqual(attempts, [...fullPool, "failed"]);
    assert.deepEqual(await h.selection.ensure(), h.failed);
  }));

test("a new quota result invalidates an earlier pong and each login counts only once", async () =>
  fixture(async (h) => {
    const attempted: string[] = [];
    const result = await h.createRecovery().recover(
      h.failed,
      async ({ account }) => {
        attempted.push(account);
        if (attempted.length === 1) return "pong";
        if (account === "first" && attempted.length <= fullPool.length) throw new QuotaRecoveryError("transport");
        return "quota";
      },
      new AbortController().signal,
    );
    assert.equal(result.status, "stopped");
    assert.match(result.message, /Usage limit confirmed: 3\/3/);
    assert.deepEqual(attempted, [...fullPool, "first", "failed"]);
    assert.deepEqual(await h.selection.ensure(), h.failed);
  }));

test("a verified replacement revision can initiate a later recovery round", async () =>
  fixture(async (h) => {
    let probes = 0;
    const probe = async () => {
      probes++;
      return "pong" as const;
    };
    const signal = new AbortController().signal;
    assert.equal((await h.createRecovery().recover(h.failed, probe, signal)).status, "ready");
    const replacement = await h.selection.ensure();
    assert.ok(replacement.account);
    assert.equal((await h.createRecovery().recover(replacement, probe, signal)).status, "ready");
    assert.equal(probes, 2 * fullPool.length);
  }));

test("a successful ping never reauthorizes a restricted original login", async () =>
  fixture(async (h) => {
    const result = await h
      .createRecovery()
      .recover(
        h.failed,
        async (candidate) => (candidate.account === h.failed.account ? "pong" : "quota"),
        new AbortController().signal,
        undefined,
        undefined,
        "restricted",
      );
    assert.equal(result.status, "stopped");
    assert.equal(result.retry, "quota");
    assert.equal((await h.selection.ensure()).revision, h.failed.revision);
  }));

test("concurrent continuations share a fresh full check for each real failure and never loop", async () =>
  fixture(async (h) => {
    const attempted: string[] = [];
    const signal = new AbortController().signal;
    const probe = async (candidate: OpenAIPoolCandidate) => {
      attempted.push(candidate.account);
      return "pong" as const;
    };
    const first = await h.createRecovery().recover(h.failed, probe, signal, undefined, undefined, "restricted");
    assert.equal(first.status, "ready");
    if (first.status !== "ready") return;
    assert.equal(first.round, h.failed.revision);
    const replacement = await h.selection.ensure();
    const started = deferred<void>();
    const release = deferred<"pong">();
    const nextProbe = async (candidate: OpenAIPoolCandidate) => {
      attempted.push(candidate.account);
      started.resolve();
      return release.promise;
    };
    const leader = h.createRecovery().recover(replacement, nextProbe, signal, undefined, first.round);
    await started.promise;
    const waiter = h.createRecovery().recover(replacement, nextProbe, signal, undefined, first.round);
    const fresh = h.createRecovery().recover(replacement, nextProbe, signal);
    release.resolve("pong");
    const [second, shared, joined] = await Promise.all([leader, waiter, fresh]);
    assert.equal(second.status, "ready");
    assert.deepEqual(shared, second);
    assert.deepEqual(joined, second);
    if (second.status !== "ready") return;
    assert.equal(second.round, first.round);
    const stopped = await h
      .createRecovery()
      .recover(await h.selection.ensure(), probe, signal, undefined, second.round);
    assert.equal(stopped.status, "stopped");
    // Plan restrictions still schedule a retry rather than stranding waiting sessions.
    assert.equal(stopped.retry, "quota");
    assert.deepEqual(attempted, [...fullPool, ...fullPool, ...fullPool]);
    assert.deepEqual(
      await h.createRecovery().recover(await h.selection.ensure(), probe, signal, undefined, second.round),
      stopped,
    );
    assert.deepEqual(attempted, [...fullPool, ...fullPool, ...fullPool]);
  }));

test("a delayed waiter follows the same sweep across verified replacements", async () =>
  fixture(async (h) => {
    const signal = new AbortController().signal;
    const started = deferred<void>();
    const release = deferred<"pong">();
    const attempted: string[] = [];
    const leader = h.createRecovery().recover(
      h.failed,
      async (candidate) => {
        attempted.push(candidate.account);
        started.resolve();
        return release.promise;
      },
      signal,
    );
    await started.promise;
    const waiterStarted = deferred<void>();
    const releaseWaiter = deferred<void>();
    const backend = new FileAccountStorageBackend(h.recoveryFile);
    const read = backend.readAsync.bind(backend);
    backend.readAsync = async (reader, operation) => {
      waiterStarted.resolve();
      await releaseWaiter.promise;
      return read(reader, operation);
    };
    const waiter = new QuotaRecovery(h.store, h.selection, backend).recover(
      h.failed,
      async () => {
        throw new Error("Waiters must not probe");
      },
      signal,
    );
    await waiterStarted.promise;
    release.resolve("pong");
    const first = await leader;
    assert.equal(first.status, "ready");
    if (first.status !== "ready") return;
    const second = await h.createRecovery().recover(
      await h.selection.ensure(),
      async (candidate) => {
        attempted.push(candidate.account);
        return "pong";
      },
      signal,
      undefined,
      first.round,
    );
    assert.equal(second.status, "ready");
    releaseWaiter.resolve();
    assert.deepEqual(await waiter, second);
    assert.deepEqual(attempted, [...fullPool, ...fullPool]);
  }));

test("a competing fresh sweep supersedes an older continuation without borrowing its candidates", async () =>
  fixture(async (h) => {
    const signal = new AbortController().signal;
    const ready = await h.createRecovery().recover(h.failed, async () => "pong", signal);
    assert.equal(ready.status, "ready");
    if (ready.status !== "ready") return;
    const replacement = await h.selection.ensure();
    const started = deferred<void>();
    const release = deferred<"pong">();
    const freshAttempted: string[] = [];
    const fresh = h.createRecovery().recover(
      replacement,
      async (candidate) => {
        freshAttempted.push(candidate.account);
        if (candidate.account !== "failed") return "quota";
        started.resolve();
        return release.promise;
      },
      signal,
    );
    await started.promise;
    const superseded = await h.createRecovery().recover(
      replacement,
      async () => {
        throw new Error("A competing continuation must not probe");
      },
      signal,
      undefined,
      ready.round,
    );
    assert.equal(superseded.status, "stopped");
    release.resolve("pong");
    const result = await fresh;
    assert.equal(result.status, "ready");
    assert.deepEqual(freshAttempted, fullPool);
    if (result.status === "ready") assert.equal(result.round, replacement.revision);
  }));

test("a new check sees added logins and can select a previously quota-limited probe", async () =>
  fixture(async (h) => {
    const attempted: string[] = [];
    const signal = new AbortController().signal;
    let available = "second";
    const probe = async (candidate: OpenAIPoolCandidate) => {
      attempted.push(candidate.account);
      return candidate.account === available ? ("pong" as const) : ("quota" as const);
    };
    const ready = await h.createRecovery().recover(h.failed, probe, signal);
    assert.equal(ready.status, "ready");
    if (ready.status !== "ready") return;
    await h.store.updateProvider("openai", (state) => ({
      ...state,
      accounts: { ...state.accounts, later: credential("later") },
    }));
    assert.deepEqual(attempted, fullPool);
    assert.equal((await h.selection.ensure()).account, "second");
    available = "first";
    const next = await h.createRecovery().recover(await h.selection.ensure(), probe, signal, undefined, ready.round);
    assert.equal(next.status, "ready");
    assert.deepEqual(attempted, [...fullPool, ...fullPool, "later"]);
    assert.equal((await h.selection.ensure()).account, "first");
  }));

test("a new check omits removed logins but probes earlier accounts again", async () =>
  fixture(async (h) => {
    const signal = new AbortController().signal;
    const attempted: string[] = [];
    const probe = async (candidate: OpenAIPoolCandidate) => {
      attempted.push(candidate.account);
      return "pong" as const;
    };
    const ready = await h.createRecovery().recover(h.failed, probe, signal);
    assert.equal(ready.status, "ready");
    if (ready.status !== "ready") return;
    await h.store.updateProvider("openai", (state) => {
      delete state.accounts.second;
      return state;
    });
    assert.equal(
      (await h.createRecovery().recover(await h.selection.ensure(), probe, signal, undefined, ready.round)).status,
      "stopped",
    );
    assert.deepEqual(attempted, [...fullPool, "failed", "first"]);
  }));

test("a manual selection invalidates a continuation instead of starting another sweep", async () =>
  fixture(async (h) => {
    const signal = new AbortController().signal;
    const ready = await h.createRecovery().recover(h.failed, async () => "pong", signal);
    assert.equal(ready.status, "ready");
    if (ready.status !== "ready") return;
    const manual = await h.selection.select({ provider: "openai", account: "second" });
    assert.ok(manual);
    const stopped = await h.createRecovery().recover(
      manual,
      async () => {
        throw new Error("A superseded sweep must not probe");
      },
      signal,
      undefined,
      ready.round,
    );
    assert.equal(stopped.status, "stopped");
    assert.deepEqual(await h.selection.ensure(), manual);
  }));

test("a late pong from a replaced credential cannot displace the next verified account", async () =>
  fixture(async (h) => {
    const started = deferred<OpenAIPoolCandidate>();
    const release = deferred<"pong">();
    const task = h.createRecovery().recover(
      h.failed,
      async (candidate) => {
        if (candidate.account !== "first") return "pong";
        started.resolve(candidate);
        return release.promise;
      },
      new AbortController().signal,
    );
    const candidate = await started.promise;
    await h.store.updateProvider(candidate.provider, (state) => ({
      ...state,
      accounts: { ...state.accounts, [candidate.account]: credential("replacement") },
    }));
    release.resolve("pong");
    assert.equal((await task).status, "ready");
    assert.equal((await h.selection.ensure()).account, "second");
    assert.equal(
      (await h.store.readProviderAsync(candidate.provider)).accounts[candidate.account]?.piAccountsGeneration,
      "replacement",
    );
  }));

test("a fresh native request can restart a stopped round immediately; concurrent and late failures still coalesce", async () =>
  fixture(async (h) => {
    const recovery = h.createRecovery();
    const signal = new AbortController().signal;
    assert.equal((await recovery.requestState(h.failed, signal)).retryToken, undefined);
    const attempted: string[] = [];
    const quota = async (candidate: OpenAIPoolCandidate) => {
      attempted.push(candidate.account);
      return "quota" as const;
    };
    const first = await recovery.recover(h.failed, quota, signal);
    assert.equal(first.status, "stopped");
    const token = (await recovery.requestState(h.failed, signal)).retryToken;
    assert.ok(token);
    assert.deepEqual(await recovery.recover(h.failed, quota, signal), first);
    assert.deepEqual(attempted, fullPool);

    const started = deferred<void>();
    const release = deferred<"quota">();
    const probe = async (candidate: OpenAIPoolCandidate) => {
      attempted.push(candidate.account);
      started.resolve();
      return release.promise;
    };
    const leader = recovery.recover(h.failed, probe, signal, token);
    await started.promise;
    // Capturing during an active round never authorizes restarting it afterward.
    assert.equal((await h.createRecovery().requestState(h.failed, signal)).retryToken, undefined);
    const waiter = h.createRecovery().recover(h.failed, probe, signal, token);
    release.resolve("quota");
    const results = await Promise.all([leader, waiter]);
    assert.deepEqual(results[0], results[1]);
    assert.deepEqual(attempted, [...fullPool, ...fullPool]);
    const nextToken = (await recovery.requestState(h.failed, signal)).retryToken;
    assert.ok(nextToken);
    assert.notEqual(nextToken, token);
    assert.deepEqual(await recovery.recover(h.failed, quota, signal, token), results[0]);
    assert.deepEqual(attempted, [...fullPool, ...fullPool]);

    const success = await recovery.recover(h.failed, async () => "pong", signal, nextToken);
    assert.equal(success.status, "ready");
    assert.notEqual((await h.selection.ensure()).account, "failed");
  }));

test("a delayed waiter stops safely when a fresh request has already replaced its completed round", async () =>
  fixture(async (h) => {
    const signal = new AbortController().signal;
    const probeStarted = deferred<void>();
    const releaseProbe = deferred<"quota">();
    const leader = h.createRecovery().recover(
      h.failed,
      async () => {
        probeStarted.resolve();
        return releaseProbe.promise;
      },
      signal,
    );
    await probeStarted.promise;
    const waiterStarted = deferred<void>();
    const releaseWaiter = deferred<void>();
    const backend = new FileAccountStorageBackend(h.recoveryFile);
    const read = backend.readAsync.bind(backend);
    backend.readAsync = async (reader, operation) => {
      waiterStarted.resolve();
      await releaseWaiter.promise;
      return read(reader, operation);
    };
    const waiter = new QuotaRecovery(h.store, h.selection, backend).recover(
      h.failed,
      async () => {
        throw new Error("Waiters must not probe");
      },
      signal,
    );
    await waiterStarted.promise;
    releaseProbe.resolve("quota");
    assert.equal((await leader).status, "stopped");
    const recovery = h.createRecovery();
    const token = (await recovery.requestState(h.failed, signal)).retryToken;
    const ready = await recovery.recover(h.failed, async () => "pong", signal, token);
    assert.equal(ready.status, "ready");
    releaseWaiter.resolve();
    const stale = await waiter;
    assert.equal(stale.status, "stopped");
    assert.match(stale.status === "stopped" ? stale.message : "", /superseded/);
  }));

test("old stopped records do not impose a waiting period and unknown recovery fields survive a new election", async () =>
  fixture(async (h) => {
    const signal = new AbortController().signal;
    await writeFile(
      h.recoveryFile,
      JSON.stringify({
        version: 3,
        future: { keep: true },
        rounds: {
          [h.failed.revision]: {
            owner: "old-runtime",
            revision: h.failed.revision,
            remaining: [],
            startedAt: Date.now(),
            deadline: Date.now(),
            result: { status: "stopped", message: "Old five-hour result" },
          },
        },
      }),
    );
    const recovery = h.createRecovery();
    const token = (await recovery.requestState(h.failed, signal)).retryToken;
    assert.equal(token, "old-runtime");
    const result = await recovery.recover(h.failed, async () => "pong", signal, token);
    assert.equal(result.status, "ready");
    assert.deepEqual(JSON.parse(await readFile(h.recoveryFile, "utf8")).future, { keep: true });
  }));

test.each([1, 2])(
  "obsolete version %i recovery state is discarded without inheriting an earlier sweep or cooldown",
  async (version) =>
    fixture(async (h) => {
      await writeFile(
        h.recoveryFile,
        JSON.stringify({
          version,
          rounds: { [h.failed.revision]: { result: { status: "stopped", message: "obsolete" } } },
        }),
      );
      const recovery = h.createRecovery();
      assert.equal((await recovery.requestState(h.failed)).retryToken, undefined);
      assert.equal(
        (await recovery.recover(h.failed, async () => "pong", new AbortController().signal)).status,
        "ready",
      );
      assert.equal(JSON.parse(await readFile(h.recoveryFile, "utf8")).version, 3);
    }),
);

test.each(["{", "[]", '{"version":4,"rounds":{}}', '{"version":3,"rounds":{"invalid":1}}'])(
  "invalid recovery files are not overwritten: %s",
  async (raw) =>
    fixture(async (h) => {
      await writeFile(h.recoveryFile, raw);
      const recovery = h.createRecovery();
      const signal = new AbortController().signal;
      await assert.rejects(recovery.requestState(h.failed, signal));
      await assert.rejects(recovery.recover(h.failed, async () => "pong", signal));
      assert.equal(await readFile(h.recoveryFile, "utf8"), raw);
    }),
);

test("unified sweep covers OpenAI and Codex candidates and skips unsupported models", async () =>
  fixture(async (h) => {
    await h.store.updateProvider("openai-codex", () => ({
      accounts: { codexA: credential("codexA"), codexB: credential("codexB") },
    }));
    const signal = new AbortController().signal;
    const attempted: string[] = [];
    const first = await h.createRecovery().recover(
      h.failed,
      async (candidate) => {
        attempted.push(`${candidate.provider}:${candidate.account}`);
        if (candidate.provider === "openai") return "quota";
        if (candidate.account === "codexA") return "unsupported";
        return "pong";
      },
      signal,
    );
    assert.equal(first.status, "ready");
    assert.deepEqual(attempted, [
      "openai:failed",
      "openai:first",
      "openai:second",
      "openai-codex:codexA",
      "openai-codex:codexB",
    ]);
    const current = await h.selection.ensure();
    assert.equal(current.account, "codexB");
    assert.equal(current.account !== null && current.provider, "openai-codex");
    if (first.status !== "ready") return;
    const stopped = await h
      .createRecovery()
      .recover(
        current,
        async (candidate) => (candidate.account === "codexA" ? "unsupported" : "quota"),
        signal,
        undefined,
        first.round,
      );
    assert.equal(stopped.status, "stopped");
    assert.match(stopped.message, /usage limit: 4/);
    assert.match(stopped.message, /unsupported: 1/);
  }));
