// Fixed summaries are the only probe diagnostics allowed into shared recovery state.
const messages = {
  modules: "Probe modules could not be resolved from the running Pi host.",
  inference_timeout: "Probe inference timed out.",
  cancelled: "Probe was cancelled.",
  authentication: "Probe authentication was rejected or conflicted with the selected credential.",
  transport: "Probe request failed before an HTTP response was received.",
  provider: "Probe provider returned a non-quota error.",
  reply: "Probe did not complete with pong.",
  credential: "Probe candidate credentials could not be read, refreshed or converted.",
} as const;

export type QuotaFailureReason = keyof typeof messages;

export class QuotaRecoveryError extends Error {
  constructor(readonly reason: QuotaFailureReason) {
    super(`OpenAI account recovery stopped: ${messages[reason]}`);
    this.name = "QuotaRecoveryError";
  }
}
