import { appendFileSync } from "node:fs";
import { completed } from "./openai-stream.ts";

// Loaded in the child CLI before the staged extension, without importing any of its modules.
export default function () {
  globalThis.fetch = async (input, init) => {
    const request = new Request(input, init);
    const login = /^Bearer offline-([abc])$/.exec(request.headers.get("authorization") ?? "")?.[1];
    if (!login) throw new Error("Expected a synthetic login.");
    const body = await request.text();
    const ping = body.includes('"ping"');
    appendFileSync("requests.jsonl", `${JSON.stringify({ login, ping, body })}\n`);
    if (login === "b") return completed(ping ? "pong" : "resumed");
    return new Response(JSON.stringify({ error: { code: "subscription_sharing_usage_limit_exceeded" } }), {
      status: 429,
      headers: { "content-type": "application/json" },
    });
  };
}
