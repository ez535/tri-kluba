// Метрики «Триквиза»: один источник цифр для закрытого CLI, /metrics и тестов.
// Только чтение; работает и на базе до миграции (там часть таблиц отсутствует).
import crypto from 'node:crypto';
import { experimentGroup } from './growth.mjs';

const DAY = 86400000;
const day = ms => new Date(ms).toISOString().slice(0, 10);

export function collectMetrics(db, { since = 0, days = 14, now = Date.now(), tzOffsetMin = 180 } = {}) {
  const hasTable = name => !!db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?").get(name);
  const hasColumn = (table, col) => db.prepare(`PRAGMA table_info(${table})`).all().some(c => c.name === col);
  const lifecycle = hasColumn('matches', 'status');
  const hasUsers = hasTable('users'), hasSessions = hasTable('app_sessions');
  const hasTraining = hasTable('training_results'), hasRatings = hasTable('ratings');
  const hasRooms = hasTable('rooms'), hasMembers = hasTable('room_members'), hasReports = hasTable('reports');

  const u = hasUsers ? db.prepare(`SELECT COUNT(*) AS total,
      COUNT(CASE WHEN created >= ? THEN 1 END) AS fresh,
      COUNT(CASE WHEN seen >= ? THEN 1 END) AS active,
      COUNT(CASE WHEN tg_id IS NOT NULL THEN 1 END) AS telegram
    FROM users`).get(since, since) : { total: 0, fresh: 0, active: 0, telegram: 0 };
  const users = { total: u.total, new: u.fresh, active: u.active, telegram: u.telegram, guests: u.total - u.telegram };

  const s = hasSessions ? db.prepare(`SELECT COUNT(*) AS sessions, COUNT(DISTINCT uid) AS unique_users,
      COALESCE(SUM(active_ms), 0) AS active_ms FROM app_sessions WHERE started >= ?`).get(since)
    : { sessions: 0, unique_users: 0, active_ms: 0 };
  const sessions = { sessions: s.sessions, unique_users: s.unique_users, active_ms: s.active_ms,
    avg_ms: s.sessions ? Math.round(s.active_ms / s.sessions) : 0 };

  const m = lifecycle ? db.prepare(`SELECT
      COUNT(CASE WHEN started >= $since THEN 1 END) AS started,
      COUNT(CASE WHEN status = 'completed' AND finished > 0 AND finished >= $since THEN 1 END) AS completed,
      COUNT(CASE WHEN interrupted >= $since THEN 1 END) AS interrupted
      FROM matches`).get({ $since: since })
    : { started: 0, completed: db.prepare('SELECT COUNT(*) AS n FROM matches WHERE finished > 0 AND finished >= ?').get(since).n,
      interrupted: 0 };
  // Кто именно играл: уникальные участники завершённых матчей.
  const played = Number(db.prepare(`SELECT COUNT(DISTINCT json_extract(r.value, '$.uid')) AS n
      FROM matches m, json_each(m.result, '$.rows') r
      WHERE m.finished > 0 AND m.finished >= ?${lifecycle ? " AND m.status = 'completed'" : ''}`).get(since).n) || 0;
  const matches = { started: m.started, completed: m.completed, interrupted: m.interrupted, players: played,
    completion_rate: m.started ? +(m.completed / m.started).toFixed(3) : 0 };

  const t = hasTraining ? db.prepare(`SELECT COUNT(*) AS games, COUNT(DISTINCT uid) AS players,
      COUNT(CASE WHEN player_points > bot_points THEN 1 END) AS wins,
      COUNT(CASE WHEN player_points = bot_points THEN 1 END) AS draws,
      COUNT(CASE WHEN player_points < bot_points THEN 1 END) AS losses,
      COALESCE(ROUND(AVG(player_points)), 0) AS avg_player,
      COALESCE(ROUND(AVG(bot_points)), 0) AS avg_bot
      FROM training_results WHERE finished >= ?`).get(since)
    : { games: 0, players: 0, wins: 0, draws: 0, losses: 0, avg_player: 0, avg_bot: 0 };
  const training = { games: t.games, players: t.players, wins: t.wins, draws: t.draws, losses: t.losses,
    avg_player_points: t.avg_player, avg_bot_points: t.avg_bot, by_level: { easy: 0, medium: 0, hard: 0 } };
  if (hasTraining) for (const row of db.prepare(`SELECT level, COUNT(*) AS games FROM training_results
      WHERE finished >= ? GROUP BY level`).all(since)) if (row.level in training.by_level) training.by_level[row.level] = row.games;

  const rooms = { created: 0, groups: 0, members: 0 };
  if (hasRooms) {
    const kindCol = hasColumn('rooms', 'kind');
    rooms.created = db.prepare('SELECT COUNT(*) AS n FROM rooms WHERE created >= ?').get(since).n;
    rooms.groups = kindCol ? db.prepare("SELECT COUNT(*) AS n FROM rooms WHERE kind = 'friends'").get().n : 0;
    rooms.members = hasMembers ? db.prepare('SELECT COUNT(DISTINCT uid) AS n FROM room_members').get().n : 0;
  }

  const reports = { total: 0, period: 0, last: null };
  if (hasReports) {
    const r = db.prepare(`SELECT COUNT(*) AS total, COUNT(CASE WHEN created >= ? THEN 1 END) AS period,
        MAX(created) AS last FROM reports`).get(since);
    Object.assign(reports, { total: r.total, period: r.period, last: r.last || null });
  }

  const rating = { players: 0, avg_points: 0, top: [] };
  if (hasRatings) {
    const r = db.prepare("SELECT COUNT(*) AS n, COALESCE(AVG(points), 0) AS avg FROM ratings WHERE period = 'all'").get();
    rating.players = r.n;
    rating.avg_points = Math.round(r.avg);
    rating.top = db.prepare(`SELECT r.uid, u.name, r.points, r.games FROM ratings r
        LEFT JOIN users u ON u.uid = r.uid WHERE r.period = 'all'
        ORDER BY r.points DESC, r.games, r.updated, r.uid LIMIT 10`).all()
      .map(x => ({ uid: x.uid, name: x.name || 'Игрок', points: x.points, games: x.games }));
  }

  const hasEvents = hasTable('analytics_events');
  return { period: { from: since, days }, users, sessions, matches, training, rooms, reports, rating,
    acquisition: collectAcquisition(db, { since, now, tzOffsetMin, hasTable }),
    daily: dailySeries(db, { days, now, hasTraining, lifecycle, hasSessions, hasUsers, hasEvents }) };
}

// ---------- источники, когорты и воронка ----------
const GROWTH_TABLES = ['users', 'app_sessions', 'training_results', 'user_attribution', 'analytics_events',
  'invites', 'wallets', 'wallet_transactions'];
export const NO_REF = '(без метки)';
const RETURN_DAYS = [1, 3, 7];
const rate = (a, b) => (b ? +(a / b).toFixed(3) : null);

function blank() {
  return { users: 0, visits: 0, named: 0, training_started: 0, training_completed: 0, training_replayed: 0,
    trainings: 0, match_players: 0, matches: 0, inviters: 0, invited: 0, rewarded: 0, spent: 0, balance: 0,
    rewarded_returned: 0, returned_any: 0, ret: Object.fromEntries(RETURN_DAYS.map(n => [n, { returned: 0, eligible: 0 }])) };
}
function finish(a) {
  const retention = Object.fromEntries(RETURN_DAYS.map(n => [`d${n}`,
    { returned: a.ret[n].returned, eligible: a.ret[n].eligible, rate: rate(a.ret[n].returned, a.ret[n].eligible) }]));
  return {
    users: a.users, visits: a.visits, named: a.named,
    training_started: a.training_started, training_completed: a.training_completed, training_replayed: a.training_replayed,
    match_players: a.match_players, invited: a.invited, ...retention,
    funnel: {
      start_rate: rate(a.training_started, a.users),
      complete_rate: rate(a.training_completed, a.training_started),
      replay_rate: rate(a.training_replayed, a.training_completed),
      replay_of_users: rate(a.training_replayed, a.users),
    },
    avg_trainings: a.users ? +(a.trainings / a.users).toFixed(2) : 0,
    avg_matches: a.users ? +(a.matches / a.users).toFixed(2) : 0,
    inviters: a.inviters,
    rewarded: a.rewarded, spent_share: rate(a.spent, a.users), avg_balance: a.users ? Math.round(a.balance / a.users) : 0,
    rewarded_returned_share: rate(a.rewarded_returned, a.rewarded), returned_any: a.returned_any,
  };
}

// Когорта — пользователи, впервые появившиеся за период. Источник — первый ref (first_ref).
// Возврат D1/D3/D7 — визит (сессия) ровно в N-й календарный день после первого, в часовом поясе tzOffsetMin
// (по умолчанию московское время). Сутки по календарю, а не «24 часа с первого визита».
// Доля считается только от тех, для кого N-й день уже наступил.
export function collectAcquisition(db, { since = 0, now = Date.now(), tzOffsetMin = 180, hasTable } = {}) {
  hasTable ||= name => !!db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?").get(name);
  const empty = { tz_offset_min: tzOffsetMin, sources: [], total: finish(blank()), groups: {}, events: {},
    invites: { invites: 0, played: 0, second_stage: 0, top: [] },
    wallet: { wallets: 0, balance: 0, granted: 0, spent: 0, by_reason: {} } };
  if (!GROWTH_TABLES.every(hasTable)) return empty;
  const off = tzOffsetMin * 60000;
  const dayOf = ms => Math.floor((ms + off) / DAY);
  const today = dayOf(now);

  const cohort = db.prepare(`WITH cohort AS (
      SELECT uid, first_ref AS ref, first_seen FROM user_attribution
      UNION ALL SELECT u.uid, NULL, u.created FROM users u
        WHERE NOT EXISTS (SELECT 1 FROM user_attribution a WHERE a.uid = u.uid))
    SELECT c.uid, c.ref, c.first_seen,
      EXISTS (SELECT 1 FROM users u WHERE u.uid = c.uid) AS named,
      EXISTS (SELECT 1 FROM analytics_events e WHERE e.uid = c.uid AND e.event = 'training_started') AS started,
      (SELECT COUNT(*) FROM training_results t WHERE t.uid = c.uid) AS trainings,
      (SELECT COUNT(*) FROM analytics_events e WHERE e.uid = c.uid AND e.event = 'match_completed') AS matches,
      (SELECT COUNT(*) FROM invites i WHERE i.inviter = c.uid AND i.first_game IS NOT NULL) AS invited,
      EXISTS (SELECT 1 FROM wallet_transactions w WHERE w.uid = c.uid AND w.amount > 0) AS rewarded,
      EXISTS (SELECT 1 FROM wallet_transactions w WHERE w.uid = c.uid AND w.amount < 0) AS spent,
      COALESCE((SELECT balance FROM wallets w WHERE w.uid = c.uid), 0) AS balance
    FROM cohort c WHERE c.first_seen >= ?`).all(since);

  const days = new Map();
  for (const r of db.prepare(`SELECT uid, CAST((started + ?) / 86400000 AS INTEGER) AS d FROM app_sessions
      WHERE started >= ? GROUP BY uid, d`).all(off, since)) {
    if (!days.has(r.uid)) days.set(r.uid, new Set());
    days.get(r.uid).add(Number(r.d));
  }

  const sources = new Map(), groups = { control: blank(), impulses: blank() }, total = blank();
  const bucket = ref => { const k = ref || NO_REF; if (!sources.has(k)) sources.set(k, blank()); return sources.get(k); };
  for (const r of cohort) {
    const first = dayOf(r.first_seen), seen = days.get(r.uid) || new Set();
    const returnedAny = [...seen].some(d => d > first);
    for (const a of [total, bucket(r.ref), groups[experimentGroup(r.uid)]]) {
      a.users++;
      if (r.named) a.named++;
      if (r.started || r.trainings > 0) a.training_started++;
      if (r.trainings > 0) a.training_completed++;
      if (r.trainings > 1) a.training_replayed++;
      a.trainings += r.trainings;
      if (r.matches > 0) a.match_players++;
      a.matches += r.matches;
      if (r.invited > 0) a.inviters++;
      a.invited += r.invited;
      if (r.rewarded) { a.rewarded++; if (returnedAny) a.rewarded_returned++; }
      if (r.spent) a.spent++;
      a.balance += r.balance;
      if (returnedAny) a.returned_any++;
      for (const n of RETURN_DAYS) if (first + n <= today) {
        a.ret[n].eligible++;
        if (seen.has(first + n)) a.ret[n].returned++;
      }
    }
  }
  // Переходы — открытия по ссылке за период (одна ссылка, открытая трижды за полчаса, — один переход).
  for (const r of db.prepare(`SELECT ref, COUNT(*) AS n FROM analytics_events
      WHERE event = 'landing_open' AND created >= ? GROUP BY ref`).all(since)) {
    bucket(r.ref).visits += r.n;
    total.visits += r.n;
  }
  const events = Object.fromEntries(db.prepare(`SELECT event, COUNT(*) AS n FROM analytics_events
    WHERE created >= ? GROUP BY event ORDER BY event`).all(since).map(r => [r.event, r.n]));

  const inv = db.prepare(`SELECT COUNT(*) AS invites, COUNT(first_game) AS played, COUNT(second_stage) AS second_stage
    FROM invites WHERE created >= ?`).get(since);
  const top = db.prepare(`SELECT i.inviter AS uid, u.name, COUNT(*) AS invites, COUNT(i.first_game) AS played
    FROM invites i LEFT JOIN users u ON u.uid = i.inviter WHERE i.created >= ?
    GROUP BY i.inviter ORDER BY played DESC, invites DESC LIMIT 10`).all(since)
    .map(x => ({ uid: x.uid, name: x.name || 'Игрок', invites: x.invites, played: x.played }));

  const w = db.prepare('SELECT COUNT(*) AS wallets, COALESCE(SUM(balance), 0) AS balance FROM wallets').get();
  const tx = db.prepare(`SELECT reason, COALESCE(SUM(amount), 0) AS amount FROM wallet_transactions
    WHERE created >= ? GROUP BY reason ORDER BY reason`).all(since);
  const wallet = { wallets: w.wallets, balance: w.balance,
    granted: tx.filter(x => x.amount > 0).reduce((s, x) => s + x.amount, 0),
    spent: -tx.filter(x => x.amount < 0).reduce((s, x) => s + x.amount, 0),
    by_reason: Object.fromEntries(tx.map(x => [x.reason, x.amount])) };

  return {
    tz_offset_min: tzOffsetMin,
    sources: [...sources.entries()].map(([ref, a]) => ({ ref, ...finish(a) }))
      .sort((a, b) => b.users - a.users || b.visits - a.visits || a.ref.localeCompare(b.ref)),
    total: finish(total),
    groups: { control: finish(groups.control), impulses: finish(groups.impulses) },
    events, invites: { ...inv, top }, wallet,
  };
}

// Строка на каждую завершённую тренировку: для выгрузки в таблицу и разбора по источникам.
export function trainingLog(db, { since = 0 } = {}) {
  const has = name => !!db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?").get(name);
  if (!has('training_results') || !has('users')) return [];
  const attr = has('user_attribution');
  return db.prepare(`SELECT * FROM (
      SELECT t.uid, ${attr ? 'a.first_ref' : 'NULL'} AS ref, ${attr ? 'COALESCE(a.first_seen, u.created)' : 'u.created'} AS first_seen,
        t.finished, t.level, t.player_points, t.bot_points,
        ROW_NUMBER() OVER (PARTITION BY t.uid ORDER BY t.finished, t.rowid) AS n
      FROM training_results t
      ${attr ? 'LEFT JOIN user_attribution a ON a.uid = t.uid' : ''}
      LEFT JOIN users u ON u.uid = t.uid)
    WHERE finished >= ? ORDER BY finished, uid`).all(since)
    .map(r => ({ uid: r.uid, ref: r.ref || '', first_seen: r.first_seen ? new Date(r.first_seen).toISOString() : '',
      date: new Date(r.finished).toISOString(), level: r.level, player_points: r.player_points,
      bot_points: r.bot_points, n: r.n }));
}

export function toCsv(rows, columns) {
  const cell = v => { const s = String(v ?? ''); return /[",;\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s; };
  return [columns.join(','), ...rows.map(r => columns.map(c => cell(r[c])).join(','))].join('\n');
}

const pct = x => (x == null ? '—' : `${Math.round(x * 100)}%`);
const SOURCE_COLUMNS = ['ref', 'visits', 'users', 'training_started', 'training_completed', 'training_replayed',
  'match_players', 'invited', 'd1', 'd3', 'd7'];
export function sourcesCsv(m) {
  return toCsv(m.acquisition.sources.map(s => ({ ...s, d1: s.d1.rate ?? '', d3: s.d3.rate ?? '', d7: s.d7.rate ?? '' })), SOURCE_COLUMNS);
}
export function formatSources(m) {
  const head = ['Источник', 'Переходы', 'Новые', 'Начали', 'Закончили', 'Повторили', 'D1', 'D3', 'D7'];
  const rows = [...m.acquisition.sources, { ref: 'ВСЕГО', ...m.acquisition.total }].map(s => [s.ref, s.visits, s.users,
    s.training_started, s.training_completed, s.training_replayed, pct(s.d1.rate), pct(s.d3.rate), pct(s.d7.rate)].map(String));
  const width = head.map((h, i) => Math.max(h.length, ...rows.map(r => r[i].length)));
  const line = r => r.map((c, i) => (i ? c.padStart(width[i]) : c.padEnd(width[i]))).join('  ');
  return [line(head), ...rows.map(line)].join('\n');
}
function formatGrowth(m) {
  const a = m.acquisition, t = a.total, f = t.funnel;
  const lines = [
    '',
    `Новые за период (когорта): ${t.users}, переходов по ссылкам: ${t.visits}`,
    `Воронка: начали тренировку ${t.training_started} (${pct(f.start_rate)}) → закончили ${t.training_completed} (${pct(f.complete_rate)}) → повторили ${t.training_replayed} (${pct(f.replay_rate)})`,
    `Возвраты: D1 ${pct(t.d1.rate)} (${t.d1.returned}/${t.d1.eligible}), D3 ${pct(t.d3.rate)} (${t.d3.returned}/${t.d3.eligible}), D7 ${pct(t.d7.rate)} (${t.d7.returned}/${t.d7.eligible})`,
    `Приглашения: ${a.invites.invites}, из них сыграли ${a.invites.played}, получили вторую награду ${a.invites.second_stage}`,
  ];
  if (a.wallet.wallets || a.wallet.granted) {
    lines.push(`Импульсы: начислено ${a.wallet.granted}, потрачено ${a.wallet.spent}, на балансах ${a.wallet.balance} (кошельков: ${a.wallet.wallets})`);
    for (const [name, g] of Object.entries(a.groups))
      lines.push(`  ${name === 'control' ? 'Контроль (без валюты)' : 'Тест (импульсы)'}: ${g.users} чел., D1 ${pct(g.d1.rate)}, D7 ${pct(g.d7.rate)}, ` +
        `тренировок на чел. ${g.avg_trainings}, повтор ${pct(g.funnel.replay_of_users)}, матчей на чел. ${g.avg_matches}, ` +
        `пригласили ${g.invited}, потратили ${pct(g.spent_share)}, средний баланс ${g.avg_balance}`);
  }
  return lines.join('\n');
}

// Ряды по дням для графиков и сравнения «сегодня против вчера».
export function dailySeries(db, { days = 14, now = Date.now(), hasTraining = true, lifecycle = true, hasSessions = true, hasUsers = true, hasEvents = false } = {}) {
  const today = new Date(now); today.setUTCHours(0, 0, 0, 0);
  const start = today.getTime() - (days - 1) * DAY;
  const out = new Map();
  for (let i = 0; i < days; i++) {
    const key = day(start + i * DAY);
    out.set(key, { day: key, matches: 0, training: 0, sessions: 0, new_users: 0, landings: 0 });
  }
  const bump = (rows, key) => { for (const r of rows) { const x = out.get(r.day); if (x) x[key] = r.n; } };
  bump(db.prepare(`SELECT date(finished / 1000, 'unixepoch') AS day, COUNT(*) AS n FROM matches
    WHERE finished > 0 AND finished >= ?${lifecycle ? " AND status = 'completed'" : ''} GROUP BY day`).all(start), 'matches');
  if (hasTraining) bump(db.prepare(`SELECT date(finished / 1000, 'unixepoch') AS day, COUNT(*) AS n
    FROM training_results WHERE finished >= ? GROUP BY day`).all(start), 'training');
  if (hasSessions) bump(db.prepare(`SELECT date(started / 1000, 'unixepoch') AS day, COUNT(*) AS n
    FROM app_sessions WHERE started >= ? GROUP BY day`).all(start), 'sessions');
  if (hasUsers) bump(db.prepare(`SELECT date(created / 1000, 'unixepoch') AS day, COUNT(*) AS n
    FROM users WHERE created >= ? GROUP BY day`).all(start), 'new_users');
  if (hasEvents) bump(db.prepare(`SELECT date(created / 1000, 'unixepoch') AS day, COUNT(*) AS n
    FROM analytics_events WHERE event = 'landing_open' AND created >= ? GROUP BY day`).all(start), 'landings');
  return [...out.values()];
}

// Текст для закрытого отчёта владельца. Имён игроков здесь нет: только агрегаты.
export function formatReport(m) {
  const lines = [
    `Триквиз — аналитика за последние ${m.period.days} дн.`,
    `Пользователи всего: ${m.users.total}`,
    `Новые пользователи: ${m.users.new}`,
    `Активные пользователи: ${m.users.active}`,
    `Из Telegram: ${m.users.telegram}, гостей: ${m.users.guests}`,
    `Сессии: ${m.sessions.sessions}`,
    `Пользователи с сессиями: ${m.sessions.unique_users}`,
    `Активное время: ${Math.round(m.sessions.active_ms / 60000)} мин.`,
    `Средняя сессия: ${Math.round(m.sessions.avg_ms / 1000)} с`,
    `Начатые сетевые матчи: ${m.matches.started}`,
    `Завершённые сетевые матчи: ${m.matches.completed}`,
    `Прерванные сетевые матчи: ${m.matches.interrupted}`,
    `Доля завершённых: ${Math.round(m.matches.completion_rate * 100)}%`,
    `Игроки в завершённых матчах: ${m.matches.players}`,
    `Тренировки с ботом: ${m.training.games} игр, ${m.training.players} игроков`,
    `  Уровни — лёгкий: ${m.training.by_level.easy}, средний: ${m.training.by_level.medium}, тяжёлый: ${m.training.by_level.hard}`,
    `  Победы / ничьи / поражения: ${m.training.wins} / ${m.training.draws} / ${m.training.losses}`,
    `  Средний счёт: ${m.training.avg_player_points} : ${m.training.avg_bot_points}`,
    `Группы друзей: ${m.rooms.groups} (создано комнат: ${m.rooms.created}, участников: ${m.rooms.members})`,
    `Рейтинг онлайн: ${m.rating.players} игроков, средние очки ${m.rating.avg_points}`,
    `Сообщения об ошибках: ${m.reports.total} всего, ${m.reports.period} за период`,
  ];
  return lines.join('\n') + (m.acquisition ? formatGrowth(m) : '');
}

export function formatDaily(m) {
  const head = 'День        Матчи  Тренировки  Сессии  Новые  Переходы';
  const rows = m.daily.map(d => `${d.day}  ${String(d.matches).padStart(5)}  ${String(d.training).padStart(10)}  ` +
    `${String(d.sessions).padStart(6)}  ${String(d.new_users).padStart(5)}  ${String(d.landings ?? 0).padStart(8)}`);
  return [head, ...rows].join('\n');
}

// Метрики в формате Prometheus: один scrape — все ключевые счётчики.
export function prometheusMetrics(m) {
  const lines = [];
  const add = (name, help, value) => lines.push(`# HELP trikviz_${name} ${help}`, `# TYPE trikviz_${name} gauge`,
    `trikviz_${name} ${Number.isFinite(value) ? value : 0}`);
  add('users_total', 'Всего пользователей', m.users.total);
  add('users_new', 'Новые пользователи за период', m.users.new);
  add('users_active', 'Активные пользователи за период', m.users.active);
  add('users_telegram', 'Пользователи из Telegram', m.users.telegram);
  add('sessions_total', 'Сессии за период', m.sessions.sessions);
  add('sessions_active_ms_total', 'Активное время, мс', m.sessions.active_ms);
  add('matches_started', 'Начатые онлайн-матчи', m.matches.started);
  add('matches_completed', 'Завершённые онлайн-матчи', m.matches.completed);
  add('matches_interrupted', 'Прерванные онлайн-матчи', m.matches.interrupted);
  add('matches_players', 'Игроки в завершённых матчах', m.matches.players);
  add('training_games', 'Матчи с ботом', m.training.games);
  add('training_players', 'Игроки тренировок', m.training.players);
  add('rooms_groups', 'Сохранённые группы друзей', m.rooms.groups);
  add('rating_players', 'Игроков в постоянном рейтинге', m.rating.players);
  add('reports_total', 'Сообщения об ошибках', m.reports.total);
  const a = m.acquisition;
  if (a) {
    add('landings', 'Переходы по ссылкам за период', a.total.visits);
    add('cohort_users', 'Новые пользователи когорты за период', a.total.users);
    add('funnel_training_started', 'Когорта: начали тренировку', a.total.training_started);
    add('funnel_training_completed', 'Когорта: закончили тренировку', a.total.training_completed);
    add('funnel_training_replayed', 'Когорта: сыграли повторно', a.total.training_replayed);
    for (const n of [1, 3, 7]) add(`retention_d${n}_permille`, `Возврат D${n}, промилле`, Math.round((a.total[`d${n}`].rate ?? 0) * 1000));
    add('invites', 'Приглашения за период', a.invites.invites);
    add('wallet_granted', 'Начислено импульсов за период', a.wallet.granted);
    add('wallet_spent', 'Потрачено импульсов за период', a.wallet.spent);
  }
  return lines.join('\n') + '\n';
}

function sameToken(a, b) {
  if (typeof a !== 'string' || typeof b !== 'string' || !a || !b) return false;
  const x = Buffer.from(a), y = Buffer.from(b);
  return x.length === y.length && crypto.timingSafeEqual(x, y);
}

// Ответ /metrics. Без ADMIN_TOKEN эндпоинт не существует (404), чтобы не светить цифры наружу.
export function metricsResponse(db, { url, headers = {} }, { token = '', online = null, now = Date.now(), tzOffsetMin = 180 } = {}) {
  const auth = String(headers.authorization || '').replace(/^Bearer\s+/i, '');
  const given = url.searchParams.get('token') || auth;
  if (!sameToken(given, token)) return { code: 404, body: 'Not found', type: 'text/plain; charset=utf-8' };
  const rawDays = url.searchParams.get('days');
  const parsed = rawDays == null || rawDays === '' ? 14 : Number(rawDays);
  const days = Math.min(365, Math.max(1, Number.isFinite(parsed) ? Math.floor(parsed) : 14));
  const metrics = collectMetrics(db, { since: now - days * DAY, days, now, tzOffsetMin });
  if (online) metrics.online = online;
  if (url.searchParams.get('format') === 'prometheus')
    return { code: 200, body: prometheusMetrics(metrics), type: 'text/plain; version=0.0.4; charset=utf-8' };
  return { code: 200, body: JSON.stringify(metrics), type: 'application/json; charset=utf-8' };
}
