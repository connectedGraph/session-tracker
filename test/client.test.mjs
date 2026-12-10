import { test } from 'node:test';
import assert from 'node:assert/strict';

function makeBrowser() {
  const clock = { t: 0 };
  const sent = [];
  const listeners = new Map();
  const store = new Map();

  globalThis.performance = { now: () => clock.t };
  globalThis.location = { href: 'http://site.test/a', pathname: '/a', protocol: 'http:' };
  globalThis.document = {
    visibilityState: 'visible',
    title: 'page a',
    cookie: '',
    addEventListener: (type, fn) => {
      if (!listeners.has(type)) listeners.set(type, []);
      listeners.get(type).push(fn);
    },
    removeEventListener: () => {},
  };
  globalThis.window = {
    addEventListener: (type, fn) => {
      if (!listeners.has(type)) listeners.set(type, []);
      listeners.get(type).push(fn);
    },
  };
  Object.defineProperty(globalThis, 'navigator', {
    configurable: true,
    value: {
      sendBeacon: (url, blob) => {
        sent.push({ url, blob });
        return true;
      },
    },
  });
  globalThis.localStorage = {
    getItem: (key) => store.get(key) ?? null,
    setItem: (key, value) => store.set(key, value),
    removeItem: (key) => store.delete(key),
  };

  return { clock, sent, listeners, store };
}

async function loadClient(tag) {
  return import(`../src/client.js?${tag}`);
}

function eventsOf(sent) {
  return Promise.all(sent.map(async ({ blob }) => JSON.parse(await blob.text()).events[0]));
}

test('客户端按路由切换与隐藏结算页面停留', async () => {
  const { clock, sent, listeners } = makeBrowser();
  const { createTracker } = await loadClient(`dwell-${Date.now()}`);

  const tracker = createTracker({ endpoint: 'http://site.test/collect', heartbeatMs: 60_000 });

  clock.t = 3_000;
  globalThis.location = { href: 'http://site.test/b', pathname: '/b', protocol: 'http:' };
  tracker.pageview({ path: '/b' });

  clock.t = 3_500;
  globalThis.document.visibilityState = 'hidden';
  for (const fn of listeners.get('visibilitychange') ?? []) fn();

  const events = await eventsOf(sent);
  const leaves = events.filter((e) => e.type === 'page_leave');
  assert.equal(leaves.length, 2);
  assert.equal(leaves[0].path, '/a');
  assert.equal(leaves[0].dwell_ms, 3_000);
  assert.equal(leaves[1].path, '/b');
  assert.equal(leaves[1].dwell_ms, 500);

  const types = events.map((e) => e.type);
  assert.deepEqual(types.slice(0, 2), ['session_start', 'pageview']);
  assert.ok(types.includes('leave'));

  tracker.stop();
});
