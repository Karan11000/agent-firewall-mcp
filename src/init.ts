#!/usr/bin/env node
// `npx @agentfirewall/mcp init <api_key>` — writes MCP config for the
// detected coding agent (Claude Code or Cursor). Idempotent; merges into
// existing config rather than replacing it.

import fs from "node:fs";
import os from "node:os";
import path from "node:path";

interface AgentConfig {
  name: string;
  configPath: string;
  exampleConfig: object;
}

function detectAgentConfigs(): AgentConfig[] {
  const home = os.homedir();
  const platform = process.platform;
  const candidates: AgentConfig[] = [];

  // Claude Code (desktop): platform-specific config path
  if (platform === "darwin") {
    candidates.push({
      name: "Claude Code (macOS)",
      configPath: path.join(home, "Library", "Application Support", "Claude", "claude_desktop_config.json"),
      exampleConfig: claudeMcpConfig(),
    });
  } else if (platform === "win32") {
    candidates.push({
      name: "Claude Code (Windows)",
      configPath: path.join(process.env.APPDATA ?? path.join(home, "AppData", "Roaming"), "Claude", "claude_desktop_config.json"),
      exampleConfig: claudeMcpConfig(),
    });
  } else {
    candidates.push({
      name: "Claude Code (Linux)",
      configPath: path.join(home, ".config", "Claude", "claude_desktop_config.json"),
      exampleConfig: claudeMcpConfig(),
    });
  }

  // Cursor: ~/.cursor/mcp.json on every platform
  candidates.push({
    name: "Cursor",
    configPath: path.join(home, ".cursor", "mcp.json"),
    exampleConfig: cursorMcpConfig(),
  });

  return candidates;
}

function claudeMcpConfig(): object {
  return {
    mcpServers: {
      agentfirewall: {
        command: "npx",
        args: ["-y", "@agentfirewall/mcp", "start"],
        env: {
          AGENTFIREWALL_API_KEY: "PLACEHOLDER_REPLACED_BELOW",
          AGENTFIREWALL_BASE_URL: process.env.AGENTFIREWALL_BASE_URL ?? "http://localhost:3000",
        },
      },
    },
  };
}

function cursorMcpConfig(): object {
  return claudeMcpConfig(); // same shape for Cursor
}

function mergeConfig(existing: any, update: any): any {
  if (existing == null) return update;
  if (typeof existing !== "object" || typeof update !== "object") return update;
  const out: any = Array.isArray(existing) ? [...existing] : { ...existing };
  for (const [k, v] of Object.entries(update)) {
    out[k] = mergeConfig(existing[k], v);
  }
  return out;
}

function parseFlag(args: string[], name: string): string | undefined {
  const eqIdx = args.findIndex((a) => a.startsWith(`--${name}=`));
  if (eqIdx >= 0) return args[eqIdx]!.slice(`--${name}=`.length);
  const idx = args.findIndex((a) => a === `--${name}`);
  if (idx >= 0 && args[idx + 1]) return args[idx + 1];
  return undefined;
}

async function promptStdin(question: string): Promise<string> {
  process.stdout.write(question);
  return await new Promise<string>((resolve) => {
    let buf = "";
    process.stdin.setEncoding("utf-8");
    const onData = (chunk: string) => {
      buf += chunk;
      const nl = buf.indexOf("\n");
      if (nl >= 0) {
        process.stdin.removeListener("data", onData);
        process.stdin.pause();
        resolve(buf.slice(0, nl).trim());
      }
    };
    process.stdin.on("data", onData);
    process.stdin.resume();
  });
}

async function main() {
  const args = process.argv.slice(2);
  const positional = args.filter((a) => !a.startsWith("--"));
  const apiKey = positional[0];
  if (!apiKey || !apiKey.startsWith("afw_")) {
    console.error(
      "Usage: npx @agentfirewall/mcp init <api_key> [--db-url <postgres-url>] [--base-url <url>] [--no-prompt]\n\n" +
        "  Required:\n" +
        "    <api_key>            Your team API key from https://agentfirewall.com/install\n" +
        "                         (e.g., afw_live_<48-hex>)\n\n" +
        "  Optional:\n" +
        "    --db-url <url>       Postgres connection string the MCP will use to actually run\n" +
        "                         SQL after the firewall approves. Omit for demo-mode (no real\n" +
        "                         execution; firewall still returns verdicts to the agent).\n" +
        "    --base-url <url>     Override the firewall backend URL (default: https://agentfirewall.com)\n" +
        "    --no-prompt          Skip the interactive prompt for db-url; assume demo-mode\n",
    );
    process.exit(1);
  }

  const baseUrl =
    parseFlag(args, "base-url") ??
    process.env.AGENTFIREWALL_BASE_URL ??
    "https://agentfirewall.com";

  // DB URL: take from --db-url, or env, or interactively prompt unless --no-prompt
  let dbUrl = parseFlag(args, "db-url") ?? process.env.AGENTFIREWALL_DB_URL ?? "";
  const noPrompt = args.includes("--no-prompt");
  if (!dbUrl && !noPrompt && process.stdin.isTTY) {
    console.log("");
    console.log("  Real-execution setup (optional)");
    console.log("  ───────────────────────────────");
    console.log("  After the firewall returns 'allow' or 'approved', should the MCP");
    console.log("  actually run the SQL/shell against your database?");
    console.log("");
    console.log("  • Paste your Postgres URL to enable real execution");
    console.log("  • Press ENTER to skip (demo-mode — firewall returns verdicts, your");
    console.log("    agent's other tools handle real execution)");
    console.log("");
    dbUrl = await promptStdin("  AGENTFIREWALL_DB_URL (or ENTER to skip): ");
    console.log("");
  }

  const configs = detectAgentConfigs();
  let updated = 0;

  for (const cfg of configs) {
    const dir = path.dirname(cfg.configPath);
    if (!fs.existsSync(dir)) {
      console.log(`[skip] ${cfg.name}: config directory does not exist (${dir})`);
      continue;
    }

    let current: any = {};
    if (fs.existsSync(cfg.configPath)) {
      try {
        current = JSON.parse(fs.readFileSync(cfg.configPath, "utf-8"));
      } catch (err) {
        console.error(
          `[error] ${cfg.name}: existing config at ${cfg.configPath} is not valid JSON. ` +
            `Refusing to overwrite. Fix the JSON and re-run, or edit the file manually.`,
        );
        continue;
      }
    }

    const env: Record<string, string> = {
      AGENTFIREWALL_API_KEY: apiKey,
      AGENTFIREWALL_BASE_URL: baseUrl,
    };
    if (dbUrl) {
      env.AGENTFIREWALL_DB_URL = dbUrl;
    }
    const update = {
      mcpServers: {
        agentfirewall: {
          command: "npx",
          args: ["-y", "@agentfirewall/mcp", "start"],
          env,
        },
      },
    };

    const merged = mergeConfig(current, update);
    fs.writeFileSync(cfg.configPath, JSON.stringify(merged, null, 2) + "\n", "utf-8");
    console.log(`[ok]   ${cfg.name}: updated ${cfg.configPath}`);
    updated++;
  }

  if (updated === 0) {
    const manualEnv: Record<string, string> = {
      AGENTFIREWALL_API_KEY: apiKey,
      AGENTFIREWALL_BASE_URL: baseUrl,
    };
    if (dbUrl) manualEnv.AGENTFIREWALL_DB_URL = dbUrl;
    console.log(
      "\nNo agent configs were updated. Either no supported agents are installed, " +
        "or their config directories don't exist yet.\n\n" +
        "Manual setup: add this to your agent's MCP config:\n\n" +
        JSON.stringify(
          {
            mcpServers: {
              agentfirewall: {
                command: "npx",
                args: ["-y", "@agentfirewall/mcp", "start"],
                env: manualEnv,
              },
            },
          },
          null,
          2,
        ),
    );
    process.exit(0);
  }

  console.log(
    `\nDone. Restart your AI agent for the firewall to take effect.\n` +
      `Backend:        ${baseUrl}\n` +
      `API key:        ${apiKey.slice(0, 12)}…\n` +
      `Real execution: ${dbUrl ? "enabled (DB URL provided)" : "off (demo-mode)"}`,
  );
}

main().catch((err) => {
  console.error("init failed:", err);
  process.exit(1);
});
