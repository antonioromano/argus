// @vitest-environment node
import { describe, it, expect } from 'vitest';
import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join, relative } from 'node:path';
import { fileURLToPath } from 'node:url';

// One keyboard focus ring app-wide: the global `*:focus-visible` in
// tokens.css — 2px in the system accent, 2px outside the control. Rows inside
// a list or menu may draw it inside (-2px) so it isn't clipped. A rule that
// re-declares a :focus-visible ring must use exactly that, never a 1px tint,
// the amber accent or a box-shadow glow.

const CLIENT_SRC = fileURLToPath(new URL('..', import.meta.url));
const RING = /^outline: 2px solid var\(--sys-accent\)$/;
const OFFSET = /^outline-offset: -?2px$/;

function cssFiles(dir: string): string[] {
  return readdirSync(dir).flatMap((name) => {
    const path = join(dir, name);
    if (statSync(path).isDirectory()) return name === 'node_modules' ? [] : cssFiles(path);
    return name.endsWith('.css') ? [path] : [];
  });
}

describe('focus ring policy', () => {
  it('every :focus-visible rule draws the standard ring', () => {
    const bad: string[] = [];
    for (const path of cssFiles(CLIENT_SRC)) {
      const css = readFileSync(path, 'utf8').replace(/\/\*[\s\S]*?\*\//g, '');
      for (const m of css.matchAll(/([^{}]*:focus-visible[^{}]*)\{([^}]*)\}/g)) {
        if (m[1].includes(':not(:focus-visible)')) continue; // the mouse-focus reset
        const decls = m[2].split(';').map((d) => d.trim()).filter(Boolean);
        for (const d of decls) {
          const ok =
            (!d.startsWith('outline') && !d.startsWith('box-shadow')) ||
            RING.test(d) || OFFSET.test(d);
          if (!ok) bad.push(`${relative(CLIENT_SRC, path)}: ${m[1].trim()} → ${d}`);
        }
      }
    }
    expect(bad).toEqual([]);
  });
});
