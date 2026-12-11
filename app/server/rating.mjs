// Рейтинги и достижения.
// Онлайн: в рейтинг идут очки, набранные в матче, независимо от места. Постоянный рейтинг и сезон (календарный месяц, UTC).
// Тренировка с ботом: свой личный рейтинг, по нему открываются звания и достижения.

// 5 раундов по 6 очков максимум + финал до 7 очков.
export const MAX_MATCH_POINTS = 5 * 6 + 7;

export const seasonOf = (t = Date.now()) => new Date(t).toISOString().slice(0, 7);
// Первый момент следующего сезона.
export function seasonEnds(season) {
  const [y, m] = season.split('-').map(Number);
  return Date.UTC(y, m, 1);
}

// Звания за рейтинг тренировок: средний матч приносит 15–25 очков.
export const BOT_RANKS = [
  { points: 0, title: 'Дебютант' },
  { points: 100, title: 'Любитель' },
  { points: 300, title: 'Полупрофи' },
  { points: 600, title: 'Профессионал' },
  { points: 1000, title: 'Звезда' },
  { points: 2000, title: 'Легенда' },
];

// Достижения считаются по истории тренировок: rows — [{level, player_points, bot_points}] в порядке игры.
const ACHIEVEMENTS = [
  { id: 'first', title: 'Первый свисток', desc: 'Сыграть матч с ботом', goal: 1, value: s => s.games },
  ...BOT_RANKS.slice(1).map(r => ({ id: `rank${r.points}`, title: r.title, desc: `Набрать ${r.points} очков в рейтинге тренировок`,
    goal: r.points, value: s => s.points })),
  { id: 'big', title: 'Разгром', desc: 'Набрать 30 очков за один матч', goal: 30, value: s => s.best },
  { id: 'hard', title: 'Сильнее машины', desc: 'Обыграть бота на тяжёлом уровне', goal: 1, value: s => s.winsByLevel.hard },
  { id: 'all', title: 'Универсал', desc: 'Обыграть бота на каждом уровне', goal: 3,
    value: s => Object.values(s.winsByLevel).filter(Boolean).length },
  { id: 'streak', title: 'Серия', desc: 'Выиграть у бота 5 матчей подряд', goal: 5, value: s => s.bestStreak },
  { id: 'marathon', title: 'Марафонец', desc: 'Сыграть 50 матчей с ботом', goal: 50, value: s => s.games },
];

export function botRating(rows) {
  const s = { games: rows.length, points: 0, best: 0, winsByLevel: { easy: 0, medium: 0, hard: 0 }, bestStreak: 0 };
  let streak = 0;
  for (const r of rows) {
    s.points += r.player_points;
    s.best = Math.max(s.best, r.player_points);
    if (r.player_points > r.bot_points) { s.winsByLevel[r.level]++; s.bestStreak = Math.max(s.bestStreak, ++streak); }
    else streak = 0;
  }
  const rankIdx = BOT_RANKS.findLastIndex(r => s.points >= r.points);
  const next = BOT_RANKS[rankIdx + 1] || null;
  return {
    points: s.points, games: s.games, best: s.best,
    rank: BOT_RANKS[rankIdx].title,
    next: next && { title: next.title, points: next.points },
    achievements: ACHIEVEMENTS.map(a => {
      const v = a.value(s);
      return { id: a.id, title: a.title, desc: a.desc, goal: a.goal, progress: Math.min(v, a.goal), done: v >= a.goal };
    }),
  };
}
