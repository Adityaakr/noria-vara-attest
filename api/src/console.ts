/**
 * The web console: a static app (api/web/) served by the bridge at `/`, same origin as the API.
 * Files are read once at start and served from memory, so a request path can only name a file that
 * was in the folder; nothing on disk is reachable through the URL.
 */
import { readFileSync, readdirSync } from 'node:fs';
import { extname, join, relative, sep } from 'node:path';
import type { Hono } from 'hono';

const TYPES: Record<string, string> = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.ico': 'image/x-icon',
  '.json': 'application/json; charset=utf-8',
  '.txt': 'text/plain; charset=utf-8',
};

/**
 * Only same-origin scripts, styles and API calls. The console never loads anything from another
 * origin, so a token pasted into it can only be sent to this bridge.
 */
export const CONSOLE_CSP = [
  "default-src 'none'",
  "script-src 'self'",
  "style-src 'self'",
  "img-src 'self' data:",
  "connect-src 'self'",
  "font-src 'self'",
  "manifest-src 'self'",
  "base-uri 'none'",
  "form-action 'none'",
  "frame-ancestors 'none'",
].join('; ');

export interface ConsoleFile {
  body: Uint8Array;
  type: string;
}

/** Reads every file under `root` (with a known type) into memory, keyed by URL path (`/assets/app.js`). */
export function loadConsoleFiles(root: string): Map<string, ConsoleFile> {
  const files = new Map<string, ConsoleFile>();
  const walk = (dir: string) => {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      if (entry.name.startsWith('.')) continue;
      const full = join(dir, entry.name);
      if (entry.isDirectory()) walk(full);
      else if (entry.isFile() && TYPES[extname(entry.name)]) {
        const urlPath = '/' + relative(root, full).split(sep).join('/');
        files.set(urlPath, { body: readFileSync(full), type: TYPES[extname(entry.name)]! });
      }
    }
  };
  walk(root);
  if (!files.has('/index.html')) throw new Error(`console folder ${root} has no index.html`);
  return files;
}

/** Serves `/` (index.html) and `/assets/*` from `files`. Mount before the catch-all 404. */
export function mountConsole(app: Hono<any>, files: Map<string, ConsoleFile>): void {
  const send = (file: ConsoleFile) =>
    new Response(file.body, {
      headers: {
        'Content-Type': file.type,
        'Cache-Control': 'no-cache',
        'Content-Security-Policy': CONSOLE_CSP,
        'X-Content-Type-Options': 'nosniff',
        'Referrer-Policy': 'no-referrer',
        'X-Frame-Options': 'DENY',
      },
    });
  const index = files.get('/index.html')!;
  app.get('/', () => send(index));
  app.get('/index.html', () => send(index));
  app.get('/assets/*', (c, next) => {
    const file = files.get(c.req.path);
    return file ? send(file) : next();
  });
}
