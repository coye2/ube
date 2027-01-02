#!/usr/bin/env bash
# Copies a fresh gamecube-webgpu build into public/web/next, adds Ube's disc-read counter,
# regenerates core/ube-core.patch and bumps the service worker's ENGINE name.
# Usage: tools/install-core.sh /path/to/gamecube-webgpu
set -euo pipefail
GCW=${1:?path to gamecube-webgpu}
HERE=$(cd "$(dirname "$0")/.." && pwd)
NEXT="$HERE/public/web/next"
cp "$GCW/web/dolphin.wasm" "$NEXT/dolphin.wasm"
python3 - "$GCW/web/dolphin.js" "$NEXT/dolphin.js" <<'PY'
import sys
src, dst = sys.argv[1:]
s = open(src).read()
old = 'var ab=WORKERFS.reader.readAsArrayBuffer(chunk);buffer.set(new Uint8Array(ab),offset);'
new = ('var ud=globalThis.ubeDisc||(globalThis.ubeDisc={reads:0,bytes:0,busy:0,maxMs:0});ud.busy=performance.now();'
       'var ab=WORKERFS.reader.readAsArrayBuffer(chunk);var udt=performance.now()-ud.busy;ud.busy=0;ud.reads++;'
       'ud.bytes+=chunk.size;if(udt>ud.maxMs)ud.maxMs=udt;buffer.set(new Uint8Array(ab),offset);')
assert s.count(old) == 1, 'disc read code not found'
open(dst, 'w').write(s.replace(old, new))
PY
# Ube's own changes only: src/ plus the Dolphin files Ube touches (gamecube-webgpu's patches/ are not repeated)
# (the Dolphin part applies inside vendor/dolphin: git -C vendor/dolphin apply)
( cd "$GCW" && git diff -- src; cd vendor/dolphin && git diff -- \
  Source/Core/Core/HW/DVD/DVDInterface.h Source/Core/Core/HW/ProcessorInterface.cpp Source/Core/Core/HW/ProcessorInterface.h \
  Source/Core/VideoCommon/PixelEngine.h ) > "$HERE/core/ube-core.patch"
n=$(grep -o "ube-engine-gcw-833644c-ube[0-9]*" "$HERE/public/sw.js" | grep -o "[0-9]*$")
sed -i "s/ube-engine-gcw-833644c-ube$n/ube-engine-gcw-833644c-ube$((n+1))/" "$HERE/public/sw.js"
echo "core installed, engine ube$((n+1))"
