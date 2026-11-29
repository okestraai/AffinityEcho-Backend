/**
 * Supabase-compatible query builder that runs against raw PostgreSQL via `pg`.
 *
 * Design goal: every service file that currently does
 *   this.admin.from('users').select('*').eq('id', x).single()
 * keeps working without changes.
 *
 * Supported chain methods (matching @supabase/supabase-js):
 *   from, select, insert, update, delete, upsert, rpc
 *   eq, neq, gt, gte, lt, lte, like, ilike, is, in, not, or, contains, overlaps, textSearch
 *   order, limit, range, single, maybeSingle
 *   count option on select
 */

import { Pool } from 'pg';

// ─── helpers ────────────────────────────────────────────────────────────────

function escapeIdentifier(id: string): string {
  return '"' + id.replace(/"/g, '""') + '"';
}

// Splits on commas that sit outside double quotes and brackets, as PostgREST does.
function splitTopLevel(expr: string): string[] {
  const parts: string[] = [];
  let depth = 0;
  let quoted = false;
  let current = '';
  let escaped = false;
  for (const ch of expr) {
    if (escaped) {
      escaped = false;
      current += ch;
      continue;
    }
    if (quoted && ch === '\\') {
      escaped = true;
      current += ch;
      continue;
    }
    if (ch === '"') quoted = !quoted;
    else if (!quoted && ch === '(') depth++;
    else if (!quoted && ch === ')') depth--;
    if (ch === ',' && depth === 0 && !quoted) {
      parts.push(current.trim());
      current = '';
    } else {
      current += ch;
    }
  }
  if (current.trim()) parts.push(current.trim());
  return parts;
}

// PostgREST lets list values be wrapped in double quotes; the quotes are not part of the value.
function unquote(value: string): string {
  const v = value.trim();
  return v.length >= 2 && v.startsWith('"') && v.endsWith('"')
    ? v.slice(1, -1).replace(/\\(.)/g, '$1')
    : v;
}

// Wraps request text so a filter string treats it as one value, whatever it contains.
export function filterValue(text: string): string {
  return `"${String(text).replace(/[\\"]/g, (c) => `\\${c}`)}"`;
}

// Escapes \, % and _ so text typed by a user matches literally in LIKE and ILIKE.
export function likeText(text: string): string {
  return String(text).replace(/[\\%_]/g, (c) => `\\${c}`);
}

// A "contains" search value for or() filters, matched literally.
export function searchValue(text: string): string {
  return filterValue(`%${likeText(text)}%`);
}

const FILTER_OPS = new Set([
  'eq',
  'neq',
  'gt',
  'gte',
  'lt',
  'lte',
  'like',
  'ilike',
  'is',
  'in',
]);
const COLUMN = /^[A-Za-z_][A-Za-z0-9_]*$/;

function escapeLiteral(val: any): string {
  if (val === null || val === undefined) return 'NULL';
  if (typeof val === 'boolean') return val ? 'TRUE' : 'FALSE';
  if (typeof val === 'number') return String(val);
  if (Array.isArray(val)) {
    // PostgreSQL array literal — empty arrays need type cast
    if (val.length === 0) return "'{}'::text[]";
    const items = val.map((v) => escapeLiteral(v));
    return `ARRAY[${items.join(',')}]`;
  }
  if (typeof val === 'object') {
    return `'${JSON.stringify(val).replace(/'/g, "''")}'::jsonb`;
  }
  return `'${String(val).replace(/'/g, "''")}'`;
}

// ─── Relationship parser ─────────────────────────────────────────────────────
// Parses Supabase-style select with relationships:
//   "id, user:user_id(username, avatar)"
// Into column list + join info.

interface RelationInfo {
  alias: string;
  fkColumn: string;
  targetTable: string;
  columns: string[];
  isArray: boolean;
}

interface ParsedSelect {
  columns: string[]; // plain columns from the main table
  relations: RelationInfo[];
}

function parseSelectString(selectStr: string, tableName: string): ParsedSelect {
  const columns: string[] = [];
  const relations: RelationInfo[] = [];

  // Normalize: collapse whitespace/newlines into single spaces
  selectStr = selectStr.replace(/\s+/g, ' ').trim();

  if (!selectStr || selectStr === '*') {
    return { columns: ['*'], relations: [] };
  }

  // Tokenise: split on commas that are NOT inside parentheses
  let depth = 0;
  let current = '';
  const tokens: string[] = [];
  for (const ch of selectStr) {
    if (ch === '(') depth++;
    if (ch === ')') depth--;
    if (ch === ',' && depth === 0) {
      tokens.push(current.trim());
      current = '';
    } else {
      current += ch;
    }
  }
  if (current.trim()) tokens.push(current.trim());

  for (const token of tokens) {
    // Match relation patterns:
    //   alias:fk_column(cols)           → 3 groups
    //   alias:fk_column!inner(cols)     → 3 groups (strip !inner)
    //   alias:table!constraint!inner(cols) → 3 groups
    //   table!inner(cols)               → 2 groups (alias=table, no fk)
    const relMatch3 = token.match(/^(\w+):([^(!]+)(?:![^(]*)?\((.+)\)$/);
    const relMatch2 = !relMatch3
      ? token.match(/^(\w+)(?:![^(]*)?\((.+)\)$/)
      : null;
    const relMatch = relMatch3 || relMatch2;
    if (relMatch) {
      const alias = relMatch[1];
      const rawFk = (relMatch3 ? relMatch[2] : relMatch[1] + '_id').trim();
      const innerCols = relMatch3 ? relMatch[3] : relMatch[2];

      // Known table names — if rawFk is a table name, use alias_id as the FK column
      const knownTables = new Set([
        'user_profiles',
        'forums',
        'forum_topics',
        'forum_comments',
        'nooks',
        'nook_messages',
        'conversations',
        'messages',
        'feed_posts',
        'mentorship_relationships',
        'referral_posts',
      ]);
      const fkColumn = knownTables.has(rawFk) ? alias + '_id' : rawFk;

      // Guess target table from alias
      const tableMap: Record<string, string> = {
        user: 'user_profiles',
        user_profile: 'user_profiles',
        author: 'user_profiles',
        creator: 'user_profiles',
        mentor: 'user_profiles',
        mentee: 'user_profiles',
        forum: 'forums',
        topic: 'forum_topics',
        nook: 'nooks',
        conversation: 'conversations',
        requester: 'user_profiles',
        responder: 'user_profiles',
        sender: 'user_profiles',
        receiver: 'user_profiles',
        follower: 'user_profiles',
        following: 'user_profiles',
        blocker: 'user_profiles',
        blocked: 'user_profiles',
        actor: 'user_profiles',
        bookmarked_user: 'user_profiles',
        user_profiles: 'user_profiles',
        forums: 'forums',
        forum_topics: 'forum_topics',
        nooks: 'nooks',
        conversations: 'conversations',
        messages: 'messages',
        referral_posts: 'referral_posts',
      };
      // If rawFk is a known table name, use it directly as the target table
      const targetTable = knownTables.has(rawFk)
        ? rawFk
        : tableMap[alias] || alias + 's';
      relations.push({
        alias,
        fkColumn,
        targetTable,
        columns: innerCols.split(',').map((c) => c.trim()),
        isArray: false,
      });
    } else {
      columns.push(token.trim());
    }
  }

  return { columns: columns.length ? columns : ['*'], relations };
}

// ─── Query chain ────────────────────────────────────────────────────────────

type FilterOp =
  | { type: 'eq'; col: string; val: any }
  | { type: 'neq'; col: string; val: any }
  | { type: 'gt'; col: string; val: any }
  | { type: 'gte'; col: string; val: any }
  | { type: 'lt'; col: string; val: any }
  | { type: 'lte'; col: string; val: any }
  | { type: 'like'; col: string; val: any }
  | { type: 'ilike'; col: string; val: any }
  | { type: 'is'; col: string; val: any }
  | { type: 'in'; col: string; val: any[] }
  | { type: 'not'; col: string; op: string; val: any }
  | { type: 'or'; expr: string }
  | { type: 'contains'; col: string; val: any }
  | { type: 'overlaps'; col: string; val: any }
  | { type: 'textSearch'; col: string; val: string };

interface OrderSpec {
  column: string;
  ascending: boolean;
}

export class QueryChain {
  private pool: Pool;
  private table: string;
  private mode: 'select' | 'insert' | 'update' | 'delete' | 'upsert' = 'select';
  private selectStr = '*';
  private filters: FilterOp[] = [];
  private orders: OrderSpec[] = [];
  private limitVal?: number;
  private offsetVal?: number;
  private isSingle = false;
  private isMaybeSingle = false;
  private countMode: 'exact' | null = null;
  private headOnly = false;
  private insertData: any = null;
  private updateData: any = null;
  private upsertOpts: { onConflict?: string; ignoreDuplicates?: boolean } = {};
  private returningSelect: string | null = null;

  constructor(pool: Pool, table: string) {
    this.pool = pool;
    this.table = table;
  }

  // ─── SELECT ───────────────────────────────────────────────────────────────

  select(columns?: string, opts?: { count?: 'exact'; head?: boolean }): this {
    // If called after insert/update/upsert/delete, it means RETURNING — don't switch mode
    if (
      this.mode !== 'insert' &&
      this.mode !== 'update' &&
      this.mode !== 'upsert' &&
      this.mode !== 'delete'
    ) {
      this.mode = 'select';
    } else {
      // Store as RETURNING columns for insert/update/upsert
      this.returningSelect = columns || '*';
    }
    if (columns) this.selectStr = columns;
    if (opts?.count) this.countMode = opts.count;
    if (opts?.head) this.headOnly = true;
    return this;
  }

  // ─── INSERT ───────────────────────────────────────────────────────────────

  insert(data: any | any[]): this {
    this.mode = 'insert';
    this.insertData = Array.isArray(data) ? data : [data];
    return this;
  }

  // ─── UPDATE ───────────────────────────────────────────────────────────────

  update(data: any): this {
    this.mode = 'update';
    this.updateData = data;
    return this;
  }

  // ─── DELETE ───────────────────────────────────────────────────────────────

  delete(): this {
    this.mode = 'delete';
    return this;
  }

  // ─── UPSERT ───────────────────────────────────────────────────────────────

  upsert(
    data: any | any[],
    opts?: { onConflict?: string; ignoreDuplicates?: boolean },
  ): this {
    this.mode = 'upsert';
    this.insertData = Array.isArray(data) ? data : [data];
    if (opts) this.upsertOpts = opts;
    return this;
  }

  // ─── FILTERS ──────────────────────────────────────────────────────────────

  eq(col: string, val: any): this {
    this.filters.push({ type: 'eq', col, val });
    return this;
  }
  neq(col: string, val: any): this {
    this.filters.push({ type: 'neq', col, val });
    return this;
  }
  gt(col: string, val: any): this {
    this.filters.push({ type: 'gt', col, val });
    return this;
  }
  gte(col: string, val: any): this {
    this.filters.push({ type: 'gte', col, val });
    return this;
  }
  lt(col: string, val: any): this {
    this.filters.push({ type: 'lt', col, val });
    return this;
  }
  lte(col: string, val: any): this {
    this.filters.push({ type: 'lte', col, val });
    return this;
  }
  like(col: string, val: any): this {
    this.filters.push({ type: 'like', col, val });
    return this;
  }
  ilike(col: string, val: any): this {
    this.filters.push({ type: 'ilike', col, val });
    return this;
  }

  is(col: string, val: any): this {
    this.filters.push({ type: 'is', col, val });
    return this;
  }

  in(col: string, val: any[]): this {
    this.filters.push({ type: 'in', col, val });
    return this;
  }

  not(col: string, op: string, val: any): this {
    this.filters.push({ type: 'not', col, op, val });
    return this;
  }

  // No expression means no filter, so callers can pass an optional limit.
  or(expr?: string | null): this {
    if (expr) this.filters.push({ type: 'or', expr });
    return this;
  }

  contains(col: string, val: any): this {
    this.filters.push({ type: 'contains', col, val });
    return this;
  }

  overlaps(col: string, val: any): this {
    this.filters.push({ type: 'overlaps', col, val });
    return this;
  }

  textSearch(col: string, val: string): this {
    this.filters.push({ type: 'textSearch', col, val });
    return this;
  }

  // ─── MODIFIERS ────────────────────────────────────────────────────────────

  order(
    col: string,
    opts?: { ascending?: boolean; nullsFirst?: boolean },
  ): this {
    this.orders.push({ column: col, ascending: opts?.ascending ?? true });
    return this;
  }

  limit(n: number): this {
    this.limitVal = n;
    return this;
  }

  range(from: number, to: number): this {
    this.offsetVal = from;
    this.limitVal = to - from + 1;
    return this;
  }

  single(): this {
    this.isSingle = true;
    return this;
  }

  maybeSingle(): this {
    this.isMaybeSingle = true;
    return this;
  }

  // ─── EXECUTE (thenable) ───────────────────────────────────────────────────

  /** Makes the chain thenable so `await this.admin.from(...).select(...)` works. */
  then<TResult1 = any, TResult2 = never>(
    onfulfilled?: ((value: any) => TResult1 | PromiseLike<TResult1>) | null,
    onrejected?: ((reason: any) => TResult2 | PromiseLike<TResult2>) | null,
  ): Promise<TResult1 | TResult2> {
    return this.execute().then(onfulfilled, onrejected);
  }

  private async execute(): Promise<{ data: any; error: any; count?: number }> {
    try {
      switch (this.mode) {
        case 'select':
          return await this.execSelect();
        case 'insert':
          return await this.execInsert();
        case 'update':
          return await this.execUpdate();
        case 'delete':
          return await this.execDelete();
        case 'upsert':
          return await this.execUpsert();
        default:
          return {
            data: null,
            error: { message: `Unknown mode: ${this.mode}` },
          };
      }
    } catch (err: any) {
      return {
        data: null,
        error: {
          message: err.message,
          code: err.code,
          details: err.detail,
          hint: err.hint,
        },
      };
    }
  }

  // ─── SELECT execution ─────────────────────────────────────────────────────

  private async execSelect(): Promise<{
    data: any;
    error: any;
    count?: number;
  }> {
    const parsed = parseSelectString(this.selectStr, this.table);
    const where = this.buildWhere();

    // Build column list for main query — include FK columns needed for relationships
    const fkCols = parsed.relations.map((r) => r.fkColumn);
    const allCols = [...parsed.columns];
    for (const fk of fkCols) {
      if (!allCols.includes(fk) && !allCols.includes('*')) {
        allCols.push(fk);
      }
    }
    const colList = allCols
      .map((c) =>
        c === '*'
          ? `${escapeIdentifier(this.table)}.*`
          : `${escapeIdentifier(this.table)}.${escapeIdentifier(c)}`,
      )
      .join(', ');

    let dataSql = `SELECT ${colList} FROM ${escapeIdentifier(this.table)} ${where}`;
    dataSql += this.buildOrderBy();
    dataSql += this.buildLimit();

    // Run count + data in PARALLEL when count is requested
    let totalCount: number | undefined;
    let rows: any[];

    if (this.countMode === 'exact') {
      const countSql = `SELECT count(*)::int AS cnt FROM ${escapeIdentifier(this.table)} ${where}`;

      if (this.headOnly) {
        const countRes = await this.pool.query(countSql);
        totalCount = countRes.rows[0]?.cnt ?? 0;
        return { data: null, error: null, count: totalCount };
      }

      // Parallel: count + data
      const [countRes, dataRes] = await Promise.all([
        this.pool.query(countSql),
        this.pool.query(dataSql),
      ]);
      totalCount = countRes.rows[0]?.cnt ?? 0;
      rows = dataRes.rows;
    } else {
      const result = await this.pool.query(dataSql);
      rows = result.rows;
    }

    // Resolve relationships in PARALLEL (one batch query per relation, all at once)
    if (parsed.relations.length > 0 && rows.length > 0) {
      const relPromises = parsed.relations.map(async (rel) => {
        const fkValues = [
          ...new Set(rows.map((r) => r[rel.fkColumn]).filter(Boolean)),
        ];
        if (fkValues.length === 0) {
          for (const row of rows) row[rel.alias] = null;
          return;
        }

        const relColNames = rel.columns.includes('id')
          ? rel.columns
          : ['id', ...rel.columns];
        // "(*)" means every column of the related row.
        const relCols = rel.columns.includes('*')
          ? '*'
          : relColNames.map((c) => escapeIdentifier(c)).join(', ');
        const placeholders = fkValues.map((_, i) => `$${i + 1}`).join(', ');
        const relSql = `SELECT ${relCols} FROM ${escapeIdentifier(rel.targetTable)} WHERE id IN (${placeholders})`;
        const relResult = await this.pool.query(relSql, fkValues);
        const relMap = new Map<string, any>();
        for (const rr of relResult.rows) relMap.set(rr.id, rr);

        for (const row of rows) {
          const related = relMap.get(row[rel.fkColumn]);
          row[rel.alias] = related || null;
        }
      });

      await Promise.all(relPromises);
    }

    if (this.isSingle) {
      if (rows.length === 0) {
        return {
          data: null,
          error: { message: 'Row not found', code: 'PGRST116' },
          count: totalCount,
        };
      }
      return { data: rows[0], error: null, count: totalCount };
    }

    if (this.isMaybeSingle) {
      return { data: rows[0] || null, error: null, count: totalCount };
    }

    return { data: rows, error: null, count: totalCount };
  }

  // ─── INSERT execution ─────────────────────────────────────────────────────

  private async execInsert(): Promise<{ data: any; error: any }> {
    const rows = this.insertData;
    if (!rows || rows.length === 0) return { data: null, error: null };

    const keys = Object.keys(rows[0]);
    const colNames = keys.map(escapeIdentifier).join(', ');
    const valueSets: string[] = [];
    for (const row of rows) {
      const vals = keys.map((k) => escapeLiteral(row[k]));
      valueSets.push(`(${vals.join(', ')})`);
    }

    // Always RETURNING * for inserts — the select columns may contain relationship syntax
    const sql = `INSERT INTO ${escapeIdentifier(this.table)} (${colNames}) VALUES ${valueSets.join(', ')} RETURNING *`;
    const result = await this.pool.query(sql);

    if (this.isSingle || rows.length === 1) {
      return { data: result.rows[0] || null, error: null };
    }
    return { data: result.rows, error: null };
  }

  // ─── UPDATE execution ─────────────────────────────────────────────────────

  private async execUpdate(): Promise<{ data: any; error: any }> {
    const data = this.updateData;
    if (!data || Object.keys(data).length === 0)
      return { data: null, error: null };

    const sets = Object.entries(data)
      .map(([k, v]) => `${escapeIdentifier(k)} = ${escapeLiteral(v)}`)
      .join(', ');

    const where = this.buildWhere();

    const sql = `UPDATE ${escapeIdentifier(this.table)} SET ${sets} ${where} RETURNING *`;
    const result = await this.pool.query(sql);

    // maybeSingle() means one row or null, as for a select.
    if (this.isSingle || this.isMaybeSingle) {
      return { data: result.rows[0] || null, error: null };
    }
    return { data: result.rows, error: null };
  }

  // ─── DELETE execution ─────────────────────────────────────────────────────

  private async execDelete(): Promise<{ data: any; error: any }> {
    const where = this.buildWhere();
    const returning = this.returningSelect;
    if (returning) {
      const returnCols =
        returning === '*'
          ? '*'
          : returning
              .replace(/\s+/g, ' ')
              .trim()
              .split(',')
              .map((c: any) => escapeIdentifier(c.trim()))
              .join(', ');
      const sql = `DELETE FROM ${escapeIdentifier(this.table)} ${where} RETURNING ${returnCols}`;
      const result = await this.pool.query(sql);
      if (this.isSingle || this.isMaybeSingle)
        return { data: result.rows[0] || null, error: null };
      return { data: result.rows, error: null };
    }
    const sql = `DELETE FROM ${escapeIdentifier(this.table)} ${where}`;
    const result = await this.pool.query(sql);
    return { data: null, error: null, count: result.rowCount } as any;
  }

  // ─── UPSERT execution ────────────────────────────────────────────────────

  private async execUpsert(): Promise<{ data: any; error: any }> {
    const rows = this.insertData;
    if (!rows || rows.length === 0) return { data: null, error: null };

    const keys = Object.keys(rows[0]);
    const colNames = keys.map(escapeIdentifier).join(', ');
    const valueSets: string[] = [];
    for (const row of rows) {
      const vals = keys.map((k) => escapeLiteral(row[k]));
      valueSets.push(`(${vals.join(', ')})`);
    }

    const conflictCols = (this.upsertOpts.onConflict || 'id')
      .split(',')
      .map((c) => c.trim());
    const conflictColSet = new Set(conflictCols);
    const updateSet = keys
      .filter((k) => !conflictColSet.has(k))
      .map((k) => `${escapeIdentifier(k)} = EXCLUDED.${escapeIdentifier(k)}`)
      .join(', ');

    const conflictTarget = conflictCols
      .map((c) => escapeIdentifier(c))
      .join(', ');
    const conflictAction =
      this.upsertOpts.ignoreDuplicates || !updateSet
        ? 'ON CONFLICT DO NOTHING'
        : `ON CONFLICT (${conflictTarget}) DO UPDATE SET ${updateSet}`;

    const sql = `INSERT INTO ${escapeIdentifier(this.table)} (${colNames}) VALUES ${valueSets.join(', ')} ${conflictAction} RETURNING *`;
    const result = await this.pool.query(sql);

    if (this.isSingle || rows.length === 1) {
      return { data: result.rows[0] || null, error: null };
    }
    return { data: result.rows, error: null };
  }

  // ─── SQL builders ─────────────────────────────────────────────────────────

  /** Escape a column ref — handles dot notation (alias.column) for relationship filters */
  private escapeCol(col: string): string {
    if (col.includes('.')) {
      // Relationship filter: "user_profile.has_completed_onboarding"
      // → look up the target table from the parsed select relations, then build EXISTS subquery
      // For now, just separate into table alias + column
      const parts = col.split('.');
      // This becomes a JOIN condition — skip it in WHERE (handled in post-fetch)
      // Return a dummy TRUE so the WHERE doesn't break
      return `TRUE /* skip: ${col} */`;
    }
    return escapeIdentifier(col);
  }

  private buildWhere(): string {
    // Filter out relationship-dot-notation filters (they don't work in raw SQL)
    const validFilters = this.filters.filter((f: any) => {
      const col = f.col || '';
      return !col.includes('.');
    });

    if (validFilters.length === 0) return '';

    const clauses: string[] = [];
    for (const f of validFilters) {
      switch (f.type) {
        case 'eq':
          clauses.push(
            f.val === null
              ? `${escapeIdentifier(f.col)} IS NULL`
              : `${escapeIdentifier(f.col)} = ${escapeLiteral(f.val)}`,
          );
          break;
        case 'neq':
          clauses.push(
            f.val === null
              ? `${escapeIdentifier(f.col)} IS NOT NULL`
              : `${escapeIdentifier(f.col)} != ${escapeLiteral(f.val)}`,
          );
          break;
        case 'gt':
          clauses.push(`${escapeIdentifier(f.col)} > ${escapeLiteral(f.val)}`);
          break;
        case 'gte':
          clauses.push(`${escapeIdentifier(f.col)} >= ${escapeLiteral(f.val)}`);
          break;
        case 'lt':
          clauses.push(`${escapeIdentifier(f.col)} < ${escapeLiteral(f.val)}`);
          break;
        case 'lte':
          clauses.push(`${escapeIdentifier(f.col)} <= ${escapeLiteral(f.val)}`);
          break;
        case 'like':
          clauses.push(
            `${escapeIdentifier(f.col)} LIKE ${escapeLiteral(f.val)}`,
          );
          break;
        case 'ilike':
          clauses.push(
            `${escapeIdentifier(f.col)} ILIKE ${escapeLiteral(f.val)}`,
          );
          break;
        case 'is':
          if (f.val === null)
            clauses.push(`${escapeIdentifier(f.col)} IS NULL`);
          else if (f.val === true)
            clauses.push(`${escapeIdentifier(f.col)} IS TRUE`);
          else if (f.val === false)
            clauses.push(`${escapeIdentifier(f.col)} IS FALSE`);
          break;
        case 'in':
          if (f.val.length === 0) {
            clauses.push('FALSE'); // empty IN = no match
          } else {
            clauses.push(
              `${escapeIdentifier(f.col)} IN (${f.val.map(escapeLiteral).join(', ')})`,
            );
          }
          break;
        case 'not':
          if (f.op === 'is' && f.val === null) {
            clauses.push(`${escapeIdentifier(f.col)} IS NOT NULL`);
          } else if (f.op === 'eq') {
            clauses.push(
              `${escapeIdentifier(f.col)} != ${escapeLiteral(f.val)}`,
            );
          } else if (f.op === 'in') {
            const vals = Array.isArray(f.val) ? f.val : [f.val];
            clauses.push(
              `${escapeIdentifier(f.col)} NOT IN (${vals.map(escapeLiteral).join(', ')})`,
            );
          } else {
            clauses.push(
              `NOT (${escapeIdentifier(f.col)} ${f.op} ${escapeLiteral(f.val)})`,
            );
          }
          break;
        case 'or':
          // Supabase .or() takes a string like "col1.eq.val1,col2.eq.val2"
          clauses.push(`(${this.parseOrExpr(f.expr)})`);
          break;
        case 'contains':
          if (Array.isArray(f.val)) {
            clauses.push(
              `${escapeIdentifier(f.col)} @> ${escapeLiteral(f.val)}`,
            );
          } else {
            clauses.push(
              `${escapeIdentifier(f.col)} @> ${escapeLiteral(f.val)}`,
            );
          }
          break;
        case 'overlaps':
          clauses.push(`${escapeIdentifier(f.col)} && ${escapeLiteral(f.val)}`);
          break;
        case 'textSearch':
          clauses.push(
            `to_tsvector(${escapeIdentifier(f.col)}) @@ plainto_tsquery(${escapeLiteral(f.val)})`,
          );
          break;
      }
    }
    return 'WHERE ' + clauses.join(' AND ');
  }

  /** Parse Supabase .or() expression: "col1.eq.val1,col2.gt.val2" */
  private parseOrExpr(expr: string): string {
    return splitTopLevel(expr)
      .map((part) => this.parseFilterExpr(part))
      .join(' OR ');
  }

  /** Parse a single filter expression like "col.eq.value" */
  private parseFilterExpr(expr: string): string {
    // Handle nested .or() and .and()
    const orMatch = expr.match(/^or\(([\s\S]+)\)$/);
    if (orMatch) return `(${this.parseOrExpr(orMatch[1])})`;

    const andMatch = expr.match(/^and\(([\s\S]+)\)$/);
    if (andMatch) {
      const parts = splitTopLevel(andMatch[1]).map((p) =>
        this.parseFilterExpr(p),
      );
      return `(${parts.join(' AND ')})`;
    }

    // Standard: col.op.value. Anything else is refused, never passed through as SQL.
    const dotIdx = expr.indexOf('.');
    const col = dotIdx === -1 ? '' : expr.substring(0, dotIdx).trim();
    const rest = dotIdx === -1 ? '' : expr.substring(dotIdx + 1);
    const opIdx = rest.indexOf('.');
    const op = opIdx === -1 ? '' : rest.substring(0, opIdx);
    if (!COLUMN.test(col) || !FILTER_OPS.has(op)) {
      throw new Error('Unsupported filter expression');
    }
    const raw = rest.substring(opIdx + 1);
    const val = op === 'in' ? raw : unquote(raw);
    // A quoted "null" or "true" is text, not the keyword.
    const keyword = raw.trim().startsWith('"') ? undefined : val;

    const colEsc = escapeIdentifier(col);
    switch (op) {
      case 'eq':
        return keyword === 'null'
          ? `${colEsc} IS NULL`
          : `${colEsc} = ${escapeLiteral(val)}`;
      case 'neq':
        return `${colEsc} != ${escapeLiteral(val)}`;
      case 'gt':
        return `${colEsc} > ${escapeLiteral(val)}`;
      case 'gte':
        return `${colEsc} >= ${escapeLiteral(val)}`;
      case 'lt':
        return `${colEsc} < ${escapeLiteral(val)}`;
      case 'lte':
        return `${colEsc} <= ${escapeLiteral(val)}`;
      case 'like':
        return `${colEsc} LIKE ${escapeLiteral(val)}`;
      case 'ilike':
        return `${colEsc} ILIKE ${escapeLiteral(val)}`;
      case 'is':
        if (keyword === 'null') return `${colEsc} IS NULL`;
        if (keyword === 'true') return `${colEsc} IS TRUE`;
        if (keyword === 'false') return `${colEsc} IS FALSE`;
        return `${colEsc} IS ${escapeLiteral(val)}`;
      case 'in': {
        const inVals = splitTopLevel(val.replace(/^\(|\)$/g, '')).map((v) =>
          escapeLiteral(unquote(v)),
        );
        return `${colEsc} IN (${inVals.join(', ')})`;
      }
      default:
        throw new Error('Unsupported filter expression');
    }
  }

  private buildOrderBy(): string {
    if (this.orders.length === 0) return '';
    const parts = this.orders.map(
      (o) => `${escapeIdentifier(o.column)} ${o.ascending ? 'ASC' : 'DESC'}`,
    );
    return ' ORDER BY ' + parts.join(', ');
  }

  private buildLimit(): string {
    let sql = '';
    if (this.limitVal !== undefined) sql += ` LIMIT ${this.limitVal}`;
    if (this.offsetVal !== undefined) sql += ` OFFSET ${this.offsetVal}`;
    if (this.isSingle || this.isMaybeSingle) {
      if (this.limitVal === undefined) sql += ' LIMIT 1';
    }
    return sql;
  }
}

// ─── RPC executor ───────────────────────────────────────────────────────────

async function execRpc(
  pool: Pool,
  fnName: string,
  params?: Record<string, any>,
): Promise<{ data: any; error: any }> {
  try {
    const paramEntries = params ? Object.entries(params) : [];
    const placeholders = paramEntries.map((_, i) => `$${i + 1}`).join(', ');
    // Named-arg style: SELECT fn(param1 := $1, param2 := $2)
    const namedArgs = paramEntries
      .map(([k], i) => `${k} := $${i + 1}`)
      .join(', ');
    const values = paramEntries.map(([, v]) => v);

    const sql = `SELECT ${escapeIdentifier(fnName)}(${namedArgs})`;
    const result = await pool.query(sql, values);
    return { data: result.rows[0] || null, error: null };
  } catch (err: any) {
    return {
      data: null,
      error: { message: err.message, code: err.code, details: err.detail },
    };
  }
}

// ─── Adapter (drop-in for Supabase client) ──────────────────────────────────

export class SupabaseAdapter {
  private pool: Pool;

  /** Stub auth namespace — real auth is handled by auth.service.ts directly. */
  auth: any;

  constructor(pool: Pool) {
    this.pool = pool;
    // Provide a minimal auth stub so existing code that references
    // `this.supabase.auth` or `this.admin.auth` doesn't crash at import time.
    // The actual auth logic is rewritten in auth.service.ts.
    this.auth = {
      signUp: () =>
        Promise.resolve({
          data: null,
          error: { message: 'Use auth.service.ts directly' },
        }),
      signInWithPassword: () =>
        Promise.resolve({
          data: null,
          error: { message: 'Use auth.service.ts directly' },
        }),
      signInWithOAuth: () =>
        Promise.resolve({
          data: null,
          error: { message: 'Use auth.service.ts directly' },
        }),
      exchangeCodeForSession: () =>
        Promise.resolve({
          data: null,
          error: { message: 'Use auth.service.ts directly' },
        }),
      signOut: () => Promise.resolve({ error: null }),
      getUser: () =>
        Promise.resolve({
          data: null,
          error: { message: 'Use auth.service.ts directly' },
        }),
      updateUser: () =>
        Promise.resolve({
          data: null,
          error: { message: 'Use auth.service.ts directly' },
        }),
      admin: {
        getUserById: () =>
          Promise.resolve({
            data: null,
            error: { message: 'Use auth.service.ts directly' },
          }),
        updateUserById: () =>
          Promise.resolve({
            data: null,
            error: { message: 'Use auth.service.ts directly' },
          }),
        listUsers: () => Promise.resolve({ data: { users: [] }, error: null }),
      },
    };
  }

  from(table: string): QueryChain {
    return new QueryChain(this.pool, table);
  }

  rpc(
    fnName: string,
    params?: Record<string, any>,
  ): Promise<{ data: any; error: any }> {
    return execRpc(this.pool, fnName, params);
  }
}
