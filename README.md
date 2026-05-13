# @agentfirewall/mcp

> Drop-in MCP server that intercepts destructive AI coding agent tool calls
> (DROP TABLE, rm -rf, git push --force, AWS resource deletion) before they
> execute. Routes ambiguous medium-risk calls to Telegram for human approve/deny.
>
> **Pre-launch — install via GitHub clone until v1.0 lands on npm.**

---

## Install (60 seconds)

### 1. Clone + build

```bash
git clone https://github.com/magpiexyz-lab/mcp-agentfirewall
cd mcp-agentfirewall
npm install
npm run build
```

This produces `dist/index.js` — the binary your AI agent will load as an MCP server.

### 2. Get your team API key

Sign up at [agentfirewall.com](https://agentfirewall.com) (or your local dev URL).
The `/install` page shows your `afw_live_<32-hex>` key once — copy it.

### 3. Wire your agent

Pick the path matching your AI agent host:

#### Claude Code

Add the MCP server to your user-scoped config (replace paths and key):

```bash
claude mcp add-json agentfirewall --scope user '{
  "command": "node",
  "args": ["/absolute/path/to/mcp-agentfirewall/dist/index.js"],
  "env": {
    "AGENTFIREWALL_API_KEY": "afw_live_<your_key>",
    "AGENTFIREWALL_BASE_URL": "https://agentfirewall.com",
    "AGENTFIREWALL_DB_URL": "postgresql://USER:PASS@HOST:5432/DB"
  }
}'
```

Then **launch Claude with the firewall flags** (closes the Bash escape gap):

```bash
alias claude='claude --disallowed-tools Bash,Edit,Write,Read'
# Add to your ~/.zshrc or ~/.bashrc
```

#### Cursor

Edit `~/.cursor/mcp.json`:

```json
{
  "mcpServers": {
    "agentfirewall": {
      "command": "node",
      "args": ["/absolute/path/to/mcp-agentfirewall/dist/index.js"],
      "env": {
        "AGENTFIREWALL_API_KEY": "afw_live_<your_key>",
        "AGENTFIREWALL_BASE_URL": "https://agentfirewall.com",
        "AGENTFIREWALL_DB_URL": "postgresql://USER:PASS@HOST:5432/DB"
      }
    }
  }
}
```

Then in Cursor settings, disable "Run Terminal Commands" so every action routes through firewall tools.

#### Devin / Replit Agent / other MCP-aware hosts

Point their MCP config at the same `node /path/to/mcp-agentfirewall/dist/index.js`
with the same three env vars. Format varies by host — see your agent's MCP docs.

---

## What it does

When your agent calls one of the firewalled tools — `execute_sql`, `run_shell`,
`git_command`, `cloud_command` — the MCP server forwards the call to the
Agent Firewall backend, which:

1. Matches it against the cross-customer attack pattern DB
   (`sql.drop_table_no_where`, `shell.rm_rf_outside_sandbox`,
   `git.force_push_main`, etc.)
2. Applies your team's policy preset (Strict / Balanced / Permissive)
3. Returns one of: `allow` / `block` / `approved` / `denied` / `pending`

Hard-deny patterns block instantly. Medium-risk calls escalate to your team's
Telegram channel; the bot pings your phone with inline `[Allow] [Deny] [Allow always]`
buttons. Default timeout: 30 seconds → fails closed (block).

After an `allow` or `approved` verdict, the MCP runs the action **locally** on
your machine using your `AGENTFIREWALL_DB_URL` — your DB credentials never leave
your environment. The agent-firewall backend only ever sees the tool name +
arguments for the policy decision.

---

## Configuration

| Env var | Default | Required |
|---|---|---|
| `AGENTFIREWALL_API_KEY` | — | yes |
| `AGENTFIREWALL_BASE_URL` | `https://agentfirewall.com` | when self-hosted |
| `AGENTFIREWALL_DB_URL` | (none) | for real local execution; omit for decision-only mode |
| `AGENTFIREWALL_AGENT_KIND` | `claude_code` | no |
| `AGENTFIREWALL_AGENT_LABEL` | `<user>@<host>` | no |

If `AGENTFIREWALL_DB_URL` is omitted, the MCP returns the verdict to your
agent and lets the agent's existing tool layer do the actual execution.
This is the safest default.

### Supported databases

`AGENTFIREWALL_DB_URL` is auto-detected from its prefix and dispatches to the
matching driver. Drivers are lazy-loaded — install only the one you use:

| Database | URL prefix | Driver | Bundled? |
|---|---|---|---|
| **PostgreSQL** (Supabase, Neon, RDS, Vercel-Postgres, CockroachDB) | `postgresql://` `postgres://` | `pg` | ✅ default |
| **MySQL** / MariaDB / TiDB / PlanetScale | `mysql://` | `mysql2` | install: `npm install mysql2` |
| **SQL Server** / Azure SQL | `sqlserver://` `mssql://` | `mssql` | install: `npm install mssql` |
| **SQLite** | `sqlite:./path.db` `sqlite::memory:` | `better-sqlite3` | install: `npm install better-sqlite3` |

The pattern denylist on the firewall server is **dialect-agnostic** —
DROP / DELETE / TRUNCATE / ALTER syntax is shared across SQL dialects, so
your team's policy works the same regardless of which DB you connect.

#### Examples

```bash
# Postgres / Supabase
AGENTFIREWALL_DB_URL="postgresql://user:pass@db.example.com:5432/app"

# MySQL / PlanetScale
AGENTFIREWALL_DB_URL="mysql://user:pass@aws.connect.psdb.cloud:3306/app"

# SQL Server / Azure SQL
AGENTFIREWALL_DB_URL="sqlserver://user:pass@my-server.database.windows.net:1433?database=app&encrypt=true"

# Local SQLite file
AGENTFIREWALL_DB_URL="sqlite:./app.db"
```

If you connect to a database whose driver isn't installed, the MCP returns
a clear error telling you which `npm install` will fix it.

---

## Updating

```bash
cd mcp-agentfirewall
git pull
npm install
npm run build
# Restart your AI agent so it spawns a fresh MCP child with the new build.
```

---

## License

Apache-2.0. The protocol is open; the cross-customer attack pattern DB
(the moat) is gated behind your team's API key on the backend.
