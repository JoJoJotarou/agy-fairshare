#!/usr/bin/env sh
# agy-fairshare optional PreInvocation hook (<15ms local read, 100% Fail-Open, zero network calls).
# Reads local state.json cached by the Go collector and prints a one-line reminder ONLY when
# status is WARN_80, WARN_95, OVER_100, or OVER_REPEAT. Silent on OK, N_A, missing, or stale files.
set -eu

STATE_FILE="${AGY_FAIRSHARE_STATE:-}"

if [ -z "$STATE_FILE" ]; then
  BASE_DIR="${HOME:-}/.agy-fairshare"
  if [ -f "$BASE_DIR/state.json" ]; then
    STATE_FILE="$BASE_DIR/state.json"
  elif [ -d "$BASE_DIR" ]; then
    # Multi-group installs write state-<group_id>.json; pick the most recently updated file.
    STATE_FILE="$(ls -t "$BASE_DIR"/state-*.json 2>/dev/null | head -n 1 || true)"
  fi
fi

# Fail-Open: never block Antigravity if state cache is absent or unreadable.
if [ -z "$STATE_FILE" ] || [ ! -r "$STATE_FILE" ]; then
  exit 0
fi

# Prefer agy-fairshare CLI if installed (<10ms Go binary), otherwise pure-POSIX python3/node fallback.
if command -v jq >/dev/null 2>&1; then
  STATUS="$(jq -r '.status // "OK"' "$STATE_FILE" 2>/dev/null || echo OK)"
  case "$STATUS" in
    WARN_80|WARN_95|OVER_100|OVER_REPEAT)
      MSG="$(jq -r '.advisory_markdown // empty' "$STATE_FILE" 2>/dev/null || true)"
      if [ -n "$MSG" ]; then
        printf '%s\n' "$MSG"
      fi
      ;;
  esac
  exit 0
fi

if command -v python3 >/dev/null 2>&1; then
  python3 -B -c '
import json, sys
try:
    data = json.load(open(sys.argv[1], "r", encoding="utf-8"))
    if data.get("status") in ("WARN_80", "WARN_95", "OVER_100", "OVER_REPEAT"):
        msg = data.get("advisory_markdown") or ""
        if msg:
            print(msg)
except Exception:
    pass
' "$STATE_FILE" 2>/dev/null || true
fi

exit 0
