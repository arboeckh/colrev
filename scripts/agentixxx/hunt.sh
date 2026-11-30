#!/usr/bin/env bash
# Hunts bugs of the agentixxx preview: starts scripts/agentixxx/preview.sh as a fresh machine
# has it (no ~/.colrev, refresh.sh's git identity), with the e2e suite's fake GitHub, behind a
# stand-in for the gateway and Cloudflare, and drives it in Chrome (electron-app/e2e/preview).
# Needs no GitHub sign-in. Linux, with port 5173 free: in a run's VM or a workbench whose
# preview is stopped. Arguments go to Playwright, e.g. `-g restart`.
set -euo pipefail
cd "$(dirname "$0")/../.."
if (exec 3<>/dev/tcp/127.0.0.1/5173) 2>/dev/null; then
  echo "hunt: port 5173 is taken: stop the preview running here first" >&2
  exit 1
fi
export VIRTUAL_ENV="$PWD/.venv" PATH="$PWD/.venv/bin:$PATH"
cd electron-app
exec pnpm exec playwright test --project=preview "$@"
