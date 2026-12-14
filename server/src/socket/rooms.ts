/** Socket room of a session's Chat view subscribers (B1). */
export const chatRoom = (sessionId: string): string => `chat:${sessionId}`;

/** Beta Databases: local (non-exposed) sockets only; receives the payload-less `db:changed`. */
export const DB_LOCAL_ROOM = 'db:local';
