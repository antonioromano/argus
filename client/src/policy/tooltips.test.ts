// @vitest-environment node
import { describe, it, expect } from 'vitest';
import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join, relative } from 'node:path';
import { fileURLToPath } from 'node:url';
import ts from 'typescript';

// Tooltip policy guard. Hover hints go through the app's <Tooltip> (one look,
// system font, shortcuts as key chips), never the browser's `title`
// attribute, which draws the grey OS tooltip in a different style and delay.
// Parses JSX, so a component prop named `title` (Sheet, EmptyState, Button)
// is fine; only `title` on a lowercase DOM element trips it.

const CLIENT_SRC = fileURLToPath(new URL('..', import.meta.url));

/**
 * DOM elements that keep a native title, with why:
 * - th / td: CSV preview cells — thousands of them; a portal per cell would
 *   cost far more than the hint is worth.
 */
const ALLOWED_TAGS = new Set(['th', 'td']);

function sourceFiles(dir: string): string[] {
  return readdirSync(dir).flatMap((name) => {
    const path = join(dir, name);
    if (statSync(path).isDirectory()) return name === 'node_modules' ? [] : sourceFiles(path);
    return name.endsWith('.tsx') && !name.includes('.test.') ? [path] : [];
  });
}

function nativeTitles(path: string): string[] {
  const src = ts.createSourceFile(path, readFileSync(path, 'utf8'), ts.ScriptTarget.Latest, true, ts.ScriptKind.TSX);
  const hits: string[] = [];
  const visit = (n: ts.Node) => {
    if (ts.isJsxAttribute(n) && n.name.getText(src) === 'title') {
      const tag = (n.parent.parent as ts.JsxOpeningLikeElement).tagName.getText(src);
      if (/^[a-z]/.test(tag) && !ALLOWED_TAGS.has(tag)) {
        const { line } = src.getLineAndCharacterOfPosition(n.getStart(src));
        hits.push(`${relative(CLIENT_SRC, path)}:${line + 1} <${tag} title>`);
      }
    }
    ts.forEachChild(n, visit);
  };
  visit(src);
  return hits;
}

describe('tooltip and dropdown policy', () => {
  it('no DOM element uses a native title — wrap it in <Tooltip> instead', () => {
    const hits = sourceFiles(CLIENT_SRC).flatMap(nativeTitles);
    expect(hits).toEqual([]);
  });

  it('dropdowns use <Select>, not the OS popup of a native <select> (the phone companion keeps the native picker)', () => {
    const hits = sourceFiles(CLIENT_SRC)
      .filter((path) => !relative(CLIENT_SRC, path).startsWith('app/mobile/'))
      .flatMap((path) => readFileSync(path, 'utf8').split('\n').flatMap((line, i) => (/<select\b/.test(line) && !/^\s*(\*|\/\/)/.test(line) ? [`${relative(CLIENT_SRC, path)}:${i + 1}`] : [])));
    expect(hits).toEqual([]);
  });

  it('shortcuts go in the shortcut prop, not the tooltip text', () => {
    const glued = /content=(?:"[^"]*|\{`[^`]*)\((?:⌘|⌥|⇧|Alt\+|Ctrl\+|Shift\+|Cmd\+|Esc\)|Enter\))/;
    const hits = sourceFiles(CLIENT_SRC).flatMap((path) =>
      readFileSync(path, 'utf8').split('\n').flatMap((line, i) => (glued.test(line) ? [`${relative(CLIENT_SRC, path)}:${i + 1}`] : [])),
    );
    expect(hits).toEqual([]);
  });
});
