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

  it('an icon-only button under a <Tooltip> still has an accessible name', () => {
    // A tooltip only describes; a button with no text needs aria-label too.
    const onlyJsx = (e: ts.Expression): boolean =>
      ts.isJsxElement(e) || ts.isJsxSelfClosingElement(e) || ts.isJsxFragment(e)
      || (ts.isParenthesizedExpression(e) && onlyJsx(e.expression))
      || (ts.isConditionalExpression(e) && onlyJsx(e.whenTrue) && onlyJsx(e.whenFalse))
      || (ts.isBinaryExpression(e) && e.operatorToken.kind === ts.SyntaxKind.AmpersandAmpersandToken && onlyJsx(e.right));
    const hasText = (el: ts.JsxElement): boolean => {
      let found = false;
      const v = (n: ts.Node) => {
        if (found) return;
        if (ts.isJsxText(n) && n.text.trim()) found = true;
        else if (ts.isJsxExpression(n) && n.expression && !onlyJsx(n.expression)) found = true;
        else ts.forEachChild(n, v);
      };
      el.children.forEach(v);
      return found;
    };
    const hits: string[] = [];
    for (const path of sourceFiles(CLIENT_SRC)) {
      const src = ts.createSourceFile(path, readFileSync(path, 'utf8'), ts.ScriptTarget.Latest, true, ts.ScriptKind.TSX);
      const visit = (n: ts.Node) => {
        if (ts.isJsxElement(n) && n.openingElement.tagName.getText(src) === 'Tooltip') {
          for (const c of n.children) {
            const o = ts.isJsxElement(c) ? c.openingElement : ts.isJsxSelfClosingElement(c) ? c : null;
            if (!o || o.tagName.getText(src) !== 'button') continue;
            const names = o.attributes.properties.map((a) => (ts.isJsxAttribute(a) ? a.name.getText(src) : ''));
            if (names.includes('aria-label') || names.includes('aria-labelledby')) continue;
            if (ts.isJsxElement(c) && hasText(c)) continue;
            hits.push(`${relative(CLIENT_SRC, path)}:${src.getLineAndCharacterOfPosition(o.getStart(src)).line + 1}`);
          }
        }
        ts.forEachChild(n, visit);
      };
      visit(src);
    }
    expect(hits).toEqual([]);
  });
});

