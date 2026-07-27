#!/usr/bin/env bash
set -euo pipefail

cd "$(dirname "$0")/.."

OUT="${1:-dist/sapphire}"
TARGET="${2:-}"
CHANNEL="${SAPPHIRE_CHANNEL:-source}"
COMMIT="${SAPPHIRE_COMMIT:-$(git rev-parse --short=7 HEAD 2>/dev/null || true)}"

args=(build src/index.ts --compile
  --define "SAPPHIRE_CHANNEL=\"$CHANNEL\""
  --define "SAPPHIRE_COMMIT=\"$COMMIT\""
  --outfile "$OUT")
[ -n "$TARGET" ] && args+=(--target "$TARGET")

bun "${args[@]}"
