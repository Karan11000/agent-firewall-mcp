// Local execution layer for the MCP server.
//
// IMPORTANT: This runs INSIDE the user's environment — the firewall server
// never sees the user's database credentials. The firewall is a policy-decision
// layer; this module is the runtime that carries out the action after the
// firewall returns allow/approved.
//
// Supports multiple SQL dialects, dispatched by the AGENTFIREWALL_DB_URL prefix:
//   postgresql:// | postgres://         → pg
//   mysql:// | mysql2://                → mysql2
//   sqlserver:// | mssql://             → mssql (tedious driver)
//   sqlite:/path/to.db | sqlite3:/...   → better-sqlite3
//
// Drivers are lazy-imported and listed as optionalDependencies in
// package.json — the user installs only the one matching their database.
// All driver wrappers normalize their result to { rowCount, rows }.

export interface LocalExecResult {
  ok: boolean;
  rowCount?: number | null;
  rows?: unknown[];
  error?: string;
}

type DbDriver = "postgres" | "mysql" | "mssql" | "sqlite";

function detectDriver(dbUrl: string): DbDriver | null {
  const lower = dbUrl.trim().toLowerCase();
  if (lower.startsWith("postgresql://") || lower.startsWith("postgres://")) return "postgres";
  if (lower.startsWith("mysql://") || lower.startsWith("mysql2://")) return "mysql";
  if (lower.startsWith("sqlserver://") || lower.startsWith("mssql://")) return "mssql";
  if (lower.startsWith("sqlite:") || lower.startsWith("sqlite3:")) return "sqlite";
  return null;
}

function missingDriverError(driver: DbDriver, pkg: string): LocalExecResult {
  return {
    ok: false,
    error:
      `Driver '${pkg}' is not installed. Run \`npm install ${pkg}\` in the ` +
      `mcp-agentfirewall directory to enable ${driver} support.`,
  };
}

// Dynamic import via Function constructor — TypeScript cannot statically
// analyze a string passed through Function(), so missing-module errors do
// not appear at build time. Each driver wraps this in try/catch to surface
// a friendly missingDriverError to the user instead.
// eslint-disable-next-line @typescript-eslint/no-explicit-any
const dynImport = new Function("name", "return import(name)") as (name: string) => Promise<any>;

// ---------- Postgres ----------

async function execPostgres(dbUrl: string, query: string): Promise<LocalExecResult> {
  let pg: typeof import("pg");
  try {
    pg = (await import("pg")) as unknown as typeof import("pg");
  } catch {
    return missingDriverError("postgres", "pg");
  }
  const ClientCtor =
    (pg as unknown as { default?: { Client: typeof import("pg").Client } }).default?.Client ??
    pg.Client;
  const client = new ClientCtor({
    connectionString: dbUrl,
    ssl: { rejectUnauthorized: false },
  });
  try {
    await client.connect();
    const res = await client.query(query);
    return {
      ok: true,
      rowCount: res.rowCount,
      rows: (res.rows ?? []).slice(0, 50),
    };
  } catch (err) {
    return { ok: false, error: err instanceof Error ? err.message : String(err) };
  } finally {
    try {
      await client.end();
    } catch {
      /* ignore */
    }
  }
}

// ---------- MySQL ----------

async function execMysql(dbUrl: string, query: string): Promise<LocalExecResult> {
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  let mysql: any;
  try {
    mysql = await dynImport("mysql2/promise");
  } catch {
    return missingDriverError("mysql", "mysql2");
  }
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  let conn: any = null;
  try {
    conn = await mysql.createConnection(dbUrl);
    const [rows] = await conn.query(query);
    const isArray = Array.isArray(rows);
    return {
      ok: true,
      rowCount: isArray
        ? (rows as unknown[]).length
        : (rows as { affectedRows?: number }).affectedRows ?? null,
      rows: isArray ? (rows as unknown[]).slice(0, 50) : [],
    };
  } catch (err) {
    return { ok: false, error: err instanceof Error ? err.message : String(err) };
  } finally {
    try {
      await conn?.end();
    } catch {
      /* ignore */
    }
  }
}

// ---------- SQL Server ----------

async function execMssql(dbUrl: string, query: string): Promise<LocalExecResult> {
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  let mssql: any;
  try {
    mssql = await dynImport("mssql");
  } catch {
    return missingDriverError("mssql", "mssql");
  }
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  let pool: any = null;
  try {
    const normalized = dbUrl.replace(/^mssql:\/\//i, "sqlserver://");
    pool = await mssql.connect(normalized);
    const result = await pool.request().query(query);
    return {
      ok: true,
      rowCount: result.rowsAffected?.[0] ?? null,
      rows: (result.recordset ?? []).slice(0, 50),
    };
  } catch (err) {
    return { ok: false, error: err instanceof Error ? err.message : String(err) };
  } finally {
    try {
      await pool?.close();
    } catch {
      /* ignore */
    }
  }
}

// ---------- SQLite ----------

async function execSqlite(dbUrl: string, query: string): Promise<LocalExecResult> {
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  let Database: any;
  try {
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const mod = (await dynImport("better-sqlite3")) as any;
    Database = mod.default ?? mod;
  } catch {
    return missingDriverError("sqlite", "better-sqlite3");
  }
  const path = dbUrl.replace(/^sqlite3?:/i, "");
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const db: any = new Database(path);
  try {
    const trimmed = query.trim().toLowerCase();
    if (trimmed.startsWith("select") || trimmed.startsWith("pragma") || trimmed.startsWith("with")) {
      const rows = db.prepare(query).all() as unknown[];
      return {
        ok: true,
        rowCount: rows.length,
        rows: rows.slice(0, 50),
      };
    } else {
      const info = db.prepare(query).run();
      return {
        ok: true,
        rowCount: info.changes ?? null,
        rows: [],
      };
    }
  } catch (err) {
    return { ok: false, error: err instanceof Error ? err.message : String(err) };
  } finally {
    try {
      db.close();
    } catch {
      /* ignore */
    }
  }
}

// ---------- Public entry ----------

export async function executeLocally(
  toolName: string,
  args: Record<string, unknown>,
  dbUrl: string,
): Promise<LocalExecResult> {
  if (toolName !== "execute_sql") {
    return {
      ok: false,
      error: `Local execution not supported for tool '${toolName}'. Only 'execute_sql' is wired.`,
    };
  }

  const query = String(args.query ?? "").trim();
  if (!query) return { ok: false, error: "Empty query" };

  const driver = detectDriver(dbUrl);
  if (!driver) {
    return {
      ok: false,
      error:
        `Unsupported AGENTFIREWALL_DB_URL prefix. Supported: ` +
        `postgresql://, mysql://, sqlserver://, sqlite:`,
    };
  }

  switch (driver) {
    case "postgres":
      return execPostgres(dbUrl, query);
    case "mysql":
      return execMysql(dbUrl, query);
    case "mssql":
      return execMssql(dbUrl, query);
    case "sqlite":
      return execSqlite(dbUrl, query);
  }
}
