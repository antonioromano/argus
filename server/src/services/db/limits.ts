/** Rows per result page; a fetch reads one more (501) only to learn that more exist. */
export const RESULT_PAGE = 500;
/** A text cell longer than this (UTF-8 bytes) is sent as a truncated preview; binary previews hex-encode half of it. */
export const CELL_CAP_BYTES = 65536;
/** Most bytes of rows JSON in one `db:result` emit. */
export const EMIT_CAP_BYTES = 1048576;
/** Per-statement console timeout; also the session's `max_execution_time`. */
export const CONSOLE_TIMEOUT_MS = 60000;
/** An idle console / table-tab session is closed after this long. */
export const SESSION_IDLE_MS = 600000;
export const MAX_STATEMENTS_PER_RUN = 100;
/** Console text, in UTF-8 bytes. */
export const CONSOLE_TEXT_MAX_BYTES = 262144;
/**
 * A run's statements, as the bytes of their JSON (what the socket carries: a control character
 * is 6). Under socket.io's maxHttpBufferSize (1e6 bytes, the default), with room for the rest of
 * the message: one message over it drops the whole window socket, terminals included.
 */
export const RUN_STATEMENTS_MAX_BYTES = 786432;
/** "Show full value" refuses a cell larger than this. */
export const FULL_VALUE_MAX_BYTES = 16777216;
export const KILL_TIMEOUT_MS = 5000;
/** The export route's body limit (the rows scope carries the loaded rows); the renderer mirrors it. */
export const EXPORT_BODY_MAX_BYTES = 33554432;
/**
 * Most bytes of full values one rows export fetches to complete cut cells (a selection of many
 * long values would otherwise read without end). Past it the rest are written as previews.
 */
export const FULL_VALUE_EXPORT_BUDGET_BYTES = 268435456;
/** Most row changes in one Submit (grid editing). */
export const MAX_CHANGES_PER_SUBMIT = 5000;
/** The changeset route's own JSON body limit (express `limit` syntax). */
export const CHANGESET_BODY_LIMIT = '32mb';
/** A whole Submit (open, statements, COMMIT); past it the session is destroyed and the server rolls back. */
export const CHANGESET_TIMEOUT_MS = 60000;
/** `innodb_lock_wait_timeout` for a changeset session: `max_execution_time` only bounds SELECTs. */
export const LOCK_WAIT_TIMEOUT_S = 15;
/** A table tab's filter text, in characters. */
export const FILTER_MAX_CHARS = 4096;
/** A tunnel nobody holds a lease on is closed after this long (G18). */
export const TUNNEL_IDLE_MS = 30000;

// ---- Agent access (MCP db tools) ----
/** Rows one agent result returns; past it the footer says the result has more. */
export const AGENT_ROW_CAP = 200;
/** A cell in an agent result is cut to this many UTF-8 bytes (or less, see AGENT_RESULT_CAP_BYTES). */
export const AGENT_CELL_CAP_BYTES = 1024;
/** A wide result shrinks the cell cap to share AGENT_RESULT_CAP_BYTES, but never below this. */
export const AGENT_MIN_CELL_BYTES = 64;
/** Most bytes of rows text in one agent result. */
export const AGENT_RESULT_CAP_BYTES = 65536;
/** An agent's SQL text, in characters. */
export const AGENT_MAX_SQL_CHARS = 50000;
/** Agent statements running at once on one data source. */
export const AGENT_MAX_CONCURRENT_PER_SOURCE = 4;
/** An agent statement's timeout: the console's (also the session's `max_execution_time`). */
export const AGENT_TIMEOUT_MS = CONSOLE_TIMEOUT_MS;
/** History entries kept per data source; the oldest go first. */
export const DB_HISTORY_MAX_PER_SOURCE = 500;
/** A history entry's SQL, in characters (longer text is cut). */
export const DB_HISTORY_SQL_MAX_CHARS = 10000;
/** A history entry's error text, in characters (longer text is cut). */
export const DB_HISTORY_ERROR_MAX_CHARS = 1000;
