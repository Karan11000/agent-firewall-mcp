#!/usr/bin/env node
// agent-firewall MCP server entrypoint.
//
// This binary speaks the Model Context Protocol over stdio. AI coding agents
// (Claude Code, Cursor, Devin, Replit Agent, Cline) launch this binary as a
// child process and call its tools when the user asks them to do something
// destructive (drop tables, force-push, rm -rf, etc.).
//
// Every tool call is forwarded to the Agent Firewall backend
// (POST /api/v1/intercept) which evaluates the call against the team's policy
// and the cross-customer attack pattern DB, returning one of:
//   - allow      → caller proceeds (demo mode prints "would have run")
//   - block      → caller refuses with a clear error to the agent
//   - approved   → human approved via Telegram → caller proceeds
//   - denied     → human denied via Telegram → caller refuses
//   - pending    → caller polls /api/v1/decide/<id> until resolved or timeout
//
// Configuration via environment variables:
//   AGENTFIREWALL_API_KEY    — your team's API key (afw_live_...)
//   AGENTFIREWALL_BASE_URL   — backend URL (default: http://localhost:3000)
//   AGENTFIREWALL_AGENT_KIND — agent identifier (default: claude_code)
//   AGENTFIREWALL_AGENT_LABEL — friendly name for the running agent

import { Server } from "@modelcontextprotocol/sdk/server/index.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import {
  CallToolRequestSchema,
  ListToolsRequestSchema,
} from "@modelcontextprotocol/sdk/types.js";
import os from "node:os";

import { AgentFirewallClient } from "./intercept.js";
import { TOOLS, type ToolHandlerContext } from "./tools.js";
import { executeLocally } from "./local-exec.js";

const API_KEY = process.env.AGENTFIREWALL_API_KEY ?? "";
const BASE_URL = (process.env.AGENTFIREWALL_BASE_URL ?? "http://localhost:3000").replace(
  /\/$/,
  "",
);
const AGENT_KIND = process.env.AGENTFIREWALL_AGENT_KIND ?? "claude_code";
const AGENT_LABEL =
  process.env.AGENTFIREWALL_AGENT_LABEL ??
  `${os.userInfo().username}@${os.hostname()}`;

if (!API_KEY) {
  // stderr is the only safe place to write — stdout is the MCP transport.
  process.stderr.write(
    "[agent-firewall MCP] AGENTFIREWALL_API_KEY is not set. " +
      "All tool calls will fail closed (block) until you configure the key.\n",
  );
}

const DB_URL = process.env.AGENTFIREWALL_DB_URL ?? "";

const client = new AgentFirewallClient(API_KEY, BASE_URL);
const ctx: ToolHandlerContext = {
  intercept: (req) => client.intercept(req),
  pollDecision: (id) => client.pollDecision(id),
  // Local execution — only runs when user has configured AGENTFIREWALL_DB_URL.
  // Returning null tells the tool layer to fall back to "would have run" demo
  // output rather than actually touching the user's database.
  executeLocally: async (name, args) => {
    if (!DB_URL) return null;
    return executeLocally(name, args, DB_URL);
  },
  agentKind: AGENT_KIND,
  agentLabel: AGENT_LABEL,
};

const server = new Server(
  {
    name: "agent-firewall",
    version: "0.1.0",
  },
  {
    capabilities: {
      tools: {},
    },
  },
);

server.setRequestHandler(ListToolsRequestSchema, async () => ({
  tools: TOOLS.map((t) => ({
    name: t.name,
    description: t.description,
    inputSchema: t.inputSchema,
  })),
}));

server.setRequestHandler(CallToolRequestSchema, async (req) => {
  const tool = TOOLS.find((t) => t.name === req.params.name);
  if (!tool) {
    return {
      isError: true,
      content: [
        {
          type: "text",
          text: `[agent-firewall MCP] Unknown tool: ${req.params.name}`,
        },
      ],
    };
  }
  const args = (req.params.arguments ?? {}) as Record<string, unknown>;
  const result = await tool.handler(args, ctx);
  return {
    isError: !result.ok,
    content: [
      {
        type: "text",
        text: result.output,
      },
    ],
  };
});

async function main() {
  const transport = new StdioServerTransport();
  await server.connect(transport);
  process.stderr.write(
    `[agent-firewall MCP] running. backend=${BASE_URL} kind=${AGENT_KIND} label=${AGENT_LABEL} localExec=${DB_URL ? "configured" : "off"}\n`,
  );
}

main().catch((err) => {
  process.stderr.write(`[agent-firewall MCP] fatal: ${String(err)}\n`);
  process.exit(1);
});
