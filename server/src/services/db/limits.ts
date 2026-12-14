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
export const CONSOLE_TEXT_MAX_CHARS = 262144;
/** "Show full value" refuses a cell larger than this. */
export const FULL_VALUE_MAX_BYTES = 16777216;
export const KILL_TIMEOUT_MS = 5000;
