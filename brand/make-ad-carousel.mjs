// Генератор рекламных картинок «Триквиза» для карусели в Telegram (1080×1350).
// Запуск: node brand/make-ad-carousel.mjs
// Для каждой тройки клубов собирает HTML по макету brand/trikviz-ad-portrait.png
// и снимает скриншот через headless Chrome.

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { fileURLToPath, pathToFileURL } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const OUT_DIR = path.join(ROOT, 'brand', 'ads');
const TMP_DIR = path.join(os.tmpdir(), 'trikviz-ad-render');

// Тройки клубов для карусели: слева направо на картинке.
// Названия должны совпадать с app/data/game-data.json (поле clubs);
// у каждой тройки в базе игры есть правильные ответы.
export const TRIPLES = [
  ['Ювентус', 'Милан', 'Интер'],
  ['Барселона', 'Арсенал', 'Монако'],
  ['Реал Мадрид', 'Барселона', 'Интер'],
  ['Реал Мадрид', 'Челси', 'Милан'],
  ['Барселона', 'Ливерпуль', 'Бавария'],
  ['Манчестер Юнайтед', 'Реал Мадрид', 'ПСЖ'],
  ['Атлетико Мадрид', 'Челси', 'Милан'],
  ['Тоттенхэм', 'Интер', 'Бавария'],
  ['Манчестер Сити', 'Милан', 'Марсель'],
  ['Спартак', 'Манчестер Юнайтед', 'Интер'],
];

const CARD_COLORS = [
  { bg: '#DAB655', num: '#132E29' },
  { bg: '#BD4034', num: '#FFF5DC' },
  { bg: '#283332', num: '#FFF5DC' },
];

// Значок в шапке: тот же знак, что в логотипе «Пульс» (три карты с вопросом), на бирюзовой плашке.
const BADGE = `<svg class="badge" xmlns="http://www.w3.org/2000/svg" viewBox="0 0 116 116" width="116" height="116" aria-hidden="true">
  <defs>
    <rect id="ad-left" x="9" y="29" width="56" height="78" rx="7" transform="rotate(-15 37 68)"/>
    <rect id="ad-right" x="61" y="29" width="56" height="78" rx="7" transform="rotate(15 89 68)"/>
    <rect id="ad-middle" x="34" y="9" width="58" height="88" rx="7"/>
  </defs>
  <rect width="116" height="116" rx="21" fill="#30746A"/>
  <g transform="translate(17.81 17.61) scale(0.63)">
    <g fill="#102F2D" transform="translate(2 4)"><use href="#ad-left"/><use href="#ad-right"/><use href="#ad-middle"/></g>
    <g stroke="#102F2D" stroke-width="3.2"><use href="#ad-left" fill="#A2DDCD"/><use href="#ad-right" fill="#A2DDCD"/><use href="#ad-middle" fill="#FF8B19"/></g>
    <path d="M17 43h10m-10 6h6m77-6h10m-6 6h6M43 21h12" fill="none" stroke="#102F2D" opacity=".74" stroke-linecap="round" stroke-width="2.6"/>
    <path d="M52 46c0-6 4.8-10.5 11-10.5s11 4.3 11 10c0 9-11 9-11 16" fill="none" stroke="#102F2D" stroke-width="7" stroke-linecap="round"/>
    <circle cx="63" cy="75" r="4" fill="#102F2D"/>
  </g>
</svg>`;

function esc(s) {
  return String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
}

export function slideHtml(clubs) {
  const cards = clubs.map((name, i) => {
    const c = CARD_COLORS[i];
    return `
    <div class="card" style="left:${77 + i * 314}px">
      <div class="art" style="background:${c.bg}">
        <svg width="272" height="310" viewBox="0 0 272 310" aria-hidden="true">
          <defs>
            <pattern id="stripe${i}" patternUnits="userSpaceOnUse" x="43.61" y="0" width="50.69" height="310" patternTransform="rotate(22.85)">
              <rect x="0" y="-20" width="23.04" height="350" fill="#FFF5DC"/>
            </pattern>
            <clipPath id="clip${i}">
              <polygon points="212.3,0 272,0 272,310 81.7,310"/>
            </clipPath>
          </defs>
          <rect width="272" height="310" fill="url(#stripe${i})" clip-path="url(#clip${i})"/>
        </svg>
        <span class="num" style="color:${c.num}">0${i + 1}</span>
      </div>
      <div class="name" data-name="${esc(name)}">${esc(name)}</div>
    </div>`;
  }).join('');

  return `<!doctype html>
<html lang="ru">
<head>
<meta charset="utf-8">
<link rel="preconnect" href="https://fonts.googleapis.com">
<link rel="preconnect" href="https://fonts.gstatic.com" crossorigin>
<link href="https://fonts.googleapis.com/css2?family=Manrope:wght@600;700;800&family=Golos+Text:wght@700;800;900&display=block" rel="stylesheet">
<style>
  html, body { margin: 0; padding: 0; background: #101d30; }
  .ad {
    position: relative; width: 1080px; height: 1350px; overflow: hidden;
    background-color: #101d30;
    background-image:
      linear-gradient(90deg, #16263c 1px, transparent 1px),
      linear-gradient(#16263c 1px, transparent 1px);
    background-size: 48px 48px;
    background-position: 0 0;
    font-family: 'Manrope', 'Segoe UI', Arial, sans-serif;
    -webkit-font-smoothing: antialiased;
  }
  .deco { position: absolute; left: 0; top: 0; }
  .badge { position: absolute; left: 76px; top: 53px; width: 116px; height: 116px; }
  .rule { position: absolute; left: 76px; width: 929px; height: 2px; }
  .rule.top { top: 179.6px; height: 1.8px; background: #538e82; }
  .rule.bottom { top: 1174.6px; height: 1.8px; background: #73b2a0; }
  .headline {
    position: absolute; left: 76px; top: 207px; margin: 0;
    font-weight: 800; font-size: 96px; line-height: 111px; letter-spacing: 0;
    word-spacing: 13px;
    color: #FFF5DC; white-space: nowrap;
    -webkit-text-stroke: 0.7px #FFF5DC;
  }
  .card {
    position: absolute; top: 550px; width: 298px; height: 453px;
    border-radius: 26px; background: #FFF5DC;
    box-shadow: 0 5px 7px rgba(0, 0, 0, 0.42);
  }
  .art {
    position: absolute; left: 13px; top: 14px; width: 272px; height: 310px;
    border-radius: 16px; overflow: hidden;
  }
  .art svg { position: absolute; left: 0; top: 0; }
  .num {
    position: absolute; left: 30px; top: 27px;
    font-family: 'Golos Text', 'Manrope', sans-serif;
    font-weight: 700; font-size: 27px; line-height: 1; letter-spacing: 1.6px;
    -webkit-text-stroke: 0px currentColor;
  }
  .name {
    position: absolute; left: 19px; top: 341px; width: 240px;
    font-weight: 800; font-size: 39px; line-height: 46px; letter-spacing: 0;
    color: #132E29;
    -webkit-text-stroke: 0.5px #132E29;
  }
  .footer {
    position: absolute; left: 77px; top: 1201px;
    font-weight: 800; font-size: 69px; line-height: 1; letter-spacing: -0.3px;
    color: #FFAA52; white-space: nowrap;
    -webkit-text-stroke: 0.45px #FFAA52;
  }
  .slash { position: absolute; left: 0; top: 0; }
</style>
</head>
<body>
<div class="ad">
  <svg class="deco" width="1080" height="1350" viewBox="0 0 1080 1350" fill="none" aria-hidden="true">
    <g stroke="#263b56" stroke-width="2">
      <circle cx="1020" cy="400" r="131.5"/>
      <circle cx="1020" cy="400" r="172.5"/>
      <circle cx="1020" cy="400" r="213.5"/>
      <circle cx="1020" cy="400" r="254.5"/>
    </g>
    <rect x="35" y="35" width="1010" height="1280" rx="22" stroke="#3f5570" stroke-width="2"/>
    <g stroke="#FFAA52" stroke-width="5.6" stroke-linecap="round">
      <line x1="958" y1="1261.5" x2="983" y2="1218.5"/>
      <line x1="971" y1="1261.5" x2="997" y2="1218.5"/>
    </g>
  </svg>
  ${BADGE}
  <div class="rule top"></div>
  <div class="rule bottom"></div>
  <div class="headline">Кто играл за<br>все три клуба?</div>
  ${cards}
  <div class="footer">Обыграешь бота?</div>
  <script>
    // Подгонка названий клубов: не больше двух строк, при необходимости — мельче.
    async function fitNames() {
      await document.fonts.load('800 39px Manrope');
      await document.fonts.load('800 26px Manrope');
      await document.fonts.load('700 27px "Golos Text"');
      await document.fonts.load('800 27px "Golos Text"');
      await document.fonts.ready;
      const MAXW = 240;
      const meas = document.createElement('span');
      meas.style.cssText = 'position:absolute;visibility:hidden;white-space:nowrap;font-weight:800;left:-9999px;top:0;';
      document.body.appendChild(meas);
      const width = (text, size) => { meas.style.fontSize = size + 'px'; meas.textContent = text; return meas.getBoundingClientRect().width; };
      for (const el of document.querySelectorAll('.name')) {
        const words = el.dataset.name.split(' ');
        let best = null;
        for (let size = 39; size >= 24; size--) {
          const lines = [];
          let ok = true;
          if (width(el.dataset.name, size) <= MAXW) {
            lines.push(el.dataset.name);
          } else if (words.length > 1) {
            // ищем разбиение на две строки с минимальной разницей длин
            let bestSplit = null;
            for (let i = 1; i < words.length; i++) {
              const a = words.slice(0, i).join(' '), b = words.slice(i).join(' ');
              const wa = width(a, size), wb = width(b, size);
              if (wa <= MAXW && wb <= MAXW) {
                const diff = Math.abs(wa - wb);
                if (!bestSplit || diff < bestSplit.diff) bestSplit = { a, b, diff };
              }
            }
            if (bestSplit) { lines.push(bestSplit.a, bestSplit.b); }
            else if (width(el.dataset.name, size) <= MAXW * 1.0) { lines.push(el.dataset.name); }
            else ok = false;
          } else ok = false;
          if (ok) { best = { size, lines }; break; }
        }
        if (!best) best = { size: 24, lines: words };
        el.style.fontSize = best.size + 'px';
        el.innerHTML = best.lines.map(esc).join('<br>');
      }
      meas.remove();
      document.documentElement.dataset.ready = '1';
    }
    fitNames();
  </script>
</div>
</body>
</html>`;
}

export function findChrome() {
  const candidates = [
    process.env.CHROME_PATH,
    'C:/Program Files/Google/Chrome/Application/chrome.exe',
    'C:/Program Files (x86)/Google/Chrome/Application/chrome.exe',
    'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe',
    'C:/Program Files/Microsoft/Edge/Application/msedge.exe',
    '/usr/bin/google-chrome', '/usr/bin/chromium', '/usr/bin/chromium-browser',
    '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
  ].filter(Boolean);
  for (const c of candidates) if (fs.existsSync(c)) return c;
  throw new Error('Не найден Chrome/Edge. Укажите путь в переменной CHROME_PATH.');
}

export function renderSlide(html, outPng, chrome = findChrome()) {
  fs.mkdirSync(TMP_DIR, { recursive: true });
  fs.mkdirSync(path.dirname(outPng), { recursive: true });
  const htmlPath = path.join(TMP_DIR, 'slide.html');
  fs.writeFileSync(htmlPath, html, 'utf8');
  execFileSync(chrome, [
    '--headless=new', '--disable-gpu', '--hide-scrollbars', '--no-sandbox',
    '--force-device-scale-factor=1', '--window-size=1080,1350',
    '--virtual-time-budget=6000',
    `--screenshot=${path.resolve(outPng)}`,
    pathToFileURL(htmlPath).href,
  ], { stdio: 'ignore', timeout: 90000 });
}

const isMain = process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isMain) {
  const chrome = findChrome();
  const only = process.argv.slice(2);
  TRIPLES.forEach((trio, i) => {
    const num = String(i + 1).padStart(2, '0');
    if (only.length && !only.includes(num)) return;
    const out = path.join(OUT_DIR, `trikviz-ad-carousel-${num}.png`);
    renderSlide(slideHtml(trio), out, chrome);
    console.log('готово:', path.relative(ROOT, out), '—', trio.join(' · '));
  });
}
