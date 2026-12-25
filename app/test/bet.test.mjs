import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { openDb } from '../server/db.mjs';
import { createGrowth, experimentGroup, REWARDS } from '../server/growth.mjs';
import { Room, BET, betShare } from '../server/room.mjs';
import { createEngine } from '../game/engine.mjs';

const DAY = 86400000;
const engine = createEngine(JSON.parse(fs.readFileSync(new URL('../data/game-data.json', import.meta.url), 'utf8')));

test('ставка всегда 5 импульсов; ничья делит банк поровну с округлением вверх', () => {
  assert.equal(BET, 5);
  assert.equal(betShare(5, 1), 5);
  assert.equal(betShare(10, 1), 10);
  assert.equal(betShare(15, 2), 8, 'общий выигрыш 15 на двоих — по 8');
  assert.equal(betShare(10, 2), 5);
  assert.equal(betShare(15, 3), 5);
  assert.equal(betShare(20, 3), 7);
  assert.equal(betShare(15, 0), 0);
});

test('операции ставки в кошельке: списание, выигрыш и возврат идемпотентны', t => {
  let now = Date.UTC(2026, 11, 10, 9, 0, 0);
  t.mock.method(Date, 'now', () => now);
  const db = openDb(':memory:');
  t.after(() => db.raw.close());
  const growth = createGrowth(db.raw, { walletMode: 'on' });
  growth.welcome('a');
  growth.welcome('b');
  assert.equal(growth.wallet('a').balance, 100);

  assert.ok(growth.betPlace('a', BET, 'match1').ok);
  assert.equal(growth.wallet('a').balance, 95);
  assert.ok(growth.betPlace('a', BET, 'match1').duplicate, 'повтор того же матча не списывает дважды');
  assert.equal(growth.wallet('a').balance, 95);
  assert.equal(growth.betPlace('poor', BET, 'match1').error, 'Недостаточно импульсов');

  assert.ok(growth.betPay('a', 15, 'match1'));
  assert.equal(growth.wallet('a').balance, 110);
  assert.equal(growth.betPay('a', 15, 'match1'), null, 'выигрыш не начисляется дважды');

  assert.ok(growth.betPlace('b', BET, 'match2').ok);
  assert.equal(growth.wallet('b').balance, 95);
  assert.ok(growth.betRefund('b', BET, 'match2'));
  assert.equal(growth.wallet('b').balance, 100);
  assert.equal(growth.betRefund('b', BET, 'match2'), null, 'возврат не повторяется');
});

test('комната на импульсы: игрок без ставки становится зрителем, банк считается по участникам', t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  let matchN = 0;
  const engineStub = {
    leagues: [], allowedFor: () => [], pickTriples: () => [['club']],
    pickFinal: () => ({ pid: 1, p: { ru: 'Игрок', vars: ['игрок'] } }),
    finalPoints: (_f, stage) => stage ? 5 : 0,
    CLUBS: { club: ['Клуб', '#111111', '#222222'] },
    clubName: c => c, fitInfo: () => ({ top: [], count: 0 }), hints: () => [],
  };
  const started = [], finished = [], aborted = [];
  let betAnswer = null;
  const room = new Room('CODE', {
    engine: engineStub, hostUid: 'a', settings: { bet: true },
    onBetStart: players => (typeof betAnswer === 'function' ? betAnswer(players) : betAnswer),
    onStarted: () => { started.push(1); return ++matchN; },
    onFinished: (r, result) => { finished.push({ result, bets: r.bets }); },
    onAborted: r => { aborted.push(r.bets); },
  });
  for (const [u, n] of [['a', 'Аня'], ['b', 'Боря'], ['c', 'Вика']]) room.join(u, n);

  // Сервер не согласился: матч не начинается.
  betAnswer = { error: 'Нужно хотя бы двое игроков с 5 импульсами' };
  assert.equal(room.start('a').error, 'Нужно хотя бы двое игроков с 5 импульсами');
  assert.equal(room.phase, 'lobby');
  assert.equal(started.length, 0);

  // Согласились двое из трёх: третий смотрит, но остаётся в комнате.
  let asked = null;
  betAnswer = players => { asked = players; return { paid: ['a', 'b'], betId: 'B1' }; };
  assert.ok(room.start('a').ok);
  assert.deepEqual(asked, ['a', 'b', 'c']);
  assert.deepEqual(room.match.players, ['a', 'b']);
  const viewC = room.view('c');
  assert.equal(viewC.players.find(p => p.uid === 'c').spectator, true);
  assert.equal(viewC.players.find(p => p.uid === 'c').spectatorBet, true);
  assert.equal(viewC.bet.cost, 5);
  assert.equal(viewC.bet.pot, 10);
  assert.equal(room.view('a').bet.pot, 10);

  // Оба участника пропускают раунды и финал — ничья, в итогах есть данные ставки.
  room.skip('a'); room.skip('b');
  t.mock.timers.tick(3500);
  assert.equal(room.phase, 'final');
  for (let st = 1; st <= 5; st++) {
    room.pass('a'); room.pass('b');
    if (st < 5) t.mock.timers.tick(1200);
  }
  assert.equal(room.phase, 'results');
  assert.equal(finished.length, 1);
  assert.deepEqual(finished[0].result.bet, { cost: 5, paid: ['a', 'b'] });
  assert.equal(finished[0].bets.betId, 'B1');
  assert.equal(room.bets, null, 'после итогов ставка забыта');
});

test('комната на импульсы: прерванный матч возвращает ставки, обычная комната ставку не собирает', t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  let betCalls = 0;
  const engineStub = {
    leagues: [], allowedFor: () => [], pickTriples: () => [['club']],
    pickFinal: () => ({ pid: 1, p: { ru: 'Игрок', vars: ['игрок'] } }),
    finalPoints: (_f, stage) => stage ? 5 : 0,
    CLUBS: { club: ['Клуб', '#111111', '#222222'] },
    clubName: c => c, fitInfo: () => ({ top: [], count: 0 }), hints: () => [],
  };
  let lastBets = null;
  const room = new Room('CODE', {
    engine: engineStub, hostUid: 'a', settings: { bet: true },
    onBetStart: () => { betCalls++; return { paid: ['a', 'b'], betId: 'B2' }; },
    onAborted: r => { lastBets = r.bets; },
  });
  room.join('a', 'Аня'); room.join('b', 'Боря');
  assert.ok(room.start('a').ok);
  assert.equal(betCalls, 1);
  room.leave('a'); room.leave('b');
  assert.equal(room.phase, 'lobby');
  assert.deepEqual(lastBets, { betId: 'B2', paid: ['a', 'b'] }, 'возврат знает, кто и сколько поставил');

  // Без настройки ставки onBetStart не вызывается.
  betCalls = 0;
  assert.ok(room.setSettings(room.hostUid, { bet: false }).ok);
  room.join('a', 'Аня'); room.join('b', 'Боря');
  assert.ok(room.start('a').ok);
  assert.equal(betCalls, 0);
  assert.deepEqual(room.match.players, ['a', 'b']);
});

// ---------- сервер целиком ----------

function client(port, name, uid) {
  const ws = new WebSocket(`ws://127.0.0.1:${port}/ws`);
  const c = { ws, room: null, waiters: [], n: 0, pending: new Map() };
  let helloRes;
  c.ready = new Promise(res => { helloRes = res; });
  ws.onmessage = e => {
    const m = JSON.parse(e.data);
    if (m.t === 'room') { c.room = m.room; c.waiters = c.waiters.filter(w => !w(c.room)); }
    if (m.t === 'res' && c.pending.has(m.i)) { c.pending.get(m.i)(m); c.pending.delete(m.i); }
    if (m.t === 'hello') { c.hello = m; helloRes(); }
  };
  c.send = (t, body = {}) => new Promise(res => { const i = ++c.n; c.pending.set(i, res); ws.send(JSON.stringify({ t, i, ...body })); });
  c.until = pred => new Promise((res, rej) => {
    if (c.room && pred(c.room)) return res(c.room);
    const to = setTimeout(() => rej(new Error(`${name}: не дождался состояния`)), 20000);
    c.waiters.push(r => (pred(r) ? (clearTimeout(to), res(r), true) : false));
  });
  ws.onopen = () => { ws.send(JSON.stringify({ t: 'hello', uid, name })); };
  return c;
}
const balanceOf = async c => (await c.send('profile')).wallet.balance;
const sleep = ms => new Promise(r => setTimeout(r, ms));

test('сервер: ставка 5 в комнате друзей — победители делят банк с округлением вверх, зритель без ставки не платит', { timeout: 60000 }, async () => {
  const PORT = 20000 + Math.floor(Math.random() * 900);
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tk-bet-'));
  const srv = spawn(process.execPath, ['server/server.mjs'], {
    env: { ...process.env, PORT, DATA_DIR: dir, TEST_FAST: '1', BOT_TOKEN: '', WALLET_MODE: 'on' },
    stdio: ['ignore', 'pipe', 'inherit'] });
  await new Promise(r => srv.stdout.on('data', d => String(d).includes('Слушаю') && r()));
  const clients = [];
  try {
    const a = client(PORT, 'Аня'), b = client(PORT, 'Боря'), c = client(PORT, 'Вика');
    clients.push(a, b, c);
    await Promise.all(clients.map(x => x.ready));
    // Приветственные 100 и ежедневный вход 2 — у каждого нового игрока.
    for (const x of clients) assert.equal(x.hello.wallet.balance, REWARDS.welcome + 2);
    assert.equal((await balanceOf(a)), 102);

    const made = await a.send('create');
    assert.ok(made.ok);
    for (const x of [b, c]) assert.ok((await x.send('join', { code: made.code })).ok);
    await a.until(r => r.players.length === 3);
    assert.ok((await b.send('settings', { settings: { bet: true } })).error, 'ставку включает только создатель');
    assert.ok((await a.send('settings', { settings: { bet: true } })).ok);
    const lobby = await a.until(r => r.settings.bet === true);
    assert.equal(lobby.bet.cost, 5);
    assert.equal(lobby.balances[a.hello.uid], 102, 'в лобби виден баланс участников');

    // Аня и Боря отвечают правильно каждый раунд, Вика пропускает.
    assert.ok((await a.send('start')).ok);
    for (let n = 1; n <= 5; n++) {
      const r = await a.until(x => x.phase === 'round' && x.round.n === n && !x.round.ended);
      const ids = r.round.triple.map(t => t.id);
      const pick = engine.PL.find(p => ids.every(id => p.clubs.includes(id)));
      assert.ok(pick, 'находим игрока под тройку клубов');
      const ansA = await a.send('answer', { text: pick.ru });
      assert.ok(ansA.ok, JSON.stringify(ansA));
      const ansB = await b.send('answer', { text: pick.ru });
      assert.ok(ansB.ok, JSON.stringify(ansB));
      await c.send('skip');
      await a.until(x => x.phase !== 'round' || x.round.ended);
    }
    await a.until(x => x.phase === 'final');
    for (let st = 1; st <= 5; st++) {
      await a.until(x => x.phase === 'final' && x.final.stage === st && !x.final.nextAt);
      for (const x of [a, b, c]) await x.send('pass');
    }
    const res = await a.until(x => x.phase === 'results');
    assert.equal(res.results.rows.filter(x => x.rank === 1).length, 2, 'Аня и Боря делят первое место');
    assert.deepEqual(res.results.bet, {
      cost: 5, pot: 15, paid: [a.hello.uid, b.hello.uid, c.hello.uid],
      winners: [res.results.rows[0].uid, res.results.rows[1].uid],
      share: 8, payouts: { [a.hello.uid]: 8, [b.hello.uid]: 8 },
    });
    assert.equal(res.results.bet.payouts[a.hello.uid], 8, '15 на двоих — по 8');
    assert.equal(await balanceOf(a), 102 - 5 + 8);
    assert.equal(await balanceOf(b), 102 - 5 + 8);
    assert.equal(await balanceOf(c), 102 - 5, 'проигравший теряет только ставку');
    // Баланс приходит в сообщении комнаты, чтобы счётчик в углу сразу обновился.
    assert.equal(c.room.wallet.balance, 97);

    // Прерванный матч возвращает ставку: создаём новую комнату, начинаем и выходим.
    assert.ok((await a.send('lobby')).ok);
    assert.ok((await a.send('start')).ok);
    await a.until(x => x.phase === 'round');
    assert.equal(await balanceOf(a), 105 - 5);
    await a.send('leave'); await b.send('leave'); await c.send('leave');
    await sleep(100);
    assert.equal(await balanceOf(a), 105, 'после отмены матча ставка вернулась');
    assert.equal(await balanceOf(b), 105);
    assert.equal(await balanceOf(c), 97, 'проигрыш первого матча не возвращается, вернулась только ставка второго');

    // У кого меньше 5 импульсов — смотрит матч, но не играет.
    const d = client(PORT, 'Дима');
    clients.push(d);
    await d.ready;
    assert.equal(d.hello.wallet.balance, 102);
    // Тратим баланс на подсказки: 5 покупок «+30 секунд» по 20 импульсов → остаётся 2.
    for (let k = 0; k < 5; k++) assert.ok((await d.send('hint_buy', { kind: 'time' })).ok);
    assert.equal(await balanceOf(d), 2);

    const made2 = await a.send('create');
    assert.ok(made2.ok);
    for (const x of [b, d]) assert.ok((await x.send('join', { code: made2.code })).ok);
    await a.until(r => r.players.length === 3 && r.code === made2.code);
    assert.ok((await a.send('settings', { settings: { bet: true } })).ok);
    await a.until(r => r.settings.bet === true);
    assert.ok((await a.send('start')).ok);
    const round = await d.until(x => x.phase === 'round');
    const pd = round.players.find(p => p.uid === d.hello.uid);
    assert.equal(pd.spectator, true, 'без 5 импульсов игрок становится зрителем');
    assert.equal(pd.spectatorBet, true);
    assert.deepEqual(round.bet.paid.sort(), [a.hello.uid, b.hello.uid].sort());
    assert.equal(round.bet.pot, 10);
    assert.equal(await balanceOf(d), 2, 'зритель ничего не платит');
    assert.equal(await balanceOf(a), 105 - 5);
    await a.send('leave'); await b.send('leave'); await d.send('leave');
    await sleep(100);
    assert.equal(await balanceOf(a), 105, 'и здесь отмена вернула ставку');
    for (const x of clients) x.ws.close();
  } finally { srv.kill(); try { fs.rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 }); } catch {} }
});

test('сервер: в контрольной группе эксперимента ставку включить нельзя', { timeout: 20000 }, async () => {
  const PORT = 21000 + Math.floor(Math.random() * 900);
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tk-bet-ab-'));
  const srv = spawn(process.execPath, ['server/server.mjs'], {
    env: { ...process.env, PORT, DATA_DIR: dir, TEST_FAST: '1', BOT_TOKEN: '', WALLET_MODE: 'ab' },
    stdio: ['ignore', 'pipe', 'inherit'] });
  await new Promise(r => srv.stdout.on('data', d => String(d).includes('Слушаю') && r()));
  const clients = [];
  try {
    // uid гостя — 16–40 строчных латинских букв и цифр, иначе сервер выдаст случайный.
    const uidIn = (group, seed) => { for (let i = 0; ; i++) { const u = (`${seed}${i}`).padEnd(24, 'x'); if (experimentGroup(u) === group) return u; } };
    const host = client(PORT, 'Хозяин', uidIn('control', 'ctrl'));
    const guest = client(PORT, 'Гость', uidIn('impulses', 'test'));
    clients.push(host, guest);
    await Promise.all(clients.map(x => x.ready));
    assert.equal(host.hello.wallet, null);
    assert.equal(guest.hello.wallet.balance, 102);
    const made = await host.send('create');
    assert.ok((await guest.send('join', { code: made.code })).ok);
    await host.until(r => r.players.length === 2);
    const r = await host.send('settings', { settings: { bet: true } });
    assert.equal(r.error, 'Игра на импульсы недоступна');
    assert.notEqual((await host.until(x => x.settings))?.settings?.bet, true);
    for (const x of clients) x.ws.close();
  } finally { srv.kill(); try { fs.rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 }); } catch {} }
});
