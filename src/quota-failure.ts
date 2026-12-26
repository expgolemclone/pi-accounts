// Fixed summaries are the only probe diagnostics allowed into shared recovery state.
export const PROBE_FAILURES = {
  modules: "probe modules unavailable in Pi",
  inference_timeout: "timeouts",
  cancelled: "cancelled",
  authentication: "authentication failed",
  transport: "connection errors",
  provider: "temporary provider errors",
  rejected: "request rejected",
  restricted: "plan or workspace restrictions",
  reply: "unexpected reply",
  credential: "credential errors",
  locked: "account lock errors",
} as const;

export type QuotaFailureReason = keyof typeof PROBE_FAILURES;

export class QuotaRecoveryError extends Error {
  constructor(readonly reason: QuotaFailureReason) {
    super(`OpenAI account check failed: ${PROBE_FAILURES[reason]}.`);
    this.name = "QuotaRecoveryError";
  }
}
