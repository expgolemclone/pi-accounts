import { execFile } from "node:child_process";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import { protectPrivatePathSync, writePrivateFileSync } from "@expgolemclone/pi-private-files";

const execute = promisify(execFile);
const SPACE = "appDataFolder";
const ACCOUNT_FILE = "pi-accounts.json";
const STAGED_FILE = "pi-accounts-staging.json";
const MIME = "application/json";

export class DriveError extends Error {}

export interface DriveFiles {
  list(staged?: boolean): Promise<string[]>;
  allocate(count: number): Promise<string[]>;
  read(id: string): Promise<string>;
  stage(id: string, json: string): Promise<void>;
  publish(id: string): Promise<void>;
  claim(id: string): Promise<boolean>;
  replace(id: string, json: string): Promise<void>;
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

async function request(
  method: string,
  params: Record<string, unknown>,
  options: { metadata?: Record<string, unknown>; upload?: string; download?: boolean; claim?: boolean } = {},
): Promise<{ ids?: string[]; files?: { id: string }[]; nextPageToken?: string; media?: string; conflict?: boolean }> {
  const directory = await mkdtemp(join(tmpdir(), "pi-accounts-gws-"));
  try {
    protectPrivatePathSync(directory, { directory: true });
    const args = ["drive", "files", method, "--params", JSON.stringify(params)];
    if (options.metadata) args.push("--json", JSON.stringify(options.metadata));
    if (options.upload) {
      // gws requires a media file. Never put tokens in process arguments.
      writePrivateFileSync(join(directory, ACCOUNT_FILE), options.upload);
      args.push("--upload", ACCOUNT_FILE, "--upload-content-type", MIME);
    }
    const { stdout } = await execute("gws", args, { cwd: directory, windowsHide: true, timeout: 15_000 });
    if (options.download) return { media: stdout };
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
  async stage(id, json) {
    await request(
      "create",
      { fields: "id" },
      {
        metadata: {
          id: fileId(id),
          name: STAGED_FILE,
          parents: [SPACE],
          mimeType: MIME,
        },
        upload: json,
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
  async replace(id, json) {
    await request("update", { fileId: fileId(id), fields: "id" }, { metadata: {}, upload: json });
  },
  async remove(id) {
    await request("delete", { fileId: fileId(id) });
  },
};
