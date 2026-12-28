#!/bin/bash
# Regenerate the hub's critter pixels from the firmware's drawing code.
#   bash tools/deck-sprites.sh <out.ts>   (my dashboard keeps it at src/lib/deck-sprites.ts)
set -euo pipefail
cd "$(dirname "$0")/.."
DECK=../agents-deck/firmware/panel-core
OUT=${1:?usage: bash tools/deck-sprites.sh <out.ts>}
ZIG=$(command -v zig || ls "$LOCALAPPDATA"/Microsoft/WinGet/Packages/zig.zig_*/zig-*/zig.exe | head -1)
mkdir -p out
"$ZIG" c++ -std=c++17 -O1 -I$DECK/src -I$DECK/../deck-link/src -I$DECK/../deck-link/src/proto \
  -DPANEL_MAX_AGENTS=16 -DPANEL_OPTION_LABEL=96 tools/deck-sprites.cpp -o out/deck-sprites.exe
out/deck-sprites.exe | tr -d '\r' > "$OUT"
echo "wrote $OUT ($(wc -c < "$OUT") bytes)"
