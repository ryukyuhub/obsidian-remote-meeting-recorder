#!/bin/sh
# =====================================================================
# マイクのノイズ除去（native/sysrec/mic_denoise.c）のテスト: npm run test:dsp
#
#   sh test/mic-denoise.sh           … テストを実行
#   sh test/mic-denoise.sh cli [ch]  … 標準入力の float32 PCM（48kHz・インターリーブ）を
#                                       処理して標準出力へ（試聴・文字起こし比較用）
#
# macOS でなくても動く。コンパイラは CC で差し替えられる（"zig cc" のような空白入りも可）。
# 手元に無ければ docker で実行できる:
#   docker run --rm --network none -v "$PWD":/w -w /w node:20 sh test/mic-denoise.sh
#
# SAN=address,undefined を付けるとサニタイザつきで実行する（速度の計測は省く）。docker で
# ASan が起動しないときは --security-opt seccomp=unconfined を付け、setarch -R 経由で実行する。
#
# ビルド物は一時ディレクトリに置き、リポジトリには何も残さない。
# =====================================================================
set -eu
cd "$(dirname "$0")/.."
CC="${CC:-cc}"
SRC=native/sysrec
RNN="$SRC/vendor/rnnoise"
if [ -n "${SAN:-}" ]; then
  FLAGS="-O1 -g -fsanitize=$SAN -fno-sanitize-recover=all -DMIC_DENOISE_SANITIZED"
else
  FLAGS="-O3"
fi

if ! command -v "${CC%% *}" >/dev/null 2>&1; then
  echo "[test:dsp] スキップ: C コンパイラ（$CC）がありません" >&2
  # cli は出力を使う呼び出しなので、黙って成功にしない
  if [ "${1:-}" = cli ]; then exit 1; fi
  exit 0
fi

WORK="$(mktemp -d "${TMPDIR:-/tmp}/rmr-mic-denoise.XXXXXX")"
trap 'rm -rf "$WORK"' EXIT
trap 'exit 1' HUP INT TERM

# 以下、$CC と $FLAGS は空白区切りの複数語を許すため、意図して引用符を付けない。
# shellcheck disable=SC2086
build_fake() {
  $CC $FLAGS -Wall -Wextra -DMIC_DENOISE_FAKE -I"$RNN/include" test/mic-denoise.c -lm -o "$WORK/fake"
}

# 各ソースを並列にコンパイルしてリンクする。RNNoise 側の警告は上流のものなので出さない。
# shellcheck disable=SC2086
build_real() {
  pids=""
  for c in "$RNN"/src/*.c; do
    $CC $FLAGS -w -DDISABLE_DEBUG_FLOAT -I"$RNN/include" -I"$RNN/src" \
      -c "$c" -o "$WORK/$(basename "$c" .c).o" &
    pids="$pids $!"
  done
  for c in "$SRC/mic_denoise.c" test/mic-denoise.c; do
    $CC $FLAGS -Wall -Wextra -I"$RNN/include" -c "$c" -o "$WORK/$(basename "$c" .c).o" &
    pids="$pids $!"
  done
  for p in $pids; do wait "$p"; done
  $CC $FLAGS "$WORK"/*.o -lm -o "$WORK/real"
}

if [ "${1:-}" = cli ]; then
  build_real
  "$WORK/real" cli "${2:-1}"
  exit
fi

build_fake &
fake_pid=$!
build_real
wait "$fake_pid"

status=0
echo "[test:dsp] 偽 RNNoise（遅延だけの恒等処理）${SAN:+ SAN=$SAN}"
"$WORK/fake" || status=1
echo "[test:dsp] 本物の RNNoise${SAN:+ SAN=$SAN}"
"$WORK/real" || status=1
if [ "$status" = 0 ]; then echo "[test:dsp] すべて成功"; else echo "[test:dsp] 失敗があります" >&2; fi
exit "$status"
