#!/usr/bin/env sh
# agy-fairshare Antigravity PreInvocation hook (<50ms local read, 100% Fail-Open, zero network calls).
# Invokes `agy-fairshare hook pre-invocation` to record per-turn account markers and inject quota advisories.
set -u

BIN="$(command -v agy-fairshare 2>/dev/null || true)"
if [ -z "$BIN" ] && [ -x "${HOME:-}/.local/bin/agy-fairshare" ]; then
  BIN="${HOME:-}/.local/bin/agy-fairshare"
fi

if [ -n "$BIN" ] && [ -x "$BIN" ]; then
  if "$BIN" hook pre-invocation 2>/dev/null; then
    exit 0
  fi
fi

printf '{}\n'
exit 0
