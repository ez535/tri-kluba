// Сквозной тест: сервер + три игрока по WebSocket проходят матч целиком.
import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const PORT = 18000 + Math.floor(Math.random() * 1000);
const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tk-'));

function client(name) {
  const ws = new WebSocket(`ws://127.0.0.1:${PORT}/ws`);
  const c = { ws, room: null, waiters: [], n: 0, pending: new Map() };
  ws.onmessage = e => {
    const m = JSON.parse(e.data);
    if (m.t === 'room') { c.room = m.room; c.waiters = c.waiters.filter(w => !w(c.room)); }
    if (m.t === 'res' && c.pending.has(m.i)) { c.pending.get(m.i)(m); c.pending.delete(m.i); }
    if (m.t === 'hello') c.hello = m;
  };
  c.send = (t, body = {}) => new Promise(res => { const i = ++c.n; c.pending.set(i, res); ws.send(JSON.stringify({ t, i, ...body })); });
  c.until = pred => new Promise((res, rej) => {
    if (c.room && pred(c.room)) return res(c.room);
    const to = setTimeout(() => rej(new Error(`${name}: не дождался состояния`)), 20000);
    c.waiters.push(r => (pred(r) ? (clearTimeout(to), res(r), true) : false));
  });
  c.ready = new Promise(res => { ws.onopen = () => { ws.send(JSON.stringify({ t: 'hello', name })); res(); }; });
  return c;
}

test('матч вчетвером от лобби до итогов', { timeout: 60000 }, async () => {
  const srv = spawn(process.execPath, ['server/server.mjs'], {
    env: { ...process.env, PORT, DATA_DIR: dir, TEST_FAST: '1' }, stdio: ['ignore', 'pipe', 'inherit'] });
  await new Promise(r => srv.stdout.on('data', d => String(d).includes('Слушаю') && r()));
  try {
    const [a, b, c, d] = ['Аня', 'Боря', 'Вика', 'Гоша'].map(client);
    await Promise.all([a, b, c, d].map(x => x.ready));
    const made = await a.send('create');
    assert.ok(made.ok, JSON.stringify(made));
    for (const x of [b, c, d]) assert.ok((await x.send('join', { code: made.code })).ok);
    await a.until(r => r.players.length === 4);
    assert.ok((await b.send('start')).error, 'начинать может только создатель');
    assert.ok((await a.send('start')).ok);

    for (let n = 1; n <= 5; n++) {
      const r = await a.until(x => x.phase === 'round' && x.round.n === n && !x.round.ended);
      // Аня отвечает опечаткой и выбирает вариант, Боря пропускает, остальные отвечают фамилией
      const ans = await a.send('answer', { text: 'Ибрагимовеч' });
      if (ans.kind === 'suggest') await a.send('pick', { pid: ans.options[0].pid }); else await a.send('skip');
      assert.ok((await b.send('skip')).ok);
      // Вика видит только «ответил», а не чужой ответ
      const seen = await c.until(x => x.status && x.status[b.hello.uid] === 'done');
      assert.equal(seen.round.mine, null);
      await c.send('answer', { text: 'Месси' });
      await d.send('answer', { text: 'Роналду' });
      await a.until(x => x.phase !== 'round' || x.round.ended);
      assert.equal(r.round.triple.length, 3);
    }
    const f = await a.until(x => x.phase === 'final');
    assert.equal(f.final.hints.length, 3);
    // все пасуют до последнего этапа
    for (let st = 1; st <= 5; st++) {
      await a.until(x => x.phase === 'final' && x.final.stage === st && !x.final.nextAt);
      for (const x of [a, b, c, d]) await x.send('pass');
    }
    const res = await a.until(x => x.phase === 'results');
    assert.equal(res.results.rows.length, 4);
    assert.equal(res.results.rounds.length, 5);
    assert.ok(res.results.final.name);
    assert.equal(res.season.length, 4, 'сезон комнаты записан');
    for (const x of [a,b,c,d]) {
      const p = (await x.send('profile')).profile;
<<<<<<< HEAD
      // Игры в комнате друзей идут в таблицу группы, но не в статистику онлайн-матчей профиля.
      assert.equal(p.games, 0);
      assert.equal(p.rating.all.games, 1);
      assert.equal(p.rating.season.points, res.results.rows.find(r => r.uid === p.uid).total);
    }
    const board = await a.send('leaderboard', { kind: 'all' });
    assert.ok(board.ok, JSON.stringify(board));
    assert.equal(board.board.rows.length, 4);
    assert.equal(board.board.rows[0].points, res.results.rows[0].total);
    assert.equal((await a.send('leaderboard', { kind: 'season' })).board.period, new Date().toISOString().slice(0, 7));
    const mine = await a.send('my_rooms');
    assert.deepEqual(mine.rooms.map(r => r.code), [made.code], 'комната друзей сохранена у участника');
    assert.equal(mine.rooms[0].games, 1);
    assert.ok((await a.send('title', { title: 'Дворовая лига' })).ok);
    assert.equal((await b.send('title', { title: 'Чужая' })).error, 'Название меняет создатель комнаты');
    const titled = await b.until(x => x.title === 'Дворовая лига');
    assert.equal(titled.seasonAll.length, 4);
    const saved = (await b.send('my_rooms')).rooms.find(r => r.code === made.code);
    assert.equal(saved.title, 'Дворовая лига');
    assert.ok((await b.send('room_forget', { code: made.code })).ok);
    assert.equal((await b.send('my_rooms')).rooms.length, 0);
=======
      assert.equal(p.games, 1);
      assert.equal(p.wins + p.draws + p.losses, 1);
      assert.equal(p.rating.all.games, 1);
      assert.equal(p.rating.season.points, res.results.rows.find(r => r.uid === p.uid).total);
    }
    assert.equal((await a.send('leaderboard', { kind: 'all' })).board, undefined);
>>>>>>> 857c83ecf5be0be765712bd1126731c6629c7713
    assert.ok((await a.send('lobby')).ok);
    await b.until(x => x.phase === 'lobby');
    for (const x of [a, b, c, d]) x.ws.close();
  } finally { srv.kill(); }
});


test('случайный соперник, отмена поиска и сохранение тренировки', { timeout: 20000 }, async () => {
  const srv = spawn(process.execPath, ['server/server.mjs'], {
    env: { ...process.env, PORT, DATA_DIR: fs.mkdtempSync(path.join(os.tmpdir(), 'tk-queue-')), TEST_FAST: '1', BOT_TOKEN: '' }, stdio: ['ignore','pipe','inherit'] });
  const clients = [];
  try {
    await new Promise(r => srv.stdout.on('data', d => String(d).includes('Слушаю') && r()));
    const [a,b,c] = ['Аня','Боря','Вика'].map(client); clients.push(a,b,c);
    await Promise.all(clients.map(x => x.ready));
    assert.ok((await a.send('queue_join')).ok);
    assert.ok((await a.send('queue_cancel')).ok);
    assert.ok((await b.send('queue_join')).ok);
    assert.ok((await c.send('queue_join')).ok);
    const r = await b.until(x => x.phase === 'round');
    await c.until(x => x.phase === 'round');
    assert.equal(r.players.length, 2);
    assert.equal(a.room, null);
    const training = {id:'test-1',level:'medium',playerPoints:20,botPoints:10};
    assert.ok((await a.send('training_result',training)).ok);
    assert.ok((await a.send('training_result',training)).ok);
    const p = (await a.send('profile')).profile;
    assert.equal(p.trainingGames,1); assert.equal(p.trainingWins,1);
    assert.equal((await b.send('profile')).profile.trainingGames,0);
    await b.send('leave'); await c.send('leave');
  } finally { for (const x of clients) x.ws.close(); srv.kill(); }
});
