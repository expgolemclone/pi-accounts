import { execFile } from "node:child_process";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";

const execute = promisify(execFile);
const SPACE = "appDataFolder";
const ACCOUNT_FILE = "pi-accounts-v1.bin";
const STAGED_FILE = "pi-accounts-staging";

export class DriveError extends Error {}

export interface DriveFiles {
  list(staged?: boolean): Promise<string[]>;
  allocate(count: number): Promise<string[]>;
  read(id: string): Promise<Buffer>;
  stage(id: string, sealed: Buffer): Promise<void>;
  publish(id: string): Promise<void>;
  claim(id: string): Promise<boolean>;
  replace(id: string, sealed: Buffer): Promise<void>;
  remove(id: string): Promise<void>;
}

export function fileId(value: unknown): string {
  if (typeof value !== "string" || !/^[A-Za-z0-9_-]{1,200}$/.test(value)) {
    throw new DriveError("Invalid Google Drive file ID.");
  }
  return value;
}

function driveFailure(error: unknown): { code?: number; reason?: string } | undefined {
  if (!error || typeof error !== "object" || !("stdout" in error)) return;
  try {
    return JSON.parse(String(error.stdout)).error;
  } catch {
    return;
  }
}

// gws accepts media only as files. This private working directory never contains a key or plaintext.
async function request(
  method: string,
  params: Record<string, unknown>,
  options: { metadata?: Record<string, unknown>; upload?: Buffer; download?: boolean; claim?: boolean } = {},
): Promise<{ ids?: string[]; files?: { id: string }[]; nextPageToken?: string; media?: Buffer; conflict?: boolean }> {
  const directory = await mkdtemp(join(tmpdir(), "pi-accounts-gws-"));
  const media = join(directory, "sealed.bin");
  try {
    const args = ["drive", "files", method, "--params", JSON.stringify(params)];
    if (options.metadata) args.push("--json", JSON.stringify(options.metadata));
    if (options.upload) {
      await writeFile(media, options.upload, { flag: "wx", mode: 0o600 });
      args.push("--upload", "sealed.bin", "--upload-content-type", "application/octet-stream");
    }
    if (options.download) args.push("--output", "sealed.bin");
    const { stdout } = await execute("gws", args, { cwd: directory, windowsHide: true, timeout: 15_000 });
    if (options.download) return { media: await readFile(media) };
    const result = stdout.trim() ? JSON.parse(stdout) : {};
    if (options.metadata && result?.id !== (options.metadata.id ?? params.fileId)) {
      throw new Error("Unconfirmed Google Drive write.");
    }
    return result;
  } catch (error) {
    const { code, reason } = driveFailure(error) ?? {};
    if (code === 409 && options.claim) return { conflict: true };
    if (reason === "accessNotConfigured" || reason === "SERVICE_DISABLED") {
      throw new DriveError("Enable the Google Drive API for the Google Cloud project used by gws.");
    }
    if (code === 401 || reason === "insufficientPermissions" || reason === "ACCESS_TOKEN_SCOPE_INSUFFICIENT") {
      throw new DriveError("Authorize gws for Google Drive app data (drive.appdata) on this PC.");
    }
    if (code === 404) throw new DriveError("Google Drive file not found. Check the Google account and OAuth app.");
    if (
      error instanceof Error &&
      "code" in error &&
      error.code === "ENOENT" &&
      "path" in error &&
      error.path === "gws"
    ) {
      throw new DriveError("Google Workspace CLI (gws) is required on this PC.");
    }
    // Do not propagate process arguments, diagnostics, or an unexpected response body into Pi.
    throw new DriveError(`Google Drive ${method} failed. Check gws and the connection.`);
  } finally {
    await rm(directory, { force: true, recursive: true });
  }
}

export const driveFiles: DriveFiles = {
  async list(staged = false) {
    const ids: string[] = [];
    let pageToken: string | undefined;
    do {
      const page = await request("list", {
        spaces: SPACE,
        q: `name = '${staged ? STAGED_FILE : ACCOUNT_FILE}' and trashed = false`,
        fields: "nextPageToken,files(id)",
        pageSize: 1000,
        pageToken,
      });
      if (!Array.isArray(page.files)) throw new DriveError("Invalid Google Drive file listing.");
      for (const file of page.files) ids.push(fileId(file.id));
      pageToken = page.nextPageToken;
    } while (pageToken);
    return ids;
  },
  async allocate(count) {
    const { ids } = await request("generateIds", { count, space: SPACE });
    if (ids?.length !== count || new Set(ids).size !== count) throw new DriveError("Cannot allocate Google Drive IDs.");
    return ids.map(fileId);
  },
  async read(id) {
    const { media } = await request("get", { fileId: fileId(id), alt: "media" }, { download: true });
    if (!media) throw new DriveError("Missing Google Drive data.");
    return media;
  },
  async stage(id, sealed) {
    await request(
      "create",
      { fields: "id" },
      {
        metadata: {
          id: fileId(id),
          name: STAGED_FILE,
          parents: [SPACE],
          mimeType: "application/octet-stream",
        },
        upload: sealed,
      },
    );
  },
  async publish(id) {
    await request("update", { fileId: fileId(id), fields: "id" }, { metadata: { name: ACCOUNT_FILE } });
  },
  async claim(id) {
    const result = await request(
      "create",
      { fields: "id" },
      {
        metadata: { id: fileId(id), name: "pi-accounts-refresh", parents: [SPACE] },
        claim: true,
      },
    );
    return !result.conflict;
  },
  async replace(id, sealed) {
    await request("update", { fileId: fileId(id), fields: "id" }, { metadata: {}, upload: sealed });
  },
  async remove(id) {
    await request("delete", { fileId: fileId(id) });
  },
};
