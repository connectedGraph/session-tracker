-- 原始事件表：只追加，便于后续任意分析或导出。
create table if not exists tracker_event (
  id           text primary key,
  received_at  integer not null,           -- 服务端接收时间（epoch ms）
  ts           integer not null,           -- 客户端上报时间（epoch ms）
  type         text    not null,           -- session_start | pageview | heartbeat | leave | event
  session_id   text    not null,
  visitor_id   text,
  url          text,
  path         text,
  title        text,
  referrer     text,
  active_ms    integer not null default 0, -- 客户端累计可见时长
  dwell_ms     integer not null default 0, -- page_leave 事件的页面停留时长
  visible      integer,
  user_agent   text,
  ip           text,
  country      text,                       -- 以下四列由 geo 查询器填写，未配置时为空
  country_code text,
  region       text,                       -- 省 / 州
  city         text,
  is_bot       integer not null default 0,
  bot_reason   text,                       -- ua:empty | ua:script | ua:bot | webdriver | no-fetch-metadata | cadence:no-pageview
  props        text                        -- JSON 字符串，自定义事件参数
);

create index if not exists idx_event_session on tracker_event (session_id, ts);
create index if not exists idx_event_ts      on tracker_event (ts);
create index if not exists idx_event_path    on tracker_event (path);
create index if not exists idx_event_geo     on tracker_event (country_code, region);

-- 会话表：每次上报增量更新。
create table if not exists tracker_session (
  id           text primary key,
  visitor_id   text,
  started_at   integer not null,           -- 客户端首事件时间（经钳制），epoch ms
  last_seen_at integer not null,           -- 服务端最后一次接收时间
  active_ms    integer not null default 0, -- 可见时长上界
  span_ms      integer not null default 0, -- 首末事件墙钟跨度
  pageviews    integer not null default 0,
  entry_path   text,
  exit_path    text,
  referrer     text,
  user_agent   text,
  ip           text,
  country      text,
  country_code text,
  region       text,
  city         text,
  events_count integer not null default 0,
  bot_reason   text,
  is_bot       integer not null default 0
);

create index if not exists idx_session_start on tracker_session (started_at);
create index if not exists idx_session_bot   on tracker_session (is_bot);
create index if not exists idx_session_geo   on tracker_session (country_code, region, city);
