/* Databases beta: JSON re-indentation for the cell viewer. */

/** Nesting past this is shown raw: the indentation alone grows with depth squared. */
export const PRETTY_JSON_MAX_DEPTH = 64;

/**
 * `text` re-indented with two spaces when it is a JSON object or array, else null. Only the
 * whitespace changes: numbers keep their literal digits (JSON.parse would round a BIGINT).
 */
export function prettyJson(text: string): string | null {
  const start = text.trimStart()[0];
  if (start !== '{' && start !== '[') return null;
  try {
    JSON.parse(text);
    return reindent(text);
  } catch {
    // Invalid JSON, or too deep for the parser's stack.
    return null;
  }
}

function reindent(text: string): string | null {
  let out = '';
  let depth = 0;
  let inString = false;
  const newline = () => '\n' + '  '.repeat(depth);
  for (let i = 0; i < text.length; i++) {
    const ch = text[i]!;
    if (inString) {
      out += ch;
      if (ch === '\\') out += text[++i] ?? '';
      else if (ch === '"') inString = false;
      continue;
    }
    if (ch === ' ' || ch === '\n' || ch === '\r' || ch === '\t') continue;
    if (ch === '"') { inString = true; out += ch; continue; }
    if (ch === '{' || ch === '[') {
      let j = i + 1;
      while (j < text.length && /\s/.test(text[j]!)) j++;
      const close = ch === '{' ? '}' : ']';
      if (text[j] === close) { out += ch + close; i = j; continue; }
      depth++;
      if (depth > PRETTY_JSON_MAX_DEPTH) return null;
      out += ch + newline();
      continue;
    }
    if (ch === '}' || ch === ']') { depth--; out += newline() + ch; continue; }
    if (ch === ',') { out += ',' + newline(); continue; }
    if (ch === ':') { out += ': '; continue; }
    out += ch;
  }
  return out;
}
