import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createTracker } from '../src/tracker.mjs';
import { openIp2Region } from '../src/geo.mjs';
import { existsSync } from 'node:fs';
import { SqliteStorage } from '../src/sqlite.mjs';

const UA = 'Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 Chrome/131.0 Safari/537.36';

function makeHarness() {
  const clock = { t: 1_764_000_000_000 };
  const storage = new SqliteStorage(':memory:');
  const tracker = createTracker({ storage, now: () => clock.t });
  const send = (events, { ua = UA, origin = 'http://site.test', method = 'POST', body, fetchMeta = true } = {}) => {
    const headers = { 'content-type': 'text/plain', 'user-agent': ua, origin };
    if (fetchMeta) {
      headers['sec-fetch-site'] = 'same-origin';
      headers['sec-fetch-mode'] = 'no-cors';
    }
    return tracker.handle(
      new Request('http://site.test/collect', {
        method,
        headers,
        body: method === 'POST' ? body ?? JSON.stringify({ v: 1, events }) : undefined,
      }),
    );
  };
  return { clock, storage, tracker, send };
}

function evt(overrides) {
  return { id: `e${Math.random().toString(36).slice(2)}`, ts: Date.now(), ...overrides };
}

test('会话累计活跃时长、跨度与 pageview 数', async () => {
  const { clock, storage, send } = makeHarness();
  const t0 = clock.t;

  let res = await send([
    evt({ type: 'session_start', ts: t0, sid: 's1', vid: 'v1', path: '/', url: 'http://site.test/' }),
    evt({ type: 'pageview', ts: t0, sid: 's1', vid: 'v1', path: '/', active_ms: 0 }),
  ]);
  assert.equal(res.status, 204);

  clock.t = t0 + 15_000;
  await send([evt({ type: 'heartbeat', ts: clock.t, sid: 's1', vid: 'v1', path: '/', active_ms: 15_000 })]);

  clock.t = t0 + 30_000;
  await send([evt({ type: 'heartbeat', ts: clock.t, sid: 's1', vid: 'v1', path: '/pricing', active_ms: 30_000 })]);

  clock.t = t0 + 45_000;
  await send([evt({ type: 'leave', ts: clock.t, sid: 's1', vid: 'v1', path: '/pricing', active_ms: 45_000 })]);

  const row = storage.query('select * from tracker_session where id = ?', 's1')[0];
  assert.equal(row.active_ms, 45_000);
  assert.equal(row.span_ms, 45_000);
  assert.equal(row.pageviews, 1);
  assert.equal(row.exit_path, '/pricing');
  assert.equal(row.is_bot, 0);
  assert.equal(storage.query('select count(*) c from tracker_event')[0].c, 5);
});

test('机器人 UA 标记为 bot', async () => {
  const { storage, send } = makeHarness();
  await send([evt({ type: 'pageview', sid: 's2', vid: 'v2', path: '/' })], { ua: 'GPTBot/1.0' });
  const row = storage.query('select is_bot from tracker_session where id = ?', 's2')[0];
  assert.equal(row.is_bot, 1);
});

test('事件 id 重复时不重复入库', async () => {
  const { storage, send } = makeHarness();
  const e = evt({ id: 'dup', type: 'pageview', sid: 's3', vid: 'v3', path: '/' });
  await send([e]);
  await send([e]);
  assert.equal(storage.query('select count(*) c from tracker_event')[0].c, 1);
  assert.equal(storage.query('select pageviews from tracker_session where id = ?', 's3')[0].pageviews, 2);
});

test('非法输入被拒绝', async () => {
  const { send } = makeHarness();
  assert.equal((await send(null, { body: '{bad json' })).status, 400);
  assert.equal((await send([])).status, 400);
  assert.equal((await send(Array.from({ length: 51 }, () => evt({ type: 'pageview', sid: 's4' })))).status, 413);
  assert.equal((await send(null, { method: 'GET' })).status, 405);
});

test('CORS 预检与来源限制', async () => {
  const { tracker } = makeHarness();
  const ok = await tracker.handle(
    new Request('http://site.test/collect', { method: 'OPTIONS', headers: { origin: 'http://site.test' } }),
  );
  assert.equal(ok.status, 204);
  assert.equal(ok.headers.get('access-control-allow-origin'), 'http://site.test');

  const restricted = createTracker({
    storage: new SqliteStorage(':memory:'),
    allowedOrigins: ['http://site.test'],
  });
  const bad = await restricted.handle(
    new Request('http://site.test/collect', { method: 'OPTIONS', headers: { origin: 'http://evil.test' } }),
  );
  assert.equal(bad.status, 403);
});

test('超长 props 被丢弃但事件保留', async () => {
  const { storage, send } = makeHarness();
  await send([evt({ type: 'event', sid: 's5', props: { name: 'x', blob: 'a'.repeat(5000) } })]);
  const row = storage.query('select props from tracker_event where session_id = ?', 's5')[0];
  assert.equal(row.props, null);
});

test('未知事件类型被忽略', async () => {
  const { storage, send } = makeHarness();
  await send([evt({ type: 'nonsense', sid: 's6' })]);
  assert.equal(storage.query('select count(*) c from tracker_event')[0].c, 0);
});

test('聚合查询可用', async () => {
  const { clock, storage, send } = makeHarness();
  const t0 = clock.t;
  await send([evt({ type: 'pageview', ts: t0, sid: 'a', path: '/' })]);
  clock.t = t0 + 10_000;
  await send([evt({ type: 'leave', ts: clock.t, sid: 'a', path: '/', active_ms: 10_000 })]);
  clock.t = t0 + 20_000;
  await send([evt({ type: 'pageview', ts: clock.t, sid: 'b', path: '/' })]);

  const summary = storage.query(`
    select count(*) sessions, sum(pageviews) pv, cast(avg(active_ms) as integer) avg_active
    from tracker_session
  `)[0];
  assert.equal(summary.sessions, 2);
  assert.equal(summary.pv, 2);
  assert.equal(summary.avg_active, 5_000);
});

test('ip2region xdb：国内到城市，私有地址返回 null', () => {
  const file = new URL('../data/ip2region_v4.xdb', import.meta.url);
  if (!existsSync(file)) return;

  const geo = openIp2Region(file.pathname);
  const cn = geo.lookup('114.114.114.114');
  assert.equal(cn.countryCode, 'CN');
  assert.ok(cn.province && cn.city);

  const us = geo.lookup('8.8.8.8');
  assert.equal(us.countryCode, 'US');

  assert.equal(geo.lookup('192.168.1.1'), null);
  assert.equal(geo.lookup('not-an-ip'), null);
});

test('geo 查询结果写入事件与会话，支持异步查询器', async () => {
  const storage = new SqliteStorage(':memory:');
  const tracker = createTracker({
    storage,
    geo: {
      lookup: async (ip) =>
        ip === '203.0.113.9'
          ? { country: '中国', countryCode: 'CN', province: '广东省', city: '深圳市' }
          : null,
    },
  });

  const res = await tracker.handle(
    new Request('http://site.test/collect', {
      method: 'POST',
      headers: {
        'content-type': 'text/plain',
        'user-agent': UA,
        'x-forwarded-for': '203.0.113.9',
      },
      body: JSON.stringify({ v: 1, events: [evt({ type: 'pageview', sid: 'geo1', vid: 'vg', path: '/' })] }),
    }),
  );
  assert.equal(res.status, 204);

  const session = storage.query(
    'select country, country_code, region, city from tracker_session where id = ?',
    'geo1',
  )[0];
  assert.deepEqual({ ...session }, { country: '中国', country_code: 'CN', region: '广东省', city: '深圳市' });

  const event = storage.query('select country, city from tracker_event where session_id = ?', 'geo1')[0];
  assert.deepEqual({ ...event }, { country: '中国', city: '深圳市' });
});

test('page_leave 写入页面停留时长', async () => {
  const { storage, send } = makeHarness();
  await send([evt({ type: 'pageview', sid: 'p1', path: '/a' })]);
  await send([evt({ type: 'page_leave', sid: 'p1', path: '/a', dwell_ms: 4_200, active_ms: 4_200 })]);

  const row = storage.query("select dwell_ms, path from tracker_event where type = 'page_leave'")[0];
  assert.equal(row.dwell_ms, 4_200);
  assert.equal(row.path, '/a');
});

test('authToken 校验请求头与查询参数', async () => {
  const storage = new SqliteStorage(':memory:');
  const tracker = createTracker({ storage, authToken: 's3cret' });

  const post = (url, headers = {}) =>
    tracker.handle(
      new Request(url, {
        method: 'POST',
        headers: { 'content-type': 'text/plain', ...headers },
        body: JSON.stringify({ v: 1, events: [evt({ type: 'pageview', sid: 'a1', path: '/' })] }),
      }),
    );

  assert.equal((await post('http://site.test/collect')).status, 401);
  assert.equal((await post('http://site.test/collect', { 'x-tracker-token': 's3cret' })).status, 204);
  assert.equal((await post('http://site.test/collect?k=s3cret')).status, 204);
  assert.equal((await post('http://site.test/collect?k=wrong')).status, 401);
});

test('authorize 钩子可拒绝请求', async () => {
  const storage = new SqliteStorage(':memory:');
  const tracker = createTracker({
    storage,
    authorize: async (request, ctx) => ctx.ip !== '203.0.113.7',
  });

  const post = (ip) =>
    tracker.handle(
      new Request('http://site.test/collect', {
        method: 'POST',
        headers: { 'content-type': 'text/plain', 'x-forwarded-for': ip },
        body: JSON.stringify({ v: 1, events: [evt({ type: 'pageview', sid: `au-${ip}`, path: '/' })] }),
      }),
    );

  assert.equal((await post('203.0.113.7')).status, 403);
  assert.equal((await post('203.0.113.8')).status, 204);
});

test('rateLimit 超过阈值返回 429', async () => {
  const storage = new SqliteStorage(':memory:');
  const clock = { t: 1_764_000_000_000 };
  const tracker = createTracker({
    storage,
    rateLimit: { windowMs: 60_000, max: 2 },
    now: () => clock.t,
  });

  const post = () =>
    tracker.handle(
      new Request('http://site.test/collect', {
        method: 'POST',
        headers: { 'content-type': 'text/plain', origin: 'http://site.test' },
        body: JSON.stringify({ v: 1, events: [evt({ type: 'pageview', sid: 'rl', path: '/' })] }),
      }),
    );

  assert.equal((await post()).status, 204);
  assert.equal((await post()).status, 204);
  const limited = await post();
  assert.equal(limited.status, 429);
  assert.equal(limited.headers.get('retry-after'), '60');
});

test('脚本 UA、空 UA 与缺失 Fetch Metadata 被标记', async () => {
  const { storage, send } = makeHarness();

  await send([evt({ type: 'pageview', sid: 'c1', path: '/' })], { ua: 'curl/8.14.1' });
  const curl = storage.query('select is_bot, bot_reason from tracker_session where id = ?', 'c1')[0];
  assert.equal(curl.is_bot, 1);
  assert.equal(curl.bot_reason, 'ua:script');

  await send([evt({ type: 'pageview', sid: 'c2', path: '/' })], { fetchMeta: false });
  assert.equal(
    storage.query('select bot_reason from tracker_session where id = ?', 'c2')[0].bot_reason,
    'no-fetch-metadata',
  );

  await send([evt({ type: 'pageview', sid: 'c3', path: '/' })], { ua: '' });
  assert.equal(
    storage.query('select bot_reason from tracker_session where id = ?', 'c3')[0].bot_reason,
    'ua:empty',
  );
});

test('webdriver 标记进入事件与会话', async () => {
  const { storage, send } = makeHarness();
  await send([evt({ type: 'pageview', sid: 'w1', path: '/', webdriver: true })]);

  assert.equal(
    storage.query("select bot_reason from tracker_event where session_id = 'w1'")[0].bot_reason,
    'webdriver',
  );
  assert.equal(storage.query("select is_bot from tracker_session where id = 'w1'")[0].is_bot, 1);
});

test('只有心跳、没有 pageview 的会话按脚本标记', async () => {
  const { clock, storage, send } = makeHarness();

  for (let i = 0; i < 5; i += 1) {
    clock.t += 15_000;
    await send([evt({ type: 'heartbeat', sid: 'hb1', ts: clock.t, path: '/', active_ms: i * 15_000 })]);
  }

  const row = storage.query(
    "select events_count, pageviews, is_bot, bot_reason from tracker_session where id = 'hb1'",
  )[0];
  assert.equal(row.events_count, 5);
  assert.equal(row.pageviews, 0);
  assert.equal(row.is_bot, 1);
  assert.equal(row.bot_reason, 'cadence:no-pageview');
});
