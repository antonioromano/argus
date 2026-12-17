import { describe, it, expect } from 'vitest';
import type { DbResultColumn } from '@argus/shared';
import { formatCopy, type CopyFormat, type CopyValue } from './copyFormats.js';
import fixtureText from '../../../../shared/test-fixtures/db-copy-export-parity.json?raw';

/*
 * Copy and the server's export writers (server/src/services/db/export/writers.ts) are pinned to
 * one fixture, so an export of a result reads the same as copying it. Change both sides together.
 */
const fixture = JSON.parse(fixtureText) as {
  columns: DbResultColumn[];
  rows: CopyValue[][];
  expected: Record<string, string>;
};

describe('copy matches the shared copy/export fixture', () => {
  for (const [key, text] of Object.entries(fixture.expected)) {
    const [format, variant] = key.split(':') as [CopyFormat, string | undefined];
    it(key, () => {
      expect(formatCopy(format, { columns: fixture.columns, rows: fixture.rows, headers: variant !== 'noHeaders' })).toBe(text);
    });
  }
});
