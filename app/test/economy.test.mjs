import test from 'node:test';
import assert from 'node:assert/strict';
import { openDb } from '../server/db.mjs';
import {
  createGrowth, experimentGroup, REWARDS, HINTS, DAILY_REWARDS, HINT_RESTORE_MS, DAILY_HINT_STREAK,
} from '../server/growth.mjs';

const DAY = 86400000, HOUR = 3600000;
// 10 декабря 2026, 12:00 по Москве.
const START = Date.UTC(2026, 11, 10, 9, 0, 0);

function setup(t, opts = {}) {
  let now = START;
  t.mock.method(Date, 'now', () => now);
  const db = openDb(':memory:');
  t.after(() => db.raw.close());
  const growth = createGrowth(db.raw, opts);
  return { db, growth, at: ms => { now = ms; } };
}
const uidIn = (group, seed) => { for (let i = 0; ; i++) { const u = `${seed}${i}`; if (experimentGroup(u) === group) return u; } };
const training = (id, playerPoints = 20, botPoints = 10, level = 'medium') => ({ id, level, playerPoints, botPoints });
const tx = (db, uid, reason) => db.raw.prepare('SELECT amount, reference_id FROM wallet_transactions WHERE uid = ? AND reason = ? ORDER BY id').all(uid, reason);

// ---------- приветственные импульсы ----------

test('приветственные импульсы: 100 один раз за первого входа, повторно и старому игроку не начисляются', t => {
  const { db, growth } = setup(t, { walletMode: 'on' });
  const first = growth.welcome('newbie');
  assert.equal(first.amount, REWARDS.welcome);
  assert.equal(REWARDS.welcome, 100);
  assert.equal(growth.wallet('newbie').balance, 100);
  assert.equal(growth.welcome('newbie'), null, 'повторный вход не начисляет ещё раз');
  assert.equal(growth.wallet('newbie').balance, 100);
  assert.deepEqual(tx(db, 'newbie', 'welcome').map(x => [x.amount, x.reference_id]), [[100, 'welcome']]);
});

test('приветственные импульсы: в контрольной группе эксперимента не начисляются', t => {
  const { growth } = setup(t, { walletMode: 'ab' });
  const ctrl = uidIn('control', 'wc');
  const test = uidIn('impulses', 'wt');
  assert.equal(growth.welcome(ctrl), null);
  assert.equal(growth.wallet(ctrl), null);
  assert.equal(growth.welcome(test).amount, 100);
  assert.equal(growth.wallet(test).balance, 100);
  const off = setup(t, { walletMode: 'off' });
  assert.equal(off.growth.welcome('u'), null);
  assert.equal(off.growth.wallet('u'), null);
});

// ---------- ежедневный вход ----------

test('ежедневный вход: награды 2, 3, 4, 5, 8, 10, 10 и один раз в календарный день', t => {
  const { db, growth, at } = setup(t, { walletMode: 'on' });
  assert.deepEqual(DAILY_REWARDS, [2, 3, 4, 5, 8, 10, 10]);
  const day = growth.dailyLogin('u');
  assert.deepEqual([day.granted, day.amount, day.streak, day.day], [true, 2, 1, 1]);
  assert.equal(growth.wallet('u').balance, 2);

  at(START + 5 * HOUR);
  const again = growth.dailyLogin('u');
  assert.deepEqual([again.granted, again.amount, again.streak, again.day], [false, 0, 1, 1]);
  assert.equal(growth.wallet('u').balance, 2, 'второй заход в тот же день ничего не даёт');

  const amounts = [];
  for (let d = 1; d < 7; d++) {
    at(START + d * DAY);
    const r = growth.dailyLogin('u');
    amounts.push([r.day, r.amount, r.streak, r.granted]);
  }
  assert.deepEqual(amounts, [[2, 3, 2, true], [3, 4, 3, true], [4, 5, 4, true], [5, 8, 5, true], [6, 10, 6, true], [7, 10, 7, true]]);
  assert.equal(growth.wallet('u').balance, 2 + 3 + 4 + 5 + 8 + 10 + 10);
  assert.equal(tx(db, 'u', 'daily_login').length, 7);
});

test('ежедневный вход: пропуск дня обнуляет серию, после 7 дня цикл повторяется', t => {
  const { growth, at } = setup(t, { walletMode: 'on' });
  for (let d = 0; d < 7; d++) { at(START + d * DAY); growth.dailyLogin('u'); }
  at(START + 7 * DAY);
  assert.deepEqual([growth.dailyLogin('u').day, growth.dailyLogin('u').amount], [1, 0], 'повтор в тот же день');
  at(START + 8 * DAY);
  const eighth = growth.dailyLogin('u');
  assert.deepEqual([eighth.day, eighth.amount, eighth.streak], [2, 3, 9], 'цикл наград продолжается');

  // Пропустили сутки: серия начинается заново.
  at(START + 10 * DAY);
  const reset = growth.dailyLogin('u');
  assert.deepEqual([reset.day, reset.amount, reset.streak], [1, 2, 1]);
});

test('ежедневный вход: календарный день по Москве, а не по UTC', t => {
  const { growth, at } = setup(t, { walletMode: 'on' });
  // 23:50 и 00:10 по Москве — разные календарные дни, хотя по UTC это один день.
  at(Date.UTC(2026, 11, 10, 20, 50));
  assert.equal(growth.dailyLogin('u').streak, 1);
  at(Date.UTC(2026, 11, 10, 21, 10));
  const next = growth.dailyLogin('u');
  assert.deepEqual([next.streak, next.day, next.amount], [2, 2, 3]);
});

test('ежедневный вход: 14 дней подряд дают подсказку на выбор, выбор выдаёт её и тратится один раз', t => {
  const { db, growth, at } = setup(t, { walletMode: 'on' });
  assert.equal(DAILY_HINT_STREAK, 14);
  let last = null;
  for (let d = 0; d < 14; d++) { at(START + d * DAY); last = growth.dailyLogin('u'); }
  assert.equal(last.streak, 14);
  assert.equal(last.choices, 1);
  assert.equal(last.hintChoice, true);
  assert.equal(growth.wallet('u').balance, DAILY_REWARDS.reduce((a, b) => a + b, 0) * 2);
  assert.equal(growth.hints('u').choices, 1);
  assert.equal(growth.hints('u').total, 4, 'подсказка ещё не выбрана');

  assert.ok(growth.chooseHint('u', 'letter').ok);
  assert.equal(growth.hints('u').letter, 2);
  assert.equal(growth.hints('u').choices, 0);
  assert.ok(growth.chooseHint('u', 'nat').error, 'второй раз без награды нельзя');
  assert.ok(growth.chooseHint('u', 'nope').error);
  assert.equal(growth.hints('u').total, 5);

  at(START + 14 * DAY);
  const next = growth.dailyLogin('u');
  assert.equal(next.streak, 15);
  assert.equal(next.hintChoice, false);
  assert.equal(next.choices, 0);
  assert.equal(db.raw.prepare('SELECT COUNT(*) AS n FROM analytics_events WHERE uid = ? AND event = ?').get('u', 'daily_login').n, 15);
});

test('ежедневный вход: контрольная группа эксперимента без импульсов и подсказок', t => {
  const { growth, at } = setup(t, { walletMode: 'ab' });
  const ctrl = uidIn('control', 'dc');
  const test = uidIn('impulses', 'dt');
  const a = growth.dailyLogin(ctrl);
  assert.deepEqual([a.granted, a.amount, a.choices], [false, 0, 0]);
  assert.equal(growth.wallet(ctrl), null);
  const b = growth.dailyLogin(test);
  assert.deepEqual([b.granted, b.amount], [true, 2]);
  assert.equal(growth.wallet(test).balance, 2);
  at(START + DAY);
  assert.equal(growth.dailyLogin(test).amount, 3);
});

// ---------- подсказки ----------

test('подсказки: по одной каждого вида, на тяжёлом тратятся, повторный запрос не списывает дважды', t => {
  const { growth, at } = setup(t, { walletMode: 'on' });
  const h = growth.hints('u');
  assert.deepEqual({ letter: h.letter, nat: h.nat, swap: h.swap, time: h.time, total: h.total, restoreAt: h.restoreAt },
    { letter: 1, nat: 1, swap: 1, time: 1, total: 4, restoreAt: null });

  const r = growth.useHint('u', { kind: 'letter', level: 'hard', reference: 'g1:1:letter' });
  assert.ok(r.ok);
  assert.equal(r.hints.letter, 0);
  assert.equal(r.hints.restoreAt, START + HINT_RESTORE_MS);
  assert.equal(HINT_RESTORE_MS, DAY, 'восстановление через 24 часа');

  const dup = growth.useHint('u', { kind: 'letter', level: 'hard', reference: 'g1:1:letter' });
  assert.ok(dup.ok);
  assert.equal(dup.duplicate, true);
  assert.equal(dup.hints.letter, 0, 'повтор того же запроса не списывает ещё раз');

  const none = growth.useHint('u', { kind: 'letter', level: 'hard', reference: 'g1:2:letter' });
  assert.ok(none.error, 'вторая подсказка того же вида на тяжёлом недоступна');
  assert.equal(growth.hints('u').letter, 0);

  assert.ok(growth.useHint('u', { kind: 'nat', level: 'hard', reference: 'g1:1:nat' }).ok);
  assert.equal(growth.hints('u').nat, 0);
  assert.equal(growth.hints('u').restoreAt, START + HINT_RESTORE_MS, 'таймер один на все подсказки');

  at(START + HINT_RESTORE_MS - 1);
  assert.equal(growth.hints('u').letter, 0, 'за секунду до истечения ещё не восстановились');
  at(START + HINT_RESTORE_MS);
  const restored = growth.hints('u');
  assert.deepEqual({ letter: restored.letter, nat: restored.nat, swap: restored.swap, time: restored.time, restoreAt: restored.restoreAt },
    { letter: 1, nat: 1, swap: 1, time: 1, restoreAt: null });
});

test('подсказки: на лёгком и среднем всегда доступны и не тратят запас', t => {
  const { growth } = setup(t, { walletMode: 'on' });
  for (const level of ['easy', 'medium']) {
    const r = growth.useHint('u', { kind: 'letter', level, reference: `x:${level}` });
    assert.ok(r.ok);
    assert.equal(r.free, true);
  }
  const h = growth.hints('u');
  assert.deepEqual([h.letter, h.nat, h.swap, h.time, h.restoreAt], [1, 1, 1, 1, null]);
  assert.ok(growth.useHint('u', { kind: 'bad', level: 'hard', reference: 'x' }).error);
  assert.ok(growth.useHint('u', { kind: 'letter', level: 'hard', reference: '' }).error);
});

test('магазин подсказок: цены 5/10/10/20 импульсов, покупка сразу добавляет подсказку', t => {
  const { growth } = setup(t, { walletMode: 'on' });
  assert.deepEqual(Object.fromEntries(Object.entries(HINTS).map(([k, v]) => [k, v.price])),
    { letter: 5, nat: 10, swap: 10, time: 20 });
  growth.welcome('u');
  assert.equal(growth.wallet('u').balance, 100);

  const b1 = growth.buyHint('u', 'letter');
  assert.ok(b1.ok);
  assert.equal(b1.wallet.balance, 95);
  assert.equal(b1.hints.letter, 2);
  const b2 = growth.buyHint('u', 'nat');
  assert.equal(b2.wallet.balance, 85);
  assert.equal(b2.hints.nat, 2);
  const b3 = growth.buyHint('u', 'swap');
  assert.equal(b3.wallet.balance, 75);
  const b4 = growth.buyHint('u', 'time');
  assert.equal(b4.wallet.balance, 55);
  assert.equal(b4.hints.time, 2);
  assert.ok(growth.buyHint('u', 'bad').error);

  // Покупка во время таймера восстановления добавляет подсказку, таймер не сбрасывает.
  growth.useHint('u', { kind: 'letter', level: 'hard', reference: 'r1' });
  growth.useHint('u', { kind: 'letter', level: 'hard', reference: 'r2' });
  const before = growth.hints('u');
  assert.equal(before.letter, 0);
  const b5 = growth.buyHint('u', 'letter');
  assert.equal(b5.hints.letter, 1);
  assert.equal(b5.hints.restoreAt, before.restoreAt);

  const poor = 'poor';
  growth.hints(poor);
  const fail = growth.buyHint(poor, 'letter');
  assert.equal(fail.error, 'Недостаточно импульсов');
  assert.equal(growth.wallet(poor).balance, 0);
  assert.equal(growth.hints(poor).letter, 1, 'неудачная покупка не меняет запас');
});

test('подсказки без импульсов (режим off): без ограничений и без списаний', t => {
  const { growth } = setup(t, { walletMode: 'off' });
  const r = growth.useHint('u', { kind: 'time', level: 'hard', reference: 'r' });
  assert.ok(r.ok);
  assert.equal(r.free, true);
  assert.equal(growth.hints('u').free, true);
  assert.equal(growth.buyHint('u', 'letter').error, 'Импульсы недоступны');
});

// ---------- приглашения ----------

test('приглашение: 10 импульсов за вход друга и ещё 40 после его первой игры с ботом', t => {
  const { db, growth, at } = setup(t, { walletMode: 'on' });
  db.saveUser('host', 'Хозяин');
  const code = growth.inviteCode('host');
  assert.equal(REWARDS.invite_first, 10);
  assert.equal(REWARDS.invite_second, 40);

  const res = growth.visit('friend', { invite: code });
  assert.deepEqual(res, { ref: 'invite', invited: true });
  assert.equal(growth.wallet('host').balance, 10, 'награда за вход — сразу');
  assert.deepEqual(tx(db, 'host', 'friend_completed_match').map(x => [x.amount, x.reference_id]), [[10, 'inv1:friend']]);

  db.saveUser('friend', 'Друг');
  at(START + HOUR);
  db.saveTraining('friend', training('f1', 5, 20, 'hard'));
  const r1 = growth.trainingCompleted('friend', training('f1', 5, 20, 'hard'));
  assert.deepEqual(r1.invites, [{ uid: 'host', amount: REWARDS.invite_second, reason: 'friend_completed_match' }]);
  assert.equal(growth.wallet('host').balance, 50, 'даже проигранная игра на тяжёлом считается');

  db.saveTraining('friend', training('f2'));
  assert.deepEqual(growth.trainingCompleted('friend', training('f2')).invites, [], 'за одну игру друга — один раз');
  assert.equal(growth.wallet('host').balance, 50);
});

test('приглашение: сетевая игра друга тоже даёт пригласившему 40 импульсов', t => {
  const { db, growth } = setup(t, { walletMode: 'on' });
  db.saveUser('host', 'Хозяин');
  const code = growth.inviteCode('host');
  db.saveUser('friend', 'Друг');
  assert.equal(growth.visit('friend', { invite: code }).invited, true);
  assert.equal(growth.wallet('host').balance, 10);

  const paid = growth.matchCompleted('ROOM', [
    { uid: 'friend', total: 10, rank: 2 }, { uid: 'stranger', total: 20, rank: 1 },
  ], 'queue');
  assert.deepEqual(paid.map(x => [x.uid, x.amount]), [['host', REWARDS.invite_second]]);
  assert.equal(growth.wallet('host').balance, 50);
  const again = growth.matchCompleted('ROOM', [{ uid: 'friend', total: 20, rank: 1 }, { uid: 'stranger', total: 0, rank: 2 }], 'friends');
  assert.deepEqual(again, []);
  assert.equal(growth.wallet('host').balance, 50);
});

test('приглашение: себя и старого игрока пригласить нельзя, без кода награды нет', t => {
  const { db, growth, at } = setup(t, { walletMode: 'on' });
  db.saveUser('host', 'Хозяин');
  const code = growth.inviteCode('host');
  assert.equal(growth.visit('host', { invite: code }).invited, false);
  assert.equal(growth.visit('ghost', { invite: 'zzzzzzzzzz' }).invited, false);
  assert.equal(growth.wallet('host').balance, 0);

  db.saveUser('old', 'Старожил');
  at(START + 2 * DAY);
  assert.equal(growth.visit('old', { invite: code }).invited, false);
  assert.equal(growth.wallet('host').balance, 0);

  db.saveUser('other', 'Другой');
  assert.equal(growth.visit('other', {}).invited, false);
  assert.equal(growth.wallet('host').balance, 0);
});
