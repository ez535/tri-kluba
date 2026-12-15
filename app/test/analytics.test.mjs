import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { fileURLToPath } from 'node:url';
import { openDb } from '../server/db.mjs';
import { Room } from '../server/room.mjs';

function database(t) {
  const db = openDb(':memory:');
  t.after(() => db.raw.close());
  return db;
}

const result = (...players) => ({ rows: players.map(([uid, rank]) => ({ uid, rank })) });
const placement = ({ games, wins, draws, losses }) => ({ games, wins, draws, losses });

function report(dir, days = '30') {
  return spawnSync(process.execPath, [fileURLToPath(new URL('../server/admin.mjs', import.meta.url)), days], {
    env: { ...process.env, DATA_DIR: dir }, encoding: 'utf8', timeout: 5000,
  });
}

test('matches have one terminal state and only completed matches add scores', t => {
  const db = database(t);
  const finished = result(['a', 1], ['b', 2]);
  const scores = [{ uid: 'a', points: 10, win: true }, { uid: 'b', points: 0, win: false }];
  const id = db.startMatch('CODE');
  assert.equal(db.saveMatch('OTHER', finished, scores, id), false);
  assert.equal(db.profile('a').games, 0);
  assert.throws(() => db.saveMatch('CODE', finished, [scores[0], { uid: 'b' }], id));
  assert.equal(db.season('CODE').length, 0, 'bad score rolls back the entire completion');
  assert.equal(db.saveMatch('CODE', finished, scores, id), true);
  assert.equal(db.saveMatch('CODE', finished, scores, id), false);
  assert.equal(db.abortMatch(id), 0);
  assert.equal(db.season('CODE')[0].games, 1);

  const abandoned = db.startMatch('CODE');
  assert.equal(db.abortMatch(abandoned), 1);
  assert.equal(db.abortMatch(abandoned), 0);
  assert.equal(db.saveMatch('CODE', finished, scores, abandoned), false);
  db.startMatch('CODE');
  assert.equal(db.abortOpenMatches(), 1);
  assert.equal(db.abortOpenMatches(), 0);
  assert.deepEqual({ ...db.adminSummary().matches }, { started: 3, completed: 1, interrupted: 2 });
  assert.equal(db.profile('a').games, 1);
  assert.equal(db.season('CODE')[0].games, 1);
});

test('profile counts outright wins, shared first places, all-player draws and losses', t => {
  const db = database(t);
  db.saveUser('a', 'Аня');
  db.saveMatch('CODE', result(['a', 1], ['b', 2]), []);
  db.saveMatch('CODE', result(['a', 1], ['b', 1], ['c', 3]), []);
  db.saveMatch('CODE', result(['a', 1], ['b', 1]), []);
  db.saveMatch('CODE', result(['b', 1], ['a', 2], ['c', 2]), []);
  assert.equal(db.profile('a').name, 'Аня');
  assert.deepEqual(placement(db.profile('a')), { games: 4, wins: 1, draws: 2, losses: 1 });
  assert.deepEqual(placement(db.profile('c')), { games: 2, wins: 0, draws: 0, losses: 2 });
  assert.deepEqual(placement(db.profile('unknown')), { games: 0, wins: 0, draws: 0, losses: 0 });
});

test('training outcomes are separate and retries are ignored per user and result ID', t => {
  const db = database(t);
  const training = { id: 'first', level: 'easy', playerPoints: 20, botPoints: 15 };
  assert.equal(db.saveTraining('a', training), true);
  assert.equal(db.saveTraining('a', { ...training, playerPoints: 0 }), false);
  assert.equal(db.saveTraining('b', training), true);
  assert.equal(db.saveTraining('a', { ...training, id: 'second', level: 'medium', playerPoints: 15 }), true);
  assert.equal(db.saveTraining('a', { ...training, id: 'third', level: 'hard', playerPoints: 12 }), true);
  assert.throws(() => db.saveTraining('a', { ...training, id: 'bad', playerPoints: Infinity }), TypeError);
  const { rating, bot, ...counts } = db.profile('a');
  assert.equal(bot.points, 47);
  assert.equal(rating.all.points, 0);
  assert.deepEqual(counts, { uid: 'a', games: 0, wins: 0, draws: 0, losses: 0,
    trainingGames: 3, trainingWins: 1, trainingDraws: 1, trainingLosses: 1 });
  assert.equal(db.profile('b').trainingGames, 1);
  assert.equal(db.profile('unknown').trainingGames, 0);
  assert.equal(db.season('CODE').length, 0);
});

test('session activity is bounded by elapsed time and only open sessions accept updates', t => {
  const db = database(t);
  let now = 1000;
  t.mock.method(Date, 'now', () => now);
  const id = db.startSession('a');
  now += 10_000;
  db.touchSession(id, 30_000);
  db.touchSession(id, 30_000);
  now += 90_000;
  db.touchSession(id, 90_000);
  now += 10_000;
  db.touchSession(id, Infinity);
  db.touchSession(id, -1);
  db.endSession(id);
  const ended = now;
  now += 30_000;
  db.touchSession(id, 30_000);
  db.endSession(id);
  db.startSession('a');
  db.startSession('b');
  const row = db.raw.prepare('SELECT * FROM app_sessions WHERE id = ?').get(id);
  assert.equal(row.ended, ended);
  assert.equal(row.last_seen, ended);
  assert.equal(row.active_ms, 70_000);
  assert.deepEqual({ ...db.adminSummary(1000).sessions }, { sessions: 3, unique_users: 2, active_ms: 70_000 });
  assert.deepEqual({ ...db.adminSummary(1001).sessions }, { sessions: 2, unique_users: 2, active_ms: 0 });
});

test('read-only owner report works before migration; legacy data survives and abandoned starts can be recovered', t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tri analytics '));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const file = path.join(dir, 'game.sqlite');
  const legacy = new DatabaseSync(file);
  legacy.exec(`CREATE TABLE users (uid TEXT PRIMARY KEY, name TEXT NOT NULL, tg_id INTEGER, created INTEGER NOT NULL, seen INTEGER NOT NULL);
    CREATE TABLE app_sessions (id INTEGER PRIMARY KEY, uid TEXT NOT NULL, started INTEGER NOT NULL,
      last_seen INTEGER NOT NULL, active_ms INTEGER NOT NULL, ended INTEGER);
    CREATE TABLE matches (id INTEGER PRIMARY KEY AUTOINCREMENT, room TEXT NOT NULL, finished INTEGER NOT NULL, result TEXT NOT NULL);`);
  const now = Date.now();
  legacy.prepare('INSERT INTO users VALUES (?, ?, ?, ?, ?)').run('a', 'Секретное имя', 42, now, now);
  legacy.prepare('INSERT INTO matches(room, finished, result) VALUES (?, ?, ?)').run('CODE', now, JSON.stringify(result(['a', 1], ['b', 2])));
  legacy.close();
  const before = fs.readFileSync(file);
  const old = report(dir);
  assert.equal(old.status, 0, old.stderr);
  assert.match(old.stdout, /Пользователи всего: 1/);
  assert.match(old.stdout, /Завершённые сетевые матчи: 1/);
  assert.doesNotMatch(old.stdout, /Секретное имя/);
  assert.deepEqual(fs.readFileSync(file), before);

  let db = openDb(file);
  assert.equal(db.profile('a').wins, 1);
  db.startMatch('CODE');
  db.raw.close();
  db = openDb(file);
  try {
    assert.equal(db.abortOpenMatches(), 1);
    assert.equal(db.profile('a').wins, 1);
    const updated = report(dir);
    assert.equal(updated.status, 0, updated.stderr);
    assert.match(updated.stdout, /Начатые сетевые матчи: 1/);
    assert.match(updated.stdout, /Завершённые сетевые матчи: 1/);
    assert.match(updated.stdout, /Прерванные сетевые матчи: 1/);
    assert.equal(report(dir, 'invalid').status, 1);
  } finally { db.raw.close(); }
});

test('room tracks each ID through interruption or completion; spectators do not keep a match alive', t => {
  const db = database(t);
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const events = [];
  const engine = {
    leagues: [], allowedFor: () => [], pickTriples: () => [['club']],
    pickFinal: () => ({ pid: 1, p: { ru: 'Игрок', vars: ['игрок'] } }),
    finalPoints: (_f, stage) => stage ? 5 : 0,
    clubName: c => c, fitInfo: () => ({ top: [] }), hints: () => [],
  };
  const room = new Room('CODE', {
    engine, hostUid: 'a',
    onStarted: r => { const id = db.startMatch(r.code); events.push(['start', id]); return id; },
    onAborted: r => { events.push(['abort', r.matchId]); db.abortMatch(r.matchId); },
    onFinished: (r, matchResult) => { events.push(['finish', r.matchId]); db.saveMatch(r.code, matchResult, [], r.matchId); },
  });
  room.join('a', 'Аня');
  assert.ok(room.start('a').error);
  room.join('b', 'Боря');
  assert.ok(room.start('b').error);
  assert.ok(room.start('a').ok);
  const first = room.matchId;
  assert.ok(room.start('a').error);
  room.join('s', 'Зритель');
  room.setOnline('a', false);
  assert.equal(room.phase, 'round');
  room.leave('b');
  assert.equal(room.phase, 'lobby');
  assert.equal(room.matchId, null);
  assert.equal(room.abort(), false);
  assert.equal(room.hostUid, 's');
  assert.deepEqual(events, [['start', first], ['abort', first]]);
  t.mock.timers.tick(60_000);
  assert.equal(room.phase, 'lobby');

  room.join('a', 'Аня');
  assert.ok(room.start('s').ok);
  const second = room.matchId;
  assert.notEqual(second, first);
  room.skip('a');
  room.skip('s');
  t.mock.timers.tick(3500);
  assert.equal(room.phase, 'final');
  room.guess('a', 'игрок');
  room.guess('s', 'игрок');
  assert.equal(room.phase, 'results');
  assert.equal(room.matchId, null);
  assert.deepEqual(events.slice(2), [['start', second], ['finish', second]]);
  assert.deepEqual({ ...db.adminSummary().matches }, { started: 2, completed: 1, interrupted: 1 });
});
