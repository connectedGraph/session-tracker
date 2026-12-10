// SQLite 存储实现，依赖 Node 内置 node:sqlite，无第三方依赖。
// 生产可替换为同等接口的 Postgres / ClickHouse 实现。

import { DatabaseSync } from 'node:sqlite';
import { readFileSync } from 'node:fs';

const SCHEMA_URL = new URL('./schema.sql', import.meta.url);

export class SqliteStorage {
  constructor(file = ':memory:') {
    // 建表语句在构造时读取，模块顶层不产生任何 I/O 副作用。
    this.db = new DatabaseSync(file);
    this.db.exec(readFileSync(SCHEMA_URL, 'utf8'));

    this.insertEventStmt = this.db.prepare(`
      insert or ignore into tracker_event
        (id, received_at, ts, type, session_id, visitor_id, url, path, title, referrer,
         active_ms, dwell_ms, visible, user_agent, ip, country, country_code, region, city,
         is_bot, bot_reason, props)
      values (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `);

    this.getSessionStmt = this.db.prepare(`
      select id, visitor_id as visitorId, started_at as startedAt, last_seen_at as lastSeenAt,
             active_ms as activeMs, span_ms as spanMs, pageviews,
             entry_path as entryPath, exit_path as exitPath, referrer,
             user_agent as userAgent, ip, country, country_code as countryCode,
             region, city, events_count as eventsCount, bot_reason as botReason,
             is_bot as isBot
      from tracker_session where id = ?
    `);

    this.upsertSessionStmt = this.db.prepare(`
      insert into tracker_session
        (id, visitor_id, started_at, last_seen_at, active_ms, span_ms, pageviews,
         entry_path, exit_path, referrer, user_agent, ip,
         country, country_code, region, city, events_count, bot_reason, is_bot)
      values (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      on conflict(id) do update set
        visitor_id   = coalesce(tracker_session.visitor_id, excluded.visitor_id),
        started_at   = min(tracker_session.started_at, excluded.started_at),
        last_seen_at = max(tracker_session.last_seen_at, excluded.last_seen_at),
        active_ms    = max(tracker_session.active_ms, excluded.active_ms),
        span_ms      = excluded.span_ms,
        pageviews    = excluded.pageviews,
        exit_path    = coalesce(excluded.exit_path, tracker_session.exit_path),
        referrer     = coalesce(tracker_session.referrer, excluded.referrer),
        user_agent   = coalesce(tracker_session.user_agent, excluded.user_agent),
        ip           = coalesce(tracker_session.ip, excluded.ip),
        country      = coalesce(tracker_session.country, excluded.country),
        country_code = coalesce(tracker_session.country_code, excluded.country_code),
        region       = coalesce(tracker_session.region, excluded.region),
        city         = coalesce(tracker_session.city, excluded.city),
        events_count = excluded.events_count,
        bot_reason   = coalesce(tracker_session.bot_reason, excluded.bot_reason),
        is_bot       = max(tracker_session.is_bot, excluded.is_bot)
    `);
  }

  async insertEvent(e) {
    this.insertEventStmt.run(
      e.id, e.receivedAt, e.ts, e.type, e.session_id, e.visitor_id ?? null,
      e.url ?? null, e.path ?? null, e.title ?? null, e.referrer ?? null,
      e.active_ms, e.dwell_ms, e.visible, e.user_agent ?? null, e.ip ?? null,
      e.country ?? null, e.country_code ?? null, e.region ?? null, e.city ?? null,
      e.is_bot, e.bot_reason ?? null, e.props,
    );
  }

  async getSession(id) {
    const row = this.getSessionStmt.get(id);
    if (!row) return null;
    return { ...row, isBot: Boolean(row.isBot) };
  }

  async upsertSession(s) {
    this.upsertSessionStmt.run(
      s.id, s.visitorId ?? null, s.startedAt, s.lastSeenAt, s.activeMs, s.spanMs,
      s.pageviews, s.entryPath ?? null, s.exitPath ?? null, s.referrer ?? null,
      s.userAgent ?? null, s.ip ?? null,
      s.country ?? null, s.countryCode ?? null, s.region ?? null, s.city ?? null,
      s.eventsCount ?? 0, s.botReason ?? null, s.isBot ? 1 : 0,
    );
  }

  /** 直接执行只读查询，供业务分析使用。 */
  query(sql, ...params) {
    return this.db.prepare(sql).all(...params);
  }
}
