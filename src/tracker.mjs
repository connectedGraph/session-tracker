// 服务端核心：与运行时无关的 Request -> Response 处理器。
// 存储只依赖三个方法：insertEvent / getSession / upsertSession。

import { classifyBot } from './bots.mjs';

const EVENT_TYPES = new Set(['session_start', 'pageview', 'page_leave', 'heartbeat', 'leave', 'event']);

const MAX_SESSION_MS = 12 * 60 * 60 * 1000;
const ACTIVE_SLACK_MS = 5 * 60 * 1000;
// 首事件客户端时间与服务端接收时间的最大允许偏差；超出视为时钟异常，按接收时间计算。
const FIRST_EVENT_SKEW_MS = 5 * 60 * 1000;

export function createTracker({ storage, ...options } = {}) {
  if (!storage) throw new TypeError('createTracker: storage 必填');

  const cfg = {
    idleTimeoutMs: 30 * 60 * 1000,
    allowedOrigins: '*', // '*' 或字符串数组
    maxEvents: 50,
    maxBodyBytes: 64 * 1024,
    maxPropsBytes: 4 * 1024,
    trustProxy: true,
    geo: null, // 可选，{ lookup(ip) => { country, countryCode, province, city } }
    authToken: null, // 可选，请求头 x-tracker-token 或查询参数 k
    authorize: null, // 可选，async (request, ctx) => boolean | Response
    rateLimit: null, // 可选，{ windowMs, max }
    fetchMetadataCheck: true, // 缺少 Sec-Fetch-* 时标记为可疑
    now: Date.now,
    ...options,
  };

  const buckets = new Map();

  function isRateLimited(key, now) {
    const { windowMs, max } = cfg.rateLimit;
    let bucket = buckets.get(key);
    if (!bucket || now - bucket.start >= windowMs) {
      bucket = { start: now, count: 0 };
      buckets.set(key, bucket);
    }
    bucket.count += 1;
    if (buckets.size > 50_000) {
      for (const [k, v] of buckets) {
        if (now - v.start >= windowMs) buckets.delete(k);
      }
    }
    return bucket.count > max;
  }

  async function handle(request) {
    const origin = request.headers.get('origin');

    if (request.method === 'OPTIONS') {
      const cors = corsHeaders(origin, cfg);
      if (!cors) return new Response(null, { status: 403 });
      return new Response(null, {
        status: 204,
        headers: { ...cors, 'access-control-allow-methods': 'POST, OPTIONS', 'access-control-allow-headers': 'content-type, x-tracker-token', 'access-control-max-age': '86400' },
      });
    }

    if (request.method !== 'POST') {
      return json({ error: 'method_not_allowed' }, 405);
    }

    const cors = corsHeaders(origin, cfg);
    if (!cors) return json({ error: 'origin_not_allowed' }, 403);

    const ip = cfg.trustProxy ? extractIp(request.headers) : null;
    const userAgent = (request.headers.get('user-agent') || '').slice(0, 512);
    const botReason = classifyBot({
      userAgent,
      headers: request.headers,
      fetchMetadataCheck: cfg.fetchMetadataCheck,
    });

    if (cfg.authToken) {
      const supplied =
        request.headers.get('x-tracker-token') || new URL(request.url).searchParams.get('k');
      if (!safeEqual(supplied, cfg.authToken)) return json({ error: 'unauthorized' }, 401);
    }

    if (cfg.rateLimit && isRateLimited(ip || origin || 'unknown', cfg.now())) {
      return json({ error: 'rate_limited' }, 429, {
        'retry-after': String(Math.ceil(cfg.rateLimit.windowMs / 1000)),
      });
    }

    const declared = Number(request.headers.get('content-length') || 0);
    if (declared > cfg.maxBodyBytes) return json({ error: 'payload_too_large' }, 413);

    let body;
    try {
      body = JSON.parse(await request.text());
    } catch {
      return json({ error: 'invalid_json' }, 400);
    }

    if (typeof cfg.authorize === 'function') {
      const verdict = await cfg.authorize(request, { ip, isBot: Boolean(botReason), origin, body });
      if (verdict === false) return json({ error: 'forbidden' }, 403);
      if (verdict instanceof Response) return verdict;
    }

    const events = body && Array.isArray(body.events) ? body.events : null;
    if (!events || events.length === 0) return json({ error: 'empty_batch' }, 400);
    if (events.length > cfg.maxEvents) return json({ error: 'batch_too_large' }, 413);

    const receivedAt = cfg.now();

    try {
      for (const raw of events) {
        const evt = normalize(raw, { receivedAt, userAgent, ip, botReason, cfg });
        if (!evt) continue;
        await enrichLocation(evt, cfg);
        await storage.insertEvent(evt);
        await applyToSession(storage, evt, cfg);
      }
    } catch (err) {
      if (typeof cfg.onError === 'function') cfg.onError(err);
      else throw err;
      return json({ error: 'storage_error' }, 500);
    }

    return new Response(null, { status: 204, headers: { ...cors, 'cache-control': 'no-store' } });
  }

  return { handle, config: cfg };
}

async function applyToSession(storage, evt, cfg) {
  let s = await storage.getSession(evt.session_id);

  if (!s) {
    if (!evt.session_id) return;
    s = {
      id: evt.session_id,
      visitorId: evt.visitor_id ?? null,
      startedAt: clamp(evt.ts, evt.receivedAt - FIRST_EVENT_SKEW_MS, evt.receivedAt),
      lastSeenAt: evt.receivedAt,
      activeMs: 0,
      spanMs: 0,
      pageviews: 0,
      entryPath: evt.path ?? null,
      exitPath: evt.path ?? null,
      referrer: evt.referrer ?? null,
      userAgent: evt.user_agent,
      ip: evt.ip,
      country: evt.country ?? null,
      countryCode: evt.country_code ?? null,
      region: evt.region ?? null,
      city: evt.city ?? null,
      eventsCount: 0,
      botReason: evt.bot_reason ?? null,
      isBot: evt.is_bot === 1,
    };
  }

  s.lastSeenAt = Math.max(s.lastSeenAt, evt.receivedAt);
  s.spanMs = Math.min(s.lastSeenAt - s.startedAt, MAX_SESSION_MS);
  s.activeMs = Math.max(s.activeMs, Math.min(Number(evt.active_ms) || 0, s.spanMs + ACTIVE_SLACK_MS));
  if (evt.type === 'pageview') s.pageviews += 1;
  if (evt.path) s.exitPath = evt.path;
  if (!s.visitorId && evt.visitor_id) s.visitorId = evt.visitor_id;
  if (!s.country && evt.country) s.country = evt.country;
  if (!s.countryCode && evt.country_code) s.countryCode = evt.country_code;
  if (!s.region && evt.region) s.region = evt.region;
  if (!s.city && evt.city) s.city = evt.city;
  s.eventsCount = (s.eventsCount ?? 0) + 1;
  if (!s.botReason && evt.bot_reason) s.botReason = evt.bot_reason;
  if (s.botReason) s.isBot = true;

  // 只有心跳、没有任何 pageview 的会话符合脚本特征；真实浏览器首屏必然上报 pageview。
  if (!s.botReason && s.eventsCount >= 5 && s.pageviews === 0) {
    s.botReason = 'cadence:no-pageview';
    s.isBot = true;
  }

  await storage.upsertSession(s);
}

async function enrichLocation(evt, cfg) {
  if (!evt.ip || typeof cfg.geo?.lookup !== 'function') return;
  try {
    const location = await cfg.geo.lookup(evt.ip);
    if (!location) return;
    evt.country = location.country ?? null;
    evt.country_code = location.countryCode ?? location.country_code ?? null;
    evt.region = location.province ?? location.region ?? null;
    evt.city = location.city ?? null;
  } catch (err) {
    if (typeof cfg.onError === 'function') cfg.onError(err);
  }
}

function normalize(raw, { receivedAt, userAgent, ip, botReason, cfg }) {
  if (!raw || typeof raw !== 'object') return null;
  const type = String(raw.type || '');
  if (!EVENT_TYPES.has(type)) return null;

  const sessionId = str(raw.sid, 128);
  if (!sessionId) return null;

  const url = str(raw.url, 2048);
  let path = str(raw.path, 512);
  if (!path && url) {
    try {
      path = new URL(url).pathname.slice(0, 512);
    } catch {
      path = null;
    }
  }

  let props = null;
  if (raw.props && typeof raw.props === 'object') {
    const encoded = JSON.stringify(raw.props);
    if (encoded.length <= cfg.maxPropsBytes) props = encoded;
  }

  const ts = Number(raw.ts);
  const reason = botReason || (raw.webdriver === true ? 'webdriver' : null);
  return {
    id: str(raw.id, 64) || crypto.randomUUID(),
    type,
    ts: Number.isFinite(ts) && ts > 0 ? Math.min(ts, receivedAt + 60_000) : receivedAt,
    receivedAt,
    session_id: sessionId,
    visitor_id: str(raw.vid, 128),
    url,
    path,
    title: str(raw.title, 512),
    referrer: str(raw.ref, 2048),
    active_ms: Math.max(0, Math.floor(Number(raw.active_ms) || 0)),
    dwell_ms: Math.max(0, Math.min(Math.floor(Number(raw.dwell_ms) || 0), MAX_SESSION_MS)),
    visible: raw.visible == null ? null : raw.visible ? 1 : 0,
    user_agent: userAgent,
    ip,
    country: null,
    country_code: null,
    region: null,
    city: null,
    is_bot: reason ? 1 : 0,
    bot_reason: reason,
    props,
  };
}

function extractIp(headers) {
  const cf = headers.get('cf-connecting-ip');
  if (cf) return cf.trim();
  const xff = headers.get('x-forwarded-for');
  if (xff) return xff.split(',')[0].trim();
  const real = headers.get('x-real-ip');
  if (real) return real.trim();
  return null;
}

function corsHeaders(origin, cfg) {
  if (cfg.allowedOrigins === '*') {
    return { 'access-control-allow-origin': origin || '*' };
  }
  if (!origin) return {};
  return cfg.allowedOrigins.includes(origin)
    ? { 'access-control-allow-origin': origin, vary: 'origin' }
    : null;
}

function json(data, status, headers = {}) {
  return new Response(JSON.stringify(data), {
    status,
    headers: { 'content-type': 'application/json; charset=utf-8', ...headers },
  });
}

function safeEqual(a, b) {
  if (typeof a !== 'string' || typeof b !== 'string' || a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i += 1) diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return diff === 0;
}

function str(value, max) {
  if (value == null) return null;
  const s = String(value);
  return s.length > max ? s.slice(0, max) : s;
}

function clamp(v, lo, hi) {
  return Math.min(Math.max(v, lo), hi);
}

// ---------------- 存储实现 ----------------

export class MemoryStorage {
  constructor() {
    this.events = [];
    this.sessions = new Map();
  }
  async insertEvent(evt) {
    this.events.push(evt);
  }
  async getSession(id) {
    return this.sessions.get(id) ?? null;
  }
  async upsertSession(s) {
    this.sessions.set(s.id, { ...s });
  }
}
