// Рост «Триквиза»: рекламные источники, события воронки, приглашения и внутренняя валюта («импульсы»).
// Источник правды — серверная SQLite. Баланс меняет только сервер, по проверенным им событиям:
// клиент может сообщить лишь о немногих безобидных событиях (переход, начало тренировки, клик «пригласить»).
import crypto from 'node:crypto';
import { botRating } from './rating.mjs';

const DAY = 86400000;
// Пользователь, который уже появлялся раньше этого срока, — не «новый» для источника и приглашения.
const NEW_USER_MS = 3600000;
// Повторное открытие той же ссылки в течение получаса — один переход.
const LANDING_DEDUP_MS = 30 * 60000;

export const REF_RE = /^[a-z0-9][a-z0-9_-]{0,63}$/;
export const cleanRef = v => { const s = String(v ?? '').trim().toLowerCase(); return REF_RE.test(s) ? s : null; };
const INVITE_ALPHA = 'abcdefghjkmnpqrstuvwxyz23456789';
const INVITE_RE = /^[a-z2-9]{10}$/;
export const cleanInvite = v => { const s = String(v ?? '').trim().toLowerCase(); return INVITE_RE.test(s) ? s : null; };

// Контрольная группа играет без валюты, тестовая — с импульсами. Группа постоянна для uid.
export const experimentGroup = uid =>
  crypto.createHash('sha256').update(String(uid)).digest()[0] % 2 ? 'impulses' : 'control';

export const CLIENT_EVENTS = new Set(['landing_open', 'training_started', 'invite_clicked']);
export const EVENTS = new Set([...CLIENT_EVENTS, 'name_entered', 'training_completed', 'training_replayed',
  'room_created', 'match_started', 'match_completed', 'achievement_unlocked', 'reward_granted', 'reward_spent',
  'daily_login', 'hint_used']);
export const GRANT_REASONS = new Set(['first_training', 'bot_win', 'daily_task', 'weekly_task', 'achievement',
  'friend_completed_match', 'welcome', 'daily_login', 'bet_win', 'bet_refund']);
export const SPEND_REASONS = new Set(['hint_spent', 'theme_unlocked', 'hint_buy', 'bet']);
export const REWARDS = { first_training: 50, bot_win: 10, achievement: 25, invite_first: 10, invite_second: 40,
  welcome: 100 };
export const LIMITS = { botWinsPerDay: 5, clientEventsPerDay: 300 };
export const WALLET_MODES = ['off', 'ab', 'on'];

// Ежедневный вход: длина цикла — неделя; за 14 дней подряд даётся подсказка на выбор.
export const DAILY_REWARDS = [2, 3, 4, 5, 8, 10, 10];
export const DAILY_HINT_STREAK = 14;
// Подсказки в магазине и их цены в импульсах.
export const HINTS = {
  letter: { title: 'Первая буква', price: 5 },
  nat: { title: 'Национальность', price: 10 },
  swap: { title: 'Замена клуба', price: 10 },
  time: { title: '+30 секунд', price: 20 },
};
// На тяжёлом уровне бесплатно восстанавливается по одной подсказке каждого вида раз в 24 часа.
export const FREE_HINTS = 1;
export const HINT_RESTORE_MS = DAY;

// tzOffsetMin — часовой пояс календарного дня (по умолчанию Москва): лимиты «в день» и дни визитов.
export function createGrowth(db, { walletMode = 'off', tzOffsetMin = 180 } = {}) {
  const mode = WALLET_MODES.includes(walletMode) ? walletMode : 'off';
  const off = tzOffsetMin * 60000;
  const dayStart = now => Math.floor((now + off) / DAY) * DAY - off;
  const q = {
    earliest: db.prepare(`SELECT MIN(t) AS t FROM (
      SELECT created AS t FROM users WHERE uid = $uid
      UNION ALL SELECT MIN(started) FROM app_sessions WHERE uid = $uid
      UNION ALL SELECT MIN(finished) FROM training_results WHERE uid = $uid)`),
    getAttr: db.prepare('SELECT * FROM user_attribution WHERE uid = ?'),
    addAttr: db.prepare(`INSERT INTO user_attribution(uid, first_ref, first_seen, last_ref, last_seen) VALUES (?, ?, ?, ?, ?)
      ON CONFLICT(uid) DO NOTHING`),
    seenAttr: db.prepare(`UPDATE user_attribution SET last_ref = COALESCE(?, last_ref), last_seen = ? WHERE uid = ?`),
    addEvent: db.prepare('INSERT INTO analytics_events(uid, event, ref, created, data) VALUES (?, ?, ?, ?, ?)'),
    lastLanding: db.prepare(`SELECT created, ref FROM analytics_events WHERE uid = ? AND event = 'landing_open'
      ORDER BY id DESC LIMIT 1`),
    clientEvents: db.prepare(`SELECT COUNT(*) AS n FROM analytics_events WHERE uid = ? AND created >= ?
      AND event IN ('landing_open', 'training_started', 'invite_clicked')`),
    user: db.prepare('SELECT uid FROM users WHERE uid = ?'),
    codeOf: db.prepare('SELECT code FROM invite_codes WHERE uid = ?'),
    addCode: db.prepare('INSERT INTO invite_codes(uid, code, created) VALUES (?, ?, ?) ON CONFLICT DO NOTHING'),
    inviterOf: db.prepare('SELECT uid FROM invite_codes WHERE code = ?'),
    invite: db.prepare('SELECT * FROM invites WHERE invitee = ?'),
    addInvite: db.prepare('INSERT INTO invites(invitee, inviter, created) VALUES (?, ?, ?) ON CONFLICT(invitee) DO NOTHING'),
    inviteFirst: db.prepare('UPDATE invites SET first_game = ? WHERE invitee = ? AND first_game IS NULL'),
    inviteSecond: db.prepare('UPDATE invites SET second_stage = ? WHERE invitee = ? AND second_stage IS NULL'),
    trainingRows: db.prepare('SELECT level, player_points, bot_points FROM training_results WHERE uid = ? ORDER BY finished, rowid'),
    matchesDone: db.prepare(`SELECT COUNT(*) AS n FROM analytics_events WHERE uid = ? AND event = 'match_completed'`),
    wallet: db.prepare('SELECT balance FROM wallets WHERE uid = ?'),
    dailyGet: db.prepare('SELECT * FROM daily_logins WHERE uid = ?'),
    dailySave: db.prepare(`INSERT INTO daily_logins(uid, last_day, streak, choices, updated) VALUES (?, ?, ?, ?, ?)
      ON CONFLICT(uid) DO UPDATE SET last_day = excluded.last_day, streak = excluded.streak,
        choices = excluded.choices, updated = excluded.updated`),
    dailyChoices: db.prepare('UPDATE daily_logins SET choices = ?, updated = ? WHERE uid = ?'),
    hintsGet: db.prepare('SELECT * FROM user_hints WHERE uid = ?'),
    hintsInit: db.prepare(`INSERT INTO user_hints(uid, letter, nat, swap, time, restore_at, updated)
      VALUES (?, 1, 1, 1, 1, NULL, ?) ON CONFLICT(uid) DO NOTHING`),
    hintsSet: db.prepare('UPDATE user_hints SET letter = ?, nat = ?, swap = ?, time = ?, restore_at = ?, updated = ? WHERE uid = ?'),
    hintsRestore: db.prepare('UPDATE user_hints SET restore_at = ?, updated = ? WHERE uid = ?'),
    hintInc: Object.fromEntries(Object.keys(HINTS).map(k =>
      [k, db.prepare(`UPDATE user_hints SET ${k} = ${k} + ?, updated = ? WHERE uid = ?`)])),
    hintUseGet: db.prepare('SELECT * FROM hint_uses WHERE uid = ? AND reference = ?'),
    hintUseAdd: db.prepare('INSERT INTO hint_uses(uid, reference, kind, level, created) VALUES (?, ?, ?, ?, ?)'),
    addTx: db.prepare(`INSERT INTO wallet_transactions(uid, amount, reason, reference_id, created) VALUES (?, ?, ?, ?, ?)
      ON CONFLICT(uid, reason, reference_id) DO NOTHING`),
    credit: db.prepare(`INSERT INTO wallets(uid, balance, updated) VALUES (?, ?, ?)
      ON CONFLICT(uid) DO UPDATE SET balance = balance + excluded.balance, updated = excluded.updated`),
    debit: db.prepare('UPDATE wallets SET balance = balance - ?, updated = ? WHERE uid = ? AND balance >= ?'),
    txCount: db.prepare('SELECT COUNT(*) AS n FROM wallet_transactions WHERE uid = ? AND reason = ? AND created >= ?'),
  };

  const refOf = uid => { const a = q.getAttr.get(uid); return a ? a.last_ref ?? a.first_ref ?? null : null; };
  function track(uid, event, data = null, ref = refOf(uid)) {
    if (!uid || !EVENTS.has(event)) throw new TypeError(`Unknown analytics event: ${event}`);
    q.addEvent.run(uid, event, ref, Date.now(), data == null ? null : JSON.stringify(data));
  }
  // Атомарно, но без BEGIN: вызов может прийти изнутри чужой транзакции.
  function atomically(fn) {
    db.exec('SAVEPOINT growth');
    try { const r = fn(); db.exec('RELEASE growth'); return r; }
    catch (e) { db.exec('ROLLBACK TO growth'); db.exec('RELEASE growth'); throw e; }
  }

  const walletActive = uid => mode === 'on' || (mode === 'ab' && experimentGroup(uid) === 'impulses');
  const wallet = uid => walletActive(uid) ? { balance: q.wallet.get(uid)?.balance ?? 0 } : null;

  // Начисление: только сервер, только один раз на (причина, повод). Возвращает начисление или null.
  function grant(uid, amount, reason, referenceId) {
    if (!GRANT_REASONS.has(reason) || !Number.isSafeInteger(amount) || amount <= 0 || !referenceId)
      throw new TypeError('Invalid reward');
    if (!walletActive(uid)) return null;
    return atomically(() => {
      const now = Date.now();
      if (!q.addTx.run(uid, amount, reason, String(referenceId), now).changes) return null;
      q.credit.run(uid, amount, now);
      track(uid, 'reward_granted', { amount, reason, reference_id: String(referenceId) });
      return { amount, reason };
    });
  }
  // Трата: баланс не уходит в минус; повтор с тем же поводом не списывает второй раз.
  function spend(uid, amount, reason, referenceId) {
    if (!SPEND_REASONS.has(reason) || !Number.isSafeInteger(amount) || amount <= 0 || !referenceId)
      throw new TypeError('Invalid spend');
    if (!walletActive(uid)) return { error: 'Импульсы недоступны' };
    return atomically(() => {
      const now = Date.now();
      if (!q.addTx.run(uid, -amount, reason, String(referenceId), now).changes) return { ok: true, duplicate: true, wallet: wallet(uid) };
      if (!q.debit.run(amount, now, uid, amount).changes) throw Object.assign(new Error('low'), { low: true });
      track(uid, 'reward_spent', { amount, reason, reference_id: String(referenceId) });
      return { ok: true, wallet: wallet(uid) };
    });
  }
  function safeSpend(...args) {
    try { return spend(...args); } catch (e) { if (e.low) return { error: 'Недостаточно импульсов' }; throw e; }
  }

  function inviteCode(uid) {
    for (let i = 0; i < 5; i++) {
      const have = q.codeOf.get(uid);
      if (have) return have.code;
      const code = Array.from(crypto.randomBytes(10), b => INVITE_ALPHA[b % INVITE_ALPHA.length]).join('');
      q.addCode.run(uid, code, Date.now());
    }
    throw new Error('Не удалось выдать код приглашения');
  }

  // Переход на сайт: первый и последний источник, событие landing_open, связь с пригласившим.
  function visit(uid, { ref = null, invite = null } = {}) {
    const now = Date.now();
    const code = cleanInvite(invite);
    const inviter = code ? q.inviterOf.get(code)?.uid : null;
    const source = cleanRef(ref) || (inviter && inviter !== uid ? 'invite' : null);
    const early = q.earliest.get({ $uid: uid }).t;
    // Активность до перехода старше часа — значит, человек уже был у нас: рекламе его не засчитываем.
    const fresh = early == null || early >= now - NEW_USER_MS;
    return atomically(() => {
      if (!q.getAttr.get(uid)) q.addAttr.run(uid, fresh ? source : null, fresh ? now : early, source, now);
      else q.seenAttr.run(source, now, uid);
      const last = q.lastLanding.get(uid);
      const repeat = last && now - last.created < LANDING_DEDUP_MS && (last.ref ?? null) === source;
      if (!repeat) track(uid, 'landing_open', inviter ? { invite: true } : null, source);
      // Приглашение засчитываем только новому человеку и только первому пригласившему.
      const invited = !!(inviter && inviter !== uid && fresh && q.addInvite.run(uid, inviter, now).changes);
      // Пригласивший получает 10 импульсов сразу, как только новый игрок зашёл по его ссылке.
      if (invited) grant(inviter, REWARDS.invite_first, 'friend_completed_match', `inv1:${uid}`);
      return { ref: source, invited };
    });
  }

  // События, о которых может сообщить клиент. Всё остальное сервер пишет сам.
  function clientEvent(uid, event, payload = {}) {
    if (!CLIENT_EVENTS.has(event)) return { error: 'Неизвестное событие' };
    if (q.clientEvents.get(uid, Date.now() - DAY).n >= LIMITS.clientEventsPerDay) return { ok: true, ignored: true };
    if (event === 'landing_open') return { ok: true, ...visit(uid, { ref: payload.ref, invite: payload.invite }) };
    if (event === 'training_started') {
      if (!['easy', 'medium', 'hard'].includes(payload.level)) return { error: 'Некорректный уровень' };
      track(uid, event, { level: payload.level });
    } else track(uid, event, { kind: payload.kind === 'room' ? 'room' : 'friend' });
    return { ok: true };
  }

  // Вторая часть награды пригласившему: 40 импульсов, как только друг отыграл одну игру —
  // с ботом (любой сложности) или сетевую. Один раз на приглашённого.
  function inviteProgress(invitee) {
    const inv = q.invite.get(invitee);
    if (!inv || !q.user.get(invitee)) return [];
    const games = q.trainingRows.all(invitee).length + q.matchesDone.get(invitee).n;
    if (games < 1) return [];
    const now = Date.now();
    if (!q.inviteFirst.run(now, invitee).changes) return [];
    q.inviteSecond.run(now, invitee);
    const r = grant(inv.inviter, REWARDS.invite_second, 'friend_completed_match', `inv2:${invitee}`);
    return r ? [{ uid: inv.inviter, ...r }] : [];
  }

  // ---------- ежедневный вход ----------
  // Серия календарных дней (в часовом поясе tzOffsetMin). Награда — по циклу из DAILY_REWARDS;
  // за каждые 14 дней подряд — подсказка на выбор.
  function dailyLogin(uid) {
    if (!uid) return null;
    const now = Date.now();
    const today = Math.floor((now + off) / DAY);
    return atomically(() => {
      const cur = q.dailyGet.get(uid);
      if (cur && cur.last_day === today) {
        return { granted: false, streak: cur.streak, day: ((cur.streak - 1) % DAILY_REWARDS.length) + 1,
          amount: 0, choices: cur.choices, hintChoice: false };
      }
      const streak = cur && cur.last_day === today - 1 ? cur.streak + 1 : 1;
      const day = ((streak - 1) % DAILY_REWARDS.length) + 1;
      const amount = DAILY_REWARDS[day - 1];
      const bonus = walletActive(uid) && streak % DAILY_HINT_STREAK === 0;
      const choices = (cur?.choices ?? 0) + (bonus ? 1 : 0);
      q.dailySave.run(uid, today, streak, choices, now);
      const g = grant(uid, amount, 'daily_login', `day:${today}`);
      track(uid, 'daily_login', { streak, day, amount: g ? amount : 0, hint_choice: bonus });
      return { granted: !!g, streak, day, amount: g ? amount : 0, choices, hintChoice: bonus };
    });
  }

  // ---------- подсказки ----------
  // Состояние запаса: по видам, всего, таймер восстановления и неиспользованные награды-выборы.
  function hints(uid) {
    const now = Date.now();
    q.hintsInit.run(uid, now);
    let h = q.hintsGet.get(uid);
    if (h.restore_at != null && now >= h.restore_at) {
      h = { ...h, letter: Math.max(h.letter, FREE_HINTS), nat: Math.max(h.nat, FREE_HINTS),
        swap: Math.max(h.swap, FREE_HINTS), time: Math.max(h.time, FREE_HINTS), restore_at: null };
      q.hintsSet.run(h.letter, h.nat, h.swap, h.time, null, now, uid);
    }
    const daily = q.dailyGet.get(uid);
    const counts = { letter: h.letter, nat: h.nat, swap: h.swap, time: h.time };
    return { ...counts, total: counts.letter + counts.nat + counts.swap + counts.time,
      restoreAt: h.restore_at ?? null, choices: daily?.choices ?? 0, free: !walletActive(uid), now };
  }

  // Трата подсказки. На лёгком и среднем — всегда доступны и запас не тратят;
  // на тяжёлом списываются, и с первой траты запускается 24-часовое восстановление.
  function useHint(uid, { kind, level, reference } = {}) {
    if (!HINTS[kind]) return { error: 'Неизвестная подсказка' };
    if (!['easy', 'medium', 'hard'].includes(level)) return { error: 'Некорректный уровень' };
    if (typeof reference !== 'string' || !reference || reference.length > 128) return { error: 'Некорректная ссылка на подсказку' };
    if (!walletActive(uid)) return { ok: true, free: true, hints: hints(uid) };
    return atomically(() => {
      const now = Date.now();
      if (q.hintUseGet.get(uid, reference)) return { ok: true, duplicate: true, hints: hints(uid) };
      if (level !== 'hard') {
        q.hintUseAdd.run(uid, reference, kind, level, now);
        return { ok: true, free: true, hints: hints(uid) };
      }
      const h = hints(uid);
      if (h[kind] <= 0)
        return { error: 'Подсказка закончилась: она восстановится через 24 часа или её можно купить в магазине', hints: h };
      q.hintInc[kind].run(-1, now, uid);
      if (h.restoreAt == null) q.hintsRestore.run(now + HINT_RESTORE_MS, now, uid);
      q.hintUseAdd.run(uid, reference, kind, level, now);
      track(uid, 'hint_used', { kind, level, reference });
      return { ok: true, hints: hints(uid) };
    });
  }

  // Покупка подсказки в магазине за импульсы: сразу +1 к запасу выбранного вида.
  function buyHint(uid, kind) {
    if (!HINTS[kind]) return { error: 'Неизвестная подсказка' };
    if (!walletActive(uid)) return { error: 'Импульсы недоступны' };
    return atomically(() => {
      const now = Date.now();
      const paid = safeSpend(uid, HINTS[kind].price, 'hint_buy', `buy:${crypto.randomUUID()}`);
      if (paid.error) return paid;
      q.hintsInit.run(uid, now);
      q.hintInc[kind].run(1, now, uid);
      return { ok: true, kind, hints: hints(uid), wallet: wallet(uid) };
    });
  }

  // «Любая подсказка на выбор» за 14 дней подряд: тратит одну награду-выбор и добавляет подсказку.
  function chooseHint(uid, kind) {
    if (!HINTS[kind]) return { error: 'Неизвестная подсказка' };
    if (!walletActive(uid)) return { error: 'Импульсы недоступны' };
    return atomically(() => {
      const now = Date.now();
      const d = q.dailyGet.get(uid);
      if (!d || d.choices <= 0) return { error: 'Нет подсказки в награду' };
      q.dailyChoices.run(d.choices - 1, now, uid);
      q.hintsInit.run(uid, now);
      q.hintInc[kind].run(1, now, uid);
      return { ok: true, kind, hints: hints(uid) };
    });
  }

  // Приветственные импульсы первому входу.
  function welcome(uid) {
    const r = grant(uid, REWARDS.welcome, 'welcome', 'welcome');
    return r ? { ...r, wallet: wallet(uid) } : null;
  }

  // ---------- ставки в комнатах друзей ----------
  // Поставить 5 импульсов за матч, получить выигрыш или возврат, если матч прерван.
  const betPlace = (uid, amount, betId) => safeSpend(uid, amount, 'bet', `${betId}:${uid}`);
  const betPay = (uid, amount, betId) => grant(uid, amount, 'bet_win', `${betId}:${uid}`);
  const betRefund = (uid, amount, betId) => grant(uid, amount, 'bet_refund', `${betId}:${uid}`);

  // Вызывается после того, как сервер принял новый результат тренировки.
  function trainingCompleted(uid, { id, level, playerPoints, botPoints }) {
    const rows = q.trainingRows.all(uid), n = rows.length;
    track(uid, 'training_completed', { id, level, points: playerPoints, bot: botPoints, n });
    if (n >= 2) track(uid, 'training_replayed', { n });
    const rewards = [];
    const add = r => r && rewards.push(r);
    const before = botRating(rows.slice(0, -1)).achievements, after = botRating(rows).achievements;
    for (const [i, a] of after.entries()) if (a.done && !before[i].done) {
      track(uid, 'achievement_unlocked', { id: a.id });
      add(grant(uid, REWARDS.achievement, 'achievement', a.id));
    }
    if (n === 1) add(grant(uid, REWARDS.first_training, 'first_training', 'first'));
    if (playerPoints > botPoints && q.txCount.get(uid, 'bot_win', dayStart(Date.now())).n < LIMITS.botWinsPerDay)
      add(grant(uid, REWARDS.bot_win, 'bot_win', id));
    const invites = inviteProgress(uid);
    return { rewards, invites, wallet: wallet(uid) };
  }

  function matchStarted(room, uids, matchId) {
    for (const uid of uids) track(uid, 'match_started', { room, match: matchId ?? null });
  }
  function matchCompleted(room, rows, kind) {
    const uids = rows.map(r => r.uid);
    const invites = [];
    for (const r of rows) track(r.uid, 'match_completed', { room, kind, points: r.total, rank: r.rank });
    for (const uid of uids) invites.push(...inviteProgress(uid));
    return invites;
  }

  return { mode, track, visit, clientEvent, inviteCode, wallet, walletActive, grant, spend: safeSpend,
    trainingCompleted, matchStarted, matchCompleted, inviteProgress, group: experimentGroup,
    welcome, dailyLogin, hints, useHint, buyHint, chooseHint, betPlace, betPay, betRefund };
}
