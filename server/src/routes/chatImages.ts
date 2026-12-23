import express, { Router } from 'express';
import { randomUUID } from 'crypto';
import { mkdir, readdir, rm, stat, writeFile } from 'fs/promises';
import os from 'os';
import path from 'path';

/**
 * Chat view (B1): an image pasted from the clipboard has no file behind it, so
 * Claude Code can't be given its path. The client uploads it here; it is saved
 * to a private temp dir and the path comes back, to be sent like an attached
 * file. Mounted on /api/sessions, behind the auth middleware.
 *
 * `chat-file` does the same for any picked file a browser holds only as bytes
 * (the phone over the tunnel): photos and documents, kept under their own name
 * so Claude sees what they are.
 */

export interface ChatImageRouteDeps {
  /** True for a live Claude session (the only kind with a Chat view). */
  isChatSession: (sessionId: string) => boolean;
  /** Where images are written (default: `<tmpdir>/argus-chat-images`). */
  dir?: string;
  /** Files older than this are removed on the next upload. */
  maxAgeMs?: number;
}

export const MAX_CHAT_IMAGE_BYTES = 20 * 1024 * 1024;
const DEFAULT_MAX_AGE_MS = 24 * 60 * 60 * 1000;

/** Accepted types and the magic bytes each must start with. */
const IMAGE_TYPES: Record<string, { ext: string; magic: (b: Buffer) => boolean }> = {
  'image/png': { ext: 'png', magic: (b) => b.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])) },
  'image/jpeg': { ext: 'jpg', magic: (b) => b[0] === 0xff && b[1] === 0xd8 && b[2] === 0xff },
  'image/gif': { ext: 'gif', magic: (b) => b.subarray(0, 4).toString('latin1') === 'GIF8' },
  'image/webp': { ext: 'webp', magic: (b) => b.subarray(0, 4).toString('latin1') === 'RIFF' && b.subarray(8, 12).toString('latin1') === 'WEBP' },
};

export function defaultChatImageDir(): string {
  return path.join(os.tmpdir(), 'argus-chat-images');
}

async function sweep(dir: string, maxAgeMs: number): Promise<void> {
  const cutoff = Date.now() - maxAgeMs;
  for (const name of await readdir(dir).catch(() => [] as string[])) {
    const p = path.join(dir, name);
    try {
      if ((await stat(p)).mtimeMs < cutoff) await rm(p, { recursive: true, force: true });
    } catch {
      /* raced with another sweep */
    }
  }
}

/** Picked files with no bytes to sniff (text): accepted by extension, refused if they hold a NUL. */
const TEXT_EXTS = new Set([
  'txt', 'md', 'markdown', 'csv', 'tsv', 'json', 'jsonl', 'yaml', 'yml', 'xml', 'html', 'htm', 'log', 'rtf',
  'ts', 'tsx', 'js', 'jsx', 'mjs', 'cjs', 'py', 'go', 'rs', 'java', 'kt', 'swift', 'rb', 'php', 'c', 'h',
  'cc', 'cpp', 'hpp', 'cs', 'sh', 'zsh', 'sql', 'css', 'scss', 'toml', 'ini', 'diff', 'patch',
]);
const isZip = (b: Buffer) => b[0] === 0x50 && b[1] === 0x4b && b[2] === 0x03 && b[3] === 0x04;
/** Binary documents and the magic bytes each must start with. */
const BINARY_EXTS: Record<string, (b: Buffer) => boolean> = {
  pdf: (b) => b.subarray(0, 5).toString('latin1') === '%PDF-',
  docx: isZip,
  xlsx: isZip,
  pptx: isZip,
  png: IMAGE_TYPES['image/png'].magic,
  jpg: IMAGE_TYPES['image/jpeg'].magic,
  jpeg: IMAGE_TYPES['image/jpeg'].magic,
  gif: IMAGE_TYPES['image/gif'].magic,
  webp: IMAGE_TYPES['image/webp'].magic,
};

/** The file's extension, lower case ('' when it has none). */
function extOf(name: string): string {
  const i = name.lastIndexOf('.');
  return i > 0 ? name.slice(i + 1).toLowerCase() : '';
}

/**
 * A client-sent name made safe to write: no folders, no control characters, no
 * leading dots, at most 100 characters with the extension kept. Null when
 * nothing usable is left.
 */
export function safeFileName(raw: string): string | null {
  // eslint-disable-next-line no-control-regex
  const base = (raw.split(/[\\/]/).pop() ?? '').replace(/[\u0000-\u001f\u007f]/g, '').replace(/^[.\s]+/, '').trim();
  if (!base) return null;
  if (base.length <= 100) return base;
  const ext = extOf(base);
  const keep = ext && ext.length < 20 ? `.${ext}` : '';
  return base.slice(0, 100 - keep.length) + keep;
}

/** Whether `body` may be saved as a file with this extension. */
export function acceptsFile(ext: string, body: Buffer): boolean {
  const magic = BINARY_EXTS[ext];
  if (magic) return magic(body);
  if (TEXT_EXTS.has(ext)) return !body.subarray(0, 8192).includes(0);
  return false;
}

/** `POST /api/sessions/:id/chat-image` (raw image body) → `{ path }`. */
export function createChatImageRoutes(deps: ChatImageRouteDeps): Router {
  const router = Router();
  const dir = deps.dir ?? defaultChatImageDir();
  const maxAgeMs = deps.maxAgeMs ?? DEFAULT_MAX_AGE_MS;
  const raw = express.raw({ type: Object.keys(IMAGE_TYPES), limit: MAX_CHAT_IMAGE_BYTES });

  router.post('/:id/chat-image', raw, async (req, res) => {
    if (!deps.isChatSession(String(req.params.id))) {
      res.status(404).json({ error: 'Session not found' });
      return;
    }
    const type = IMAGE_TYPES[String(req.headers['content-type'] ?? '').split(';')[0].trim().toLowerCase()];
    const body = req.body;
    if (!type || !Buffer.isBuffer(body) || body.length === 0 || !type.magic(body)) {
      res.status(400).json({ error: 'Expected a PNG, JPEG, GIF or WebP image' });
      return;
    }
    try {
      await mkdir(dir, { recursive: true, mode: 0o700 });
      await sweep(dir, maxAgeMs);
      const file = path.join(dir, `${randomUUID()}.${type.ext}`);
      await writeFile(file, body, { mode: 0o600 });
      res.json({ path: file });
    } catch (err) {
      console.error('[chat-image] save failed:', err);
      res.status(500).json({ error: 'Could not save the image' });
    }
  });

  /** `POST /api/sessions/:id/chat-file?name=<file name>` (raw body) → `{ path }`. */
  const rawAny = express.raw({ type: () => true, limit: MAX_CHAT_IMAGE_BYTES });
  router.post('/:id/chat-file', rawAny, async (req, res) => {
    if (!deps.isChatSession(String(req.params.id))) {
      res.status(404).json({ error: 'Session not found' });
      return;
    }
    const name = safeFileName(typeof req.query.name === 'string' ? req.query.name : '');
    const body = req.body;
    if (!name || !Buffer.isBuffer(body) || body.length === 0 || !acceptsFile(extOf(name), body)) {
      res.status(400).json({ error: 'Unsupported file: send an image, a PDF, an Office document or a text file' });
      return;
    }
    try {
      await mkdir(dir, { recursive: true, mode: 0o700 });
      await sweep(dir, maxAgeMs);
      // Its own folder per upload, so the original name never collides.
      const folder = path.join(dir, randomUUID());
      await mkdir(folder, { mode: 0o700 });
      const file = path.join(folder, name);
      await writeFile(file, body, { mode: 0o600 });
      res.json({ path: file });
    } catch (err) {
      console.error('[chat-file] save failed:', err);
      res.status(500).json({ error: 'Could not save the file' });
    }
  });
  return router;
}
