import assert from "node:assert/strict";
import { createServer, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import type { Model } from "@earendil-works/pi-ai";
import { afterEach, beforeEach, describe, test } from "vitest";
import { OPENAI_QUOTA_MESSAGE } from "../src/quota-errors.ts";
import { QuotaRecoveryError } from "../src/quota-failure.ts";
import { runProbeProcess } from "../src/quota-probe.ts";

const model: Model<"openai-responses"> = {
  id: "offline-fixture",
  headers: { Authorization: "Bearer another-login" },
  name: "Offline fixture",
  provider: "openai",
  api: "openai-responses",
  baseUrl: "",
  reasoning: false,
  input: ["text"],
  cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
  contextWindow: 8192,
  maxTokens: 64,
};

function pong(response: ServerResponse, text = "pong") {
  const item = {
    id: "msg-offline",
    type: "message",
    role: "assistant",
    status: "completed",
    content: [{ type: "output_text", text, annotations: [] }],
  };
  const events = [
    { type: "response.created", response: { id: "response-offline" } },
    { type: "response.output_item.done", output_index: 0, item },
    { type: "response.completed", response: { id: "response-offline", status: "completed", output: [item] } },
  ];
  response.writeHead(200, { "content-type": "text/event-stream" });
  response.end(events.map((event) => `event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`).join(""));
}

test.each(["pong", "quota", "restricted"] as const)("Codex probe classifies %s without retrying", async (outcome) => {
  const token = `header.${Buffer.from(JSON.stringify({ "https://api.openai.com/auth": { chatgpt_account_id: "fixture-id" } })).toString("base64url")}.signature`;
  let requests = 0;
  let authorization: string | undefined;
  let accountId: string | undefined;
  const server = createServer((request, response) => {
    requests++;
    authorization = request.headers.authorization;
    accountId = request.headers["chatgpt-account-id"] as string | undefined;
    request.resume();
    request.on("end", () => {
      if (outcome === "pong") pong(response);
      else if (outcome === "restricted") {
        response.writeHead(402, { "content-type": "application/json" });
        response.end(JSON.stringify({ detail: { code: "deactivated_workspace" } }));
      } else {
        response.writeHead(429, { "content-type": "application/json" });
        response.end(
          JSON.stringify({ error: { type: "usage_limit_reached", message: "The usage limit has been reached" } }),
        );
      }
    });
  });
  await new Promise<void>((done) => server.listen(0, "127.0.0.1", done));
  try {
    const baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}/backend-api`;
    const codexModel: Model<"openai-codex-responses"> = {
      ...model,
      provider: "openai-codex",
      api: "openai-codex-responses",
      baseUrl,
    };
    const operation = runProbeProcess(codexModel, { apiKey: token }, AbortSignal.timeout(30_000));
    if (outcome === "restricted") await assert.rejects(operation, { reason: "restricted" });
    else assert.equal(await operation, outcome);
    assert.equal(requests, 1);
    assert.equal(authorization, `Bearer ${token}`);
    assert.equal(accountId, "fixture-id");
  } finally {
    server.closeAllConnections();
    await new Promise<void>((done) => server.close(() => done()));
  }
});

describe("OpenAI probe", () => {
  let server: ReturnType<typeof createServer>;
  let response: ServerResponse;
  let controller: AbortController;
  let operation: Promise<"pong" | "quota">;
  let body: Record<string, unknown>;
  let authorization: string | undefined;
  let requests: number;

  beforeEach(async () => {
    requests = 0;
    controller = new AbortController();
    let received!: () => void;
    const requestReceived = new Promise<void>((done) => {
      received = done;
    });
    server = createServer((request, outgoing) => {
      requests++;
      if (requests > 1) {
        outgoing.writeHead(500).end();
        return;
      }
      authorization = request.headers.authorization;
      let text = "";
      request.setEncoding("utf8");
      request.on("data", (chunk: string) => {
        text += chunk;
      });
      request.on("end", () => {
        body = JSON.parse(text);
        response = outgoing;
        received();
      });
    });
    await new Promise<void>((done) => server.listen(0, "127.0.0.1", done));
    const baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}/v1`;
    operation = runProbeProcess({ ...model, baseUrl }, { apiKey: "offline-synthetic-access" }, controller.signal);
    // Startup belongs to the fixture; each test controls the actual provider response.
    await Promise.race([
      requestReceived,
      operation.then(() => {
        throw new Error("Probe completed without making a request.");
      }),
    ]);
  });
  afterEach(async () => {
    controller?.abort();
    await operation?.catch(() => undefined);
    server?.closeAllConnections();
    if (server?.listening) await new Promise<void>((done) => server.close(() => done()));
  });

  test("fresh headless Pi probe sends only ping, no tools/history, and verifies terminal pong", async () => {
    pong(response);
    assert.equal(await operation, "pong");
    assert.equal(requests, 1);
    assert.equal(authorization, "Bearer offline-synthetic-access");
    assert.equal(body.model, model.id);
    assert.equal(body.tools, undefined);
    const input = JSON.stringify(body.input);
    assert.match(input, /ping/);
    assert.doesNotMatch(input, /AGENTS|PLAN|original conversation|powershell/);
  });

  test("probe accepts the exact message-only quota failure without retrying the request", async () => {
    response.writeHead(200, { "content-type": "text/event-stream" });
    response.end(`event: error\ndata: ${JSON.stringify({ type: "error", message: OPENAI_QUOTA_MESSAGE })}\n\n`);
    assert.equal(await operation, "quota");
    assert.equal(requests, 1);
  });

  test("successful inference with the wrong reply is not verified pong", async () => {
    pong(response, "not pong");
    await assert.rejects(operation, { reason: "reply" });
    assert.equal(requests, 1);
  });

  test.each(["Pong", "pong.", "PONG!"])("probe accepts normalized pong reply %s", async (reply) => {
    pong(response, reply);
    assert.equal(await operation, "pong");
    assert.equal(requests, 1);
  });

  for (const fixture of [
    { status: 429, message: OPENAI_QUOTA_MESSAGE, expected: "quota" },
    { status: 429, message: "Try again later", expected: "provider" },
    { status: 503, message: "Server unavailable secret-provider-body", expected: "provider" },
    { status: 400, message: "Bad request secret-provider-body", expected: "rejected" },
    { status: 401, message: "Bearer synthetic-access rt.synthetic-refresh", expected: "authentication" },
  ]) {
    test(`headless probe performs exactly one HTTP ${fixture.status} attempt for ${fixture.expected}`, async () => {
      response.writeHead(fixture.status, { "content-type": "application/json" });
      response.end(JSON.stringify({ error: { message: fixture.message } }));
      if (fixture.expected === "quota") assert.equal(await operation, "quota");
      else
        await assert.rejects(operation, (error: Error) => {
          assert.ok(error instanceof QuotaRecoveryError);
          assert.equal(error.reason, fixture.expected);
          assert.doesNotMatch(error.message, /secret-provider-body|synthetic-access|synthetic-refresh/);
          return true;
        });
      assert.equal(requests, 1);
    });
  }

  test("a fresh probe rejects a contradictory SSE code despite SDK code loss", async () => {
    response.writeHead(200, { "content-type": "text/event-stream" });
    response.end(
      `event: error\ndata: ${JSON.stringify({ type: "error", code: "invalid_api_key", message: OPENAI_QUOTA_MESSAGE })}\n\n`,
    );
    await assert.rejects(operation, { reason: "rejected" });
    assert.equal(requests, 1);
  });

  test("cancelling a live probe releases the operation", async () => {
    response.writeHead(200, { "content-type": "text/event-stream" });
    response.flushHeaders();
    controller.abort();
    await assert.rejects(operation, { reason: "cancelled" });
    assert.equal(requests, 1);
  });
});
