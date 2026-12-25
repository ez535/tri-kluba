// Сервер «Триквиза»: раздаёт веб-игру, держит комнаты по WebSocket, хранит итоги в SQLite.
// Без внешних зависимостей: нужен только Node 22.13+.
import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { createEngine } from '../game/engine.mjs';
import { attach } from './ws.mjs';
import { openDb } from './db.mjs';
import { Room, DEFAULT_SETTINGS, BET, betShare } from './room.mjs';
import { verifyInitData, startBot } from './telegram.mjs';
import { MAX_MATCH_POINTS } from './rating.mjs';
import { metricsResponse } from './metrics.mjs';
import { createGrowth } from './growth.mjs';

const here = path.dirname(fileURLToPath(import.meta.url));
const ENV = {
  port: +(process.env.PORT || 8080),
  publicUrl: (process.env.PUBLIC_URL || 'http://localhost:8080').replace(/\/$/, ''),
  botToken: process.env.BOT_TOKEN || '',
  appShortName: process.env.APP_SHORT_NAME || '',
  dataDir: process.env.DATA_DIR || path.join(here, '../var'),
  // Закрытый /metrics и /admin/metrics: без токена оба отвечают 404.
  adminToken: process.env.ADMIN_TOKEN || '',
  // Импульсы: off — выключены, ab — только у тестовой половины игроков, on — у всех.
  walletMode: process.env.WALLET_MODE || 'on',
  // Часовой пояс календарного дня для D1/D7 и дневных лимитов (по умолчанию Москва, UTC+3).
  tzOffsetMin: process.env.METRICS_TZ_OFFSET_MIN && Number.isFinite(+process.env.METRICS_TZ_OFFSET_MIN)
    ? +process.env.METRICS_TZ_OFFSET_MIN : 180,
};
const log = (...a) => console.log(new Date().toISOString(), ...a);

const engine = createEngine(JSON.parse(fs.readFileSync(path.join(here, '../data/game-data.json'), 'utf8')));
const db = openDb(path.join(ENV.dataDir, 'game.sqlite'));
db.abortOpenMatches();
const growth = createGrowth(db.raw, { walletMode: ENV.walletMode, tzOffsetMin: ENV.tzOffsetMin });
// Аналитика не должна ломать игру: ошибка записи события — только строка в журнале.
const quietly = (what, fn) => { try { return fn(); } catch (e) { log(`Аналитика (${what}):`, e.message); return null; } };
log(`База игроков: ${engine.PL.length}, финальный пул: ${engine.POOL.length}, импульсы: ${growth.mode}`);

// ---------- комнаты ----------
const rooms = new Map();               // code -> Room
const boards = new Map();              // code -> таблицы группы (месяц и всё время)
const waiting = new Map();
const sockets = new Map();             // uid -> Set<conn>
const ALPHA = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
const newCode = () => {
  for (;;) {
    const c = Array.from(crypto.randomBytes(5), b => ALPHA[b % ALPHA.length]).join('');
    if (!rooms.has(c) && !db.room(c)) return c;
  }
};
const board = code => { if (!boards.has(code)) boards.set(code, db.roomBoard(code)); return boards.get(code); };

function makeRoom(code, hostUid, chatId, settings, title) {
  const room = new Room(code, {
    engine, hostUid, chatId, settings, title,
    onChange: broadcast,
    onTitle: (r, t) => db.setRoomTitle(r.code, t),
    onStarted: r => {
      const id = db.startMatch(r.code);
      quietly('match_started', () => growth.matchStarted(r.code, r.match.players, id));
      return id;
    },
    onAborted: r => {
      db.abortMatch(r.matchId);
      // Матч на импульсы прерван — ставки возвращаются участникам.
      if (r.bets) quietly('bet_refund', () => { for (const uid of r.bets.paid) growth.betRefund(uid, BET, r.bets.betId); });
    },
    onFinished: (r, result) => {
      // Банк ставок: победитель забирает всё, при ничьей первые места делят банк поровну (нечётное округляется вверх).
      if (result.bet) quietly('bet_payout', () => {
        const paid = new Set(result.bet.paid), pot = BET * paid.size;
        const winners = result.rows.filter(x => x.rank === 1 && paid.has(x.uid)).map(x => x.uid);
        const share = betShare(pot, winners.length);
        const payouts = {};
        for (const uid of winners) { payouts[uid] = share; growth.betPay(uid, share, r.bets.betId); }
        result.bet = { ...result.bet, pot, winners, share, payouts };
      });
      const winners = result.rows.filter(x => x.rank === 1).length;
      const saved = db.saveMatch(r.code, result, result.rows.map(x => ({ uid: x.uid, points: x.total, win: x.rank === 1 && winners === 1 })), r.matchId);
      if (saved) quietly('match_completed', () => growth.matchCompleted(r.code, result.rows, db.room(r.code)?.kind || 'friends'));
      for (const x of result.rows) db.saveRoomMember(r.code, x.uid);
      boards.delete(r.code);
      db.saveRoom(r.code, r.settings, r.hostUid);
      if (r.chatId && bot) bot.send(r.chatId, resultsText(result)).catch(e => log('Telegram:', e.message));
    },
    // Собираем ставку 5 импульсов с каждого, у кого хватает: остальные остаются зрителями.
    onBetStart: players => {
      const eligible = players.filter(uid => (growth.wallet(uid)?.balance ?? 0) >= BET);
      if (eligible.length < 2) return { error: 'Для игры на импульсы нужно хотя бы двое игроков с 5 импульсами' };
      const betId = crypto.randomUUID();
      const paid = [];
      for (const uid of eligible) if (growth.betPlace(uid, BET, betId)?.ok) paid.push(uid);
      if (paid.length < 2) {
        for (const uid of paid) growth.betRefund(uid, BET, betId);
        return { error: 'Для игры на импульсы нужно хотя бы двое игроков с 5 импульсами' };
      }
      return { paid, betId };
    },
  });
  rooms.set(code, room);
  return room;
}
function getRoom(code) {
  if (rooms.has(code)) return rooms.get(code);
  const saved = db.room(code);
  if (!saved) return null;
  return makeRoom(code, saved.host_uid, saved.chat_id, JSON.parse(saved.settings || '{}'), saved.title);
}
function broadcast(room) {
  const b = board(room.code);
  for (const m of room.members.values()) {
    if (!m.online) continue;
    const view = room.view(m.uid, b);
    view.wallet = growth.wallet(m.uid);
    // Для комнаты на импульсы показываем балансы участников: видно, кому хватает на ставку.
    if (room.settings.bet) view.balances = Object.fromEntries([...room.members.keys()].map(u => [u, growth.wallet(u)?.balance ?? null]));
    const msg = JSON.stringify({ t: 'room', room: view });
    for (const c of sockets.get(m.uid) || []) if (c.code === room.code) c.sock.send(msg);
  }
}
function resultsText(res) {
  const medal = r => (r.rank === 1 ? '🥇' : r.rank === 2 ? '🥈' : r.rank === 3 ? '🥉' : `${r.rank}.`);
  const esc = s => String(s).replace(/[&<>]/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;' }[c]));
  return '<b>Итоги матча</b>\n' + res.rows.map(r => `${medal(r)} ${esc(r.name)} — ${r.total}`).join('\n') +
    `\n\nВ финале был загадан: <b>${esc(res.final.name)}</b>`;
}

// Комнаты, где давно никого нет, выгружаем из памяти (итоги и сезон остаются в базе).
setInterval(() => {
  const now = Date.now();
  for (const [code, r] of rooms) {
    if (r.onlineCount()) continue;
    const idle = now - r.emptySince;
    if (idle > (r.phase === 'round' || r.phase === 'final' ? 10 : 30) * 60000) { r.abort(); clearTimeout(r.timer); rooms.delete(code); boards.delete(code); }
  }
}, 60000).unref();

// ---------- Telegram ----------
const bot = startBot({
  token: ENV.botToken, publicUrl: ENV.publicUrl, appShortName: ENV.appShortName, log,
  onGroupPlay: (chatId) => {
    const saved = db.roomByChat(chatId);
    if (saved) return saved.code;
    const code = newCode();
    db.addRoom(code, null, chatId, DEFAULT_SETTINGS);
    return code;
  },
});

// ---------- HTTP ----------
const WEB = path.join(here, '../web');
const TRAINING = path.join(here, '../../index.html');
const ADMIN_PAGE = path.join(here, 'admin-metrics.html');
const MIME = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.mjs': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8', '.svg': 'image/svg+xml', '.png': 'image/png', '.ico': 'image/x-icon', '.json': 'application/json', '.webmanifest': 'application/manifest+json' };
const server = http.createServer((req, res) => {
  const url = new URL(req.url, 'http://x');
  const send = (code, body, type = 'text/plain; charset=utf-8', extra = {}) => {
    res.writeHead(code, { 'content-type': type, 'x-content-type-options': 'nosniff', 'referrer-policy': 'no-referrer', ...extra });
    res.end(body);
  };
  if (req.method !== 'GET' && req.method !== 'HEAD') return send(405, 'Method not allowed');
  if (url.pathname === '/health') return send(200, 'ok');
  // для автообновления: не перезапускаться, пока кто-то играет матч
  if (url.pathname === '/status') {
    const list = [...rooms.values()];
    return send(200, JSON.stringify({ rooms: list.length, matches: list.filter(r => r.phase === 'round' || r.phase === 'final').length,
      online: list.reduce((n, r) => n + r.onlineCount(), 0) }), 'application/json');
  }
  // Закрытые метрики: ?token=ADMIN_TOKEN или Authorization: Bearer. Без токена — 404.
  if (url.pathname === '/metrics') {
    const list = [...rooms.values()];
    const r = metricsResponse(db.raw, { url, headers: req.headers }, { token: ENV.adminToken, tzOffsetMin: ENV.tzOffsetMin,
      online: { rooms: list.length, matches: list.filter(x => x.phase === 'round' || x.phase === 'final').length,
        players: list.reduce((n, x) => n + x.onlineCount(), 0) } });
    return send(r.code, r.body, r.type);
  }
  // Закрытый дашборд: сама страница без цифр, данные она берёт из /metrics по токену.
  if (url.pathname === '/admin/metrics' || url.pathname === '/admin/metrics/') {
    if (!ENV.adminToken) return send(404, 'Not found');
    return fs.readFile(ADMIN_PAGE, (err, body) => err ? send(404, 'Not found')
      : send(200, body, MIME['.html'], { 'cache-control': 'no-store', 'x-robots-tag': 'noindex, nofollow',
        'content-security-policy': "default-src 'self'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; connect-src 'self'; frame-ancestors 'none'" }));
  }
  let file;
  if (url.pathname === '/training' || url.pathname === '/training/') file = TRAINING;
  else {
    const rel = url.pathname === '/' ? 'index.html' : decodeURIComponent(url.pathname).replace(/^\/+/, '');
    file = path.join(WEB, rel);
    if (!file.startsWith(WEB + path.sep)) return send(404, 'Not found');
  }
  fs.readFile(file, (err, body) => {
    if (err) return send(404, 'Not found');
    const ext = path.extname(file);
    send(200, body, MIME[ext] || 'application/octet-stream',
      { 'cache-control': ext === '.html' ? 'no-cache' : 'public, max-age=3600' });
  });
});

// ---------- WebSocket ----------
const cleanName = s => String(s || '').replace(/[\u0000-\u001f<>]/g, '').replace(/\s+/g, ' ').trim().slice(0, 20);
const UID_RE = /^[a-z0-9]{16,40}$/;
const ws = attach(server, '/ws', sock => {
  const c = { sock, uid: null, name: '', code: null, sessionId: null, tokens: 20, last: Date.now(), leaveTimer: null };
  ws.track(sock);
  const reply = (i, body) => sock.send(JSON.stringify({ t: 'res', i, ...body }));
  const room = () => (c.code ? rooms.get(c.code) : null);

  const queueState = (x, waiting) => x.sock.send(JSON.stringify({ t: 'queue', waiting }));
  function cancelQueue() {
    if (waiting.get(c.uid) === c) waiting.delete(c.uid);
    queueState(c, false);
  }
  function enter(code, i) {
    const r = getRoom(code);
    if (!r) return reply(i, { error: 'Комната не найдена. Проверьте код.' });
    cancelQueue();
    if (c.code && c.code !== code) rooms.get(c.code)?.leave(c.uid);
    c.code = code;
    const res = r.join(c.uid, c.name);
    if (res.error) { c.code = null; return reply(i, res); }
    // Комната попадает в «Мои комнаты» игрока; поиск случайного соперника сюда не пишем.
    db.saveRoomMember(code, c.uid);
    reply(i, { ok: true, code });
  }

  sock.on('message', raw => {
    // не больше ~20 сообщений за несколько секунд с одного соединения
    const now = Date.now();
    c.tokens = Math.min(20, c.tokens + (now - c.last) / 250); c.last = now;
    if (c.tokens < 1) return; c.tokens--;
    let m;
    try { m = JSON.parse(raw); } catch { return; }
    if (!m || typeof m.t !== 'string') return;
    const i = m.i;
    try {
      if (m.t === 'hello') {
        if (c.uid) return;
        let tg = null;
        if (m.initData) tg = verifyInitData(String(m.initData), ENV.botToken);
        let fresh = false;   // новый игрок: первый вход — приветственные импульсы
        if (tg) {
          c.uid = 'tg' + tg.id;
          const known = db.user(c.uid);
          fresh = !known;
          c.name = known?.name || cleanName(tg.name); db.saveUser(c.uid, c.name, tg.id);
          if (!known) quietly('name_entered', () => growth.track(c.uid, 'name_entered', { telegram: true }));
        }
        else {
          c.uid = typeof m.uid === 'string' && UID_RE.test(m.uid) && !/^tg\d+$/.test(m.uid) ? m.uid : crypto.randomBytes(12).toString('hex');
          const known = db.user(c.uid);
          c.name = known?.name || cleanName(m.name);
          fresh = !known && !!c.name;
          if (c.name) db.saveUser(c.uid, c.name);
        }
        if (!sockets.has(c.uid)) sockets.set(c.uid, new Set());
        sockets.get(c.uid).add(c);
        c.sessionId = db.startSession(c.uid);
        // Приветственные импульсы — только новому игроку; ежедневный вход — один раз в календарный день.
        const bonus = quietly('hello_rewards', () => ({
          welcome: fresh ? growth.welcome(c.uid) : null,
          daily: growth.dailyLogin(c.uid),
        })) || {};
        sock.send(JSON.stringify({ t: 'hello', uid: c.uid, name: c.name, telegram: !!tg, startParam: tg?.startParam || null,
          bot: bot?.username || null, app: ENV.appShortName || null, publicUrl: ENV.publicUrl, profile: db.profile(c.uid),
          wallet: growth.wallet(c.uid), hints: growth.hints(c.uid), welcome: bonus.welcome?.amount || 0, daily: bonus.daily || null }));
        return;
      }
      if (!c.uid) return reply(i, { error: 'Нет соединения с профилем' });
      switch (m.t) {
        case 'name': {
          const n = cleanName(m.name);
          if (n.length < 2) return reply(i, { error: 'Имя — от 2 до 20 символов' });
          const first = !db.user(c.uid);
          c.name = n; db.saveUser(c.uid, n);
          if (first) {
            quietly('name_entered', () => growth.track(c.uid, 'name_entered'));
            quietly('welcome', () => growth.welcome(c.uid));
          }
          const r = room(); if (r?.members.has(c.uid)) { r.members.get(c.uid).name = n; r.changed(); }
          return reply(i, { ok: true, name: n, wallet: growth.wallet(c.uid), hints: growth.hints(c.uid) });
        }
        case 'queue_cancel': cancelQueue(); return reply(i, { ok: true });
        case 'queue_join': {
          if (!c.name || c.code) return reply(i, { error: 'Поиск доступен из главного меню' });
          const existing = waiting.get(c.uid);
          if (existing && existing !== c) return reply(i, { error: 'Поиск уже открыт в другой вкладке' });
          const opponent = [...waiting.values()].find(x => x.uid !== c.uid && !x.code);
          if (!opponent) { waiting.set(c.uid, c); queueState(c, true); return reply(i, { ok: true }); }
          waiting.delete(opponent.uid); waiting.delete(c.uid);
          const code = newCode();
          db.addRoom(code, opponent.uid, null, DEFAULT_SETTINGS, 'queue');
          const r = makeRoom(code, opponent.uid, null, DEFAULT_SETTINGS);
          opponent.code = c.code = code;
          queueState(opponent, false); queueState(c, false);
          r.join(opponent.uid, opponent.name); r.join(c.uid, c.name);
          r.start(opponent.uid);
          return reply(i, { ok: true, code });
        }
        case 'training_result': {
          if (!db.user(c.uid)) return reply(i, { error: 'Сначала представьтесь' });
          if (typeof m.id !== 'string' || !m.id || m.id.length > 128 || !['easy','medium','hard'].includes(m.level) || ![m.playerPoints,m.botPoints].every(x => Number.isSafeInteger(x) && x >= 0 && x <= MAX_MATCH_POINTS)) return reply(i, { error: 'Некорректный результат тренировки' });
          // Награду считает сервер по принятому им результату; повтор того же id ничего не начисляет.
          const out = db.saveTraining(c.uid, m) ? quietly('training', () => growth.trainingCompleted(c.uid, m)) : null;
          return reply(i, { ok: true, wallet: out?.wallet ?? growth.wallet(c.uid), rewards: out?.rewards || [] });
        }
        case 'event': {
          const r = growth.clientEvent(c.uid, String(m.event || ''), m);
          return reply(i, r.error ? r : { ok: true });
        }
        case 'invite_code': {
          if (!c.name) return reply(i, { error: 'Сначала представьтесь' });
          return reply(i, { ok: true, code: growth.inviteCode(c.uid) });
        }
        case 'hints': return reply(i, { ok: true, hints: growth.hints(c.uid), wallet: growth.wallet(c.uid) });
        case 'hint_use': {
          const out = growth.useHint(c.uid, { kind: m.kind, level: m.level, reference: m.reference });
          return reply(i, out.error ? { error: out.error, hints: out.hints } : { ok: true, ...out, wallet: growth.wallet(c.uid) });
        }
        case 'hint_buy': {
          const out = growth.buyHint(c.uid, m.kind);
          if (out.error) return reply(i, { error: out.error, wallet: growth.wallet(c.uid), hints: growth.hints(c.uid) });
          return reply(i, { ok: true, ...out, wallet: growth.wallet(c.uid) });
        }
        case 'hint_choose': {
          const out = growth.chooseHint(c.uid, m.kind);
          if (out.error) return reply(i, { error: out.error, hints: growth.hints(c.uid) });
          return reply(i, { ok: true, ...out, wallet: growth.wallet(c.uid) });
        }
        case 'create': {
          if (!c.name) return reply(i, { error: 'Сначала представьтесь' });
          const code = newCode();
          db.addRoom(code, c.uid, null, DEFAULT_SETTINGS);
          makeRoom(code, c.uid, null, DEFAULT_SETTINGS);
          quietly('room_created', () => growth.track(c.uid, 'room_created', { room: code }));
          return enter(code, i);
        }
        case 'join': {
          if (!c.name) return reply(i, { error: 'Сначала представьтесь' });
          return enter(String(m.code || '').toUpperCase().replace(/[^A-Z0-9]/g, '').slice(0, 8), i);
        }
        case 'leave': { room()?.leave(c.uid); c.code = null; return reply(i, { ok: true }); }
        case 'activity': {
          if (!c.sessionId) return reply(i, { error: 'Сессия не найдена' });
          db.touchSession(c.sessionId, +m.activeMs || 0);
          return reply(i, { ok: true });
        }
        case 'profile': return reply(i, { ok: true, profile: db.profile(c.uid), wallet: growth.wallet(c.uid), hints: growth.hints(c.uid) });
        case 'leaderboard': {
          const kind = m.kind === 'season' ? 'season' : 'all';
          return reply(i, { ok: true, board: db.leaderboard(kind, c.uid) });
        }
        case 'my_rooms': return reply(i, { ok: true, rooms: db.myRooms(c.uid) });
        case 'room_forget': {
          const code = String(m.code || '').toUpperCase().replace(/[^A-Z0-9]/g, '').slice(0, 8);
          return reply(i, { ok: true, removed: code ? db.forgetRoom(code, c.uid) : 0 });
        }
        case 'report': {
          const text = String(m.text || '').trim().slice(0, 2000);
          if (!text) return reply(i, { error: 'Пустое сообщение' });
          db.addReport(c.uid, text, m.context || null);
          return reply(i, { ok: true });
        }
      }
      const r = room();
      if (!r) return reply(i, { error: 'Вы не в комнате' });
      const act = {
        settings: () => {
          if (m.settings?.bet === true && !growth.walletActive(c.uid)) return { error: 'Игра на импульсы недоступна' };
          return r.setSettings(c.uid, m.settings || {});
        },
        title: () => r.setTitle(c.uid, m.title),
        start: () => r.start(c.uid),
        answer: () => r.answer(c.uid, m.text),
        pick: () => r.pick(c.uid, +m.pid),
        skip: () => r.skip(c.uid),
        guess: () => r.guess(c.uid, m.text),
        gpick: () => r.guessPick(c.uid, +m.pid),
        pass: () => r.pass(c.uid),
        lobby: () => r.backToLobby(c.uid),
      }[m.t];
      if (!act) return reply(i, { error: 'Неизвестная команда' });
      reply(i, act() || { ok: true });
    } catch (e) {
      log('Ошибка обработки', m.t, e);
      reply(i, { error: 'Что-то пошло не так на сервере' });
    }
  });

  sock.on('close', () => {
    if (waiting.get(c.uid) === c) waiting.delete(c.uid);
    if (c.sessionId) db.endSession(c.sessionId);
    if (!c.uid) return;
    sockets.get(c.uid)?.delete(c);
    // Телефон мог просто свернуть приложение: даём несколько секунд вернуться.
    const code = c.code, uid = c.uid;
    if (!code) return;
    setTimeout(() => {
      const still = [...(sockets.get(uid) || [])].some(x => x.code === code);
      if (!still) rooms.get(code)?.setOnline(uid, false);
    }, 8000);
  });
});

server.listen(ENV.port, () => log(`Слушаю :${ENV.port}, адрес игры ${ENV.publicUrl}`));
for (const sig of ['SIGINT', 'SIGTERM']) process.on(sig, () => { log('Останавливаюсь'); server.close(); process.exit(0); });
