// 浏览器端 SDK：会话、心跳、可见时长、页面浏览与自定义事件。
// 零依赖，单文件 ESM，可直接 <script type="module"> 引入。

const VISITOR_KEY = '_tv';
const SESSION_KEY = '_ts';

export function createTracker(options = {}) {
  const cfg = {
    endpoint: '/collect',
    heartbeatMs: 15_000,
    idleMs: 30 * 60 * 1000,
    autoPageview: true,
    token: null, // 采集端共享密钥，以 ?k= 形式附加，兼容 sendBeacon
    debug: false,
    ...options,
  };

  if (typeof window === 'undefined') throw new Error('createTracker 仅可在浏览器中使用');
  if (!/^https?:\/\//.test(cfg.endpoint)) {
    cfg.endpoint = new URL(cfg.endpoint, location.href).href;
  }
  if (cfg.token) {
    const url = new URL(cfg.endpoint);
    url.searchParams.set('k', cfg.token);
    cfg.endpoint = url.href;
  }

  const dbg = (...args) => cfg.debug && console.debug('[tracker]', ...args);

  const visitorId = getVisitorId();
  let session = loadSession();
  let activeMs = 0;
  let pageMs = 0;
  let pagePath = location.pathname;
  let tickAt = document.visibilityState === 'visible' ? performance.now() : null;
  let left = false;
  let heartbeatTimer = null;

  function accrue() {
    if (tickAt == null) return;
    const now = performance.now();
    const delta = now - tickAt;
    activeMs += delta;
    pageMs += delta;
    tickAt = now;
  }

  function ensureSession() {
    const now = Date.now();
    if (now - session.last <= cfg.idleMs) return;
    dbg('idle 超时，新会话', session.sid, '->', now);
    session = { sid: uuid(), start: now, last: now };
    activeMs = 0;
    pageMs = 0;
    pagePath = location.pathname;
    saveSession();
    send('session_start', { active_ms: 0 });
  }

  function payload(type, extra) {
    return {
      v: 1,
      events: [
        {
          id: uuid(),
          type,
          ts: Date.now(),
          sid: session.sid,
          vid: visitorId,
          url: location.href,
          path: location.pathname,
          title: document.title,
          ref: document.referrer || null,
          active_ms: Math.round(activeMs + (tickAt != null ? performance.now() - tickAt : 0)),
          webdriver: navigator.webdriver === true,
          ...extra,
        },
      ],
    };
  }

  function transport(body, beacon) {
    if (navigator.sendBeacon) {
      const ok = navigator.sendBeacon(cfg.endpoint, new Blob([body], { type: 'text/plain;charset=UTF-8' }));
      if (ok || beacon) return;
    }
    fetch(cfg.endpoint, {
      method: 'POST',
      keepalive: true,
      credentials: 'omit',
      headers: { 'content-type': 'text/plain;charset=UTF-8' },
      body,
    }).catch((err) => dbg('发送失败', err));
  }

  function send(type, extra = {}) {
    ensureSession();
    session.last = Date.now();
    saveSession();
    const body = JSON.stringify(payload(type, extra));
    dbg(type, body);
    transport(body, type === 'leave' || type === 'page_leave');
    if (type === 'leave') left = true;
  }

  function flushPage() {
    const dwell = Math.round(pageMs);
    pageMs = 0;
    if (dwell >= 250) {
      send('page_leave', { path: pagePath, dwell_ms: dwell, active_ms: Math.round(activeMs) });
    }
  }

  function heartbeat() {
    if (document.visibilityState === 'visible') {
      accrue();
      send('heartbeat', { visible: true, active_ms: Math.round(activeMs) });
    }
  }

  function onVisibility() {
    if (document.visibilityState === 'visible') {
      if (left) {
        left = false;
        tickAt = performance.now();
        send('heartbeat', { visible: true, active_ms: Math.round(activeMs) });
      }
      startHeartbeat();
    } else {
      accrue();
      tickAt = null;
      stopHeartbeat();
      flushPage();
      send('leave', { visible: false, active_ms: Math.round(activeMs) });
    }
  }

  function onPageHide() {
    accrue();
    tickAt = null;
    stopHeartbeat();
    flushPage();
    if (!left) send('leave', { visible: false, active_ms: Math.round(activeMs) });
  }

  function startHeartbeat() {
    stopHeartbeat();
    heartbeatTimer = setInterval(heartbeat, cfg.heartbeatMs);
  }

  function stopHeartbeat() {
    if (heartbeatTimer) clearInterval(heartbeatTimer);
    heartbeatTimer = null;
  }

  document.addEventListener('visibilitychange', onVisibility);
  window.addEventListener('pagehide', onPageHide);
  window.addEventListener('pageshow', (e) => {
    if (e.persisted) {
      left = false;
      tickAt = document.visibilityState === 'visible' ? performance.now() : null;
      startHeartbeat();
    }
  });

  send('session_start', { active_ms: 0 });
  if (cfg.autoPageview) send('pageview', { active_ms: 0 });
  if (document.visibilityState === 'visible') startHeartbeat();

  return {
    pageview(extra = {}) {
      left = false;
      accrue();
      flushPage();
      pagePath = extra.path ? String(extra.path) : location.pathname;
      send('pageview', { active_ms: Math.round(activeMs), ...extra });
    },
    track(name, props = {}) {
      send('event', { active_ms: Math.round(activeMs), props: { name, ...props } });
    },
    get session() {
      return { sid: session.sid, startedAt: session.start, activeMs: Math.round(activeMs) };
    },
    stop() {
      accrue();
      flushPage();
      stopHeartbeat();
      document.removeEventListener('visibilitychange', onVisibility);
    },
  };
}

function getVisitorId() {
  const fromCookie = readCookie(VISITOR_KEY);
  if (fromCookie) return fromCookie;
  const id = uuid();
  writeCookie(VISITOR_KEY, id, 365 * 24 * 3600);
  return id;
}

function loadSession() {
  const now = Date.now();
  try {
    const raw = localStorage.getItem(SESSION_KEY);
    if (raw) {
      const s = JSON.parse(raw);
      if (s && s.sid && typeof s.last === 'number') return s;
    }
  } catch {
    /* localStorage 不可用时退化为内存会话 */
  }
  return { sid: uuid(), start: now, last: now };
}

function saveSession() {
  try {
    localStorage.setItem(SESSION_KEY, JSON.stringify(session));
  } catch {
    /* 忽略隐私模式下的写入失败 */
  }
}

function readCookie(name) {
  const m = document.cookie.match(new RegExp('(?:^|; )' + name + '=([^;]*)'));
  return m ? decodeURIComponent(m[1]) : null;
}

function writeCookie(name, value, maxAge) {
  const secure = location.protocol === 'https:' ? ';Secure' : '';
  document.cookie = `${name}=${encodeURIComponent(value)};path=/;max-age=${maxAge};SameSite=Lax${secure}`;
}

function uuid() {
  if (globalThis.crypto?.randomUUID) return crypto.randomUUID();
  return 'xxxxxxxx-xxxx-4xxx-yxxx-xxxxxxxxxxxx'.replace(/[xy]/g, (c) => {
    const r = (Math.random() * 16) | 0;
    return (c === 'x' ? r : (r & 0x3) | 0x8).toString(16);
  });
}
