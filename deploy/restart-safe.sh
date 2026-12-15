#!/usr/bin/env bash
# Выпуск изменений «Триквиза» на сервере, без GitHub:
# тесты → проверка идущих матчей → перезапуск службы → проверка /health.
#
# Запуск от root:
#   bash /opt/tri-kluba/deploy/restart-safe.sh             # тесты + безопасный рестарт
#   bash /opt/tri-kluba/deploy/restart-safe.sh --force     # рестарт даже во время матчей
#   bash /opt/tri-kluba/deploy/restart-safe.sh --no-tests  # без прогона тестов
#
# Для правок только в app/web/* и index.html скрипт не нужен: сервер раздаёт
# эти файлы с диска на каждый запрос. Если меняли app.js или style.css,
# поднимите ?v= в app/web/index.html — иначе браузер до часа держит кэш.

set -euo pipefail

APP_DIR=${APP_DIR:-/opt/tri-kluba}
ENV_FILE=${ENV_FILE:-/etc/tri-kluba.env}
SERVICE=${SERVICE:-tri-kluba}
TESTS_LOG=${TESTS_LOG:-/tmp/tri-kluba-tests.log}
PORT=$(sed -n 's/^PORT=\([0-9]\{1,5\}\).*/\1/p' "$ENV_FILE" 2>/dev/null | tail -n 1 || true)
PORT=${PORT:-8080}

usage() {
  cat <<'USAGE'
Выпуск изменений «Триквиза» на сервере.

  bash restart-safe.sh             тесты, проверка матчей, рестарт, проверка /health
  bash restart-safe.sh --force     рестарт даже во время матчей (они оборвутся)
  bash restart-safe.sh --no-tests  без прогона тестов
  bash restart-safe.sh --help      эта справка

Коды выхода: 0 — готово, 1 — тесты/здоровье подвели, 2 — идут матчи, 64 — плохой параметр.
USAGE
}

FORCE=0
RUN_TESTS=1
for arg in "$@"; do
  case "$arg" in
    --force) FORCE=1 ;;
    --no-tests) RUN_TESTS=0 ;;
    -h|--help) usage; exit 0 ;;
    *)
      printf 'Неизвестный параметр: %s (справка: %s --help)\n' "$arg" "$0" >&2
      exit 64 ;;
  esac
done

log() { printf '==> %s\n' "$*"; }
die() { printf 'Ошибка: %s\n' "$*" >&2; exit 1; }

[ "$(id -u)" = 0 ] || die "запустите от root: sudo bash $0"
[ -f "$APP_DIR/app/package.json" ] || die "не нашёл игру в $APP_DIR (нет $APP_DIR/app/package.json)"
command -v node >/dev/null 2>&1 || die "node не найден в PATH"

match_count() {
  local json
  json=$(curl -fsS --max-time 3 "http://127.0.0.1:$PORT/status" 2>/dev/null) || { printf ''; return 0; }
  sed -n 's/.*"matches":\([0-9]\{1,5\}\).*/\1/p' <<<"$json"
}

if [ "$RUN_TESTS" = 1 ]; then
  log "Тесты (журнал: $TESTS_LOG)"
  # Токен бота убираем из окружения: иначе тестовые серверы поднимут второго бота
  # и будут перехватывать обновления у работающей игры.
  if ! ( cd "$APP_DIR/app" && env -u BOT_TOKEN -u APP_SHORT_NAME TEST_FAST=1 \
         timeout 180 node --test >"$TESTS_LOG" 2>&1 ); then
    printf 'Тесты не прошли — рестарт отменён. Последние строки журнала:\n' >&2
    tail -n 25 "$TESTS_LOG" >&2 || true
    exit 1
  fi
  log "Тесты прошли"
fi

matches=$(match_count)
if [ -n "$matches" ] && [ "$matches" != 0 ]; then
  if [ "$FORCE" = 1 ]; then
    log "Идут матчи ($matches): перезапускаю по --force, они оборвутся"
  else
    printf 'Идут матчи (%s). Рестарт отменён, чтобы не оборвать игру.\n' "$matches" >&2
    printf 'Повторите позже или запустите с --force.\n' >&2
    exit 2
  fi
elif [ -z "$matches" ]; then
  log "Служба не ответила на /status — перезапускаю как есть"
else
  log "Матчей нет"
fi

log "Перезапуск службы $SERVICE"
systemctl restart "$SERVICE"

ok=0
for _ in $(seq 1 20); do
  if curl -fsS --max-time 2 "http://127.0.0.1:$PORT/health" >/dev/null 2>&1; then ok=1; break; fi
  sleep 0.5
done

if [ "$ok" != 1 ]; then
  printf 'Служба не ответила на /health. Журнал:\n' >&2
  journalctl -u "$SERVICE" -n 40 --no-pager >&2 || true
  exit 1
fi

log "Готово: обновление выпущено, игра работает"
