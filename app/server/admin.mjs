// Закрытый отчёт владельца. Запускать только на сервере по SSH:
// DATA_DIR=/var/lib/tri-kluba node /opt/tri-kluba/app/server/admin.mjs [days] [--json] [--daily] [--players]
//   [--sources] [--trainings] [--csv] [--prometheus]
// База открывается только на чтение: отчёт не меняет данные и работает до миграции.
import { DatabaseSync } from 'node:sqlite';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { collectMetrics, formatReport, formatDaily, formatSources, sourcesCsv, trainingLog, toCsv, prometheusMetrics } from './metrics.mjs';

const dir = process.env.DATA_DIR || fileURLToPath(new URL('../var/', import.meta.url));
const args = process.argv.slice(2);
const flags = new Set(args.filter(a => a.startsWith('--')));
const daysFlag = args.find(a => a.startsWith('--days='));
const requestedDays = Number(daysFlag ? daysFlag.slice('--days='.length) : args.find(a => !a.startsWith('--')) ?? 30);
if (!Number.isFinite(requestedDays) || requestedDays < 1) {
  console.error('Укажите число дней (не меньше 1).');
  process.exit(1);
}
const days = Math.floor(requestedDays);
const since = Date.now() - days * 86400000;
// Календарный день для D1/D7 — по московскому времени, если не задано иное.
const tzRaw = process.env.METRICS_TZ_OFFSET_MIN;
const tzOffsetMin = tzRaw && Number.isFinite(+tzRaw) ? +tzRaw : 180;
const db = new DatabaseSync(path.join(dir, 'game.sqlite'), { readOnly: true });
try {
  const metrics = collectMetrics(db, { since, days, tzOffsetMin });
  if (flags.has('--trainings')) {
    // Каждая завершённая тренировка: uid, источник, первый визит, дата, уровень, очки, номер тренировки игрока.
    const rows = trainingLog(db, { since });
    console.log(flags.has('--json') ? JSON.stringify(rows, null, 2)
      : toCsv(rows, ['uid', 'ref', 'first_seen', 'date', 'level', 'player_points', 'bot_points', 'n']));
  } else if (flags.has('--sources') && flags.has('--csv')) {
    console.log(sourcesCsv(metrics));
  } else if (flags.has('--json')) {
    console.log(JSON.stringify(metrics, null, 2));
  } else if (flags.has('--prometheus')) {
    console.log(prometheusMetrics(metrics));
  } else {
    console.log(formatReport(metrics));
    if (flags.has('--sources')) console.log(`\nИсточники (когорта новых за период, по первому ref):\n${formatSources(metrics)}`);
    if (flags.has('--daily')) console.log(`\n${formatDaily(metrics)}`);
    // Имена — только по явному запросу: в обычном отчёте их нет.
    if (flags.has('--players')) {
      console.log('\nТоп постоянного рейтинга:');
      if (!metrics.rating.top.length) console.log('  пока пусто');
      for (const [i, p] of metrics.rating.top.entries())
        console.log(`  ${i + 1}. ${p.name} — ${p.points} очк., ${p.games} матч.`);
      console.log('\nКто привёл больше друзей:');
      if (!metrics.acquisition.invites.top.length) console.log('  пока никто');
      for (const [i, p] of metrics.acquisition.invites.top.entries())
        console.log(`  ${i + 1}. ${p.name} — приглашено ${p.invites}, сыграли ${p.played}`);
    }
  }
} finally { db.close(); }
