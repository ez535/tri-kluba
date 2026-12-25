// Хранилище: один файл SQLite (встроенный в Node).
import { DatabaseSync } from 'node:sqlite';
import fs from 'node:fs';
import path from 'node:path';
import { MAX_MATCH_POINTS, seasonOf, seasonEnds, botRating } from './rating.mjs';
import { collectMetrics } from './metrics.mjs';

// Используется и закрытым CLI, в том числе для базы до миграции.
export function readAnalytics(db, since) {
  const lifecycle = db.prepare('PRAGMA table_info(matches)').all().some(c => c.name === 'status');
  return {
    users: db.prepare('SELECT COUNT(*) AS users, COUNT(CASE WHEN created >= ? THEN 1 END) AS new_users FROM users').get(since),
    sessions: db.prepare(`SELECT COUNT(*) AS sessions, COUNT(DISTINCT uid) AS unique_users,
      COALESCE(SUM(active_ms), 0) AS active_ms FROM app_sessions WHERE started >= ?`).get(since),
    matches: lifecycle ? db.prepare(`SELECT
      COUNT(CASE WHEN started >= $since THEN 1 END) AS started,
      COUNT(CASE WHEN status = 'completed' AND finished > 0 AND finished >= $since THEN 1 END) AS completed,
      COUNT(CASE WHEN interrupted >= $since THEN 1 END) AS interrupted
      FROM matches`).get({ $since: since }) : {
      started: 0,
      completed: db.prepare('SELECT COUNT(*) AS n FROM matches WHERE finished > 0 AND finished >= ?').get(since).n,
      interrupted: 0,
    },
  };
}

export function openDb(file) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const db = new DatabaseSync(file);
  db.exec(`
    PRAGMA busy_timeout = 3000;
    PRAGMA journal_mode = WAL;
    CREATE TABLE IF NOT EXISTS users (
      uid TEXT PRIMARY KEY, name TEXT NOT NULL, tg_id INTEGER, created INTEGER NOT NULL, seen INTEGER NOT NULL);
    CREATE TABLE IF NOT EXISTS rooms (
      code TEXT PRIMARY KEY, host_uid TEXT, chat_id INTEGER, settings TEXT, created INTEGER NOT NULL, title TEXT,
      kind TEXT NOT NULL DEFAULT 'queue');
    CREATE UNIQUE INDEX IF NOT EXISTS rooms_chat ON rooms(chat_id) WHERE chat_id IS NOT NULL;
    -- Сохранённые комнаты: игрок состоит в группе и видит её таблицу.
    CREATE TABLE IF NOT EXISTS room_members (
      room TEXT NOT NULL, uid TEXT NOT NULL, joined INTEGER NOT NULL, last_seen INTEGER NOT NULL,
      PRIMARY KEY (room, uid));
    CREATE TABLE IF NOT EXISTS matches (
      id INTEGER PRIMARY KEY AUTOINCREMENT, room TEXT NOT NULL, finished INTEGER NOT NULL, result TEXT NOT NULL);
    CREATE TABLE IF NOT EXISTS room_scores (
      room TEXT NOT NULL, uid TEXT NOT NULL, month TEXT NOT NULL,
      points INTEGER NOT NULL DEFAULT 0, games INTEGER NOT NULL DEFAULT 0,
      wins INTEGER NOT NULL DEFAULT 0, best INTEGER NOT NULL DEFAULT 0,
      PRIMARY KEY (room, uid, month));
    CREATE TABLE IF NOT EXISTS reports (
      id INTEGER PRIMARY KEY AUTOINCREMENT, uid TEXT, created INTEGER NOT NULL, text TEXT NOT NULL, context TEXT);
    CREATE TABLE IF NOT EXISTS app_sessions (
      id INTEGER PRIMARY KEY AUTOINCREMENT, uid TEXT NOT NULL, started INTEGER NOT NULL,
      last_seen INTEGER NOT NULL, active_ms INTEGER NOT NULL DEFAULT 0, ended INTEGER);
    CREATE INDEX IF NOT EXISTS sessions_uid_seen ON app_sessions(uid, last_seen);
    CREATE TABLE IF NOT EXISTS training_results (
      uid TEXT NOT NULL, id TEXT NOT NULL, level TEXT NOT NULL,
      player_points INTEGER NOT NULL, bot_points INTEGER NOT NULL, finished INTEGER NOT NULL,
      PRIMARY KEY (uid, id));
    CREATE TABLE IF NOT EXISTS user_attribution (
      uid TEXT PRIMARY KEY, first_ref TEXT, first_seen INTEGER NOT NULL,
      last_ref TEXT, last_seen INTEGER NOT NULL);
    CREATE TABLE IF NOT EXISTS analytics_events (
      id INTEGER PRIMARY KEY AUTOINCREMENT, uid TEXT NOT NULL, event TEXT NOT NULL,
      ref TEXT, created INTEGER NOT NULL, data TEXT);
    CREATE INDEX IF NOT EXISTS analytics_events_created ON analytics_events(created);
    CREATE INDEX IF NOT EXISTS analytics_events_ref ON analytics_events(ref, created);
    CREATE INDEX IF NOT EXISTS analytics_events_uid ON analytics_events(uid, event, created);
    -- Внутренняя валюта («импульсы»): баланс меняет только сервер, каждая операция — в журнале.
    CREATE TABLE IF NOT EXISTS wallets (
      uid TEXT PRIMARY KEY, balance INTEGER NOT NULL DEFAULT 0, updated INTEGER NOT NULL);
    CREATE TABLE IF NOT EXISTS wallet_transactions (
      id INTEGER PRIMARY KEY AUTOINCREMENT, uid TEXT NOT NULL, amount INTEGER NOT NULL,
      reason TEXT NOT NULL, reference_id TEXT, created INTEGER NOT NULL);
    -- Одна и та же награда (причина + повод) не начисляется дважды.
    CREATE UNIQUE INDEX IF NOT EXISTS wallet_tx_once ON wallet_transactions(uid, reason, reference_id);
    CREATE INDEX IF NOT EXISTS wallet_tx_created ON wallet_transactions(created);
    -- Приглашения: в ссылке не uid (он служит ключом входа гостя), а отдельный код.
    CREATE TABLE IF NOT EXISTS invite_codes (uid TEXT PRIMARY KEY, code TEXT NOT NULL UNIQUE, created INTEGER NOT NULL);
    CREATE TABLE IF NOT EXISTS invites (
      invitee TEXT PRIMARY KEY, inviter TEXT NOT NULL, created INTEGER NOT NULL,
      first_game INTEGER, second_stage INTEGER);
    CREATE INDEX IF NOT EXISTS invites_inviter ON invites(inviter, created);
    -- Ежедневный вход: серия календарных дней и неиспользованные награды «подсказка на выбор» (за 14 дней подряд).
    CREATE TABLE IF NOT EXISTS daily_logins (
      uid TEXT PRIMARY KEY, last_day INTEGER NOT NULL, streak INTEGER NOT NULL,
      choices INTEGER NOT NULL DEFAULT 0, updated INTEGER NOT NULL);
    -- Подсказки: остатки каждого вида и время восстановления бесплатных (через 24 часа после траты на тяжёлом).
    CREATE TABLE IF NOT EXISTS user_hints (
      uid TEXT PRIMARY KEY, letter INTEGER NOT NULL DEFAULT 1, nat INTEGER NOT NULL DEFAULT 1,
      swap INTEGER NOT NULL DEFAULT 1, time INTEGER NOT NULL DEFAULT 1,
      restore_at INTEGER, updated INTEGER NOT NULL);
    -- Одна и та же подсказка в одном раунде не списывается дважды.
    CREATE TABLE IF NOT EXISTS hint_uses (
      uid TEXT NOT NULL, reference TEXT NOT NULL, kind TEXT NOT NULL, level TEXT NOT NULL, created INTEGER NOT NULL,
      PRIMARY KEY (uid, reference));
  `);
  db.exec('BEGIN IMMEDIATE');
  try {
    const columns = db.prepare('PRAGMA table_info(matches)').all();
    // Старые матчи завершены; время их старта неизвестно.
    if (!columns.some(c => c.name === 'status')) db.exec(`
      ALTER TABLE matches ADD COLUMN status TEXT NOT NULL DEFAULT 'completed'
        CHECK (status IN ('started', 'completed', 'interrupted'));
      ALTER TABLE matches ADD COLUMN started INTEGER;
      ALTER TABLE matches ADD COLUMN interrupted INTEGER;
    `);
    // Название сохранённой комнаты-группы (у старых баз его нет).
    const roomCols = db.prepare('PRAGMA table_info(rooms)').all();
    if (!roomCols.some(c => c.name === 'title'))
      db.exec('ALTER TABLE rooms ADD COLUMN title TEXT');
    // Старые комнаты не различить задним числом: считаем их матчами со случайным соперником,
    // чтобы уже накопленная статистика профиля не пропала.
    if (!roomCols.some(c => c.name === 'kind'))
      db.exec("ALTER TABLE rooms ADD COLUMN kind TEXT NOT NULL DEFAULT 'queue'");
    // Рейтинг онлайн-матчей: period = 'all' (постоянный) или 'YYYY-MM' (сезон).
    // При первом запуске переносим уже сыгранные матчи из сезонов комнат.
    if (!db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'ratings'").get()) db.exec(`
      CREATE TABLE ratings (
        uid TEXT NOT NULL, period TEXT NOT NULL,
        points INTEGER NOT NULL DEFAULT 0, games INTEGER NOT NULL DEFAULT 0,
        best INTEGER NOT NULL DEFAULT 0, updated INTEGER NOT NULL DEFAULT 0,
        PRIMARY KEY (uid, period));
      CREATE INDEX ratings_board ON ratings(period, points DESC, games, updated);
      INSERT INTO ratings(uid, period, points, games, best)
        SELECT uid, month, SUM(points), SUM(games), MAX(best) FROM room_scores GROUP BY uid, month;
      INSERT INTO ratings(uid, period, points, games, best)
        SELECT uid, 'all', SUM(points), SUM(games), MAX(best) FROM room_scores GROUP BY uid;
    `);
    db.exec('COMMIT');
  } catch (e) { db.exec('ROLLBACK'); db.close(); throw e; }
  const q = {
    upsertUser: db.prepare(`INSERT INTO users(uid, name, tg_id, created, seen) VALUES (?, ?, ?, ?, ?)
      ON CONFLICT(uid) DO UPDATE SET name = excluded.name, tg_id = COALESCE(excluded.tg_id, users.tg_id), seen = excluded.seen`),
    getUser: db.prepare('SELECT * FROM users WHERE uid = ?'),
    getRoom: db.prepare('SELECT * FROM rooms WHERE code = ?'),
    roomByChat: db.prepare('SELECT * FROM rooms WHERE chat_id = ?'),
    addRoom: db.prepare('INSERT INTO rooms(code, host_uid, chat_id, settings, created, kind) VALUES (?, ?, ?, ?, ?, ?)'),
    saveSettings: db.prepare('UPDATE rooms SET settings = ?, host_uid = ? WHERE code = ?'),
    addMatch: db.prepare('INSERT INTO matches(room, finished, result) VALUES (?, ?, ?)'),
    startMatch: db.prepare("INSERT INTO matches(room, started, finished, result, status) VALUES (?, ?, 0, '{}', 'started')"),
    completeMatch: db.prepare("UPDATE matches SET finished = ?, result = ?, status = 'completed' WHERE id = ? AND room = ? AND status = 'started'"),
    abortMatch: db.prepare("UPDATE matches SET interrupted = ?, status = 'interrupted' WHERE id = ? AND status = 'started'"),
    abortOpenMatches: db.prepare("UPDATE matches SET interrupted = ?, status = 'interrupted' WHERE status = 'started'"),
    addScore: db.prepare(`INSERT INTO room_scores(room, uid, month, points, games, wins, best) VALUES (?, ?, ?, ?, 1, ?, ?)
      ON CONFLICT(room, uid, month) DO UPDATE SET points = points + excluded.points, games = games + 1,
        wins = wins + excluded.wins, best = MAX(best, excluded.best)`),
    addRating: db.prepare(`INSERT INTO ratings(uid, period, points, games, best, updated) VALUES (?, ?, ?, 1, ?, ?)
      ON CONFLICT(uid, period) DO UPDATE SET points = points + excluded.points, games = games + 1,
        best = MAX(best, excluded.best), updated = excluded.updated`),
    board: db.prepare(`SELECT r.uid, u.name, r.points, r.games, r.best FROM ratings r LEFT JOIN users u ON u.uid = r.uid
      WHERE r.period = ? ORDER BY r.points DESC, r.games, r.updated, r.uid LIMIT ?`),
    myRating: db.prepare('SELECT points, games, best, updated FROM ratings WHERE uid = ? AND period = ?'),
    // Больше очков выше; при равенстве — меньше матчей, затем кто набрал раньше.
    place: db.prepare(`SELECT COUNT(*) + 1 AS place FROM ratings
      WHERE period = $period AND (-points, games, updated, uid) < (-$points, $games, $updated, $uid)`),
    trainingRows: db.prepare('SELECT level, player_points, bot_points FROM training_results WHERE uid = ? ORDER BY finished, rowid'),
    season: db.prepare(`SELECT s.uid, u.name, s.points, s.games, s.wins, s.best FROM room_scores s
      LEFT JOIN users u ON u.uid = s.uid WHERE s.room = ? AND s.month = ? ORDER BY s.wins DESC, s.points DESC LIMIT 20`),
    roomAll: db.prepare(`SELECT s.uid, u.name, SUM(s.points) AS points, SUM(s.games) AS games,
      SUM(s.wins) AS wins, MAX(s.best) AS best FROM room_scores s
      LEFT JOIN users u ON u.uid = s.uid WHERE s.room = ?
      GROUP BY s.uid ORDER BY points DESC, wins DESC, games LIMIT 50`),
    addRoomMember: db.prepare(`INSERT INTO room_members(room, uid, joined, last_seen) VALUES (?, ?, ?, ?)
      ON CONFLICT(room, uid) DO UPDATE SET last_seen = excluded.last_seen`),
    delRoomMember: db.prepare('DELETE FROM room_members WHERE room = ? AND uid = ?'),
    saveRoomTitle: db.prepare('UPDATE rooms SET title = ? WHERE code = ?'),
    myRooms: db.prepare(`SELECT r.code, r.title, me.last_seen,
        (SELECT COUNT(*) FROM room_members m WHERE m.room = r.code) AS players,
        COALESCE((SELECT SUM(s.games) FROM room_scores s WHERE s.room = r.code AND s.uid = $uid), 0) AS games,
        COALESCE((SELECT SUM(s.points) FROM room_scores s WHERE s.room = r.code AND s.uid = $uid), 0) AS points
      FROM room_members me JOIN rooms r ON r.code = me.room
      WHERE me.uid = $uid ORDER BY me.last_seen DESC, me.rowid DESC LIMIT 30`),
    addReport: db.prepare('INSERT INTO reports(uid, created, text, context) VALUES (?, ?, ?, ?)'),
    addSession: db.prepare('INSERT INTO app_sessions(uid, started, last_seen) VALUES (?, ?, ?)'),
    touchSession: db.prepare(`UPDATE app_sessions SET last_seen = MAX(last_seen, $now),
      active_ms = active_ms + MIN($active, MAX(0, $now - last_seen)) WHERE id = $id AND ended IS NULL`),
    endSession: db.prepare(`UPDATE app_sessions SET ended = MAX(last_seen, $now), last_seen = MAX(last_seen, $now)
      WHERE id = $id AND ended IS NULL`),
    addTraining: db.prepare(`INSERT INTO training_results(uid, id, level, player_points, bot_points, finished)
      VALUES (?, ?, ?, ?, ?, ?) ON CONFLICT(uid, id) DO NOTHING`),
    profile: db.prepare(`SELECT COUNT(*) AS games,
      COUNT(CASE WHEN rank = 1 AND leaders = 1 THEN 1 END) AS wins,
      COUNT(CASE WHEN rank = 1 AND leaders > 1 THEN 1 END) AS draws,
      COUNT(CASE WHEN rank > 1 THEN 1 END) AS losses
      FROM (
        SELECT json_extract(r.value, '$.rank') AS rank,
          (SELECT COUNT(*) FROM json_each(m.result, '$.rows') z WHERE json_extract(z.value, '$.rank') = 1) AS leaders
        FROM matches m JOIN json_each(m.result, '$.rows') r
        LEFT JOIN rooms ro ON ro.code = m.room
        WHERE m.status = 'completed' AND m.finished > 0 AND COALESCE(ro.kind, 'queue') = 'queue'
          AND json_extract(r.value, '$.uid') = ?
      )`),
    trainingProfile: db.prepare(`SELECT COUNT(*) AS trainingGames,
      COUNT(CASE WHEN player_points > bot_points THEN 1 END) AS trainingWins,
      COUNT(CASE WHEN player_points = bot_points THEN 1 END) AS trainingDraws,
      COUNT(CASE WHEN player_points < bot_points THEN 1 END) AS trainingLosses
      FROM training_results WHERE uid = ?`),
  };
  function myRating(uid, period) {
    const r = q.myRating.get(uid, period);
    if (!r) return { uid, points: 0, games: 0, best: 0, place: null };
    return { uid, points: r.points, games: r.games, best: r.best,
      place: q.place.get({ $period: period, $points: r.points, $games: r.games, $updated: r.updated, $uid: uid }).place };
  }
  return {
    raw: db,
    saveUser: (uid, name, tgId = null) => { const now = Date.now(); q.upsertUser.run(uid, name, tgId, now, now); },
    user: uid => q.getUser.get(uid),
    room: code => q.getRoom.get(code),
    roomByChat: chatId => q.roomByChat.get(chatId),
    addRoom: (code, host, chatId, settings, kind = 'friends') =>
      q.addRoom.run(code, host, chatId, JSON.stringify(settings), Date.now(), kind === 'queue' ? 'queue' : 'friends'),
    saveRoom: (code, settings, host) => q.saveSettings.run(JSON.stringify(settings), host, code),
    // Группа сохраняется, когда игрок создал комнату или вошёл в неё по коду.
    saveRoomMember(code, uid) {
      const now = Date.now();
      return q.addRoomMember.run(code, uid, now, now).changes;
    },
    forgetRoom: (code, uid) => q.delRoomMember.run(code, uid).changes,
    myRooms: uid => q.myRooms.all({ $uid: uid }).map(r => ({
      code: r.code, title: r.title || '', players: r.players, games: r.games, points: r.points,
    })),
    setRoomTitle: (code, title) => q.saveRoomTitle.run(title, code).changes,
    // Таблица группы: текущий месяц и всё время.
    roomBoard: code => ({ season: q.season.all(code, seasonOf()), all: q.roomAll.all(code) }),
    startMatch: code => q.startMatch.run(code, Date.now()).lastInsertRowid,
    abortMatch: id => id == null ? 0 : q.abortMatch.run(Date.now(), id).changes,
    abortOpenMatches: () => q.abortOpenMatches.run(Date.now()).changes,
    saveMatch(code, result, rows, id) {
      const now = Date.now();
      const month = new Date(now).toISOString().slice(0, 7);
      db.exec('BEGIN');
      try {
        const json = JSON.stringify(result);
        const saved = id == null ? q.addMatch.run(code, now, json) : q.completeMatch.run(now, json, id, code);
        if (saved.changes) {
          for (const r of rows) {
            q.addScore.run(code, r.uid, month, r.points, r.win ? 1 : 0, r.points);
            for (const period of ['all', month]) q.addRating.run(r.uid, period, r.points, r.points, now);
          }
        }
        db.exec('COMMIT');
        return !!saved.changes;
      } catch (e) { db.exec('ROLLBACK'); throw e; }
    },
    season: code => q.season.all(code, new Date().toISOString().slice(0, 7)),
    addReport: (uid, text, context) => q.addReport.run(uid, Date.now(), text, JSON.stringify(context)),
    startSession: uid => { const now = Date.now(); return q.addSession.run(uid, now, now).lastInsertRowid; },
    touchSession: (id, activeMs = 0) => q.touchSession.run({ $now: Date.now(), $id: id,
      $active: Number.isFinite(activeMs) ? Math.max(0, Math.min(60000, Math.trunc(activeMs))) : 0 }),
    endSession: id => q.endSession.run({ $now: Date.now(), $id: id }),
    saveTraining(uid, { id, level, playerPoints, botPoints }) {
      if (typeof uid !== 'string' || !uid || typeof id !== 'string' || !id || id.length > 128 ||
          !['easy', 'medium', 'hard'].includes(level) ||
          ![playerPoints, botPoints].every(x => Number.isSafeInteger(x) && x >= 0 && x <= MAX_MATCH_POINTS)) {
        throw new TypeError('Invalid training result');
      }
      return !!q.addTraining.run(uid, id, level, playerPoints, botPoints, Date.now()).changes;
    },
    profile: uid => {
      const user = q.getUser.get(uid);
      const identity = user ? { uid, name: user.name, created: user.created, seen: user.seen } : { uid };
      const season = seasonOf();
      return { ...identity, ...q.profile.get(uid), ...q.trainingProfile.get(uid),
        rating: { all: myRating(uid, 'all'), season: { ...myRating(uid, season), period: season } },
        bot: botRating(q.trainingRows.all(uid)) };
    },
    // Таблица лидеров онлайн-режима: kind = 'all' или 'season'.
    leaderboard(kind, uid, limit = 50) {
      const period = kind === 'season' ? seasonOf() : 'all';
      const rows = q.board.all(period, limit).map((r, i) => ({ place: i + 1, uid: r.uid, name: r.name || 'Игрок',
        points: r.points, games: r.games, best: r.best }));
      return { kind, period, ends: kind === 'season' ? seasonEnds(period) : null, rows, me: uid ? myRating(uid, period) : null };
    },
    adminSummary: (since = 0) => readAnalytics(db, since),
    // Полная сводка для /metrics и закрытого отчёта: агрегаты, рейтинг и ряды по дням.
    metrics: (opts = {}) => collectMetrics(db, opts),
  };
}
