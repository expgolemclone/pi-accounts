import { randomUUID } from "node:crypto";
import {
  lstatSync,
  mkdir,
  mkdirSync,
  realpath,
  realpathSync,
  renameSync,
  rmdir,
  rmdirSync,
  rmSync,
  stat,
  statSync,
  unwatchFile,
  utimes,
  utimesSync,
  watchFile,
} from "node:fs";
import { dirname } from "node:path";
import { ensurePrivateDirectorySync, readPrivateFileSync, writePrivateFileSync } from "./private-files/index.ts";
import { runtimeRequire } from "./runtime-dependencies.ts";

const lockfile: typeof import("proper-lockfile") = runtimeRequire("proper-lockfile");

const DEFAULT_SYNC_LOCK_TIMEOUT_MS = 200;
const SYNC_LOCK_RETRY_INTERVAL_MS = 20;
const ASYNC_LOCK_RETRIES = 10;
const ASYNC_LOCK_MIN_TIMEOUT_MS = 100;
const ASYNC_LOCK_MAX_TIMEOUT_MS = 10_000;
const syncSleepState = new Int32Array(new SharedArrayBuffer(Int32Array.BYTES_PER_ELEMENT));

type LockfileFsAdapter = {
  mkdir: typeof mkdir;
  mkdirSync: typeof mkdirSync;
  realpath: typeof realpath;
  realpathSync: typeof realpathSync;
  rmdir: typeof rmdir;
  rmdirSync: typeof rmdirSync;
  stat: typeof stat;
  statSync: typeof statSync;
  utimes: typeof utimes;
  utimesSync: typeof utimesSync;
};

export function createLockfileFsAdapter(source: LockfileFsAdapter): LockfileFsAdapter {
  return {
    mkdir: source.mkdir,
    mkdirSync: source.mkdirSync,
    realpath: source.realpath,
    realpathSync: source.realpathSync,
    rmdir: source.rmdir,
    rmdirSync: source.rmdirSync,
    stat: source.stat,
    statSync: source.statSync,
    utimes: source.utimes,
    utimesSync: source.utimesSync,
  };
}

// proper-lockfile caches mtime precision as a non-configurable symbol on this object.
// Keep it plain and stable instead of exposing Bun's loader-proxied filesystem module.
const LOCKFILE_FS_ADAPTER = createLockfileFsAdapter({
  mkdir,
  mkdirSync,
  realpath,
  realpathSync,
  rmdir,
  rmdirSync,
  stat,
  statSync,
  utimes,
  utimesSync,
});

export type StorageLockResult<T> = {
  result: T;
  next?: string;
};

export type StorageLockOptions = {
  /** Once the file lock is acquired, ignore caller cancellation so rotated tokens are never discarded. */
  commitAfterLock?: boolean;
};

export interface AccountStorageBackend {
  watch?(listener: () => void): () => void;
  read<T>(reader: (current: string | undefined) => T): T;
  readSnapshot?<T>(reader: (current: string | undefined) => T): T;
  readAsync<T>(reader: (current: string | undefined) => Promise<T>, signal?: AbortSignal): Promise<T>;
  withLock<T>(mutator: (current: string | undefined) => StorageLockResult<T>): T;
  withLockAsync<T>(
    mutator: (current: string | undefined) => Promise<StorageLockResult<T>>,
    signal?: AbortSignal,
    options?: StorageLockOptions,
  ): Promise<T>;
}

export class FileAccountStorageBackend implements AccountStorageBackend {
  constructor(
    private readonly filePath: string,
    private readonly options: { syncLockTimeoutMs?: number } = {},
  ) {}

  watch(listener: () => void): () => void {
    // Writes replace the file atomically. Watch the path, not the old inode.
    watchFile(this.filePath, { interval: 1_000, persistent: false }, listener);
    return () => unwatchFile(this.filePath, listener);
  }

  read<T>(reader: (current: string | undefined) => T): T {
    if (!this.fileOrLockExistsForRead()) return reader(undefined);
    let release: (() => void) | undefined;
    try {
      release = this.acquireLockSyncWithRetry();
      return reader(readPrivateRegularFileIfExists(this.filePath));
    } finally {
      release?.();
    }
  }

  readSnapshot<T>(reader: (current: string | undefined) => T): T {
    return reader(readPrivateRegularFileSnapshotWithRetry(this.filePath));
  }

  async readAsync<T>(reader: (current: string | undefined) => Promise<T>, signal?: AbortSignal): Promise<T> {
    signal?.throwIfAborted();
    // Writers publish by atomic rename. A quota sweep can hold the lock across
    // many token refreshes, but only the first publication has no snapshot yet.
    if (!pathEntryExists(this.filePath) && pathEntryExists(`${this.filePath}.lock`)) {
      return this.withLockAsync(async (current) => ({ result: await reader(current) }), signal);
    }
    const result = await this.readSnapshot(reader);
    signal?.throwIfAborted();
    return result;
  }

  withLock<T>(mutator: (current: string | undefined) => StorageLockResult<T>): T {
    this.ensureParentDirectory();
    let release: (() => void) | undefined;
    try {
      release = this.acquireLockSyncWithRetry();
      const { result, next } = mutator(readPrivateRegularFileIfExists(this.filePath));
      if (next !== undefined) this.writePrivate(next);
      return result;
    } finally {
      release?.();
    }
  }

  async withLockAsync<T>(
    mutator: (current: string | undefined) => Promise<StorageLockResult<T>>,
    signal?: AbortSignal,
    options?: StorageLockOptions,
  ): Promise<T> {
    signal?.throwIfAborted();
    this.ensureParentDirectory();
    let release: (() => Promise<void>) | undefined;
    let compromisedError: Error | undefined;
    const commitAfterLock = options?.commitAfterLock === true;
    const throwIfCompromised = () => {
      if (compromisedError) throw compromisedError;
    };

    try {
      release = await this.acquireLockAsync((error) => {
        compromisedError = error;
      }, signal);
      throwIfCompromised();
      if (!commitAfterLock) signal?.throwIfAborted();
      const { result, next } = await mutator(readPrivateRegularFileIfExists(this.filePath));
      throwIfCompromised();
      if (!commitAfterLock) signal?.throwIfAborted();
      if (next !== undefined) this.writePrivate(next);
      throwIfCompromised();
      if (!commitAfterLock) signal?.throwIfAborted();
      return result;
    } finally {
      if (release) {
        try {
          await release();
        } catch {
          // A compromised lock may already have been removed by another process.
        }
      }
    }
  }

  private fileOrLockExistsForRead(): boolean {
    if (pathEntryExists(this.filePath)) return true;
    if (pathEntryExists(`${this.filePath}.lock`)) return true;
    // Close the publication race between checking the file and its lock.
    return pathEntryExists(this.filePath);
  }

  private ensureParentDirectory(): void {
    const parent = dirname(this.filePath);
    ensurePrivateDirectorySync(parent);
  }

  private async acquireLockAsync(onCompromised: (error: Error) => void, signal?: AbortSignal) {
    let delayMs = ASYNC_LOCK_MIN_TIMEOUT_MS;
    for (let attempt = 0; ; attempt += 1) {
      signal?.throwIfAborted();
      try {
        const release = await lockfile.lock(this.filePath, {
          fs: LOCKFILE_FS_ADAPTER,
          realpath: false,
          stale: 30_000,
          onCompromised,
        });
        if (!signal?.aborted) return release;
        await release().catch(() => undefined);
        signal.throwIfAborted();
      } catch (error) {
        if (!isLockHeldError(error) || attempt >= ASYNC_LOCK_RETRIES) throw error;
        const randomizedDelay = delayMs * (1 + Math.random());
        await abortableDelay(Math.min(randomizedDelay, ASYNC_LOCK_MAX_TIMEOUT_MS), signal);
        delayMs = Math.min(delayMs * 2, ASYNC_LOCK_MAX_TIMEOUT_MS);
      }
    }
  }

  private acquireLockSyncWithRetry(): () => void {
    const timeoutMs = this.options.syncLockTimeoutMs ?? DEFAULT_SYNC_LOCK_TIMEOUT_MS;
    const deadline = Date.now() + timeoutMs;
    while (true) {
      try {
        return lockfile.lockSync(this.filePath, {
          fs: LOCKFILE_FS_ADAPTER,
          realpath: false,
        });
      } catch (error) {
        if (!isLockHeldError(error)) throw error;
        const remainingMs = deadline - Date.now();
        if (remainingMs <= 0) throw error;
        Atomics.wait(syncSleepState, 0, 0, Math.min(SYNC_LOCK_RETRY_INTERVAL_MS, remainingMs));
      }
    }
  }

  private writePrivate(contents: string): void {
    const tempPath = `${this.filePath}.${randomUUID()}.tmp`;
    writePrivateFileSync(tempPath, contents);
    try {
      const deadline = Date.now() + DEFAULT_SYNC_LOCK_TIMEOUT_MS;
      while (true) {
        try {
          renameSync(tempPath, this.filePath);
          return;
        } catch (error) {
          if (!isTransientWindowsAccessError(error)) throw error;
          const remainingMs = deadline - Date.now();
          if (remainingMs <= 0) throw error;
          Atomics.wait(syncSleepState, 0, 0, Math.min(SYNC_LOCK_RETRY_INTERVAL_MS, remainingMs));
        }
      }
    } finally {
      rmSync(tempPath, { force: true });
    }
  }
}

function readPrivateRegularFileIfExists(filePath: string): string | undefined {
  return pathEntryExists(filePath) ? readPrivateRegularFile(filePath) : undefined;
}

function readPrivateRegularFileSnapshotWithRetry(filePath: string): string | undefined {
  const deadline = Date.now() + DEFAULT_SYNC_LOCK_TIMEOUT_MS;
  while (true) {
    try {
      return readPrivateRegularFileIfExists(filePath);
    } catch (error) {
      if (!(isNodeError(error) && error.code === "ESTALE") && !isTransientWindowsAccessError(error)) throw error;
      const remainingMs = deadline - Date.now();
      if (remainingMs <= 0) throw error;
      Atomics.wait(syncSleepState, 0, 0, Math.min(SYNC_LOCK_RETRY_INTERVAL_MS, remainingMs));
    }
  }
}

function isTransientWindowsAccessError(error: unknown): boolean {
  return (
    process.platform === "win32" &&
    isNodeError(error) &&
    (error.code === "EBUSY" || error.code === "EPERM" || error.code === "EACCES")
  );
}

function pathEntryExists(filePath: string): boolean {
  try {
    lstatSync(filePath);
    return true;
  } catch (error) {
    if (isNodeError(error) && error.code === "ENOENT") return false;
    throw error;
  }
}

function readPrivateRegularFile(filePath: string): string {
  const info = lstatSync(filePath);
  if (!info.isFile() || info.isSymbolicLink()) {
    throw new Error(`Accounts path must be a regular file: ${filePath}`);
  }
  return readPrivateFileSync(filePath);
}

export class InMemoryAccountStorageBackend implements AccountStorageBackend {
  private value: string | undefined;
  private locked = false;
  private readonly waiters: Array<() => void> = [];

  read<T>(reader: (current: string | undefined) => T): T {
    return reader(this.value);
  }

  readSnapshot<T>(reader: (current: string | undefined) => T): T {
    return reader(this.value);
  }

  async readAsync<T>(reader: (current: string | undefined) => Promise<T>, signal?: AbortSignal): Promise<T> {
    signal?.throwIfAborted();
    const result = await reader(this.value);
    signal?.throwIfAborted();
    return result;
  }

  withLock<T>(mutator: (current: string | undefined) => StorageLockResult<T>): T {
    const { result, next } = mutator(this.value);
    if (next !== undefined) this.value = next;
    return result;
  }

  async withLockAsync<T>(
    mutator: (current: string | undefined) => Promise<StorageLockResult<T>>,
    signal?: AbortSignal,
    options?: StorageLockOptions,
  ): Promise<T> {
    await this.acquireLock(signal);
    const commitAfterLock = options?.commitAfterLock === true;
    try {
      const { result, next } = await mutator(this.value);
      if (!commitAfterLock) signal?.throwIfAborted();
      if (next !== undefined) this.value = next;
      return result;
    } finally {
      this.releaseLock();
    }
  }

  private acquireLock(signal?: AbortSignal): Promise<void> {
    signal?.throwIfAborted();
    if (!this.locked) {
      this.locked = true;
      return Promise.resolve();
    }
    return new Promise<void>((resolve, reject) => {
      const grant = () => {
        signal?.removeEventListener("abort", onAbort);
        resolve();
      };
      const onAbort = () => {
        const index = this.waiters.indexOf(grant);
        if (index >= 0) this.waiters.splice(index, 1);
        reject(
          signal?.reason instanceof Error ? signal.reason : new DOMException("The operation was aborted", "AbortError"),
        );
      };
      signal?.addEventListener("abort", onAbort, { once: true });
      this.waiters.push(grant);
    });
  }

  private releaseLock(): void {
    const next = this.waiters.shift();
    if (next) {
      next();
    } else {
      this.locked = false;
    }
  }
}

function abortableDelay(delayMs: number, signal?: AbortSignal): Promise<void> {
  if (!signal) return new Promise((resolve) => setTimeout(resolve, delayMs));
  signal.throwIfAborted();
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      signal.removeEventListener("abort", abort);
      resolve();
    }, delayMs);
    const abort = () => {
      clearTimeout(timer);
      reject(
        signal.reason instanceof Error ? signal.reason : new DOMException("The operation was aborted", "AbortError"),
      );
    };
    signal.addEventListener("abort", abort, { once: true });
  });
}

export const LOCK_HELD_MESSAGE = "Lock file is already being held";

// Pi's assistant error events retain the message but not the filesystem error code.
export function isAccountLockError(error: unknown): boolean {
  if (isLockHeldError(error) || (isNodeError(error) && error.code === "ECOMPROMISED")) return true;
  const message = error instanceof Error ? error.message : error;
  if (typeof message !== "string") return false;
  const text = message.replace(/^Error: /, "");
  return text === LOCK_HELD_MESSAGE || text === "Unable to update lock within the stale threshold";
}

function isLockHeldError(error: unknown): error is NodeJS.ErrnoException {
  return isNodeError(error) && error.code === "ELOCKED";
}

function isNodeError(error: unknown): error is NodeJS.ErrnoException {
  return error instanceof Error;
}
