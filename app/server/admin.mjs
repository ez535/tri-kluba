// Закрытый отчёт владельца. Запускать только на сервере по SSH:
// DATA_DIR=/var/lib/tri-kluba node /opt/tri-kluba/app/server/admin.mjs [days]
import { DatabaseSync } from 'node:sqlite';

const dir = process.env.DATA_DIR || new URL('../var/', import.meta.url).pathname;
const db = new DatabaseSync(`${dir.replace(/\\/$/, '')}/game.sqlite`, { readOnly: true });
const days = Math.max(1, +(process.argv[2] || 30));
const since = Date.now() - days * 86400000;
const one = sql => db.prepare(sql).get(since);
const fmt = ms => `${Math.round((ms || 0) / 60000)} мин.`;
console.log(`Триквиз — аналитика за последние ${days} дн.`);
console.log(`Пользователи всего: ${one('SELECT COUNT(*) AS n FROM users').n}`);
console.log(`Новые пользователи: ${one('SELECT COUNT(*) AS n FROM users WHERE created >= ?').n}`);
console.log(`Сессии: ${one('SELECT COUNT(*) AS n FROM app_sessions WHERE started >= ?').n}`);
console.log(`Активное время: ${fmt(one('SELECT COALESCE(SUM(active_ms), 0) AS n FROM app_sessions WHERE started >= ?').n)}`);
console.log(`Завершённые сетевые матчи: ${one('SELECT COUNT(*) AS n FROM matches WHERE finished >= ?').n}`);
