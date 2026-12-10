# session-tracker

[![ci](https://github.com/connectedGraph/session-tracker/actions/workflows/ci.yml/badge.svg)](https://github.com/connectedGraph/session-tracker/actions/workflows/ci.yml)
[![npm](https://img.shields.io/npm/v/session-tracker.svg)](https://www.npmjs.com/package/session-tracker)

零依赖的 Web 会话埋点：浏览器 SDK + 运行时无关的服务端接收器 + 可替换存储，可选离线 IP 归属地（ip2region）。只提供协议、会话规则和存储接口，业务分析直接写 SQL，不附带看板，也不需要 Docker。

## 安装

```bash
npm install session-tracker
```

浏览器入口 `session-tracker/client` 是纯 ESM、零依赖，gzip 后约 1.5 KB；服务端核心只依赖标准 `Request`/`Response`，可运行于 Node、Bun、Deno、Workers 与 Next.js Route Handler。

## 快速开始

服务端（Next.js App Router 为例）：

```js
// app/collect/route.js
import { createTracker } from 'session-tracker';
import { SqliteStorage } from 'session-tracker/sqlite';
import { openIp2Region } from 'session-tracker/geo';

const storage = new SqliteStorage(process.env.DB_FILE || ':memory:');
const geo = openIp2Region(); // 使用包内的 ip2region_v4.xdb；不需要归属地时传 null
const tracker = createTracker({ storage, geo });

export const POST = (req) => tracker.handle(req);
export const OPTIONS = (req) => tracker.handle(req);
```

浏览器：

```js
import { createTracker } from 'session-tracker/client';

const tracker = createTracker({ endpoint: '/collect' });
tracker.pageview();                       // SPA 路由切换时手动调用
tracker.track('click_cta', { position: 'hero' });
```

服务端首次进入时自动发送 `session_start` 与 `pageview`，之后每 15 秒一次心跳；切换路由、页面隐藏或卸载时结算当前页面的 `page_leave`，并发送 `leave`。

## 工作方式

```
浏览器 SDK ──POST /collect──▶ createTracker().handle(Request)
                                   │
                                   ├─ 校验、bot 标记、IP 提取
                                   ├─ 事件入库（幂等）
                                   └─ 会话增量聚合
                                            │
                                     Storage 三方法
                              insertEvent / getSession / upsertSession
```

会话与时长规则：

- 心跳间隔默认 15 秒，仅在页面可见时发送，隐藏期间不计时。
- 会话保存在 localStorage；距上次活动超过 30 分钟即生成新会话。
- `active_ms` 记录可见活跃时长，`span_ms` 记录首末事件的墙钟跨度，两者分开存储。
- 客户端与服务端时间偏差超过 5 分钟时，首事件时间按服务端时间计算。
- 单会话跨度上限 12 小时，活跃时长上限为跨度加 5 分钟，防止伪造上报。

机器人与网络：

- 判定结果写入事件的 `bot_reason`，并同步到会话；`is_bot` 为布尔汇总。事件照常入库，分析时过滤而不是丢弃。
- 判定信号：空 UA；脚本 UA（`curl`、`wget`、`python-requests`、`axios`、`okhttp`、`Go-http-client`、`scrapy`、`sqlmap`、`nuclei` 等）；已知爬虫、无头浏览器、AI 抓取器与可用性监控；`navigator.webdriver`；缺少 `Sec-Fetch-Site` 与 `Sec-Fetch-Mode`；连续 5 个事件无 `pageview` 的会话。
- 判定只做标记，不拦截。UA 与 Fetch Metadata 均可伪造，脚本复制完整协议后仍会通过；需要更强保证时在边缘层使用 TLS 指纹或人机验证。
- `fetchMetadataCheck: false` 可关闭 Fetch Metadata 检查，适用于反向代理剥离请求头的部署。
- IP 依次取 `cf-connecting-ip`、`x-forwarded-for` 首段、`x-real-ip`，可关闭代理信任。
- 访客 ID 为一年期第一方 Cookie `_tv`；基于 IP + UA 的设备识别未实现，留作可插拔模块。

## 页面停留

`pageview` 与 `page_leave` 成对上报页面级停留。切换路由（调用 `tracker.pageview()`）、页面隐藏、`pagehide` 与 `stop()` 时，SDK 结算当前页面累计的可见时长，以 `page_leave` 发送 `dwell_ms`，随后计时归零。多次隐藏与恢复会产生多段 `page_leave`，同一会话内按 `path` 求和即为该页总停留时间。

停留只统计页面可见的时间，后台标签页不计入；单段小于 250 ms 不发送。

## 协议

`POST <endpoint>`，`content-type: text/plain` 或 `application/json`：

```json
{
  "v": 1,
  "events": [
    {
      "id": "uuid",
      "type": "session_start | pageview | page_leave | heartbeat | leave | event",
      "ts": 1764000000000,
      "sid": "会话 ID",
      "vid": "访客 ID",
      "url": "https://example.com/page",
      "path": "/page",
      "title": "标题",
      "ref": "来源页",
      "active_ms": 15000,
      "dwell_ms": 4200,
      "visible": true,
      "props": { "name": "click_cta", "position": "hero" }
    }
  ]
}
```

单批不超过 50 个事件，请求体不超过 64 KB，`props` 序列化后不超过 4 KB；事件 `id` 作为幂等键。浏览器端优先使用 `sendBeacon` 与 `text/plain`，避免 CORS 预检，并保证卸载时送达。

服务端启用 `authToken` 时，密钥通过请求头 `x-tracker-token` 或查询参数 `k` 提交；浏览器 SDK 使用 `token` 选项自动以 `?k=` 附加到采集地址。

## 服务端配置

```js
createTracker({
  storage,                  // 必填，三个方法的对象
  idleTimeoutMs: 30 * 60_000,
  allowedOrigins: '*',      // 或字符串数组
  maxEvents: 50,
  maxBodyBytes: 64 * 1024,
  maxPropsBytes: 4 * 1024,
  trustProxy: true,
  authToken: null,          // 字符串时开启校验：x-tracker-token 或 ?k=
  authorize: null,          // async (request, ctx) => boolean | Response
  rateLimit: null,          // { windowMs, max }，按 IP 或 Origin 计数
  fetchMetadataCheck: true, // 缺少 Sec-Fetch-* 时标记为可疑，代理会剥离头时关闭
  now: Date.now,            // 测试注入时钟
  onError: (err) => {},     // 缺省时抛出，返回 500
});
```

## 鉴权与限流

默认只做 CORS。需要阻止任意站点向采集端点写入时，按需开启：

```js
createTracker({
  storage,
  authToken: 'ingest-secret',                 // 请求头 x-tracker-token 或 ?k=
  rateLimit: { windowMs: 60_000, max: 120 },  // 每个 IP（无 IP 时按 Origin）每分钟
  authorize: async (request, { ip, isBot, origin, body }) => {
    return !isBot;                            // 返回 false 拒绝，返回 Response 可自定义响应
  },
});
```

浏览器端：

```js
createTracker({ endpoint: '/collect', token: 'ingest-secret' });
```

`sendBeacon` 无法自定义请求头，因此 SDK 把密钥以 `?k=` 附加到采集地址；改用 `fetch` 传输时也可以直接发送 `x-tracker-token`。

安全性说明：页面内的密钥对所有访客可见，`authToken` 只能拦住不知道密钥的站点刷量，不能阻止有人复制密钥。需要防伪造时应改为服务端签发短期签名（例如 `HMAC(ip + 时间窗)`），当前版本未实现。

## IP 归属地（可选）

包内附带 ip2region IPv4 数据文件（`data/ip2region_v4.xdb`，11 MB，构建于 2026-07-09，Apache-2.0），无需联网即可解析：

```js
import { openIp2Region } from 'session-tracker/geo';

const geo = openIp2Region();            // 省略路径时读取包内数据
const hit = geo.lookup('114.114.114.114');
// { country: '中国', province: '江苏省', city: '南京市', isp: null, countryCode: 'CN', ... }
```

解析结果写入事件的 `country`、`country_code`、`region`、`city`，并同步到会话的同名字段。查询器同步返回；`createTracker` 也接受返回 Promise 的 `lookup`，便于替换为 HTTP 接口。私有地址、IPv6、保留段与非法输入一律返回 `null`，不产生半截数据。

- 覆盖范围：中国大陆到城市，境外多数到省/州，部分到城市；结果仅供统计，不用于计费或风控。
- 更新数据：从 ip2region 上游下载新的 `ip2region_v4.xdb` 覆盖即可，读取器按文件头校验版本。
- 数据来源与许可证见 [THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md)。
- 部署在 Cloudflare 之后时，`cf-ipcountry` 只有国家码；需要省市仍要使用 xdb 或 IP 接口。

## 存储

接口只有三个异步方法，替换后端不影响核心逻辑：

```js
{ insertEvent(event), getSession(id), upsertSession(session) }
```

内置 `session-tracker/sqlite` 使用 Node 内置 `node:sqlite`，无第三方依赖。0.3.0 起事件与会话新增 `bot_reason`、会话新增 `events_count` 列，旧库需重建或手工 `ALTER TABLE`。PostgreSQL 版本只需把 `src/schema.sql` 的 `integer` 改为 `bigint`、时间字段改为 `timestamptz`，`max()` 换成 `greatest()`。

常用查询（SQLite 语法）：

```sql
-- 每日会话、访客、平均活跃时长
select date(started_at / 1000, 'unixepoch') as day,
       count(*) as sessions,
       count(distinct visitor_id) as visitors,
       sum(pageviews) as pageviews,
       round(avg(active_ms) / 1000.0, 1) as avg_active_s
from tracker_session
where is_bot = 0
group by day
order by day desc;

-- 次日留存
with first_seen as (
  select visitor_id, min(date(started_at / 1000, 'unixepoch')) as d
  from tracker_session where is_bot = 0 group by visitor_id
),
visits as (
  select distinct visitor_id, date(started_at / 1000, 'unixepoch') as d
  from tracker_session where is_bot = 0
)
select f.d as cohort_day,
       count(distinct f.visitor_id) as cohort,
       count(distinct v.visitor_id) as returned_next_day
from first_seen f
left join visits v
  on v.visitor_id = f.visitor_id and v.d = date(f.d, '+1 day')
group by f.d
order by f.d desc
limit 30;

-- 页面平均停留
select path,
       count(*) as leaves,
       round(avg(dwell_ms) / 1000.0, 1) as avg_seconds
from tracker_event
where type = 'page_leave' and is_bot = 0 and dwell_ms > 0
group by path
order by leaves desc
limit 20;

-- 按原因查看可疑会话
select bot_reason, count(*) as sessions
from tracker_session
where is_bot = 1
group by bot_reason
order by sessions desc;
```

## 设计取舍

PostHog、Umami、Matomo、Countly 以平台形态交付：接收端、存储、看板打包成 Docker 或 Next.js 应用，SDK 只是附属。本项目相反，只有协议、会话规则与存储接口。代价是没有现成看板与自动埋点，收益是零运行时依赖、数据完全自有、每一层都可替换。

已知限制：

- 页面停留按 `path` 与 `page_leave` 聚合，不区分同一路径的多次进入，也未采集滚动深度与元素曝光。
- 来源判定是启发式的，UA、`navigator.webdriver` 与 Fetch Metadata 都可伪造；脚本复制完整协议后仍会通过。
- 暂无 TypeScript 类型声明与 CJS 产物。

## 开发

```bash
node --test          # 18 项用例，无第三方依赖
node src/demo.mjs    # http://127.0.0.1:8099/
```

演示服务器默认使用内存库，`DB_FILE=/path/tracker.db` 可落盘。CI 在 Node 24 上运行测试并检查发布清单。

发布产物含 `src`、`data`（11 MB xdb）与文档，测试与演示服务器不进入 tarball，`npm pack` 实测 4.9 MB；`sideEffects: false` 与子路径导出保证 tree shaking 和浏览器包体积。esbuild 实测 client 入口 minify 3.25 KB、gzip 1.5 KB。不需要归属地时可以跳过 `geo` 入口，`data` 目录仍会随包下载。

## License

MIT。随包附带的 ip2region 数据为 Apache-2.0，详见 [THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md)。
