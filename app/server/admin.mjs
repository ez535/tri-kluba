// Закрытый отчёт владельца. Запускать только на сервере по SSH:
// DATA_DIR=/var/lib/tri-kluba node /opt/tri-kluba/app/server/admin.mjs [days]
import { DatabaseSync } from 'node:sqlite';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { readAnalytics } from './db.mjs';

const dir = process.env.DATA_DIR || fileURLToPath(new URL('../var/', import.meta.url));
const requestedDays = Number(process.argv[2] ?? 30);
if (!Number.isFinite(requestedDays) || requestedDays < 1) {
  console.error('Укажите число дней (не меньше 1).');
  process.exit(1);
}
const days = Math.floor(requestedDays);
const db = new DatabaseSync(path.join(dir, 'game.sqlite'), { readOnly: true });
try {
  const { users, sessions, matches } = readAnalytics(db, Date.now() - days * 86400000);
  console.log(`Триквиз — аналитика за последние ${days} дн.`);
  console.log(`Пользователи всего: ${users.users}`);
  console.log(`Новые пользователи: ${users.new_users}`);
  console.log(`Сессии: ${sessions.sessions}`);
  console.log(`Пользователи с сессиями: ${sessions.unique_users}`);
  console.log(`Активное время: ${Math.round(sessions.active_ms / 60000)} мин.`);
  console.log(`Начатые сетевые матчи: ${matches.started}`);
  console.log(`Завершённые сетевые матчи: ${matches.completed}`);
  console.log(`Прерванные сетевые матчи: ${matches.interrupted}`);
} finally { db.close(); }
