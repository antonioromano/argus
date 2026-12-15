import type { DbPage, DbTableDetail } from '@argus/shared';
import { ToolError, textResult, type ToolDef, type ToolResult } from './protocol.js';
import type { McpCaller } from './tools.js';
import { AgentDbError, type AgentDataSource, type AgentDbService, type AgentDescribe, type AgentRunResult } from '../db/AgentDbService.js';
import { formatAgentRows } from '../db/agentResult.js';

type AgentDb = Pick<AgentDbService, 'list' | 'describe' | 'query' | 'execute'>;

/** Appended to the MCP initialize instructions while the Databases beta is on (F13). */
export const DB_TOOLS_INSTRUCTIONS = ' db_list, db_describe, db_query and db_execute reach the databases the user opened to agents.';

const NO_SOURCES = 'No data sources are open to agents. The user can turn on Agent access for a data source in Argus.';
const BAD_SOURCE = 'dataSource must be a data source id from db_list';

const READ_ONLY = { readOnlyHint: true, openWorldHint: false };
const DATA_SOURCE = { type: 'string', description: 'A data source id from db_list.' };
const SQL = { type: 'string', description: 'One SQL statement.' };

function dataSourceArg(args: Record<string, unknown>): string {
  const v = args.dataSource;
  if (typeof v !== 'string') throw new ToolError(BAD_SOURCE);
  return v;
}

function nameArg(args: Record<string, unknown>, key: 'schema' | 'table'): string | undefined {
  const v = args[key];
  if (v === undefined || v === null) return undefined;
  if (typeof v !== 'string') throw new ToolError(`${key} must be a string`);
  return v;
}

/**
 * The service owns every check (beta, agent access, approval, limits) and redacts its errors:
 * an AgentDbError is the agent's to read, anything else stays an opaque internal error.
 */
async function guarded(work: () => ToolResult | Promise<ToolResult>): Promise<ToolResult> {
  try {
    return await work();
  } catch (err) {
    if (err instanceof AgentDbError) throw new ToolError(err.message);
    throw err;
  }
}

/** Only the fields an agent may see, whatever else the object carries. */
const pick = (d: AgentDataSource): AgentDataSource => ({
  id: d.id, name: d.name, engine: d.engine, color: d.color, access: d.access, writesNeedApproval: d.writesNeedApproval,
});

function listResult(sources: AgentDataSource[]): ToolResult {
  const dataSources = sources.map(pick);
  const text = dataSources.length === 0
    ? NO_SOURCES
    : dataSources.map((d) =>
      `${d.id}  ${d.name}  ${d.engine}  ${d.color}  ${d.access}${d.writesNeedApproval ? '  (writes need approval)' : ''}`).join('\n');
  return textResult(text, { dataSources });
}

function pageLines<T>(page: DbPage<T>, line: (item: T) => string, what: string): string[] {
  const lines = page.items.length === 0 ? ['None.'] : page.items.map(line);
  if (page.hasMore) lines.push(`More ${what} exist; only the first ${page.items.length} are shown.`);
  return lines;
}

function tableLines(schema: string, table: string, d: DbTableDetail): string[] {
  const lines = [`Table ${schema}.${table}${d.engine ? ` (${d.engine})` : ''}`, 'Columns:'];
  for (const c of d.columns) {
    const parts = [c.name, c.type, c.nullable ? 'NULL' : 'NOT NULL'];
    if (c.primaryKey) parts.push('PRIMARY KEY');
    if (c.defaultValue !== null) parts.push(`DEFAULT ${c.defaultValue}`);
    if (c.autoIncrement) parts.push('AUTO_INCREMENT');
    if (c.generated) parts.push('GENERATED');
    lines.push(parts.join('  '));
  }
  lines.push('Indexes:');
  if (d.indexes.length === 0) lines.push('None.');
  for (const i of d.indexes) lines.push(`${i.name}${i.unique ? '  UNIQUE' : ''}  (${i.columns.join(', ')})`);
  lines.push('Foreign keys:');
  if (d.foreignKeys.length === 0) lines.push('None.');
  for (const f of d.foreignKeys) {
    lines.push(`${f.name}  (${f.columns.join(', ')}) → ${f.refSchema}.${f.refTable} (${f.refColumns.join(', ')})`);
  }
  return lines;
}

function describeResult(d: AgentDescribe): ToolResult {
  let lines: string[];
  if (d.level === 'schemas') {
    lines = ['Schemas:', ...pageLines(d.schemas, (s) => (s.system ? `${s.name}  (system)` : s.name), 'schemas')];
  } else if (d.level === 'objects') {
    lines = [
      `Tables in ${d.schema}:`, ...pageLines(d.tables, (o) => o.name, 'tables'),
      `Views in ${d.schema}:`, ...pageLines(d.views, (o) => o.name, 'views'),
    ];
  } else {
    lines = tableLines(d.schema, d.table, d.detail);
  }
  return textResult(lines.join('\n'), d as unknown as Record<string, unknown>);
}

/** Rows as capped TSV (structuredContent leaves the rows out so they aren't sent twice), or the write's outcome. */
function runResult(r: AgentRunResult): ToolResult {
  if (r.kind === 'rows') {
    return textResult(`${formatAgentRows(r)}\n(${r.elapsedMs} ms)`, {
      columns: r.columns, rowCount: r.rowCount, more: r.more, cutCells: r.cutCells,
    });
  }
  return textResult(`OK, ${r.affectedRows} rows affected.${r.info ? ` ${r.info}` : ''}`);
}

/**
 * The MCP db tools (Databases beta): thin adapters over AgentDbService. `agent` is read at call
 * time (the wiring is built later in index.ts); `isEnabled` hides all four while the beta is off.
 * `sql` is passed through as given: the service rejects a missing, non-string or too-long one.
 */
export function createDbMcpTools(agent: () => AgentDb, isEnabled: () => boolean): ToolDef<McpCaller>[] {
  return [
    {
      name: 'db_list',
      title: 'List data sources',
      description: 'Data sources the user opened to agents in Argus, with your access (read or readwrite). Pass an id from here as dataSource to the other db_ tools.',
      inputSchema: { type: 'object', properties: {}, additionalProperties: false },
      annotations: READ_ONLY,
      enabled: isEnabled,
      instructions: DB_TOOLS_INSTRUCTIONS,
      run: async () => guarded(() => listResult(agent().list())),
    },
    {
      name: 'db_describe',
      title: 'Describe a data source',
      description: 'Schemas of a data source; with schema, its tables and views; with schema and table, its columns, indexes and foreign keys.',
      inputSchema: {
        type: 'object',
        properties: { dataSource: DATA_SOURCE, schema: { type: 'string' }, table: { type: 'string' } },
        required: ['dataSource'],
        additionalProperties: false,
      },
      annotations: READ_ONLY,
      enabled: isEnabled,
      run: async (args, caller) => {
        const id = dataSourceArg(args);
        const schema = nameArg(args, 'schema');
        const table = nameArg(args, 'table');
        return guarded(async () => describeResult(await agent().describe(caller, id, schema, table)));
      },
    },
    {
      name: 'db_query',
      title: 'Run a read query',
      description: 'Run one SQL statement that only reads data (SELECT, SHOW, EXPLAIN…). Returns at most 200 rows as tab-separated text; long values are cut. Stops after 60 s.',
      inputSchema: {
        type: 'object', properties: { dataSource: DATA_SOURCE, sql: SQL }, required: ['dataSource', 'sql'], additionalProperties: false,
      },
      annotations: READ_ONLY,
      enabled: isEnabled,
      run: async (args, caller) => {
        const id = dataSourceArg(args);
        return guarded(async () => runResult(await agent().query(caller, id, args.sql as string)));
      },
    },
    {
      name: 'db_execute',
      title: 'Run a write statement',
      description: 'Run one SQL statement that changes data or schema. Needs readwrite access. On a prod data source the user must approve it in Argus first: the call waits until they run or deny it (up to 10 minutes). Stops after 60 s once it runs.',
      inputSchema: {
        type: 'object', properties: { dataSource: DATA_SOURCE, sql: SQL }, required: ['dataSource', 'sql'], additionalProperties: false,
      },
      annotations: { readOnlyHint: false, destructiveHint: true, openWorldHint: false },
      enabled: isEnabled,
      run: async (args, caller) => {
        const id = dataSourceArg(args);
        return guarded(async () => runResult(await agent().execute(caller, id, args.sql as string)));
      },
    },
  ];
}
