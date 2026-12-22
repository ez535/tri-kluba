import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { DatabaseSync } from 'node:sqlite';
import { fileURLToPath } from 'node:url';
import { openDb } from '../server/db.mjs';
import { collectMetrics, formatReport, formatDaily, prometheusMetrics, metricsResponse } from '../server/metrics.mjs';

const DAY = 86400000;
const NOW = Date.UTC(2026, 11, 15, 12, 0, 0);
const result = (...players) => ({ rows: players.map(([uid, rank]) => ({ uid, rank })) });

function database(t, now = NOW) {
  const db = openDb(':memory:');
  t.after(() => db.raw.close());
  t.mock.method(Date, 'now', () => now);
  return db;
}

test('метрики собирают пользователей, сессии, матчи, тренировки, группы, рейтинг и жалобы', t => {
  let now = NOW;
  const db = database(t, NOW);
  t.mock.method(Date, 'now', () => now);
  db.saveUser('a', 'Аня', 42);
  db.saveUser('b', 'Боря');
  const sid = db.startSession('a');
  now += 30_000;
  db.touchSession(sid, 30_000);
  db.endSession(sid);
  const first = db.startMatch('R1');
  db.saveMatch('R1', result(['a', 1], ['b', 2]), [{ uid: 'a', points: 10, win: true }, { uid: 'b', points: 5, win: false }], first);
  const second = db.startMatch('R1');
  db.abortMatch(second);
  db.saveTraining('a', { id: 't1', level: 'easy', playerPoints: 20, botPoints: 15 });
  db.saveTraining('a', { id: 't2', level: 'medium', playerPoints: 10, botPoints: 10 });
  db.saveTraining('b', { id: 't3', level: 'hard', playerPoints: 5, botPoints: 20 });
  db.addRoom('R1', 'a', null, { rounds: 5 });
  db.saveRoomMember('R1', 'a');
  db.addReport('a', 'кривой ответ', { round: 1 });

  const m = db.metrics({ since: NOW - DAY, days: 7, now: NOW });
  assert.deepEqual(m.users, { total: 2, new: 2, active: 2, telegram: 1, guests: 1 });
  assert.deepEqual(m.sessions, { sessions: 1, unique_users: 1, active_ms: 30_000, avg_ms: 30_000 });
  assert.deepEqual(m.matches, { started: 2, completed: 1, interrupted: 1, players: 2, completion_rate: 0.5 });
  assert.deepEqual(m.training, { games: 3, players: 2, wins: 1, draws: 1, losses: 1, avg_player_points: 12,
    avg_bot_points: 15, by_level: { easy: 1, medium: 1, hard: 1 } });
  assert.deepEqual(m.rooms, { created: 1, groups: 1, members: 1 });
  assert.equal(m.reports.total, 1);
  assert.equal(m.reports.period, 1);
  assert.equal(m.rating.players, 2);
  assert.equal(m.rating.avg_points, 8);
  assert.deepEqual(m.rating.top.map(p => [p.name, p.points, p.games]), [['Аня', 10, 1], ['Боря', 5, 1]]);
  assert.equal(m.daily.length, 7);
  const today = m.daily.at(-1);
  assert.deepEqual({ matches: today.matches, training: today.training, sessions: today.sessions, new_users: today.new_users },
    { matches: 1, training: 3, sessions: 1, new_users: 2 });
  assert.equal(m.daily[0].matches, 0, 'пустые дни тоже в ряду');
});

test('ряды по дням раскладываются по датам UTC, а не в одну корзину', t => {
  const db = database(t);
  const day = 86400000;
  db.saveTraining('a', { id: 'old', level: 'easy', playerPoints: 10, botPoints: 5 });
  db.raw.prepare('UPDATE training_results SET finished = ? WHERE id = ?').run(NOW - 2 * day, 'old');
  db.saveTraining('a', { id: 'new', level: 'easy', playerPoints: 10, botPoints: 5 });
  const m = db.metrics({ since: NOW - 3 * day, days: 3, now: NOW });
  assert.deepEqual(m.daily.map(d => [d.day, d.training]), [['2026-12-13', 1], ['2026-12-14', 0], ['2026-12-15', 1]]);
});

test('отчёт читается на базе до миграции и не падает из-за отсутствующих таблиц', t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tri metrics '));
  t.after(() => { try { fs.rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 }); } catch {} });
  const file = path.join(dir, 'game.sqlite');
  const legacy = new DatabaseSync(file);
  legacy.exec(`CREATE TABLE users (uid TEXT PRIMARY KEY, name TEXT NOT NULL, tg_id INTEGER, created INTEGER NOT NULL, seen INTEGER NOT NULL);
    CREATE TABLE matches (id INTEGER PRIMARY KEY AUTOINCREMENT, room TEXT NOT NULL, finished INTEGER NOT NULL, result TEXT NOT NULL);`);
  legacy.prepare('INSERT INTO users VALUES (?, ?, ?, ?, ?)').run('a', 'Секретное имя', 42, NOW, NOW);
  legacy.prepare('INSERT INTO matches(room, finished, result) VALUES (?, ?, ?)').run('R1', NOW, JSON.stringify(result(['a', 1], ['b', 2])));
  legacy.close();
  const db = new DatabaseSync(file, { readOnly: true });
  t.after(() => db.close());
  const m = collectMetrics(db, { since: NOW - DAY, days: 3, now: NOW });
  assert.equal(m.users.total, 1);
  assert.equal(m.matches.completed, 1);
  assert.equal(m.matches.started, 0);
  assert.equal(m.training.games, 0);
  assert.equal(m.rooms.groups, 0);
  assert.equal(m.rating.players, 0);
  assert.equal(m.daily.length, 3);
  assert.match(formatReport(m), /Пользователи всего: 1/);
  assert.doesNotMatch(formatReport(m) + formatDaily(m), /Секретное имя/);
});

test('CLI отдаёт JSON, дневные ряды и отвергает неверное число дней', t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tri metrics cli '));
  t.after(() => { try { fs.rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 }); } catch {} });
  const db = openDb(path.join(dir, 'game.sqlite'));
  db.saveUser('a', 'Аня');
  db.saveTraining('a', { id: 't1', level: 'easy', playerPoints: 20, botPoints: 15 });
  const match = db.startMatch('R1');
  db.saveMatch('R1', result(['a', 1]), [{ uid: 'a', points: 10, win: true }], match);
  db.raw.close();
  const run = (...args) => spawnSync(process.execPath, [fileURLToPath(new URL('../server/admin.mjs', import.meta.url)), ...args], {
    env: { ...process.env, DATA_DIR: dir }, encoding: 'utf8', timeout: 5000,
  });
  const json = run('30', '--json');
  assert.equal(json.status, 0, json.stderr);
  const parsed = JSON.parse(json.stdout);
  assert.equal(parsed.users.total, 1);
  assert.equal(parsed.training.games, 1);
  assert.equal(parsed.period.days, 30);
  const daily = run('7', '--daily');
  assert.equal(daily.status, 0, daily.stderr);
  assert.match(daily.stdout, /День {2,}/);
  assert.match(daily.stdout, /Пользователи всего: 1/);
  const players = run('30', '--players');
  assert.match(players.stdout, /Топ постоянного рейтинга:/);
  assert.match(players.stdout, /Аня — 10 очк\., 1 матч\./, 'имена только по запросу');
  assert.doesNotMatch(run('30').stdout, /Аня/);
  assert.equal(run('--days=0').status, 1);
});

test('/metrics закрыт токеном, отдаёт JSON и Prometheus, ограничивает окно дней', t => {
  const db = database(t);
  db.saveUser('a', 'Аня');
  const raw = db.raw;
  const at = q => metricsResponse(raw, { url: new URL('http://x/metrics' + q), headers: {} }, { token: 'secret', now: NOW });
  assert.equal(metricsResponse(raw, { url: new URL('http://x/metrics'), headers: {} }, { token: '' }).code, 404, 'без ADMIN_TOKEN эндпоинта нет');
  assert.equal(at('').code, 404);
  assert.equal(at('?token=no').code, 404);
  const ok = at('?token=secret');
  assert.equal(ok.code, 200);
  assert.match(ok.type, /application\/json/);
  assert.equal(JSON.parse(ok.body).users.total, 1);
  const bearer = metricsResponse(raw, { url: new URL('http://x/metrics'), headers: { authorization: 'Bearer secret' } }, { token: 'secret', now: NOW });
  assert.equal(bearer.code, 200);
  const prom = at('?token=secret&format=prometheus');
  assert.equal(prom.code, 200);
  assert.match(prom.type, /text\/plain; version=0\.0\.4/);
  assert.match(prom.body, /^trikviz_users_total 1$/m);
  assert.match(prom.body, /^# TYPE trikviz_matches_completed gauge$/m);
  assert.equal(JSON.parse(at('?token=secret&days=999').body).period.days, 365);
  assert.equal(JSON.parse(at('?token=secret&days=0').body).period.days, 1);
  const withOnline = metricsResponse(raw, { url: new URL('http://x/metrics?token=secret'), headers: {} },
    { token: 'secret', now: NOW, online: { rooms: 2, matches: 1, players: 5 } });
  assert.deepEqual(JSON.parse(withOnline.body).online, { rooms: 2, matches: 1, players: 5 });
  const lines = prometheusMetrics(collectMetrics(raw, { now: NOW })).trim().split('\n');
  assert.ok(lines.every(l => /^(# |trikviz_[a-z0-9_]+ -?\d+$)/.test(l)), 'каждая строка — комментарий или метрика');
});
