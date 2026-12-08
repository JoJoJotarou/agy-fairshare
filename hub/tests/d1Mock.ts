import { readdirSync, readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { DatabaseSync, type SQLInputValue } from 'node:sqlite';
import { fileURLToPath } from 'node:url';

const __dirname = dirname(fileURLToPath(import.meta.url));
const MIGRATIONS_DIR = resolve(__dirname, '../migrations');
const MIGRATION_DDLS = readdirSync(MIGRATIONS_DIR)
  .filter((name) => name.endsWith('.sql'))
  .sort()
  .map((name) => readFileSync(resolve(MIGRATIONS_DIR, name), 'utf-8'));

function normalizeParams(values: unknown[]): SQLInputValue[] {
  if (values.length > 100) {
    throw new Error(`D1 bound parameter limit exceeded: ${values.length} > 100`);
  }
  return values.map((v) => {
    if (v === undefined) return null;
    if (typeof v === 'boolean') return v ? 1 : 0;
    return v as SQLInputValue;
  });
}

class MockD1PreparedStatement implements D1PreparedStatement {
  private boundParams: unknown[] = [];

  constructor(
    private readonly db: DatabaseSync,
    public readonly sql: string,
    params: unknown[] = [],
    private readonly onQuery?: (sql: string) => void,
  ) {
    this.boundParams = params;
  }

  bind(...values: unknown[]): D1PreparedStatement {
    return new MockD1PreparedStatement(this.db, this.sql, values, this.onQuery);
  }

  private execQuery(): { rows: Record<string, unknown>[]; changes: number; lastRowId: number } {
    this.onQuery?.(this.sql);
    const stmt = this.db.prepare(this.sql);
    const params = normalizeParams(this.boundParams);
    const trimmed = this.sql.trim().toUpperCase();
    const hasReturning = /\bRETURNING\b/i.test(this.sql);
    const isSelect =
      trimmed.startsWith('SELECT') ||
      trimmed.startsWith('PRAGMA') ||
      trimmed.startsWith('EXPLAIN') ||
      (trimmed.startsWith('WITH') && !/\b(INSERT|UPDATE|DELETE)\b/i.test(this.sql));

    if (isSelect) {
      const rows = stmt.all(...params) as Record<string, unknown>[];
      return { rows, changes: 0, lastRowId: 0 };
    }
    if (hasReturning) {
      const rows = stmt.all(...params) as Record<string, unknown>[];
      return { rows, changes: rows.length, lastRowId: 0 };
    }
    const info = stmt.run(...params);
    return {
      rows: [],
      changes: Number(info.changes ?? 0),
      lastRowId: Number(info.lastInsertRowid ?? 0),
    };
  }

  async first<T = unknown>(colName?: string): Promise<T | null> {
    const { rows } = this.execQuery();
    if (rows.length === 0) return null;
    const row = rows[0];
    if (colName !== undefined) {
      return (row[colName] as T) ?? null;
    }
    return row as unknown as T;
  }

  async run<T = Record<string, unknown>>(): Promise<D1Result<T>> {
    const { rows, changes, lastRowId } = this.execQuery();
    return {
      results: rows as unknown as T[],
      success: true,
      meta: {
        duration: 0,
        size_after: 0,
        rows_read: rows.length,
        rows_written: changes,
        last_row_id: lastRowId,
        changed_db: changes > 0,
        changes,
      },
    };
  }

  async all<T = Record<string, unknown>>(): Promise<D1Result<T>> {
    return this.run<T>();
  }

  raw<T = unknown[]>(options: { columnNames: true }): Promise<[string[], ...T[]]>;
  raw<T = unknown[]>(options?: { columnNames?: false }): Promise<T[]>;
  async raw<T = unknown[]>(
    options?: { columnNames?: boolean },
  ): Promise<T[] | [string[], ...T[]]> {
    const { rows } = this.execQuery();
    if (rows.length === 0) {
      return options?.columnNames ? ([[]] as [string[], ...T[]]) : [];
    }
    const cols = Object.keys(rows[0]);
    const data = rows.map((r) => cols.map((c) => r[c])) as unknown as T[];
    if (options?.columnNames) {
      return [cols, ...data] as [string[], ...T[]];
    }
    return data;
  }
}

export class SqliteD1Mock implements D1Database {
  public readonly sqlite: DatabaseSync;
  public queryCount = 0;
  private txChain: Promise<void> = Promise.resolve();

  constructor() {
    this.sqlite = new DatabaseSync(':memory:');
    this.sqlite.exec('PRAGMA foreign_keys = ON;');
    for (const ddl of MIGRATION_DDLS) {
      this.sqlite.exec(ddl);
    }
  }

  prepare(query: string): D1PreparedStatement {
    return new MockD1PreparedStatement(this.sqlite, query, [], () => {
      this.queryCount += 1;
    });
  }

  async batch<T = unknown>(statements: D1PreparedStatement[]): Promise<D1Result<T>[]> {
    // Serialize concurrent db.batch() transactions just like Cloudflare D1 SQLite
    let release!: () => void;
    const prev = this.txChain;
    this.txChain = new Promise<void>((resolve) => {
      release = resolve;
    });
    await prev;

    const results: D1Result<T>[] = [];
    this.sqlite.exec('BEGIN IMMEDIATE');
    try {
      for (const stmt of statements) {
        const res = await stmt.all<T>();
        results.push(res);
      }
      this.sqlite.exec('COMMIT');
      return results;
    } catch (err) {
      try {
        this.sqlite.exec('ROLLBACK');
      } catch {
        // already rolled back
      }
      throw err;
    } finally {
      release();
    }
  }

  async exec(query: string): Promise<D1ExecResult> {
    this.sqlite.exec(query);
    return { count: 1, duration: 0 };
  }

  withSession(): D1DatabaseSession {
    throw new Error('withSession not implemented in mock');
  }

  async dump(): Promise<ArrayBuffer> {
    throw new Error('dump not implemented in mock');
  }

  close(): void {
    this.sqlite.close();
  }
}

export function createTestD1(): SqliteD1Mock {
  return new SqliteD1Mock();
}
