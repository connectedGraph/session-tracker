// 演示服务器：把 Node 的 http 请求转换为标准 Request，交给 tracker.handle。
// 同一份 handle 也可直接用于 Next.js Route Handler、Hono、Workers、Bun。

import http from 'node:http';
import { readFile } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import { extname, join, normalize } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createTracker } from './tracker.mjs';
import { SqliteStorage } from './sqlite.mjs';
import { openIp2Region } from './geo.mjs';

const ROOT = fileURLToPath(new URL('..', import.meta.url));
const PORT = Number(process.env.PORT || 8099);

const storage = new SqliteStorage(process.env.DB_FILE || ':memory:');
const xdbPath = fileURLToPath(new URL('../data/ip2region_v4.xdb', import.meta.url));
const geo = existsSync(xdbPath) ? openIp2Region(xdbPath) : null;
const tracker = createTracker({ storage, geo, idleTimeoutMs: 30 * 60 * 1000 });

const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.svg': 'image/svg+xml',
};

const server = http.createServer(async (req, res) => {
  const url = new URL(req.url, `http://${req.headers.host}`);

  if (url.pathname === '/collect') {
    const request = new Request(url, {
      method: req.method,
      headers: toHeaders(req.headers),
      body: req.method === 'POST' ? await readBody(req) : undefined,
    });
    const response = await tracker.handle(request);
    res.writeHead(response.status, Object.fromEntries(response.headers));
    res.end(Buffer.from(await response.arrayBuffer()));
    return;
  }

  if (url.pathname === '/stats') {
    const sessions = storage.query(`
      select id, visitor_id as visitorId, started_at as startedAt, active_ms as activeMs,
             span_ms as spanMs, pageviews, entry_path as entryPath, exit_path as exitPath,
             country, region, city, is_bot as isBot, bot_reason as botReason
      from tracker_session order by last_seen_at desc limit 50
    `);
    const summary = storage.query(`
      select count(*) as sessions, sum(pageviews) as pageviews,
             cast(avg(active_ms) as integer) as avgActiveMs,
             sum(case when is_bot = 1 then 1 else 0 end) as botSessions
      from tracker_session
    `)[0];
    res.writeHead(200, { 'content-type': 'application/json; charset=utf-8' });
    res.end(JSON.stringify({ summary, sessions }));
    return;
  }

  const rel = url.pathname === '/' ? 'public/index.html' : url.pathname.replace(/^\//, '');
  const file = normalize(join(ROOT, rel));
  if (!file.startsWith(ROOT)) {
    res.writeHead(403).end('forbidden');
    return;
  }
  try {
    const buf = await readFile(file);
    res.writeHead(200, { 'content-type': MIME[extname(file)] || 'application/octet-stream' });
    res.end(buf);
  } catch {
    res.writeHead(404).end('not found');
  }
});

server.listen(PORT, '127.0.0.1', () => {
  console.log(`demo: http://127.0.0.1:${PORT}/`);
});

function readBody(req) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    req.on('data', (c) => {
      size += c.length;
      if (size > 64 * 1024) {
        reject(new Error('payload too large'));
        req.destroy();
        return;
      }
      chunks.push(c);
    });
    req.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
    req.on('error', reject);
  });
}

function toHeaders(raw) {
  const h = new Headers();
  for (const [k, v] of Object.entries(raw)) {
    if (v == null) continue;
    h.set(k, Array.isArray(v) ? v.join(', ') : v);
  }
  return h;
}
