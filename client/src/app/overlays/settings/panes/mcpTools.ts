/**
 * What the Argus MCP server offers Claude sessions, as Settings → Argus MCP
 * lists it. The server owns the real definitions (server/src/services/mcp/
 * tools.ts and dbTools.ts); mcpTools.test.ts fails when a tool is added there,
 * renamed or removed without this list following.
 */
export interface McpToolInfo {
  name: string;
  /** What it does, in the user's terms. */
  does: string;
  /** The guard that applies, if any. */
  guard?: string;
}

export const SESSION_TOOLS: readonly McpToolInfo[] = [
  { name: 'start_session', does: 'Start a new session with a prompt, optionally in a new worktree.', guard: 'Opens an approval card first.' },
  { name: 'list_sessions', does: 'List every session with its status, agent, folder, branch and PR.' },
  { name: 'read_session', does: 'Read one session’s status and the last lines of its output.' },
  { name: 'send_input', does: 'Type a message into a session and press Enter.', guard: 'Only sessions it started.' },
  { name: 'stop_session', does: 'Interrupt a session’s current turn.', guard: 'Only sessions it started.' },
];

export const DATABASE_TOOLS: readonly McpToolInfo[] = [
  { name: 'db_list', does: 'List the data sources open to agents, with their access.' },
  { name: 'db_describe', does: 'Describe schemas, tables, columns, indexes and foreign keys.' },
  { name: 'db_query', does: 'Run one read-only statement. Up to 200 rows, stops after 60 s.', guard: 'Read only or Read and write access.' },
  { name: 'db_execute', does: 'Run one statement that changes data or schema.', guard: 'Read and write access; on prod, waits for your approval.' },
];

/** Example requests for the pane's "Try asking" list. */
export const EXAMPLE_PROMPTS: readonly string[] = [
  'Which sessions are waiting for me, and what do they need?',
  'Start a session in a new worktree to fix the failing tests, then tell me when it is done.',
  'Using the orders data source, how many orders were refunded this week?',
  'Describe the tables in the shop schema and draft a migration that adds an index on orders.status.',
];
