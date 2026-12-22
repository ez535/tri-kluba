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
  'room_created', 'match_started', 'match_completed', 'achievement_unlocked', 'reward_granted', 'reward_spent']);
export const GRANT_REASONS = new Set(['first_training', 'bot_win', 'daily_task', 'weekly_task', 'achievement',
  'friend_completed_match']);
export const SPEND_REASONS = new Set(['hint_spent', 'theme_unlocked']);
export const REWARDS = { first_training: 50, bot_win: 10, achievement: 25, invite_first: 30, invite_second: 70 };
export const LIMITS = { botWinsPerDay: 5, inviteRewardsPerWeek: 10, clientEventsPerDay: 300 };
export const WALLET_MODES = ['off', 'ab', 'on'];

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
    visitDays: db.prepare('SELECT COUNT(DISTINCT CAST((started + ?) / 86400000 AS INTEGER)) AS n FROM app_sessions WHERE uid = ?'),
    wallet: db.prepare('SELECT balance FROM wallets WHERE uid = ?'),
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

  // Награды пригласившему: часть — за первую игру друга, остальное — за вторую игру
  // после второго визита (другой календарный день) или совместного матча. Не больше лимита в неделю.
  function inviteProgress(invitee, coPlayers = []) {
    const inv = q.invite.get(invitee);
    if (!inv || !q.user.get(invitee)) return [];
    const games = q.trainingRows.all(invitee).length + q.matchesDone.get(invitee).n;
    const out = [];
    const reward = (amount, stage) => {
      if (q.txCount.get(inv.inviter, 'friend_completed_match', Date.now() - 7 * DAY).n >= LIMITS.inviteRewardsPerWeek) return;
      const r = grant(inv.inviter, amount, 'friend_completed_match', `${stage}:${invitee}`);
      if (r) out.push({ uid: inv.inviter, ...r });
    };
    const now = Date.now();
    if (games >= 1) { q.inviteFirst.run(now, invitee); reward(REWARDS.invite_first, 'inv1'); }
    const together = coPlayers.includes(inv.inviter);
    if (games >= 2 && (together || q.visitDays.get(off, invitee).n >= 2)) {
      q.inviteSecond.run(now, invitee); reward(REWARDS.invite_second, 'inv2');
    }
    return out;
  }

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
    for (const uid of uids) invites.push(...inviteProgress(uid, uids.filter(x => x !== uid)));
    return invites;
  }

  return { mode, track, visit, clientEvent, inviteCode, wallet, walletActive, grant, spend: safeSpend,
    trainingCompleted, matchStarted, matchCompleted, inviteProgress, group: experimentGroup };
}
