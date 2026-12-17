// @vitest-environment node
import { describe, it, expect } from 'vitest';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { SESSION_TOOLS, DATABASE_TOOLS } from './mcpTools.js';

const serverFile = (rel: string) => readFileSync(fileURLToPath(new URL(`../../../../../../server/src/services/mcp/${rel}`, import.meta.url)), 'utf8');
/** Tool names as the server declares them (`name: 'start_session',`). */
const declared = (src: string) => [...src.matchAll(/^\s*name: '([a-z_]+)',$/gm)].map((m) => m[1]).sort();

describe('Settings → Argus MCP tool list', () => {
  it('lists exactly the session tools the server declares', () => {
    expect(SESSION_TOOLS.map((t) => t.name).sort()).toEqual(declared(serverFile('tools.ts')));
  });

  it('lists exactly the database tools the server declares', () => {
    expect(DATABASE_TOOLS.map((t) => t.name).sort()).toEqual(declared(serverFile('dbTools.ts')));
  });
});
