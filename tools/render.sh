#!/bin/bash
# Render what the deck would show right now, every T4-S3 screen, as PNGs in out/t4s3/.
#   bash tools/render.sh [--sample-usage]
# Needs Zig (winget install zig.zig, user scope) and ffmpeg; builds agents-deck's sim/render.cpp.
set -euo pipefail
cd "$(dirname "$0")/.."
DECK=../agents-deck/firmware/panel-core
ZIG=$(command -v zig || ls "$LOCALAPPDATA"/Microsoft/WinGet/Packages/zig.zig_*/zig-*/zig.exe | head -1)
node tools/deck-state.mjs out/state.json "$@"
"$ZIG" c++ -std=c++17 -O1 -I$DECK/src -I$DECK/../deck-link/src -I$DECK/../deck-link/src/proto \
  -DPANEL_MAX_AGENTS=16 -DPANEL_OPTION_LABEL=96 $DECK/sim/render.cpp -o out/render.exe
rm -rf out/t4s3 && mkdir -p out/t4s3
out/render.exe out/state.json out/t4s3 0 t4s3
for f in out/t4s3/*.ppm; do ffmpeg -loglevel error -y -i "$f" "${f%.ppm}.png" && rm "$f"; done
echo "screens: $(ls out/t4s3/*.png | wc -l) in out/t4s3/ (home.png, open-NN.png per tile)"
