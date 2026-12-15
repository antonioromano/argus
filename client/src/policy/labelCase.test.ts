// @vitest-environment node
import { describe, it, expect } from 'vitest';
import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join, relative } from 'node:path';
import { fileURLToPath } from 'node:url';
import ts from 'typescript';

// Labels are written in sentence case (docs/design/writing-guide.md) and shown
// as written: nothing in the UI upper-cases text with CSS. A label that must
// read in capitals is an acronym, typed that way.

const CLIENT_SRC = fileURLToPath(new URL('..', import.meta.url));

function files(dir: string): string[] {
  return readdirSync(dir).flatMap((name) => {
    const path = join(dir, name);
    if (statSync(path).isDirectory()) return name === 'node_modules' ? [] : files(path);
    return /\.(css|tsx?)$/.test(name) && !/\.test\.tsx?$/.test(name) ? [path] : [];
  });
}

describe('label case policy', () => {
  it('no CSS or inline style upper-cases text', () => {
    const hits = files(CLIENT_SRC).flatMap((path) =>
      readFileSync(path, 'utf8').split('\n').flatMap((line, i) =>
        /text-transform:\s*uppercase|textTransform:\s*['"]uppercase['"]/.test(line) ? [`${relative(CLIENT_SRC, path)}:${i + 1}`] : [],
      ),
    );
    expect(hits).toEqual([]);
  });

  it('no JSX text or label string is written in all caps (acronyms aside)', () => {
    // PROD: the prod data source tag (Databases), an all-caps badge by design.
    // NULL: the SQL keyword, shown for a NULL cell in the result grid and cell viewer.
    // WHERE: the SQL keyword labelling a table tab's filter field (the text goes in its WHERE clause).
    // TSV, XLSX, INSERT, ISO: export format names ("SQL INSERT") and the ISO 8601 date style.
    const ACRONYM = /^(HEAD|PR|CI|ID|URL|API|JSON|CSV|TSV|XLSX|INSERT|ISO|MCP|UTF|OK|AI|SSH|ESC|TLS|SQL|PROD|NULL|WHERE|[A-Z]{1,2})$/;
    const hits: string[] = [];
    for (const path of files(CLIENT_SRC).filter((p) => p.endsWith('.tsx'))) {
      const src = ts.createSourceFile(path, readFileSync(path, 'utf8'), ts.ScriptTarget.Latest, true, ts.ScriptKind.TSX);
      const visit = (n: ts.Node) => {
        let text: string | null = null;
        if (ts.isJsxText(n)) text = n.text;
        else if ((ts.isStringLiteral(n) || ts.isNoSubstitutionTemplateLiteral(n)) && n.parent && (ts.isJsxAttribute(n.parent) || ts.isJsxExpression(n.parent))) text = n.text;
        else if (ts.isStringLiteral(n) && n.parent && ts.isPropertyAssignment(n.parent) && /^(label|title|eyebrow|hint|header|message)$/.test(n.parent.name.getText(src))) text = n.text;
        if (text && !/[a-z]{3}/.test(text) && (text.match(/[A-Z][A-Z’']{2,}/g) ?? []).some((w) => !ACRONYM.test(w))) {
          hits.push(`${relative(CLIENT_SRC, path)}:${src.getLineAndCharacterOfPosition(n.getStart(src)).line + 1} ${JSON.stringify(text.trim())}`);
        }
        ts.forEachChild(n, visit);
      };
      visit(src);
    }
    expect(hits).toEqual([]);
  });
});
