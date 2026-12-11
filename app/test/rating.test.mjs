import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { openDb } from '../server/db.mjs';
import { botRating, seasonOf, seasonEnds, MAX_MATCH_POINTS } from '../server/rating.mjs';

function database(t, file = ':memory:') {
  const db = openDb(file);
  t.after(() => db.raw.close());
  return db;
}
const match = (db, rows) => db.saveMatch('ROOM', { rows: rows.map(([uid, total], i) => ({ uid, rank: i + 1, total })) },
  rows.map(([uid, points], i) => ({ uid, points, win: i === 0 })));

test('очки онлайн-матча идут в рейтинг при любом исходе, сразу в сезон и в постоянный', t => {
  const db = database(t);
  for (const [uid, name] of [['a', 'Аня'], ['b', 'Боря'], ['c', 'Вика']]) db.saveUser(uid, name);
  match(db, [['a', 20], ['b', 26]]);   // b победил, a проиграл — очки получают оба
  match(db, [['a', 14], ['c', 3]]);
  for (const kind of ['all', 'season']) {
    const board = db.leaderboard(kind, 'c');
    assert.deepEqual(board.rows.map(r => [r.place, r.name, r.points, r.games, r.best]),
      [[1, 'Аня', 34, 2, 20], [2, 'Боря', 26, 1, 26], [3, 'Вика', 3, 1, 3]]);
    assert.equal(board.me.place, 3);
  }
  const season = db.leaderboard('season');
  assert.equal(season.period, seasonOf());
  assert.equal(season.ends, seasonEnds(seasonOf()));
  const p = db.profile('b');
  assert.deepEqual([p.rating.all.points, p.rating.all.place, p.rating.season.place], [26, 2, 2]);
  assert.equal(db.profile('nobody').rating.season.place, null);
});

test('при равенстве очков выше тот, кто сыграл меньше матчей', t => {
  const db = database(t);
  match(db, [['a', 10], ['b', 20]]);
  match(db, [['a', 10], ['c', 0]]);
  assert.deepEqual(db.leaderboard('all').rows.map(r => r.uid), ['b', 'a', 'c']);
  assert.equal(db.leaderboard('all', 'a').me.place, 2);
});

test('сезон отделён от постоянного рейтинга', t => {
  const db = database(t);
  db.raw.exec(`INSERT INTO ratings(uid, period, points, games, best) VALUES ('old', '2000-01', 100, 3, 37), ('old', 'all', 100, 3, 37)`);
  match(db, [['a', 5]]);
  assert.deepEqual(db.leaderboard('season').rows.map(r => r.uid), ['a']);
  assert.deepEqual(db.leaderboard('all').rows.map(r => r.uid), ['old', 'a']);
});

test('при первом запуске рейтинг собирается из уже сыгранных матчей', t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tk-rating-'));
  const file = path.join(dir, 'game.sqlite');
  const old = new DatabaseSync(file);
  old.exec(`CREATE TABLE room_scores (room TEXT NOT NULL, uid TEXT NOT NULL, month TEXT NOT NULL,
    points INTEGER NOT NULL DEFAULT 0, games INTEGER NOT NULL DEFAULT 0, wins INTEGER NOT NULL DEFAULT 0,
    best INTEGER NOT NULL DEFAULT 0, PRIMARY KEY (room, uid, month));
    INSERT INTO room_scores VALUES ('R1', 'a', '2026-10', 30, 2, 1, 22), ('R2', 'a', '2026-11', 12, 1, 0, 12), ('R1', 'b', '2026-11', 9, 1, 1, 9);`);
  old.close();
  const db = database(t, file);
  const all = db.raw.prepare("SELECT uid, points, games, best FROM ratings WHERE period = 'all' ORDER BY uid").all();
  assert.deepEqual(all.map(r => ({ ...r })), [{ uid: 'a', points: 42, games: 3, best: 22 }, { uid: 'b', points: 9, games: 1, best: 9 }]);
  assert.equal(db.raw.prepare("SELECT points FROM ratings WHERE uid = 'a' AND period = '2026-10'").get().points, 30);
});

test('рейтинг тренировок: звания и достижения', () => {
  const empty = botRating([]);
  assert.equal(empty.rank, 'Дебютант');
  assert.deepEqual(empty.next, { title: 'Любитель', points: 100 });
  assert.ok(empty.achievements.every(a => !a.done));

  const rows = [
    { level: 'easy', player_points: 30, bot_points: 10 },
    { level: 'medium', player_points: 25, bot_points: 10 },
    { level: 'hard', player_points: 31, bot_points: 30 },
    { level: 'hard', player_points: 5, bot_points: 30 },   // поражение тоже приносит очки
    { level: 'medium', player_points: 20, bot_points: 20 },
  ];
  const r = botRating(rows);
  assert.equal(r.points, 111);
  assert.equal(r.rank, 'Любитель');
  assert.equal(r.next.title, 'Полупрофи');
  const ach = Object.fromEntries(r.achievements.map(a => [a.id, a]));
  for (const id of ['first', 'rank100', 'big', 'hard', 'all']) assert.ok(ach[id].done, id);
  assert.equal(ach.streak.progress, 3);
  assert.equal(ach.marathon.progress, 5);
  assert.equal(botRating([{ level: 'hard', player_points: MAX_MATCH_POINTS, bot_points: 0 }]).best, 37);
});

test('профиль содержит рейтинг тренировок, отдельный от онлайн-рейтинга', t => {
  const db = database(t);
  db.saveTraining('a', { id: 't1', level: 'easy', playerPoints: 26, botPoints: 30 });
  const p = db.profile('a');
  assert.equal(p.bot.points, 26);
  assert.equal(p.rating.all.points, 0);
  assert.throws(() => db.saveTraining('a', { id: 't2', level: 'easy', playerPoints: MAX_MATCH_POINTS + 1, botPoints: 0 }));
});
