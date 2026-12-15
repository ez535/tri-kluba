// Клиент «Триквиза»: сетевые матчи и профиль. Работает в браузере и как Telegram Mini App.
// Всё решает сервер; здесь только отрисовка и ввод.

const $ = id => document.getElementById(id);
const app = $('app');
const esc = s => String(s ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const plural = (n, a, b, c) => { const m = n % 10, h = n % 100; return m === 1 && h !== 11 ? a : m >= 2 && m <= 4 && (h < 12 || h > 14) ? b : c; };
const ptsWord = n => `${n} ${plural(n, 'очко', 'очка', 'очков')}`;
const store = {
  get: k => { try { return localStorage.getItem('tk-' + k); } catch { return null; } },
  set: (k, v) => { try { v == null ? localStorage.removeItem('tk-' + k) : localStorage.setItem('tk-' + k, v); } catch { /* приватный режим */ } },
};
const LEVELS = { easy: 'Лёгкий', medium: 'Средний', hard: 'Тяжёлый' };
const MARK = { yes: '✓', no: '✗', near: '≈', older: '↑ старше', younger: '↓ моложе', early: '↓ раньше', late: '↑ позже', was: 'играл там', '?': 'нет данных' };

// ---------- Telegram ----------
const tgData = (() => {
  const h = new URLSearchParams(location.hash.slice(1));
  return h.get('tgWebAppData') || null;
})();
if (tgData) {
  const s = document.createElement('script');
  s.src = 'https://telegram.org/js/telegram-web-app.js';
  s.async = true;
  s.onload = () => { try { Telegram.WebApp.ready(); Telegram.WebApp.expand(); } catch { /* вне Telegram */ } };
  document.head.appendChild(s);
}

// ---------- состояние ----------
const S = {
  ws: null, ready: false, hello: null, uid: store.get('uid'), name: store.get('name') || '',
  room: null, profile: null, offset: 0, n: 0, pending: new Map(), tries: 0,
  msg: '', msgKind: '', options: null, draft: '', draftKey: '', joinErr: '', busy: false,
  waiting: false, queueBusy: false, roomBusy: false, roomCode: '', screen: 'home',
<<<<<<< HEAD
  board: null, boardKind: 'all', boardBusy: false, boardErr: '', rooms: null, roomsBusy: false, roomsErr: '',
  titleDraft: { code: '', text: '' }, homeArmed: false,
=======
>>>>>>> 857c83ecf5be0be765712bd1126731c6629c7713
  wantRoom: new URLSearchParams(location.search).get('room') || store.get('room'),
};
const now = () => Date.now() + S.offset;
const fromTraining = new URLSearchParams(location.search).get('from') === 'training';
const trainingHref = '/training' + (tgData ? location.hash : '');

function connect() {
  const ws = new WebSocket(`${location.protocol === 'https:' ? 'wss' : 'ws'}://${location.host}/ws`);
  S.ws = ws;
  ws.onopen = () => { S.tries = 0; ws.send(JSON.stringify({ t: 'hello', uid: /^tg\d+$/.test(S.uid || '') ? null : S.uid, name: S.name, initData: tgData })); };
  ws.onmessage = e => {
    let m; try { m = JSON.parse(e.data); } catch { return; }
    if (m.t === 'hello') onHello(m);
    else if (m.t === 'room') onRoom(m.room);
    else if (m.t === 'queue' && typeof m.waiting === 'boolean') {
      S.waiting = m.waiting && !S.room;
      if (!S.room) render();
    }
    else if (m.t === 'res' && S.pending.has(m.i)) { S.pending.get(m.i)(m); S.pending.delete(m.i); }
  };
  ws.onclose = () => {
    S.ready = false; resetActivity();
    S.waiting = false; S.queueBusy = false;
    if (S.screen === 'queue') S.joinErr = 'Связь потеряна. Повторите поиск после подключения.';
    if (!S.room) render();
    for (const r of S.pending.values()) r({ error: 'Нет связи с сервером' });
    S.pending.clear();
    banner('Связь потеряна, переподключаемся…');
    setTimeout(connect, Math.min(8000, 500 * 2 ** S.tries++));
  };
}
function send(t, body = {}) {
  return new Promise(res => {
    if (!S.ready || S.ws?.readyState !== WebSocket.OPEN) return res({ error: 'Нет связи с сервером' });
    const i = ++S.n;
    const timeout = setTimeout(() => {
      S.pending.delete(i);
      res({ error: 'Сервер не ответил. Попробуйте ещё раз.' });
    }, 8000);
    S.pending.set(i, m => { clearTimeout(timeout); res(m); });
    try { S.ws.send(JSON.stringify({ t, i, ...body })); }
    catch { S.pending.get(i)({ error: 'Нет связи с сервером' }); S.pending.delete(i); }
  });
}
function banner(text) { const b = $('banner'); b.hidden = !text; b.textContent = text || ''; }

async function onHello(m) {
  const firstHello = !S.hello;
  S.hello = m; S.uid = m.uid; S.profile = m.profile || null; S.ready = true;
  resetActivity();
  flushTraining();
  if (!tgData || m.telegram) store.set('uid', m.uid);
  if (m.name) { S.name = m.name; store.set('name', m.name); }
  else if (S.name) { const r = await send('name', { name: S.name }); if (r.error) S.name = ''; }
  banner('');
  if (firstHello && !fromTraining && m.startParam) S.wantRoom = m.startParam;
  if (S.wantRoom && S.name) await join(S.wantRoom, true);
  else render();
}
function onRoom(room) {
  const prev = S.room;
  S.offset = room.serverNow - Date.now();
  S.room = room; S.wantRoom = room.code; S.waiting = false; S.screen = 'home'; S.joinErr = ''; S.roomCode = '';
  store.set('room', room.code);
  // новый раунд или этап — чистим ввод и подсказки
  const key = room.phase + (room.round ? room.round.n : '') + (room.final ? room.final.stage : '');
  if (key !== S.draftKey) { S.draftKey = key; S.draft = ''; S.msg = ''; S.options = null; }
  if (!prev || prev.phase !== room.phase) window.scrollTo(0, 0);
  render();
}
async function join(code, quiet) {
  const r = await send('join', { code });
  if (r.error) {
    if (quiet) S.room = null;
    S.wantRoom = null; store.set('room', null);
    if (!quiet) S.joinErr = r.error;
    render();
  }
  return r;
}

async function changeQueue(t) {
  if (!S.ready || S.queueBusy || S.room) return;
  S.queueBusy = true; S.joinErr = ''; render();
  const r = await send(t);
  S.queueBusy = false;
  if (!S.room && r.error) S.joinErr = r.error;
  else if (!S.room && t === 'queue_cancel') return openScreen('home');
  render();
}

// Тренировка может быть закрыта до ответа сервера. Досылаем результаты в той же учётной записи.
let syncingTraining = false;
async function flushTraining() {
  if (syncingTraining || !S.ready || (tgData && !S.hello.telegram)) return;
  const ws = S.ws, prefix = `tk-training-outbox:${S.uid}:`;
  syncingTraining = true;
  let synced = false;
  try {
    const keys = Object.keys(localStorage).filter(k => k.startsWith(prefix));
    for (const key of keys) {
      if (!S.ready || S.ws !== ws) break;
      let result;
      try { result = JSON.parse(localStorage.getItem(key)); } catch { continue; }
      if (!result || key !== prefix + result.id) continue;
      const { id, level, playerPoints, botPoints } = result;
      const r = await send('training_result', { id, level, playerPoints, botPoints });
      if (r.ok !== true) break;
      localStorage.removeItem(key); synced = true;
      await new Promise(resolve => setTimeout(resolve, 300));
    }
    if (synced && S.screen === 'profile' && S.ws === ws) await refreshProfile();
  } catch { /* локальное хранилище недоступно */ }
  finally {
    syncingTraining = false;
    if (S.ready && S.ws !== ws) flushTraining();
  }
}
window.addEventListener('online', flushTraining);
window.addEventListener('pageshow', flushTraining);
window.addEventListener('storage', e => {
  if (e.newValue && e.key?.startsWith(`tk-training-outbox:${S.uid}:`)) flushTraining();
});
setInterval(flushTraining, 30000);

// ---------- отрисовка ----------
// Экран — список блоков. Обновляются только изменившиеся блоки: когда отвечает друг,
// меняются его отметка, а поле ввода остаётся на месте и клавиатура на телефоне не закрывается.
let shown = [];   // [[ключ, html]]
function paint(regs, after) {
  if (typeof regs === 'string') regs = [['main', regs]];
  regs = regs.filter(([, h]) => h);
<<<<<<< HEAD
  // Выход в главное меню виден на любом экране, кроме самого меню, и остаётся при прокрутке.
  if (S.room || S.screen !== 'home') regs = [['menu', menuHTML()], ...regs];
=======
>>>>>>> 857c83ecf5be0be765712bd1126731c6629c7713
  const sameLayout = regs.length === shown.length && regs.every(([k], i) => shown[i][0] === k);
  if (!sameLayout) {
    app.innerHTML = regs.map(([k, h]) => `<div data-r="${k}">${h}</div>`).join('');
  } else {
    const nodes = app.children;
    regs.forEach(([, h], i) => { if (h !== shown[i][1]) nodes[i].innerHTML = h; });
  }
  shown = regs;
  after?.();
<<<<<<< HEAD
  $('homeBtn') && ($('homeBtn').onclick = goHome);
  tick();
}
let homeArmTimer = null;
function menuHTML() {
  return `<div class="homenav"><button class="homebtn${S.homeArmed ? ' armed' : ''}" id="homeBtn" aria-label="Выйти в главное меню">${S.homeArmed ? 'Выйти из матча?' : '← Главная'}</button></div>`;
}
async function goHome() {
  if (!S.room) return openScreen('home');
  // Мид-матч: первый тап просит подтверждение, матч продолжится без игрока.
  const inMatch = S.room.phase === 'round' || S.room.phase === 'final';
  if (inMatch && !S.homeArmed) {
    S.homeArmed = true; render();
    clearTimeout(homeArmTimer);
    homeArmTimer = setTimeout(() => { S.homeArmed = false; render(); }, 3000);
    return;
  }
  S.homeArmed = false;
  await send('leave');
  S.room = null; S.wantRoom = null; store.set('room', null);
  history.replaceState(null, '', location.pathname + (fromTraining ? '?from=training' : '') + location.hash);
  openScreen('home');
}
const repaint = () => { shown = []; render(); };
function render() {
  if (!S.hello) return paint('<p class="wait">Подключаемся к игре…</p>');
  // «Рейтинг» — общий экран: его можно смотреть, не представляясь.
  if (!S.name && S.screen !== 'rating') return renderName();
  const r = S.room;
  if (!r) return ({ home: renderHome, queue: renderQueue, rooms: renderRooms, profile: renderProfile, rating: renderRating })[S.screen]();
=======
  tick();
}
const repaint = () => { shown = []; render(); };
function render() {
  if (!S.hello) return paint('<p class="wait">Подключаемся к игре…</p>');
  if (!S.name) return renderName();
  const r = S.room;
  if (!r) return ({ home: renderHome, queue: renderQueue, rooms: renderRooms, profile: renderProfile })[S.screen]();
>>>>>>> 857c83ecf5be0be765712bd1126731c6629c7713
  const me = r.players.find(p => p.uid === r.me);
  if (me?.spectator && (r.phase === 'round' || r.phase === 'final')) return renderSpectator();
  ({ lobby: renderLobby, round: renderRound, final: renderFinal, results: renderResults })[r.phase]();
}

function hero() {
  const card = (n, c1, c2, i) => `<div class="card deal" style="--c1:${c1};--c2:${c2};--i:${i}"><div class="stripes"></div><div class="plate">${n}</div></div>`;
  return `<header class="hero"><div class="hand hero-hand">${card('Барселона', '#A50044', '#004D98', 0)}${card('Зенит', '#0089CF', '#FFFFFF', 1)}${card('Арсенал', '#EF0107', '#FFFFFF', 2)}</div>
    <h1>Триквиз</h1><p class="lead">Назовите футболиста, который играл за все три клуба. Играйте один на один или с друзьями — до восьми человек в комнате.</p></header>`;
}
function renderName() {
  paint(`${hero()}<section><h2>Как вас зовут?</h2><p class="sub">Это имя увидят друзья в комнате.</p>
    <form id="f" class="row"><label for="nm" class="sr">Имя</label><input id="nm" class="field" maxlength="20" autocomplete="nickname" placeholder="Имя" value="${esc(S.name)}">
<<<<<<< HEAD
    <button class="btn">Дальше</button></form>
    <button class="link" id="ratingLink">Посмотреть рейтинг</button><p class="err" id="err" aria-live="polite"></p></section>`, () => {
    $('ratingLink').onclick = () => openScreen('rating');
=======
    <button class="btn">Дальше</button></form><p class="err" id="err" aria-live="polite"></p></section>`, () => {
>>>>>>> 857c83ecf5be0be765712bd1126731c6629c7713
    $('f').onsubmit = async e => {
      e.preventDefault();
      const r = await send('name', { name: $('nm').value });
      if (r.error) { $('err').textContent = r.error; return; }
      S.name = r.name; store.set('name', r.name);
      if (S.wantRoom) await join(S.wantRoom, false); else render();
    };
    $('nm').focus();
  });
}
async function refreshProfile() {
  const r = await send('profile');
  if (r.profile) S.profile = r.profile;
  if (S.screen === 'profile' && !S.room) render();
}
const monthName = period => {
  const [y, m] = String(period || '').split('-').map(Number);
  return y && m ? new Date(Date.UTC(y, m - 1, 15)).toLocaleString('ru-RU', { month: 'long', timeZone: 'UTC' }) : '';
};
<<<<<<< HEAD
function renderProfile() {
  const p = S.profile || {};
  const stats = (title, values, note) => `<section><h2>${title}</h2><div class="tablewrap"><table class="season" aria-label="${title}"><tbody>
    ${['Сыграно игр', 'Побед', 'Ничьих', 'Поражений'].map((label, i) => `<tr><th scope="row">${label}</th><td>${Number(values[i]) || 0}</td></tr>`).join('')}
    </tbody></table></div>${note ? `<p class="sub">${note}</p>` : ''}</section>`;
  paint(`<h1>Мой профиль</h1><h2>${esc(S.name)}</h2>
    ${stats('Онлайн-матчи', [p.games, p.wins, p.draws, p.losses], 'Игры со случайным соперником. Очки и место в рейтинге — в разделе «Рейтинг», игры в комнатах друзей — в таблице группы.')}
    ${stats('Тренировки с ботом', [p.trainingGames, p.trainingWins, p.trainingDraws, p.trainingLosses], 'Звание, очки и достижения — в разделе «Тренировка с ботом».')}`);
}
// ---------- рейтинг ----------
const fmtDay = ms => new Date(ms).toLocaleDateString('ru-RU', { day: 'numeric', month: 'long', timeZone: 'UTC' });
function boardRows(board) {
  const rows = board.rows || [];
  const me = board.me || {};
  const hasMe = rows.some(r => r.uid === me.uid);
  const cells = rows.map(r => `<tr class="${r.uid === me.uid ? 'me' : ''}"><td class="n">${r.place}</td>
    <td>${esc(r.name)}${r.uid === me.uid ? ' (вы)' : ''}</td>
    <td class="t">${r.points}</td><td>${r.games}</td><td>${r.best}</td></tr>`);
  if (me.place && !hasMe && rows.length) cells.push(`<tr class="me gap"><td class="n">${me.place}</td>
    <td>${esc(S.name || 'Вы')} (вы)</td><td class="t">${me.points}</td><td>${me.games}</td><td>${me.best}</td></tr>`);
  if (!cells.length) return '<p class="wait">Здесь пока пусто. Завершите онлайн-матч — очки сразу попадут в рейтинг.</p>';
  return `<div class="tablewrap"><table class="board" aria-label="Таблица рейтинга"><thead><tr>
    <th>#</th><th>Игрок</th><th class="t">Очки</th><th>Матчи</th><th>Лучший</th></tr></thead><tbody>${cells.join('')}</tbody></table></div>`;
}
function renderRating() {
  const b = S.board, kind = S.boardKind;
  const tabs = `<div class="seg tabs" role="group" aria-label="Вид рейтинга">
    <button data-kind="all" aria-pressed="${kind === 'all'}">Постоянный</button>
    <button data-kind="season" aria-pressed="${kind === 'season'}">Сезон${b && b.kind === 'season' ? ` · ${esc(monthName(b.period))}` : ''}</button></div>`;
  const mine = b && b.me && b.me.place ? `<p class="sub">Вы: <b>${b.me.place}-е место</b> · ${b.me.points} ${plural(b.me.points, 'очко', 'очка', 'очков')} · ${b.me.games} ${plural(b.me.games, 'матч', 'матча', 'матчей')}</p>`
    : b ? '<p class="sub">Сыграйте онлайн-матч, чтобы попасть в таблицу.</p>' : '';
  const seasonNote = b && b.kind === 'season' && b.ends
    ? `<p class="sub">Сезон длится календарный месяц. Текущий закончится ${esc(fmtDay(b.ends))}, после чего счёт начнётся заново — постоянный рейтинг останется.</p>`
    : '<p class="sub">Постоянный рейтинг копится за все онлайн-матчи и не обнуляется.</p>';
  paint(`<h1>Рейтинг</h1>
    ${tabs}
    ${mine}
    ${S.boardErr ? `<p class="err" aria-live="polite">${esc(S.boardErr)}</p>` : ''}
    ${S.boardBusy && !b ? '<p class="wait">Загружаем таблицу…</p>' : b ? boardRows(b) : ''}
    ${seasonNote}
    <section><h2>Как считаются очки</h2><p class="sub">В рейтинг идёт сумма очков, набранных в каждой завершённой игре: набрали 26 — 26 и получили, вне зависимости от победы, ничьей или поражения. Прерванные матчи не учитываются. При равенстве очков выше тот, кто сыграл меньше матчей.</p></section>`, () => {
    app.querySelectorAll('.tabs button').forEach(x => {
      x.onclick = () => { if (x.dataset.kind !== S.boardKind) { S.board = null; loadBoard(x.dataset.kind); } };
    });
=======
const average = ({ points, games }) => games ? (points / games).toLocaleString('ru-RU', { maximumFractionDigits: 1 }) : '—';
function ratingSection(p) {
  const all = p.rating?.all || {}, season = p.rating?.season || {};
  const row = (title, r) => `<tr><th scope="row">${title}</th><td><b>${Number(r.points) || 0}</b> <small class="sub">очков · ${Number(r.games) || 0} ${plural(Number(r.games) || 0, 'матч', 'матча', 'матчей')} · в среднем: ${average(r)} · лучший результат: ${Number(r.best) || 0}</small></td></tr>`;
  return `<section><h3>Рейтинг онлайн-матчей</h3><div class="tablewrap"><table class="season" aria-label="Рейтинг онлайн-матчей"><tbody>
    ${row(season.period ? `Сезон · ${esc(monthName(season.period))}` : 'Текущий сезон', season)}${row('За всё время', all)}
    </tbody></table></div><p class="sub">В рейтинг идут все очки, набранные в завершённых онлайн-матчах. Победа или поражение не отменяют очки за ответы.</p></section>`;
}
function botSection(p) {
  const b = p.bot;
  if (!b) return '';
  const pct = b.next ? Math.min(100, Math.round(b.points / b.next.points * 100)) : 100;
  return `<section><h3>Рейтинг тренировок с ботом</h3>
    <div class="rank"><div><small>Звание</small><b>${esc(b.rank)}</b></div><div class="rank-pts"><b>${b.points}</b><small>${plural(b.points, 'очко', 'очка', 'очков')}</small></div></div>
    <div class="meter" role="progressbar" aria-label="Прогресс до следующего звания" aria-valuemin="0" aria-valuemax="${b.next ? b.next.points : b.points}" aria-valuenow="${b.points}"><span style="width:${pct}%"></span></div>
    <p class="sub">Матчей: ${b.games} · В среднем: ${average(b)} · Лучший результат: ${b.best}. ${b.next ? `До звания «${esc(b.next.title)}» — ${ptsWord(b.next.points - b.points)}.` : 'Высшее звание получено.'} Очки за каждый матч с ботом идут в рейтинг при любом исходе.</p>
    <h3>Достижения · ${b.achievements.filter(a => a.done).length} из ${b.achievements.length}</h3>
    <ul class="ach">${b.achievements.map(a => `<li class="${a.done ? 'done' : ''}"><i aria-hidden="true">${a.done ? '★' : '☆'}</i><div><b>${esc(a.title)}</b><small>${esc(a.desc)}${a.done || a.goal === 1 ? '' : ` · ${a.progress} из ${a.goal}`}</small></div>${a.done ? '<span class="sr">получено</span>' : ''}</li>`).join('')}</ul></section>`;
}
function renderProfile() {
  const p = S.profile || {};
  const stats = (title, values) => `<section><h3>${title}</h3><div class="tablewrap"><table class="season" aria-label="${title}"><tbody>
    ${['Сыграно игр', 'Побед', 'Ничьих', 'Поражений'].map((label, i) => `<tr><th scope="row">${label}</th><td>${Number(values[i]) || 0}</td></tr>`).join('')}
    </tbody></table></div></section>`;
  paint(`<h1>Мой профиль</h1><h2>${esc(S.name)}</h2>
    ${ratingSection(p)}
    ${stats('Сетевые матчи', [p.games, p.wins, p.draws, p.losses])}
    ${botSection(p)}
    ${stats('Тренировки с ботом', [p.trainingGames, p.trainingWins, p.trainingDraws, p.trainingLosses])}
    <button class="btn ghost wide" id="backHome">← В главное меню</button>`, () => {
    $('backHome').onclick = () => openScreen('home');
>>>>>>> 857c83ecf5be0be765712bd1126731c6629c7713
  });
}
function openScreen(screen) {
  S.screen = screen; S.joinErr = ''; S.roomCode = '';
  window.scrollTo(0, 0);
<<<<<<< HEAD
  if (screen === 'rating') { loadBoard(S.boardKind); return; }
  if (screen === 'rooms') { loadRooms(); return; }
  render();
}
// Рейтинг: постоянный и сезонный (календарный месяц по UTC). Очки — сумма за все завершённые матчи.
async function loadBoard(kind) {
  S.boardKind = kind === 'season' ? 'season' : 'all';
  S.boardBusy = true; S.boardErr = '';
  render();
  const r = await send('leaderboard', { kind: S.boardKind });
  S.boardBusy = false;
  if (r.board) S.board = r.board; else S.boardErr = r.error || 'Не удалось загрузить рейтинг';
  if (S.screen === 'rating') render();
}
async function loadRooms() {
  if (!S.name) { S.rooms = []; render(); return; }
  S.roomsBusy = true; S.roomsErr = '';
  render();
  const r = await send('my_rooms');
  S.roomsBusy = false;
  if (r.rooms) S.rooms = r.rooms; else S.roomsErr = r.error || 'Не удалось загрузить комнаты';
  if (S.screen === 'rooms') render();
}
=======
  render();
}
>>>>>>> 857c83ecf5be0be765712bd1126731c6629c7713
function renderHome() {
  paint(`${hero()}
    <p class="hello"><span>Вы играете как <b>${esc(S.name)}</b></span>${S.hello.telegram ? '' : '<button class="sup-link" id="rename">изменить</button>'}</p>
    <section class="stack" style="margin-top:18px">
      <button class="btn wide" id="queueOpen" ${!S.ready ? 'disabled' : ''}>Случайный соперник</button>
      <button class="btn ghost wide" id="roomsOpen">Создать комнату</button>
      <a class="btn ghost wide home-link" href="${esc(trainingHref)}">Тренировка с ботом</a>
<<<<<<< HEAD
      <button class="btn ghost wide" id="ratingOpen">Рейтинг</button>
=======
>>>>>>> 857c83ecf5be0be765712bd1126731c6629c7713
      <button class="btn ghost wide" id="profile">Мой профиль</button>
    </section>`, () => {
    $('queueOpen').onclick = () => { openScreen('queue'); changeQueue('queue_join'); };
    $('roomsOpen').onclick = () => openScreen('rooms');
<<<<<<< HEAD
    $('ratingOpen').onclick = () => openScreen('rating');
=======
>>>>>>> 857c83ecf5be0be765712bd1126731c6629c7713
    $('profile').onclick = () => { openScreen('profile'); refreshProfile(); };
    $('rename') && ($('rename').onclick = () => { S.name = ''; render(); });
  });
}
function renderQueue() {
  const status = S.waiting || S.queueBusy || (S.ready && !S.joinErr) ? 'Ищем соперника…' : 'Поиск не запущен';
  paint(`<h1>Случайный соперник</h1>
    <p class="wait queue-status" role="status">${status}</p>
    <p class="err" aria-live="polite">${esc(S.joinErr)}</p>
    <div class="stack">
      ${!S.waiting && !S.queueBusy && S.joinErr ? `<button class="btn wide" id="queueRetry" ${!S.ready ? 'disabled' : ''}>Повторить поиск</button>` : ''}
      <button class="btn ghost wide" id="queueCancel" ${S.queueBusy ? 'disabled' : ''}>Отменить поиск</button>
    </div>`, () => {
    if ($('queueRetry')) $('queueRetry').onclick = () => changeQueue('queue_join');
    $('queueCancel').onclick = () => S.ready ? changeQueue('queue_cancel') : openScreen('home');
  });
}
<<<<<<< HEAD
function savedRooms() {
  if (S.roomsBusy && !S.rooms) return '<p class="wait">Загружаем комнаты…</p>';
  if (S.roomsErr) return `<p class="err" aria-live="polite">${esc(S.roomsErr)}</p>`;
  if (!S.rooms) return '';
  if (!S.rooms.length) return '<p class="sub">Пока нет сохранённых комнат. Создайте комнату или войдите по коду — она появится здесь, и в ней можно будет вести таблицу группы.</p>';
  return `<ul class="rooms">${S.rooms.map(r => `<li class="room-item">
    <button class="room-open" data-code="${esc(r.code)}"><b>${esc(r.title || `Комната ${r.code}`)}</b>
      <small>Код ${esc(r.code)} · участников: ${r.players} · ваших матчей: ${r.games} · очков: ${r.points}</small></button>
    <button class="room-del" data-forget="${esc(r.code)}" aria-label="Убрать ${esc(r.title || r.code)} из списка" title="Убрать из списка">×</button></li>`).join('')}</ul>`;
}
=======
>>>>>>> 857c83ecf5be0be765712bd1126731c6629c7713
function renderRooms() {
  const disabled = !S.ready || S.roomBusy ? 'disabled' : '';
  const request = async code => {
    if (!S.ready || S.roomBusy) return;
    S.roomBusy = true; S.joinErr = ''; render();
    const r = code ? await join(code, false) : await send('create');
    S.roomBusy = false;
    if (!S.room && r.error) S.joinErr = r.error;
    if (!S.room) render();
  };
  paint(`<h1>Комнаты</h1>
    <section class="stack">
      <button class="btn wide" id="create" ${disabled}>Создать комнату</button>
      <p class="or">или войдите по коду от друзей</p>
      <form id="jf" class="row"><label for="code" class="sr">Код комнаты</label>
        <input id="code" class="field code" maxlength="8" autocomplete="off" autocapitalize="characters" placeholder="Код" value="${esc(S.roomCode)}">
        <button class="btn" ${disabled}>Войти</button></form>
      <p class="err" aria-live="polite">${esc(S.joinErr)}</p>
<<<<<<< HEAD
    </section>
    <section><h2>Мои комнаты</h2>${savedRooms()}</section>`, () => {
    $('create').onclick = () => request('');
    $('code').oninput = e => { S.roomCode = e.target.value; };
    $('jf').onsubmit = e => { e.preventDefault(); const c = $('code').value.trim(); if (c) request(c); };
    app.querySelectorAll('.room-open').forEach(b => b.onclick = () => request(b.dataset.code));
    app.querySelectorAll('.room-del').forEach(b => b.onclick = async () => {
      const code = b.dataset.forget;
      S.rooms = (S.rooms || []).filter(x => x.code !== code);
      render();
      await send('room_forget', { code });
    });
  });
}
// Заголовок комнаты: выход в меню — в закреплённой кнопке «Главная».
function nav(title) {
  return `<div class="roomcap">${esc(title)}</div>`;
=======
      <button class="btn ghost wide" id="backHome" ${S.roomBusy ? 'disabled' : ''}>← В главное меню</button>
    </section>`, () => {
    $('create').onclick = () => request('');
    $('code').oninput = e => { S.roomCode = e.target.value; };
    $('jf').onsubmit = e => { e.preventDefault(); const c = $('code').value.trim(); if (c) request(c); };
    $('backHome').onclick = () => openScreen('home');
  });
}
function nav(title) {
  return `<nav class="nav"><button class="exit" id="exit">← Выйти</button><span>${esc(title)}</span></nav>`;
}
function bindExit(inMatch) {
  const b = $('exit'); if (!b) return;
  b.onclick = async () => {
    if (inMatch && !b.dataset.armed) {
      b.dataset.armed = '1'; b.textContent = 'Выйти? Матч продолжится без вас'; b.classList.add('armed');
      setTimeout(() => { delete b.dataset.armed; b.textContent = '← Выйти'; b.classList.remove('armed'); }, 3000);
      return;
    }
    await send('leave'); S.room = null; S.wantRoom = null; store.set('room', null);
    history.replaceState(null, '', location.pathname + (fromTraining ? '?from=training' : '') + location.hash); render();
  };
>>>>>>> 857c83ecf5be0be765712bd1126731c6629c7713
}
function inviteLink(code) {
  const h = S.hello;
  return h.bot && h.app ? `https://t.me/${h.bot}/${h.app}?startapp=${code}` : `${location.origin}/?room=${code}`;
}
function peopleList(r) {
  return `<ul class="people">${r.players.map(p => `<li class="${p.uid === r.me ? 'me' : ''}${p.online ? '' : ' off'}"><span class="dot"></span>${esc(p.name)}${p.uid === r.me ? ' (вы)' : ''}
    <span class="tag">${p.uid === r.hostUid ? 'создатель' : p.online ? '' : 'не в сети'}</span></li>`).join('')}</ul>`;
}
<<<<<<< HEAD
function groupTable(title, rows, empty) {
  const head = '<thead><tr><th>Игрок</th><th>Очков</th><th>Матчей</th><th>Побед</th><th>Лучший</th></tr></thead>';
  const body = rows?.length
    ? `<tbody>${rows.map(s => `<tr class="${s.uid === r.me ? 'me' : ''}"><td>${esc(s.name || 'Игрок')}${s.uid === r.me ? ' (вы)' : ''}</td><td><b>${s.points}</b></td><td>${s.games}</td><td>${s.wins}</td><td>${s.best}</td></tr>`).join('')}</tbody>`
    : '';
  return `<section><h2>${esc(title)}</h2>${body
    ? `<div class="tablewrap"><table class="season">${head}${body}</table></div>`
    : `<p class="sub">${empty}</p>`}</section>`;
}
function groupTables(r) {
  const month = new Date().toLocaleString('ru-RU', { month: 'long' });
  return groupTable('Таблица группы · всё время', r.seasonAll, 'Сыграйте первый матч — таблица группы появится.')
    + groupTable(`Этот месяц · ${month}`, r.season, 'В этом месяце ещё не играли.');
=======
function seasonTable(r) {
  if (!r.season?.length) return '';
  const month = new Date().toLocaleString('ru-RU', { month: 'long' });
  return `<section><h2>Сезон комнаты · ${esc(month)}</h2><div class="tablewrap"><table class="season"><thead><tr><th>Игрок</th><th>Побед</th><th>Матчей</th><th>Очков</th><th>Лучший</th></tr></thead><tbody>
    ${r.season.map(s => `<tr><td>${esc(s.name || 'Игрок')}</td><td>${s.wins}</td><td>${s.games}</td><td>${s.points}</td><td>${s.best}</td></tr>`).join('')}</tbody></table></div></section>`;
>>>>>>> 857c83ecf5be0be765712bd1126731c6629c7713
}
function renderLobby() {
  const r = S.room, host = r.hostUid === r.me, n = r.players.filter(p => p.online).length;
  const seg = (k, opts) => `<div class="seg" role="group">${opts.map(([v, t]) => `<button data-k="${k}" data-v="${v}" aria-pressed="${String(r.settings[k]) === String(v)}" ${host ? '' : 'disabled'}>${t}</button>`).join('')}</div>`;
<<<<<<< HEAD
  paint(`${nav(r.title || 'Комната')}
=======
  paint(`${nav('Комната')}
>>>>>>> 857c83ecf5be0be765712bd1126731c6629c7713
    <div class="roomcode"><div><small>Код комнаты</small><b>${esc(r.code)}</b></div><button class="btn" id="inv">Пригласить</button></div>
    <p class="msg soft" id="invmsg" aria-live="polite"></p>
    <h2>Игроки · ${n} из 8</h2>${peopleList(r)}
    <section><h2>Настройки</h2>
<<<<<<< HEAD
      ${host ? `<div class="setting"><span>Название группы</span>
        <form id="tf" class="row"><label for="tname" class="sr">Название группы</label>
          <input id="tname" class="field" maxlength="40" autocomplete="off" placeholder="Например, «Дворовая лига»" value="${esc(S.titleDraft.code === r.code ? S.titleDraft.text : r.title || '')}">
          <button class="btn">Сохранить</button></form>
        <p class="sub">Название увидят участники в «Мои комнаты» и таблице группы.</p></div>`
      : `<p class="sub">Группа: ${esc(r.title || 'без названия')}. Название меняет создатель комнаты в лобби.</p>`}
=======
>>>>>>> 857c83ecf5be0be765712bd1126731c6629c7713
      <div class="setting"><span>Сложность</span>${seg('level', Object.entries(LEVELS))}</div>
      <div class="setting"><span>Время на ответ в раундах с клубами</span>${seg('answerTime', [[15, '15 с'], [30, '30 с'], [45, '45 с'], [60, '60 с']])}</div>
      <p class="sub">В финальном раунде — ${r.settings.finalTime} секунд на каждый этап.${host ? '' : ' Настройки меняет создатель комнаты.'}</p>
    </section>
    ${host ? `<button class="btn wide" id="start" ${n < 2 ? 'disabled' : ''}>${n < 2 ? 'Ждём хотя бы одного друга' : 'Начать матч'}</button>` : '<p class="wait">Ждём, пока создатель комнаты начнёт матч</p>'}
    <p class="err" id="err" aria-live="polite"></p>
<<<<<<< HEAD
    ${groupTables(r)}`, () => {
        $('tname') && ($('tname').oninput = e => { S.titleDraft = { code: r.code, text: e.target.value }; });
    $('tf') && ($('tf').onsubmit = async e => {
      e.preventDefault();
      const x = await send('title', { title: $('tname').value });
      if (x.error) $('err').textContent = x.error;
      else S.titleDraft = { code: '', text: '' };
    });
=======
    ${seasonTable(r)}`, () => {
    bindExit(false);
>>>>>>> 857c83ecf5be0be765712bd1126731c6629c7713
    $('inv').onclick = async () => {
      const url = inviteLink(r.code), text = `Сыграем в «Триквиз»? Комната ${r.code}`;
      try { if (navigator.share) { await navigator.share({ title: 'Триквиз', text, url }); return; } } catch { return; }
      try { await navigator.clipboard.writeText(`${text}: ${url}`); $('invmsg').textContent = 'Ссылка скопирована — отправьте её друзьям.'; }
      catch { $('invmsg').textContent = url; }
    };
    app.querySelectorAll('.seg button').forEach(b => b.onclick = () => send('settings', { settings: { [b.dataset.k]: b.dataset.v } }));
    $('start') && ($('start').onclick = async () => { const x = await send('start'); if (x.error) $('err').textContent = x.error; });
  });
}

// ---------- раунды ----------
function timerHTML() { return '<div class="timer"><div class="bar"><span id="bar"></span></div><b id="secs"></b></div>'; }
function statusChips(r, label) {
  return `<div class="chips">${r.players.filter(p => r.status && p.uid in r.status).map(p => `<span class="pchip ${r.status[p.uid] === 'done' ? 'done' : ''}${p.online ? '' : ' off'}" title="${r.status[p.uid] === 'done' ? label : 'думает'}"><i></i>${esc(p.uid === r.me ? 'Вы' : p.name)}</span>`).join('')}</div>`;
}
function suggestHTML() {
  if (!S.options) return esc(S.msg);
  return `Может быть, вы имели в виду: ${S.options.map(o => `<button class="fix" data-pid="${o.pid}">${esc(o.name)}</button>`).join('')}<button class="fix no">Нет</button>`;
}
// Поле ввода не зависит от черновика: его значение живёт в самом поле, пока блок не пересоздан.
function inputBlock(label, action) {
  return `<form id="af" class="answer"><label for="ans" class="sr">${label}</label>
    <input id="ans" autocomplete="off" autocapitalize="words" spellcheck="false" enterkeyhint="send" placeholder="${label}">
    <button class="btn" id="go">${action}</button></form>`;
}
const msgBlock = extra => `<p class="msg" id="msg" aria-live="polite">${suggestHTML()}</p>${extra || ''}`;
function handleReply(x, pickType) {
  S.options = null;
  if (x.error) S.msg = x.error;
  else if (x.kind === 'suggest') { S.options = x.options; S.msg = ''; S.pickType = pickType; }
  else if (x.kind === 'ambiguous') S.msg = `Такая фамилия у ${x.count} игроков. Уточните имя, например «Давид Сильва».`;
  else if (x.kind === 'none') S.msg = 'Не нашли такого игрока. Проверьте написание: ответ ещё не засчитан.';
  else { S.msg = ''; S.draft = ''; }
  render();
  if (S.options || S.msg) $('ans')?.focus({ preventScroll: true });
}
function bindInput(sendType, pickType) {
  const i = $('ans');
  if (!i) return;
  if (!i.dataset.init) { i.dataset.init = '1'; i.value = S.draft; }
  i.oninput = () => { S.draft = i.value; };
  $('af').onsubmit = async e => {
    e.preventDefault();
    const text = i.value.trim(); if (!text || S.busy) return;
    S.busy = true; const x = await send(sendType, { text }); S.busy = false;
    handleReply(x, pickType);
  };
  app.querySelectorAll('.fix').forEach(b => b.onclick = async () => {
    if (b.classList.contains('no')) { S.options = null; S.msg = 'Исправьте ответ и отправьте ещё раз.'; render(); $('ans')?.focus(); return; }
    handleReply(await send(pickType, { pid: +b.dataset.pid }), pickType);
  });
}
function card(c, i) {
  return `<div class="card" style="--c1:${c.c1};--c2:${c.c2};--i:${i}"><div class="stripes"></div><div class="plate">${esc(c.name)}</div></div>`;
}
function renderRound() {
  const r = S.room, R = r.round, mine = R.mine;
  const result = mine ? (mine.skipped ? 'Вы пропустили раунд. 0 очков.'
    : `${esc(mine.name)}: ${mine.k} ${plural(mine.k, 'клуб', 'клуба', 'клубов')} из 3${mine.repeat && mine.k === 3 ? ', повтор' : ''}${mine.pts === 6 ? ', редкий ответ' : ''}. +${ptsWord(mine.pts)}.`) : '';
  const open = !mine && !R.ended;
  paint([
    ['nav', nav(`Комната ${r.code}`)],
    ['top', `<div class="top"><span>Раунд ${R.n} из ${R.total}</span><span>${LEVELS[r.settings.level]}</span><span>Ваши очки: <b>${R.myTotal}</b></span></div>${R.ended ? '' : timerHTML()}`],
    ['cards', `<div class="hand">${R.triple.map(card).join('')}</div>
      <p class="fitcount">Под эту тройку подходят ${R.fit >= 20 ? '20+ игроков' : `${R.fit} ${plural(R.fit, 'игрок', 'игрока', 'игроков')}`}</p>`],
    ['chips', statusChips(r, 'ответил')],
    ['input', open ? inputBlock('Фамилия игрока', 'Ответить') : ''],
    ['msg', open ? msgBlock('<button class="link" id="skip">Пропустить раунд</button>')
      : mine ? `<div class="mine">${result}<small>${R.ended ? 'Раунд завершён. Следующий через пару секунд…' : 'Ждём остальных. Чужие ответы откроются в конце матча.'}</small></div>`
        : '<div class="mine">Время вышло. 0 очков.<small>Следующий раунд через пару секунд…</small></div>'],
  ], () => {
<<<<<<< HEAD
        bindInput('answer', 'pick');
=======
    bindExit(true);
    bindInput('answer', 'pick');
>>>>>>> 857c83ecf5be0be765712bd1126731c6629c7713
    $('skip') && ($('skip').onclick = async () => handleReply(await send('skip')));
  });
}
function renderFinal() {
  const r = S.room, F = r.final, me = F.mine || {};
  const labels = ['Конфедерация', 'Лига', 'Амплуа', F.plate.retired ? 'Карьера' : 'Возраст', 'Национальность', 'Самый известный клуб', 'Клуб'];
  const rows = labels.map((l, i) => {
    const h = F.hints[i], st = i < 3 ? 1 : i - 1;
    return h ? `<li class="open${i === F.hints.length - 1 && F.stage > 1 ? ' fresh' : ''}"><span>${esc(h.label)}</span><b>${esc(h.value)}</b></li>` : `<li><span>${esc(l)}</span><b>Этап ${st}</b></li>`;
  }).join('');
  const total = F.cand.known + F.cand.rare;
  const tries = me.tries?.length ? `<div class="tries"><h3>Ваши попытки</h3><p class="count">Стрелки показывают, чем загаданный игрок отличается от названного. ≈ — та же линия: защита, полузащита или атака.</p>
    ${me.tries.map(t => `<div class="try"><b>${esc(t.name)}</b><div class="cmp">${t.cmp.map(([l, v]) => `<span class="m ${v === '?' ? 'na' : v}">${esc(l)}: ${MARK[v]}</span>`).join('')}</div></div>`).join('')}</div>` : '';
  const open = !me.done && !F.nextAt && !me.moved;
  let action;
  if (me.done) action = `<div class="mine">Верно, это ${esc(me.name)}! +${ptsWord(me.pts)}.<small>Ждём остальных — итоги откроются, когда финал закончится.</small></div>`;
  else if (F.nextAt) action = '<div class="mine">Открываем следующую подсказку…</div>';
  else if (me.moved) action = `<div class="mine">${me.passed ? 'Пропуск.' : 'Неверно.'} Следующая попытка — на следующем этапе.<small>Ждём остальных.</small></div>`;
  else action = msgBlock('<button class="link" id="pass">Не знаю, открыть следующую подсказку</button>');
  paint([
    ['nav', nav(`Комната ${r.code}`)],
    ['top', `<div class="top"><span>Финальный раунд, этап ${F.stage} из 5</span><span>На кону: <b>${ptsWord(F.stake)}</b></span></div>${F.nextAt ? '' : timerHTML()}`],
    ['hints', `<div class="tier ${F.plate.rare ? 'rare' : ''}">${F.plate.rare ? 'Загадан малоизвестный игрок: до 7 очков' : 'Загадан известный игрок: до 5 очков'}. ${F.plate.retired ? 'Завершил карьеру' : 'Играет сейчас'}</div>
      <ul class="hints">${rows}</ul>
      <p class="count">Под эти подсказки ${plural(total, 'подходит', 'подходят', 'подходят')}: ${F.cand.known} ${plural(F.cand.known, 'известный', 'известных', 'известных')}, ${F.cand.rare} ${plural(F.cand.rare, 'малоизвестный', 'малоизвестных', 'малоизвестных')}</p>`],
    ['chips', statusChips(r, 'сделал ход')],
    ['input', open ? inputBlock('Фамилия игрока', 'Угадать') : ''],
    ['msg', action],
    ['tries', tries],
  ], () => {
<<<<<<< HEAD
        bindInput('guess', 'gpick');
=======
    bindExit(true);
    bindInput('guess', 'gpick');
>>>>>>> 857c83ecf5be0be765712bd1126731c6629c7713
    $('pass') && ($('pass').onclick = async () => handleReply(await send('pass')));
  });
}
function renderSpectator() {
  const r = S.room;
  paint(`${nav(`Комната ${r.code}`)}<div class="mine">Матч уже идёт. Вы сыграете в следующем.<small>${r.phase === 'round' ? `Раунд ${r.round.n} из ${r.round.total}` : `Финальный раунд, этап ${r.final.stage}`}</small></div>
<<<<<<< HEAD
    ${statusChips(r, 'сделал ход')}<h2>Игроки</h2>${peopleList(r)}`);
=======
    ${statusChips(r, 'сделал ход')}<h2>Игроки</h2>${peopleList(r)}`, () => bindExit(false));
>>>>>>> 857c83ecf5be0be765712bd1126731c6629c7713
}
function renderResults() {
  const r = S.room, R = r.results, host = r.hostUid === r.me;
  const mine = R.rows.find(x => x.uid === r.me);
  const head = !mine ? 'Матч завершён' : mine.rank === 1 ? (R.rows.filter(x => x.rank === 1).length > 1 ? 'Ничья за первое место' : 'Победа!') : `${mine.rank}-е место`;
  paint(`${nav(`Комната ${r.code}`)}
    <header class="score"><p>${head}</p>${mine ? `<p class="gift">+${ptsWord(mine.total)} в рейтинг</p>` : ''}</header>
    <table class="rtab">${R.rows.map(x => `<tr><td class="n">${x.rank}</td><td>${esc(x.name)}${x.uid === r.me ? ' (вы)' : ''}<br><small class="sub">финал: ${x.finalStage ? `этап ${x.finalStage}, +${x.finalPts}` : 'не угадал'}</small></td><td class="t">${x.total}</td></tr>`).join('')}</table>
    <div class="actions">${host ? '<button class="btn wide" id="again">Ещё матч</button><button class="btn ghost wide" id="lobby">В лобби</button>' : '<p class="wait">Ждём, пока создатель начнёт следующий матч</p>'}</div>
    <p class="err" id="err" aria-live="polite"></p>
    <h2>Ответы по раундам</h2>
    ${R.rounds.map((x, i) => `<div class="rnd"><h3>${i + 1}. ${x.triple.map(esc).join(' · ')}</h3>
      ${R.rows.map(p => { const a = x.answers[p.uid]; return `<div class="ans"><span>${esc(p.name)}: ${a.name ? esc(a.name) : '—'}${a.repeat ? ' (повтор)' : ''}</span><b class="p${a.pts}">${a.pts}</b></div>`; }).join('')}
      <p class="ex">Подходили: ${x.fit.length ? x.fit.map(esc).join(', ') : '—'}</p></div>`).join('')}
    <div class="rnd"><h3>Финал: загадан ${esc(R.final.name)}</h3>
      ${R.rows.map(p => `<div class="ans"><span>${esc(p.name)}</span><b>${p.finalStage ? `этап ${p.finalStage} · +${p.finalPts}` : 'не угадал'}</b></div>`).join('')}</div>
<<<<<<< HEAD
    ${groupTables(r)}`, () => {
        $('again') && ($('again').onclick = async () => { const x = await send('start'); if (x.error) $('err').textContent = x.error; });
=======
    ${seasonTable(r)}`, () => {
    bindExit(false);
    $('again') && ($('again').onclick = async () => { const x = await send('start'); if (x.error) $('err').textContent = x.error; });
>>>>>>> 857c83ecf5be0be765712bd1126731c6629c7713
    $('lobby') && ($('lobby').onclick = () => send('lobby'));
  });
}

// ---------- таймер ----------
function tick() {
  const r = S.room, bar = $('bar'), secs = $('secs');
  if (!r || !bar) return;
  const dl = r.phase === 'round' ? r.round.deadline : r.phase === 'final' ? r.final.deadline : 0;
  const total = (r.phase === 'round' ? r.settings.answerTime : r.settings.finalTime) * 1000;
  const left = Math.max(0, dl - now());
  bar.style.width = `${Math.min(100, (left / total) * 100)}%`;
  secs.textContent = Math.ceil(left / 1000);
  bar.parentElement.classList.toggle('low', left < 5000);
}
setInterval(tick, 200);
// Считаем время после реального ввода, только пока окно игры видно и подключено.
const idleMs = 30000;
let lastInput = -Infinity, activityAt = performance.now(), activeMs = 0;
let activityVisible = document.visibilityState === 'visible';
function resetActivity() {
  lastInput = -Infinity; activityAt = performance.now(); activeMs = 0;
}
function countActivity(at) {
  if (S.ready && activityVisible) {
    activeMs += Math.max(0, Math.min(at, lastInput + idleMs) - activityAt);
  }
  activityAt = at;
}
function reportActivity() {
  countActivity(performance.now());
  const ms = Math.min(30000, Math.floor(activeMs));
  if (ms > 0 && S.ready) { activeMs = 0; send('activity', { activeMs: ms }); }
}
for (const type of ['pointerdown', 'keydown', 'input', 'wheel', 'click']) {
  window.addEventListener(type, e => {
    if (!e.isTrusted || !S.ready || !activityVisible) return;
    const at = performance.now(); countActivity(at); lastInput = at;
  }, { capture: true, passive: true });
}
document.addEventListener('visibilitychange', () => {
  reportActivity();
  activityVisible = document.visibilityState === 'visible';
  lastInput = -Infinity;
});
window.addEventListener('pagehide', () => { reportActivity(); resetActivity(); activityVisible = false; });
window.addEventListener('pageshow', () => { activityVisible = document.visibilityState === 'visible'; });
setInterval(reportActivity, 30000);

connect();
