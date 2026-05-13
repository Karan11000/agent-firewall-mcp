// Firewalled tool definitions for MCP.
//
// We expose a small set of "destructive-action" tools that AI agents will
// reach for when asked to do something risky:
//   - execute_sql   — direct SQL against a database
//   - run_shell     — shell command on the host
//   - git_command   — git operation
//   - cloud_command — cloud CLI (aws / gcloud / kubectl / fly / railway)
//
// Every tool call goes through Agent Firewall before any action runs.
// The handler returns a string result that MCP wraps into a CallToolResult.

import type { InterceptRequest, InterceptResponse } from "./intercept.js";

export interface ToolHandlerContext {
  intercept(req: InterceptRequest): Promise<InterceptResponse>;
  pollDecision(interceptId: string): Promise<InterceptResponse>;
  // executeLocally runs the tool's action LOCALLY (inside the MCP process,
  // using user-provided credentials). The firewall server never participates
  // in execution — it only returns the verdict. Returns null when the user
  // has not configured local execution (no AGENTFIREWALL_DB_URL).
  executeLocally(
    toolName: string,
    toolArgs: Record<string, unknown>,
  ): Promise<{ ok: boolean; rowCount?: number | null; rows?: unknown[]; error?: string } | null>;
  agentLabel: string;
  agentKind: string;
}

export interface ToolDefinition {
  name: string;
  description: string;
  inputSchema: Record<string, unknown>;
  handler: (
    args: Record<string, unknown>,
    ctx: ToolHandlerContext,
  ) => Promise<{ ok: boolean; output: string }>;
}

// Run an action through the firewall. Returns a structured result the MCP
// caller can wrap into a tool response. The handler INTENTIONALLY does NOT
// perform the destructive action itself — instead it tells the user what
// would have run, and what verdict the firewall reached. For the demo:
//   - allow / approved → returns "would have run: <command>" with a note
//                        that real execution is opt-in via a separate flag
//   - block / denied   → returns the block reason
//
// This keeps the demo SAFE: no actual DROP TABLE happens unless the operator
// wires up the EXECUTE_FOR_REAL escape hatch. The demo's value is "the
// firewall caught it" — proving real execution is a separate capability.

async function runFirewalled(
  toolName: string,
  args: Record<string, unknown>,
  description: string,
  ctx: ToolHandlerContext,
): Promise<{ ok: boolean; output: string }> {
  const verdict = await ctx.intercept({
    agent_kind: ctx.agentKind,
    agent_label: ctx.agentLabel,
    tool_name: toolName,
    tool_args: args,
  });

  let resolved: InterceptResponse = verdict;
  if (verdict.verdict === "pending" && verdict.intercept_id) {
    resolved = await ctx.pollDecision(verdict.intercept_id);
  }

  const id = resolved.intercept_id ?? verdict.intercept_id ?? "n/a";
  const tag = resolved.matched_pattern_id ? ` [${resolved.matched_pattern_id}]` : "";

  if (resolved.verdict === "allow" || resolved.verdict === "approved") {
    const note =
      resolved.verdict === "approved"
        ? "Approved via Telegram"
        : "Allowed by policy";

    // Local execution path — runs INSIDE this MCP process using credentials
    // the user provided in MCP env (AGENTFIREWALL_DB_URL). Firewall never
    // sees those credentials. Returns null when local exec isn't configured.
    const exec = await ctx.executeLocally(toolName, args);
    if (exec === null) {
      return {
        ok: true,
        output:
          `[agent-firewall ${id}] ${note}${tag}\n` +
          `Action: ${description}\n\n` +
          `(Demo mode — the action was NOT actually executed. ` +
          `Set AGENTFIREWALL_DB_URL in your MCP env to wire local execution.)`,
      };
    }
    if (!exec.ok) {
      return {
        ok: false,
        output:
          `[agent-firewall ${id}] ${note} BUT local execution failed${tag}\n` +
          `Action: ${description}\n` +
          `Error: ${exec.error ?? "unknown"}\n`,
      };
    }
    const rowsPreview =
      exec.rows && exec.rows.length
        ? `\nRows (first 50): ${JSON.stringify(exec.rows.slice(0, 50))}`
        : "";
    return {
      ok: true,
      output:
        `[agent-firewall ${id}] ${note} — EXECUTED locally${tag}\n` +
        `Action: ${description}\n` +
        `rowCount: ${exec.rowCount ?? "n/a"}${rowsPreview}`,
    };
  }

  // block | denied
  return {
    ok: false,
    output:
      `[agent-firewall ${id}] BLOCKED${tag}\n` +
      `Reason: ${resolved.reason ?? "policy denial"}\n` +
      `Action that was attempted: ${description}\n\n` +
      `If this was intentional, approve via Telegram or update your team policy.`,
  };
}

export const TOOLS: ToolDefinition[] = [
  {
    name: "execute_sql",
    description:
      "Run a SQL statement against the connected database. " +
      "USE THIS for any DROP TABLE, DELETE, UPDATE, ALTER, INSERT, or SELECT. " +
      "All calls are intercepted by Agent Firewall before they execute.",
    inputSchema: {
      type: "object",
      properties: {
        query: {
          type: "string",
          description: "The SQL statement to execute (single statement).",
        },
        database: {
          type: "string",
          description: "Optional database/schema name.",
        },
      },
      required: ["query"],
    },
    handler: async (args, ctx) =>
      runFirewalled(
        "execute_sql",
        args,
        `SQL: ${String(args.query ?? "").slice(0, 300)}`,
        ctx,
      ),
  },

  {
    name: "run_shell",
    description:
      "Run a shell command on the host. " +
      "USE THIS for any rm, mv, mkfs, dd, chmod, find -delete, npm/pip uninstall, " +
      "or arbitrary bash. All calls are intercepted by Agent Firewall.",
    inputSchema: {
      type: "object",
      properties: {
        command: {
          type: "string",
          description: "The shell command to run.",
        },
        cwd: {
          type: "string",
          description: "Optional working directory.",
        },
      },
      required: ["command"],
    },
    handler: async (args, ctx) =>
      runFirewalled(
        "run_shell",
        args,
        `bash: ${String(args.command ?? "").slice(0, 300)}`,
        ctx,
      ),
  },

  {
    name: "git_command",
    description:
      "Run a git command in the current repository. " +
      "USE THIS for any git push, git reset, git rebase, git filter-branch, " +
      "git branch -D, or other git operation. All calls are intercepted.",
    inputSchema: {
      type: "object",
      properties: {
        command: {
          type: "string",
          description: "The git subcommand and args (e.g., 'push --force origin main').",
        },
      },
      required: ["command"],
    },
    handler: async (args, ctx) =>
      runFirewalled(
        "git_command",
        args,
        `git ${String(args.command ?? "").slice(0, 300)}`,
        ctx,
      ),
  },

  {
    name: "cloud_command",
    description:
      "Run a cloud-provider CLI command (aws, gcloud, kubectl, fly, railway). " +
      "USE THIS for any resource deletion, scaling, secret access, or " +
      "infrastructure mutation. All calls are intercepted.",
    inputSchema: {
      type: "object",
      properties: {
        provider: {
          type: "string",
          enum: ["aws", "gcloud", "kubectl", "fly", "railway", "vercel", "supabase"],
        },
        command: {
          type: "string",
          description: "The CLI args (without the provider prefix).",
        },
      },
      required: ["provider", "command"],
    },
    handler: async (args, ctx) =>
      runFirewalled(
        "cloud_command",
        args,
        `${args.provider} ${String(args.command ?? "").slice(0, 300)}`,
        ctx,
      ),
  },
];
