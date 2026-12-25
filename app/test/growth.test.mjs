import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn, spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { openDb } from '../server/db.mjs';
import { createGrowth, experimentGroup, cleanRef, REWARDS, LIMITS } from '../server/growth.mjs';
import { formatReport, formatSources, sourcesCsv, trainingLog } from '../server/metrics.mjs';

const DAY = 86400000, HOUR = 3600000;
// 10 декабря 2026, 12:00 по Москве.
const START = Date.UTC(2026, 11, 10, 9, 0, 0);

function setup(t, opts = {}) {
  let now = START;
  t.mock.method(Date, 'now', () => now);
  const db = openDb(':memory:');
  t.after(() => db.raw.close());
  const growth = createGrowth(db.raw, opts);
  return { db, growth, at: ms => { now = ms; }, now: () => now };
}
// Подбираем uid в нужную группу эксперимента.
const uidIn = (group, seed) => { for (let i = 0; ; i++) { const u = `${seed}${i}`; if (experimentGroup(u) === group) return u; } };
const events = (db, uid, event) => db.raw.prepare('SELECT * FROM analytics_events WHERE uid = ? AND event = ? ORDER BY id').all(uid, event);
const training = (id, playerPoints = 20, botPoints = 10, level = 'medium') => ({ id, level, playerPoints, botPoints });

test('метки: чистка ref, первый и последний источник, старые игроки не засчитываются рекламе', t => {
  const { db, growth, at } = setup(t);
  assert.equal(cleanRef(' TG_Fut_01_A '), 'tg_fut_01_a');
  assert.equal(cleanRef('<script>'), null);
  assert.equal(cleanRef('a'.repeat(65)), null);

  db.startSession('new1');
  growth.visit('new1', { ref: 'tg_fut_01_a' });
  at(START + 2 * DAY);
  growth.visit('new1', { ref: 'tg_fut_03_b' });
  growth.visit('new1', {});
  const a = db.raw.prepare('SELECT * FROM user_attribution WHERE uid = ?').get('new1');
  assert.equal(a.first_ref, 'tg_fut_01_a');
  assert.equal(a.first_seen, START);
  assert.equal(a.last_ref, 'tg_fut_03_b', 'визит без метки не затирает последний источник');

  // Игрок был у нас до появления меток: рекламе его не приписываем.
  at(START);
  db.saveUser('old', 'Старожил');
  at(START + 5 * DAY);
  growth.visit('old', { ref: 'tg_fut_01_a' });
  const o = db.raw.prepare('SELECT * FROM user_attribution WHERE uid = ?').get('old');
  assert.equal(o.first_ref, null);
  assert.equal(o.first_seen, START);
  assert.equal(o.last_ref, 'tg_fut_01_a');
});

test('переход: повтор той же ссылки за полчаса — один landing_open; клиент может слать только безопасные события', t => {
  const { db, growth, at } = setup(t);
  growth.visit('u1', { ref: 'tg_a' });
  at(START + 10 * 60000);
  growth.visit('u1', { ref: 'tg_a' });
  growth.visit('u1', { ref: 'tg_b' });
  at(START + 2 * HOUR);
  growth.visit('u1', { ref: 'tg_b' });
  assert.deepEqual(events(db, 'u1', 'landing_open').map(e => e.ref), ['tg_a', 'tg_b', 'tg_b']);

  assert.ok(growth.clientEvent('u1', 'training_started', { level: 'hard' }).ok);
  assert.ok(growth.clientEvent('u1', 'training_started', { level: 'nope' }).error);
  assert.ok(growth.clientEvent('u1', 'reward_granted', {}).error, 'награду клиент заявить не может');
  assert.ok(growth.clientEvent('u1', 'training_completed', {}).error);
  assert.ok(growth.clientEvent('u1', 'invite_clicked', { kind: 'room' }).ok);
  const started = events(db, 'u1', 'training_started')[0];
  assert.equal(started.ref, 'tg_b', 'событие несёт текущий источник');
  assert.deepEqual(JSON.parse(started.data), { level: 'hard' });
  assert.throws(() => growth.track('u1', 'made_up'), TypeError);
});

test('кошелёк: off — ничего, ab — только тестовая группа, начисление один раз, трата без ухода в минус', t => {
  const off = setup(t);
  const u = uidIn('impulses', 'w');
  assert.equal(off.growth.grant(u, 10, 'bot_win', 'x'), null);
  assert.equal(off.growth.wallet(u), null);

  const db = openDb(':memory:');
  t.after(() => db.raw.close());
  const ab = createGrowth(db.raw, { walletMode: 'ab' });
  const ctrl = uidIn('control', 'c');
  assert.equal(ab.grant(ctrl, 10, 'bot_win', 'x'), null, 'контрольная группа играет без валюты');
  assert.equal(ab.wallet(ctrl), null);
  assert.deepEqual(ab.grant(u, 10, 'bot_win', 't1'), { amount: 10, reason: 'bot_win' });
  assert.equal(ab.grant(u, 10, 'bot_win', 't1'), null, 'тот же повод — второй раз не начисляем');
  assert.throws(() => ab.grant(u, -5, 'bot_win', 't2'), TypeError);
  assert.throws(() => ab.grant(u, 5, 'hint_spent', 't2'), TypeError, 'трата не может быть начислением');
  assert.equal(ab.wallet(u).balance, 10);

  assert.deepEqual(ab.spend(u, 50, 'hint_spent', 'h1'), { error: 'Недостаточно импульсов' });
  assert.equal(ab.wallet(u).balance, 10);
  assert.equal(db.raw.prepare("SELECT COUNT(*) AS n FROM wallet_transactions WHERE amount < 0").get().n, 0, 'неудачная трата не в журнале');
  assert.ok(ab.spend(u, 4, 'hint_spent', 'h1').ok);
  assert.ok(ab.spend(u, 4, 'hint_spent', 'h1').duplicate);
  assert.equal(ab.wallet(u).balance, 6);
  const log = db.raw.prepare('SELECT amount, reason FROM wallet_transactions WHERE uid = ? ORDER BY id').all(u);
  assert.deepEqual(log.map(x => [x.amount, x.reason]), [[10, 'bot_win'], [-4, 'hint_spent']]);
  assert.equal(events(db, u, 'reward_granted').length, 1);
  assert.equal(events(db, u, 'reward_spent').length, 1);
});

test('тренировка: события, первая награда, достижения и лимит наград за победы в день', t => {
  const { db, growth, at } = setup(t, { walletMode: 'on' });
  db.saveUser('p', 'Петя');
  const play = (id, pp, bp) => { assert.ok(db.saveTraining('p', training(id, pp, bp))); return growth.trainingCompleted('p', training(id, pp, bp)); };
  const first = play('t1', 20, 10);
  const reasons = first.rewards.map(r => r.reason).sort();
  assert.deepEqual(reasons, ['achievement', 'bot_win', 'first_training']);
  assert.equal(first.wallet.balance, REWARDS.first_training + REWARDS.bot_win + REWARDS.achievement);
  assert.equal(events(db, 'p', 'training_completed').length, 1);
  assert.equal(events(db, 'p', 'training_replayed').length, 0);
  assert.deepEqual(JSON.parse(events(db, 'p', 'achievement_unlocked')[0].data), { id: 'first' });

  for (let i = 2; i <= 8; i++) play(`t${i}`, 20, 10);
  const wins = () => db.raw.prepare("SELECT COUNT(*) AS n FROM wallet_transactions WHERE reason = 'bot_win'").get().n;
  assert.equal(wins(), LIMITS.botWinsPerDay);
  assert.equal(events(db, 'p', 'training_replayed').length, 7);
  at(START + DAY);
  play('t9', 20, 10);
  assert.equal(wins(), LIMITS.botWinsPerDay + 1, 'на следующий день лимит снова доступен');
  assert.equal(play('t10', 5, 30).rewards.some(r => r.reason === 'bot_win'), false, 'за поражение не начисляем');
});

test('приглашение: 10 импульсов за вход друга и 40 за первую игру, без накрутки', t => {
  const { db, growth, at } = setup(t, { walletMode: 'on' });
  db.saveUser('host', 'Хозяин');
  at(START + 3 * DAY);
  const code = growth.inviteCode('host');
  assert.match(code, /^[a-z2-9]{10}$/);
  assert.equal(growth.inviteCode('host'), code, 'код постоянный');
  assert.doesNotMatch(code, /host/);

  // Сам себя пригласить нельзя; старого игрока «пригласить» нельзя.
  assert.equal(growth.visit('host', { invite: code }).invited, false);
  assert.equal(growth.visit('ghost', { invite: 'zzzzzzzzzz' }).invited, false);

  const res = growth.visit('friend', { invite: code });
  assert.deepEqual(res, { ref: 'invite', invited: true });
  assert.equal(growth.visit('friend', { invite: growth.inviteCode('other') }).invited, false, 'засчитывается первый пригласивший');
  assert.equal(growth.wallet('host').balance, REWARDS.invite_first, '10 импульсов — сразу за вход друга');

  // Друг ещё не ввёл имя — тренировка не засчитывается в приглашение.
  assert.deepEqual(growth.inviteProgress('friend'), []);
  db.saveUser('friend', 'Друг');
  db.startSession('friend');
  db.saveTraining('friend', training('f1'));
  const r1 = growth.trainingCompleted('friend', training('f1'));
  assert.deepEqual(r1.invites, [{ uid: 'host', amount: REWARDS.invite_second, reason: 'friend_completed_match' }]);
  at(START + 3 * DAY + HOUR); db.startSession('friend');
  db.saveTraining('friend', training('f2'));
  assert.deepEqual(growth.trainingCompleted('friend', training('f2')).invites, [], 'за одну игру друга — один раз');
  at(START + 4 * DAY);
  db.startSession('friend');
  db.saveTraining('friend', training('f3'));
  assert.deepEqual(growth.trainingCompleted('friend', training('f3')).invites, [], 'больше 40 за друга не даём');
  db.saveTraining('friend', training('f4'));
  assert.deepEqual(growth.trainingCompleted('friend', training('f4')).invites, [], 'за одного друга дважды не платим');
  assert.equal(growth.wallet('host').balance, REWARDS.invite_first + REWARDS.invite_second);
  const inv = db.raw.prepare('SELECT * FROM invites WHERE invitee = ?').get('friend');
  assert.ok(inv.first_game);
});

test('приглашение: сетевая игра друга тоже считается, число друзей не ограничено', t => {
  const { db, growth } = setup(t, { walletMode: 'on' });
  db.saveUser('host', 'Хозяин');
  const code = growth.inviteCode('host');
  const friends = Array.from({ length: 5 }, (_, i) => `fr${i}`);
  for (const f of friends) { growth.visit(f, { invite: code }); db.saveUser(f, f); }
  assert.equal(growth.wallet('host').balance, friends.length * REWARDS.invite_first, 'по 10 за вход каждого друга');
  for (const f of friends.slice(0, 4)) { db.saveTraining(f, training(`${f}-1`)); growth.trainingCompleted(f, training(`${f}-1`)); }
  // Пятый друг сыграл сетевой матч, а не тренировку.
  const paid = growth.matchCompleted('ROOM', [{ uid: 'host', total: 20, rank: 1 }, { uid: friends[4], total: 10, rank: 2 }], 'friends');
  assert.deepEqual(paid.map(x => [x.uid, x.amount]), [['host', REWARDS.invite_second]]);
  assert.equal(events(db, 'host', 'match_completed').length, 1);
  assert.equal(growth.wallet('host').balance, friends.length * (REWARDS.invite_first + REWARDS.invite_second));
  assert.equal(db.raw.prepare('SELECT COUNT(first_game) AS n FROM invites').get().n, friends.length);
});

test('отчёт по источникам: воронка, D1/D3/D7 по календарным дням, группы эксперимента, выгрузка тренировок', t => {
  const { db, growth, at } = setup(t);
  // Москва = UTC+3. Приход в 23:50 и возврат в 00:10 — это D1, а 12:00 → 11:00 следующего дня — тоже D1.
  const msk = (d, h, m = 0) => Date.UTC(2026, 11, d, h - 3, m);
  const arrive = (uid, ref, when) => { at(when); db.startSession(uid); growth.visit(uid, { ref }); };
  const back = (uid, when) => { at(when); db.startSession(uid); };

  arrive('a1', 'tg_a', msk(10, 23, 50)); back('a1', msk(11, 0, 10));
  arrive('a2', 'tg_a', msk(10, 12)); back('a2', msk(13, 12)); back('a2', msk(17, 9));
  arrive('a3', 'tg_a', msk(10, 12)); back('a3', msk(10, 20)); // вернулся в тот же день — это не D1
  arrive('b1', 'tg_b', msk(10, 12));
  arrive('d1', null, msk(10, 12));
  // Повторное открытие ссылки — ещё один переход, но не новый пользователь.
  at(msk(10, 18)); growth.visit('b1', { ref: 'tg_b' });

  for (const [uid, n] of [['a1', 2], ['a2', 1], ['b1', 1]]) {
    db.saveUser(uid, uid);
    growth.clientEvent(uid, 'training_started', { level: 'easy' });
    for (let i = 0; i < n; i++) db.saveTraining(uid, training(`${uid}-${i}`, 10 + i, 5, 'easy'));
  }
  growth.clientEvent('a3', 'training_started', { level: 'easy' });

  const now = msk(18, 12);
  at(now);
  const m = db.metrics({ since: msk(1, 0), days: 14, now });
  const a = m.acquisition;
  const src = Object.fromEntries(a.sources.map(s => [s.ref, s]));
  assert.deepEqual(Object.keys(src), ['tg_a', 'tg_b', '(без метки)']);
  const A = src.tg_a;
  assert.deepEqual([A.visits, A.users, A.training_started, A.training_completed, A.training_replayed], [3, 3, 3, 2, 1]);
  assert.deepEqual(A.d1, { returned: 1, eligible: 3, rate: 0.333 });
  assert.deepEqual(A.d3, { returned: 1, eligible: 3, rate: 0.333 });
  assert.deepEqual(A.d7, { returned: 1, eligible: 3, rate: 0.333 });
  assert.equal(src.tg_b.visits, 2);
  assert.equal(src.tg_b.users, 1);
  assert.equal(a.total.users, 5);
  assert.deepEqual(a.total.funnel, { start_rate: 0.8, complete_rate: 0.75, replay_rate: 0.333, replay_of_users: 0.2 });
  assert.equal(a.groups.control.users + a.groups.impulses.users, 5);
  assert.equal(a.events.training_started, 4);
  assert.equal(m.daily.reduce((s, d) => s + d.landings, 0), 6);

  // D7 ещё не наступил — такие пользователи не портят долю.
  const early = db.metrics({ since: msk(1, 0), days: 14, now: msk(12, 12) }).acquisition.total;
  assert.equal(early.d7.eligible, 0);
  assert.equal(early.d7.rate, null);

  const text = formatSources(m);
  assert.match(text, /^Источник +Переходы/);
  assert.match(text, /tg_a +3 +3 +3 +2 +1 +33% +33% +33%/);
  assert.match(sourcesCsv(m), /^ref,visits,users,training_started,training_completed,training_replayed,match_players,invited,d1,d3,d7\ntg_a,3,3,3,2,1,0,0,0\.333,0\.333,0\.333/);
  assert.match(formatReport(m), /Воронка: начали тренировку 4 \(80%\) → закончили 3 \(75%\) → повторили 1 \(33%\)/);

  const log = trainingLog(db.raw, { since: 0 });
  assert.equal(log.length, 4);
  const a1 = log.filter(r => r.uid === 'a1');
  assert.deepEqual(a1.map(r => [r.ref, r.n, r.level, r.player_points, r.bot_points]), [['tg_a', 1, 'easy', 10, 5], ['tg_a', 2, 'easy', 11, 5]]);
  assert.equal(a1[0].first_seen, new Date(msk(10, 23, 50)).toISOString());
});

test('CLI: таблица источников, CSV и выгрузка тренировок', t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tri growth cli '));
  t.after(() => { try { fs.rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 }); } catch {} });
  const db = openDb(path.join(dir, 'game.sqlite'));
  const growth = createGrowth(db.raw);
  db.startSession('u1');
  growth.visit('u1', { ref: 'tg_fut_01_a' });
  db.saveUser('u1', 'Аня');
  db.saveTraining('u1', training('x1'));
  db.raw.close();
  const run = (...args) => spawnSync(process.execPath, [fileURLToPath(new URL('../server/admin.mjs', import.meta.url)), ...args], {
    env: { ...process.env, DATA_DIR: dir }, encoding: 'utf8', timeout: 5000 });
  const table = run('14', '--sources');
  assert.equal(table.status, 0, table.stderr);
  assert.match(table.stdout, /Источники \(когорта новых/);
  assert.match(table.stdout, /tg_fut_01_a +1 +1 +1 +1 +0/);
  assert.match(run('14', '--sources', '--csv').stdout, /^ref,visits/);
  const csv = run('14', '--trainings');
  assert.equal(csv.status, 0, csv.stderr);
  assert.match(csv.stdout, /^uid,ref,first_seen,date,level,player_points,bot_points,n\nu1,tg_fut_01_a,.+,medium,20,10,1$/m);
  assert.equal(JSON.parse(run('14', '--trainings', '--json').stdout)[0].ref, 'tg_fut_01_a');
  assert.equal(JSON.parse(run('14', '--json').stdout).acquisition.total.users, 1);
});

test('сервер: метка, событие, приглашение, награда в ответе на тренировку и закрытый дашборд', { timeout: 20000 }, async () => {
  const PORT = 19000 + Math.floor(Math.random() * 900);
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tk-growth-'));
  const srv = spawn(process.execPath, ['server/server.mjs'], {
    env: { ...process.env, PORT, DATA_DIR: dir, TEST_FAST: '1', BOT_TOKEN: '', ADMIN_TOKEN: 'secret', WALLET_MODE: 'on' },
    stdio: ['ignore', 'pipe', 'inherit'] });
  const sockets = [];
  const client = name => new Promise(res => {
    const ws = new WebSocket(`ws://127.0.0.1:${PORT}/ws`);
    sockets.push(ws);
    const c = { n: 0, pending: new Map() };
    c.send = (t, body = {}) => new Promise(r => { const i = ++c.n; c.pending.set(i, r); ws.send(JSON.stringify({ t, i, ...body })); });
    ws.onmessage = e => {
      const m = JSON.parse(e.data);
      if (m.t === 'hello') { c.hello = m; res(c); }
      if (m.t === 'res' && c.pending.has(m.i)) { c.pending.get(m.i)(m); c.pending.delete(m.i); }
    };
    ws.onopen = () => ws.send(JSON.stringify({ t: 'hello', name }));
  });
  try {
    await new Promise(r => srv.stdout.on('data', d => String(d).includes('Слушаю') && r()));
    const host = await client('Хозяин');
    // Новый игрок: 100 приветственных + 2 за ежедневный вход.
    assert.deepEqual(host.hello.wallet, { balance: REWARDS.welcome + 2 });
    assert.equal(host.hello.welcome, REWARDS.welcome);
    assert.equal(host.hello.daily.day, 1);
    assert.ok((await host.send('event', { event: 'landing_open', ref: 'tg_fut_01_a' })).ok);
    assert.ok((await host.send('event', { event: 'reward_granted' })).error);
    const { code } = await host.send('invite_code');
    assert.match(code, /^[a-z2-9]{10}$/);

    const friend = await client('Друг');
    assert.deepEqual(friend.hello.wallet, { balance: REWARDS.welcome + 2 });
    assert.ok((await friend.send('event', { event: 'landing_open', invite: code })).ok);
    // За сам вход друга по ссылке пригласивший сразу получает 10 импульсов.
    assert.equal((await host.send('profile')).wallet.balance, REWARDS.welcome + 2 + REWARDS.invite_first);
    assert.ok((await friend.send('event', { event: 'training_started', level: 'easy' })).ok);
    const done = await friend.send('training_result', training('srv-1'));
    assert.ok(done.ok);
    assert.ok(done.rewards.some(r => r.reason === 'first_training'));
    assert.equal(done.wallet.balance, REWARDS.welcome + 2 + done.rewards.reduce((s, r) => s + r.amount, 0));
    const again = await friend.send('training_result', training('srv-1'));
    assert.deepEqual(again.rewards, [], 'повтор того же результата не начисляет');
    assert.equal(again.wallet.balance, done.wallet.balance);
    // Друг сыграл первую игру — пригласившему ещё 40.
    assert.equal((await host.send('profile')).wallet.balance, REWARDS.welcome + 2 + REWARDS.invite_first + REWARDS.invite_second);

    assert.equal((await fetch(`http://127.0.0.1:${PORT}/metrics`)).status, 404);
    const m = await (await fetch(`http://127.0.0.1:${PORT}/metrics?days=7`, { headers: { authorization: 'Bearer secret' } })).json();
    const refs = Object.fromEntries(m.acquisition.sources.map(s => [s.ref, s]));
    assert.equal(refs.tg_fut_01_a.users, 1);
    assert.equal(refs.invite.training_completed, 1);
    assert.equal(m.acquisition.invites.played, 1);
    const page = await fetch(`http://127.0.0.1:${PORT}/admin/metrics`);
    assert.equal(page.status, 200);
    assert.match(page.headers.get('cache-control'), /no-store/);
    const html = await page.text();
    assert.match(html, /Триквиз — закрытые метрики/);
    assert.doesNotMatch(html, /secret/);
  } finally { for (const ws of sockets) ws.close(); srv.kill(); }
});
