import { test } from 'node:test';
import assert from 'node:assert/strict';
import type { DbAgentAccess } from '@argus/shared';
import { effectiveAgentAccess } from './agentAccess.js';

test('effective access is the stricter setting', () => {
  const table: Array<[DbAgentAccess | undefined, boolean, DbAgentAccess]> = [
    [undefined, false, 'off'],
    ['off', false, 'off'],
    ['read', false, 'read'],
    ['readwrite', false, 'readwrite'],
    ['readwrite', true, 'read'],
    ['read', true, 'read'],
    ['off', true, 'off'],
  ];
  for (const [agentAccess, readOnly, want] of table) {
    assert.equal(effectiveAgentAccess({ agentAccess, readOnly }), want, `${agentAccess},${readOnly}`);
  }
});
