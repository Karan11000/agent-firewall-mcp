// Intercept client — POSTs every tool call to the agent-firewall backend
// and returns the verdict the MCP layer will enforce.
//
// The hot path:
//   - allow / approved → caller runs the action, returns its result
//   - block / denied   → caller returns an error to the agent (MCP isError=true)
//   - pending          → caller polls /api/v1/decide/<id> until resolved or timeout

export interface InterceptRequest {
  agent_kind: string;
  agent_label?: string;
  tool_name: string;
  tool_args: Record<string, unknown>;
  agent_reasoning?: string;
  parent_prompt?: string;
}

export interface InterceptResponse {
  verdict: "allow" | "block" | "approved" | "denied" | "pending";
  intercept_id?: string;
  reason?: string;
  matched_pattern_id?: string;
  upgrade_required?: boolean;
}

export class AgentFirewallClient {
  constructor(
    private readonly apiKey: string,
    private readonly baseUrl: string,
    private readonly timeoutMs: number = 35_000,
  ) {}

  async intercept(req: InterceptRequest): Promise<InterceptResponse> {
    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), this.timeoutMs);
    try {
      const res = await fetch(`${this.baseUrl}/api/v1/intercept`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Authorization: `Bearer ${this.apiKey}`,
        },
        body: JSON.stringify(req),
        signal: controller.signal,
      });
      if (!res.ok) {
        // Fail-closed on backend errors (5xx) — never auto-allow on uncertainty.
        if (res.status >= 500) {
          return {
            verdict: "block",
            reason: `agent-firewall backend returned ${res.status}; failing closed`,
          };
        }
        // 401/403 → backend is reachable but token is bad. Block to surface the misconfig.
        if (res.status === 401 || res.status === 403) {
          return {
            verdict: "block",
            reason: `agent-firewall auth failed (${res.status}); check AGENTFIREWALL_API_KEY`,
          };
        }
        return {
          verdict: "block",
          reason: `agent-firewall backend rejected request: ${res.status}`,
        };
      }
      return (await res.json()) as InterceptResponse;
    } catch (err) {
      // Network error or timeout → fail closed.
      const msg = err instanceof Error ? err.message : String(err);
      return {
        verdict: "block",
        reason: `agent-firewall request failed: ${msg}; failing closed`,
      };
    } finally {
      clearTimeout(timeout);
    }
  }

  // Long-pending fallback: when the hot path returns "pending", clients can
  // poll /api/v1/decide/<id> until verdict resolves or timeout fires.
  async pollDecision(
    interceptId: string,
    pollIntervalMs: number = 1_500,
    overallTimeoutMs: number = 30_000,
  ): Promise<InterceptResponse> {
    const start = Date.now();
    while (Date.now() - start < overallTimeoutMs) {
      try {
        const res = await fetch(
          `${this.baseUrl}/api/v1/decide/${encodeURIComponent(interceptId)}`,
          {
            headers: { Authorization: `Bearer ${this.apiKey}` },
          },
        );
        if (res.ok) {
          const body = (await res.json()) as InterceptResponse;
          if (body.verdict !== "pending") return body;
        }
      } catch {
        // swallow; retry
      }
      await new Promise((r) => setTimeout(r, pollIntervalMs));
    }
    return {
      verdict: "block",
      intercept_id: interceptId,
      reason: "approval_timeout",
    };
  }
}
