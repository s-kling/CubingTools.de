#!/usr/bin/env bash
set -Eeuo pipefail

SCRIPT_DIR="$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd)"
ROOT_DIR="$(cd -- "$SCRIPT_DIR/.." && pwd)"
PROD_SESSION="cubingtools-prod"
BETA_SESSION="cubingtools-beta"

if ! command -v screen >/dev/null 2>&1; then
    echo "Error: GNU Screen is required. Install it with your Linux package manager." >&2
    exit 1
fi

if ! command -v node >/dev/null 2>&1; then
    echo "Error: Node.js is required but was not found in PATH." >&2
    exit 1
fi

if [[ ! -f "$ROOT_DIR/backend/server.js" ]]; then
    echo "Error: backend/server.js not found under $ROOT_DIR." >&2
    exit 1
fi

session_exists() {
    screen -ls 2>/dev/null | grep -Fq ".$1"
}

start_session() {
    local session="$1"
    shift

    if session_exists "$session"; then
        echo "Screen session '$session' is already running."
        return
    fi

    screen -dmS "$session" bash -c 'root=$1; shift; cd "$root" || exit; exec node "$@"' \
        bash "$ROOT_DIR" backend/server.js "$@"
    echo "Started Screen session '$session'."
}

stop_session() {
    local session="$1"

    if session_exists "$session"; then
        screen -S "$session" -X quit
        echo "Stopped Screen session '$session'."
    else
        echo "Screen session '$session' is not running."
    fi
}

case "${1:-start}" in
    start)
        start_session "$PROD_SESSION"
        start_session "$BETA_SESSION" --beta
        ;;
    restart)
        stop_session "$PROD_SESSION"
        stop_session "$BETA_SESSION"
        start_session "$PROD_SESSION"
        start_session "$BETA_SESSION" --beta
        ;;
    stop)
        stop_session "$PROD_SESSION"
        stop_session "$BETA_SESSION"
        ;;
    status)
        for session in "$PROD_SESSION" "$BETA_SESSION"; do
            if session_exists "$session"; then
                echo "$session: running"
            else
                echo "$session: stopped"
            fi
        done
        ;;
    *)
        echo "Usage: $0 [start|restart|stop|status]" >&2
        exit 2
        ;;
esac
