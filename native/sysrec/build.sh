#!/bin/sh
# sysrec ビルドスクリプト（macOS / Core Audio プロセスタップ + AVAudioEngine）
#
#   sh build.sh            … ビルド + ad-hoc 署名 → ./sysrec
#
# 署名は TCC（マイク/オーディオ録音）権限を安定させるための ad-hoc 署名。
set -e
cd "$(dirname "$0")"

OUT="${1:-sysrec}"

# 版数は manifest.json を単一の真実の源にして生成する。手書き定数だと更新を忘れ、
# 「sysrec を取得」で入れ替えても doctor の表示が変わらず、更新できたか判別できない。
VERSION=$(sed -n 's/.*"version"[[:space:]]*:[[:space:]]*"\([^"]*\)".*/\1/p' ../../manifest.json | head -1)
if [ -z "$VERSION" ]; then
  echo "[sysrec] manifest.json から version を取得できません" >&2
  exit 1
fi
echo "[sysrec] version = $VERSION (manifest.json)"
cat > Version.generated.swift <<EOF
// 自動生成（build.sh が manifest.json から書き出す）。手で編集しない。
let sysrecVersion = "$VERSION"
EOF

# マイクのノイズ除去（C）。RNNoise は重みの表が約 5MB あるため並列にコンパイルする。
# 前回の残りをリンクしないよう作り直し、1 つでも失敗したら全体を失敗させる
# （まとめて wait すると個々の終了コードが捨てられるので、1 つずつ待つ）。
echo "[sysrec] compiling C (RNNoise)"
RNN=vendor/rnnoise
rm -rf build
mkdir -p build
OBJS=""
PIDS=""
for c in mic_denoise.c "$RNN"/src/*.c; do
  o="build/$(basename "$c" .c).o"
  clang -O3 -DDISABLE_DEBUG_FLOAT -I"$RNN/include" -I"$RNN/src" -c "$c" -o "$o" &
  PIDS="$PIDS $!"
  OBJS="$OBJS $o"
done
FAILED=0
for p in $PIDS; do wait "$p" || FAILED=1; done
if [ "$FAILED" -ne 0 ]; then
  echo "[sysrec] C のコンパイルに失敗しました" >&2
  exit 1
fi

echo "[sysrec] compiling -> $OUT"
# -swift-version 5: CLI 用途のため厳格な並行性チェックを緩める
# ソースは分割済み（sysrec.swift = 契約/キャプチャ/統括、DspKit = レベル処理、DeviceKit = デバイス）
# $OBJS は空白区切りの一覧なので引用符を付けない。
swiftc -O -swift-version 5 -parse-as-library \
  -import-objc-header mic_denoise.h \
  sysrec.swift DspKit.swift DeviceKit.swift Version.generated.swift $OBJS -o "$OUT" \
  -framework AVFoundation \
  -framework CoreMedia \
  -framework CoreAudio \
  -framework AudioToolbox

echo "[sysrec] codesign (ad-hoc)"
codesign --force --sign - --entitlements sysrec.entitlements "$OUT"

echo "[sysrec] done: $(cd "$(dirname "$OUT")" && pwd)/$(basename "$OUT")"
echo "[sysrec] 動作確認: ./$OUT --out /tmp/test.m4a --source system  (停止は Ctrl-C)"
