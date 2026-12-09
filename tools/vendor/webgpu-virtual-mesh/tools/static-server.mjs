#!/usr/bin/env node
/**
 * Pure Static HTTP File Server for `dist-static/` (standard GET + HTTP 206 Partial Content Range).
 * ZERO `/api/*` routes, ZERO dynamic compression, ZERO server-side mesh logic —
 * identical semantics to NeuralColumn, Cloudflare Pages/R2, Netlify, S3, or GitHub Pages.
 */

import http from 'node:http';
import fsp from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'application/javascript; charset=utf-8',
  '.mjs': 'application/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.png': 'image/png',
  '.webp': 'image/webp',
  '.avif': 'image/avif',
  '.svg': 'image/svg+xml',
  '.vgs': 'application/octet-stream',
  '.wtex': 'application/octet-stream',
  '.gz': 'application/octet-stream',
};

export function createStaticServer(rootDir) {
  const absRoot = path.resolve(rootDir);
  return http.createServer(async (req, res) => {
    try {
      const url = new URL(req.url || '/', 'http://127.0.0.1');
      let rel = decodeURIComponent(url.pathname).replace(/^\/+/, '');
      if (!rel) rel = 'index.html';
      let filePath = path.resolve(absRoot, rel);
      if (!filePath.startsWith(absRoot)) {
        res.writeHead(403);
        res.end();
        return;
      }
      let st;
      try {
        st = await fsp.stat(filePath);
        if (st.isDirectory()) {
          if (!url.pathname.endsWith('/')) {
            res.writeHead(301, { Location: `${url.pathname}/${url.search}` });
            res.end();
            return;
          }
          filePath = path.join(filePath, 'index.html');
          st = await fsp.stat(filePath);
        }
      } catch {
        if (url.pathname === '/favicon.ico') {
          res.writeHead(204);
          res.end();
          return;
        }
        res.writeHead(404);
        res.end('Not found');
        return;
      }

      const ext = path.extname(filePath).toLowerCase();
      const mime = MIME[ext] || 'application/octet-stream';
      const range = req.headers.range;
      if (range) {
        const m = /^bytes=(\d*)-(\d*)$/.exec(range);
        if (!m) {
          res.writeHead(416, { 'Content-Range': `bytes */${st.size}` });
          res.end();
          return;
        }
        const start = m[1] ? Number.parseInt(m[1], 10) : 0;
        const end = m[2] ? Math.min(st.size - 1, Number.parseInt(m[2], 10)) : st.size - 1;
        if (start > end || start >= st.size) {
          res.writeHead(416, { 'Content-Range': `bytes */${st.size}` });
          res.end();
          return;
        }
        const len = end - start + 1;
        const buf = Buffer.allocUnsafe(len);
        const fh = await fsp.open(filePath, 'r');
        try {
          await fh.read(buf, 0, len, start);
        } finally {
          await fh.close();
        }
        res.writeHead(206, {
          'Content-Type': mime,
          'Content-Length': String(len),
          'Content-Range': `bytes ${start}-${end}/${st.size}`,
          'Accept-Ranges': 'bytes',
          'Access-Control-Allow-Origin': '*',
        });
        res.end(buf);
        return;
      }

      const data = await fsp.readFile(filePath);
      res.writeHead(200, {
        'Content-Type': mime,
        'Content-Length': String(data.length),
        'Accept-Ranges': 'bytes',
        'Access-Control-Allow-Origin': '*',
      });
      res.end(data);
    } catch (err) {
      res.writeHead(500);
      res.end(String(err));
    }
  });
}

// Standalone CLI (`npm run serve`)
const isMain = process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isMain) {
  const __dirname = path.dirname(fileURLToPath(import.meta.url));
  const dir = process.argv[2] ? path.resolve(process.argv[2]) : path.resolve(__dirname, '..', 'dist-static');
  const port = Number.parseInt(process.env.PORT || '4173', 10);
  const host = process.env.HOST || '127.0.0.1';
  const server = createStaticServer(dir);
  server.listen(port, host, () => {
    console.log(`[static-server] Serving ${dir} at http://${host}:${port}/ (pure static + HTTP Range 206)`);
  });
}
