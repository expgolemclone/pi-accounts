import { execFile } from "node:child_process";
import { setTimeout as delay } from "node:timers/promises";
import { promisify } from "node:util";
import { parseAccountName } from "../account-store.js";
import { isOpenAIPoolProvider, type OpenAIPoolProviderId } from "../shared-selection.js";

const execute = promisify(execFile);
const API_BASE = "https://api.github.com";
export const DEFAULT_REPO_NAME = "pi-accounts-sync";
const REQUEST_TIMEOUT_MS = 15_000;
const MAX_BRANCH_CONFLICT_RETRIES = 3;
const BRANCH_RETRY_BASE_MS = 100;

const OWNER_RE = /^[A-Za-z0-9](?:[A-Za-z0-9-]{0,38})$/;
const REPO_NAME_RE = /^[A-Za-z0-9._-]{1,100}$/;
const LOGIN_PATH_RE = /^accounts\/(openai|openai-codex)\/([A-Za-z0-9._-]{1,64})\.json$/;

export type GitHubSession = {
  repo: string;
  token: string;
};

export type RemoteLoginEntry = {
  path: string;
  sha: string;
  provider: OpenAIPoolProviderId;
  account: string;
};

export type RemoteFile = {
  path: string;
  sha: string;
  content: string;
};

export class GitHubError extends Error {
  constructor(
    message: string,
    readonly reason?: "notFound" | "conflict" | "alreadyExists",
  ) {
    super(message);
  }
}

export function parseRepo(value: unknown): string {
  if (typeof value !== "string") throw new GitHubError("Invalid GitHub repository reference.");
  const slash = value.indexOf("/");
  if (slash <= 0 || value.indexOf("/", slash + 1) !== -1) {
    throw new GitHubError("Invalid GitHub repository reference.");
  }
  const owner = value.slice(0, slash);
  const name = value.slice(slash + 1);
  if (!OWNER_RE.test(owner) || !REPO_NAME_RE.test(name) || name === "." || name === "..") {
    throw new GitHubError("Invalid GitHub repository reference.");
  }
  return `${owner}/${name}`;
}

export function loginPath(provider: OpenAIPoolProviderId, account: string): string {
  const parsed = parseAccountName(account);
  if (!isOpenAIPoolProvider(provider) || !parsed.ok || parsed.name !== account || /^(--)?default$/i.test(account)) {
    throw new GitHubError("Invalid GitHub login path.");
  }
  return `accounts/${provider}/${account}.json`;
}

export function parseLoginPath(path: string): { provider: OpenAIPoolProviderId; account: string } | undefined {
  const match = LOGIN_PATH_RE.exec(path);
  if (!match) return undefined;
  const provider = match[1];
  const account = match[2];
  if (!provider || !account || !isOpenAIPoolProvider(provider)) return undefined;
  const parsed = parseAccountName(account);
  if (!parsed.ok || parsed.name !== account || /^(--)?default$/i.test(account)) return undefined;
  return { provider, account };
}

function encodeRepoPath(path: string): string {
  return path.split("/").map(encodeURIComponent).join("/");
}

function decodeBase64(content: unknown, encoding: unknown): string {
  if (encoding !== "base64" || typeof content !== "string") {
    throw new GitHubError("Invalid GitHub file content.");
  }
  return Buffer.from(content.replace(/\s+/g, ""), "base64").toString("utf8");
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === "object" && !Array.isArray(value);
}

async function apiRequest(
  token: string,
  method: "GET" | "POST" | "PUT" | "DELETE",
  endpoint: string,
  body?: Record<string, unknown>,
  signal?: AbortSignal,
): Promise<{ status: number; data: unknown; headers: Headers }> {
  signal?.throwIfAborted();
  const requestSignal = signal
    ? AbortSignal.any([signal, AbortSignal.timeout(REQUEST_TIMEOUT_MS)])
    : AbortSignal.timeout(REQUEST_TIMEOUT_MS);
  let response: Response;
  try {
    response = await fetch(`${API_BASE}${endpoint}`, {
      method,
      cache: "no-store",
      signal: requestSignal,
      headers: {
        Authorization: `Bearer ${token}`,
        Accept: "application/vnd.github+json",
        "X-GitHub-Api-Version": "2022-11-28",
        "User-Agent": "pi-accounts",
        ...(body !== undefined ? { "Content-Type": "application/json" } : {}),
      },
      ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
    });
  } catch (error) {
    if (signal?.aborted) throw error;
    throw new GitHubError(`GitHub ${method} failed. Check gh and the connection.`);
  }
  const text = await response.text().catch(() => "");
  let data: unknown = {};
  if (text.trim()) {
    try {
      data = JSON.parse(text);
    } catch {
      data = {};
    }
  }
  if (response.ok) return { status: response.status, data, headers: response.headers };
  if (response.status === 401) {
    throw new GitHubError("Authenticate gh on this PC (gh auth login).");
  }
  if (response.status === 403) {
    if (response.headers.get("x-ratelimit-remaining") === "0") {
      throw new GitHubError("GitHub API rate limit exceeded. Retry later.");
    }
    throw new GitHubError("Authorize gh with repo scope on this PC (gh auth refresh -s repo).");
  }
  if (response.status === 404) {
    throw new GitHubError("GitHub file or repository not found.", "notFound");
  }
  if (response.status === 409) {
    throw new GitHubError("GitHub write conflict.", "conflict");
  }
  if (response.status === 422) {
    throw new GitHubError("GitHub write rejected.", "alreadyExists");
  }
  throw new GitHubError(`GitHub ${method} failed: HTTP ${response.status}.`);
}

function assertPrivateRepo(data: unknown, repo: string): void {
  if (!isRecord(data) || data.private !== true) {
    throw new GitHubError(`Refusing to use non-private GitHub repository "${repo}".`);
  }
}

async function readIfPresent(
  session: GitHubSession,
  path: string,
  signal?: AbortSignal,
): Promise<RemoteFile | undefined> {
  try {
    return await githubFiles.read(session, path, signal);
  } catch (error) {
    if (error instanceof GitHubError && error.reason === "notFound") return undefined;
    throw error;
  }
}

async function branchRetryDelay(attempt: number, signal?: AbortSignal): Promise<void> {
  const wait = BRANCH_RETRY_BASE_MS * (attempt + 1) + Math.floor(Math.random() * 50);
  await delay(wait, undefined, { signal });
}

export const githubFiles = {
  async getToken(signal?: AbortSignal): Promise<string> {
    signal?.throwIfAborted();
    try {
      const { stdout } = await execute("gh", ["auth", "token"], {
        windowsHide: true,
        timeout: REQUEST_TIMEOUT_MS,
        signal,
      });
      const token = stdout.trim();
      if (!token) throw new GitHubError("Authenticate gh on this PC (gh auth login).");
      return token;
    } catch (error) {
      if (signal?.aborted) throw error;
      if (error instanceof GitHubError) throw error;
      if (error instanceof Error && "code" in error && error.code === "ENOENT") {
        throw new GitHubError("GitHub CLI (gh) is required on this PC.");
      }
      throw new GitHubError("Authenticate gh on this PC (gh auth login).");
    }
  },

  async verifyPrivateRepo(repoInput: string, signal?: AbortSignal): Promise<GitHubSession> {
    const repo = parseRepo(repoInput);
    const token = await githubFiles.getToken(signal);
    const { data } = await apiRequest(token, "GET", `/repos/${repo}`, undefined, signal);
    assertPrivateRepo(data, repo);
    return { repo, token };
  },

  async resolveRepo(options: { createIfMissing: boolean }, signal?: AbortSignal): Promise<GitHubSession | undefined> {
    const token = await githubFiles.getToken(signal);
    const { data: user } = await apiRequest(token, "GET", "/user", undefined, signal);
    const login = isRecord(user) && typeof user.login === "string" ? user.login : "";
    if (!OWNER_RE.test(login)) throw new GitHubError("Could not identify the authenticated GitHub user.");
    const repo = `${login}/${DEFAULT_REPO_NAME}`;
    try {
      const { data } = await apiRequest(token, "GET", `/repos/${repo}`, undefined, signal);
      assertPrivateRepo(data, repo);
      return { repo, token };
    } catch (error) {
      if (!(error instanceof GitHubError) || error.reason !== "notFound") throw error;
      if (!options.createIfMissing) return undefined;
    }
    try {
      const { data } = await apiRequest(
        token,
        "POST",
        "/user/repos",
        {
          name: DEFAULT_REPO_NAME,
          private: true,
          auto_init: true,
          description: "Private shared OAuth logins for pi-accounts",
        },
        signal,
      );
      assertPrivateRepo(data, repo);
      return { repo, token };
    } catch (error) {
      if (!(error instanceof GitHubError) || error.reason !== "alreadyExists") throw error;
      const { data } = await apiRequest(token, "GET", `/repos/${repo}`, undefined, signal);
      assertPrivateRepo(data, repo);
      return { repo, token };
    }
  },

  async list(session: GitHubSession, signal?: AbortSignal): Promise<RemoteLoginEntry[]> {
    let data: unknown;
    try {
      ({ data } = await apiRequest(
        session.token,
        "GET",
        `/repos/${session.repo}/git/trees/HEAD?recursive=1`,
        undefined,
        signal,
      ));
    } catch (error) {
      // GitHub returns 404 or 409 ("Git Repository is empty.") when no commits exist yet.
      if (error instanceof GitHubError && (error.reason === "notFound" || error.reason === "conflict")) return [];
      throw error;
    }
    if (!isRecord(data) || !Array.isArray(data.tree)) {
      throw new GitHubError("Invalid GitHub repository listing.");
    }
    if (data.truncated === true) {
      throw new GitHubError("GitHub sync repository tree is too large.");
    }
    const entries: RemoteLoginEntry[] = [];
    for (const item of data.tree) {
      if (!isRecord(item) || item.type !== "blob" || typeof item.path !== "string" || typeof item.sha !== "string") {
        continue;
      }
      const parsed = parseLoginPath(item.path);
      if (!parsed) continue;
      entries.push({ path: item.path, sha: item.sha, provider: parsed.provider, account: parsed.account });
    }
    return entries;
  },

  async readBlob(session: GitHubSession, sha: string, signal?: AbortSignal): Promise<string> {
    const { data } = await apiRequest(
      session.token,
      "GET",
      `/repos/${session.repo}/git/blobs/${encodeURIComponent(sha)}`,
      undefined,
      signal,
    );
    if (!isRecord(data) || data.sha !== sha) throw new GitHubError("GitHub blob verification failed.");
    return decodeBase64(data.content, data.encoding);
  },

  async read(session: GitHubSession, path: string, signal?: AbortSignal): Promise<RemoteFile> {
    const { data } = await apiRequest(
      session.token,
      "GET",
      `/repos/${session.repo}/contents/${encodeRepoPath(path)}`,
      undefined,
      signal,
    );
    if (!isRecord(data) || data.type !== "file" || typeof data.sha !== "string") {
      throw new GitHubError("Invalid GitHub file response.");
    }
    return { path, sha: data.sha, content: decodeBase64(data.content, data.encoding) };
  },

  async create(
    session: GitHubSession,
    path: string,
    content: string,
    message: string,
    signal?: AbortSignal,
  ): Promise<{ sha: string }> {
    const encoded = Buffer.from(content, "utf8").toString("base64");
    for (let attempt = 0; ; attempt++) {
      try {
        const { data } = await apiRequest(
          session.token,
          "PUT",
          `/repos/${session.repo}/contents/${encodeRepoPath(path)}`,
          { message, content: encoded },
          signal,
        );
        const sha =
          isRecord(data) && isRecord(data.content) && typeof data.content.sha === "string" ? data.content.sha : "";
        if (!sha) throw new GitHubError("Unconfirmed GitHub write.");
        return { sha };
      } catch (error) {
        if (error instanceof GitHubError && error.reason === "alreadyExists") {
          const existing = await readIfPresent(session, path, signal);
          if (existing) throw new GitHubError("GitHub login already exists.", "alreadyExists");
          throw new GitHubError("GitHub create failed: HTTP 422.");
        }
        if (error instanceof GitHubError && error.reason === "conflict") {
          const existing = await readIfPresent(session, path, signal);
          if (existing) throw new GitHubError("GitHub login already exists.", "alreadyExists");
          if (attempt < MAX_BRANCH_CONFLICT_RETRIES) {
            await branchRetryDelay(attempt, signal);
            continue;
          }
        }
        throw error;
      }
    }
  },

  async update(
    session: GitHubSession,
    path: string,
    sha: string,
    content: string,
    message: string,
    signal?: AbortSignal,
  ): Promise<{ sha: string }> {
    const encoded = Buffer.from(content, "utf8").toString("base64");
    for (let attempt = 0; ; attempt++) {
      try {
        const { data } = await apiRequest(
          session.token,
          "PUT",
          `/repos/${session.repo}/contents/${encodeRepoPath(path)}`,
          { message, content: encoded, sha },
          signal,
        );
        const nextSha =
          isRecord(data) && isRecord(data.content) && typeof data.content.sha === "string" ? data.content.sha : "";
        if (!nextSha) throw new GitHubError("Unconfirmed GitHub write.");
        return { sha: nextSha };
      } catch (error) {
        if (error instanceof GitHubError && error.reason === "conflict") {
          const existing = await readIfPresent(session, path, signal);
          if (existing?.sha === sha && attempt < MAX_BRANCH_CONFLICT_RETRIES) {
            await branchRetryDelay(attempt, signal);
            continue;
          }
          if (!existing) throw new GitHubError("GitHub file or repository not found.", "notFound");
        }
        throw error;
      }
    }
  },

  async remove(
    session: GitHubSession,
    path: string,
    sha: string,
    message: string,
    signal?: AbortSignal,
  ): Promise<void> {
    for (let attempt = 0; ; attempt++) {
      try {
        await apiRequest(
          session.token,
          "DELETE",
          `/repos/${session.repo}/contents/${encodeRepoPath(path)}`,
          { message, sha },
          signal,
        );
        return;
      } catch (error) {
        if (error instanceof GitHubError && error.reason === "conflict") {
          const existing = await readIfPresent(session, path, signal);
          if (existing?.sha === sha && attempt < MAX_BRANCH_CONFLICT_RETRIES) {
            await branchRetryDelay(attempt, signal);
            continue;
          }
          if (!existing) throw new GitHubError("GitHub file or repository not found.", "notFound");
        }
        throw error;
      }
    }
  },
};
