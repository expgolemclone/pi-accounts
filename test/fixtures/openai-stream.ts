export function completed(text = "pool-ok") {
  const item = {
    type: "message",
    id: "offline-message",
    role: "assistant",
    status: "completed",
    content: [{ type: "output_text", text, annotations: [] }],
  };
  const events = [
    { type: "response.created", response: { id: "offline-response" } },
    { type: "response.output_item.done", output_index: 0, item },
    { type: "response.completed", response: { id: "offline-response", status: "completed", output: [item] } },
  ];
  return streamed(events);
}
export function streamed(events: Array<{ type: string; [key: string]: unknown }>) {
  return new Response(events.map((event) => `event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`).join(""), {
    headers: { "content-type": "text/event-stream" },
  });
}
