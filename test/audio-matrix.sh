#!/bin/bash
# =====================================================================
# 実音声ゴールデンテスト（macOS ローカル専用）: npm run test:audio
#
# なにを検証するか（fake-binary E2E が見ていない層）:
#   1. 実バイナリ sysrec で AutoGain × 手動ミキサー × source の 9 通りを実録音し、
#      プラグインと同じ仕上げ（single→normalize / both→mix）を通した最終ファイルが
#      目標ラウドネス（-14 dBFS 近傍）に収まること。
#   2. 録音中に既定出力デバイスを切り替えても、システム音の取り込みが追従して
#      続くこと（2026-07-24 の実障害の回帰テスト）。
#   3. マイクのノイズリダクション（--mic-denoise）がノイズだけを下げて声を残し、
#      取りこぼしの誤判定（無音の挟み込み）を起こさないこと。
#
# 実行上の注意:
#   - トーンを実再生し、音量・既定出力デバイスを一時的に変更する（終了時に復元）。
#   - 実行中はこの Mac で音声を使わないこと（会議・音楽の最中に走らせない）。
#   - CI では動かない（音声再生が必要）。リリース前にローカルで回す用。
# =====================================================================
set -u
cd "$(dirname "$0")/.."
BIN=./native/sysrec/sysrec
TOOLS_SRC=test/tools/switch-out.swift
WORK="$(mktemp -d "${TMPDIR:-/tmp}/rmr-audio-matrix.XXXXXX")"
SWITCH="$WORK/switch-out"
PASS=0; FAIL=0

say_result() { # $1=ok|ng $2=label $3=detail
  if [ "$1" = ok ]; then PASS=$((PASS+1)); printf "  \033[32m✓\033[0m %s %s\n" "$2" "$3";
  else FAIL=$((FAIL+1)); printf "  \033[31m✗ %s %s\033[0m\n" "$2" "$3"; fi
}

# ---- 前提チェック --------------------------------------------------
[ "$(uname)" = "Darwin" ] || { echo "macOS 専用です"; exit 1; }
for c in ffmpeg ffprobe afplay say swiftc; do
  command -v "$c" >/dev/null || { echo "$c が必要です"; exit 1; }
done
[ -x "$BIN" ] || { echo "sysrec がありません。先に: npm run build-sysrec"; exit 1; }
"$BIN" --version >/dev/null 2>&1 || { echo "sysrec が --version に応答しません（古い？）"; exit 1; }

# ---- 環境の保存と復元 ----------------------------------------------
swiftc -O "$TOOLS_SRC" -o "$SWITCH" 2>/dev/null || { echo "switch-out のビルドに失敗"; exit 1; }
ORIG_VOL=$(osascript -e 'output volume of (get volume settings)')
ORIG_OUT=$("$SWITCH" current || true)
restore() {
  osascript -e "set volume output volume $ORIG_VOL" >/dev/null 2>&1
  [ -n "$ORIG_OUT" ] && "$SWITCH" "$ORIG_OUT" >/dev/null 2>&1
  rm -rf "$WORK"
}
trap restore EXIT INT TERM

echo "⚠ トーンを再生し、音量と既定出力を一時変更します（終了時に復元）。3 秒後に開始…"
sleep 3

# マトリクスは内蔵スピーカー基準で行う（mic ケースはスピーカーの音をマイクが拾う前提。
# BT イヤホンが既定だとマイクに音が届かず、レベル検証にならないため）。
"$SWITCH" "BuiltInSpeakerDevice" >/dev/null 2>&1 || true
osascript -e 'set volume output volume 35' >/dev/null

# 検証済みレベルのトーン（aevalsrc: mean -23dBFS / ffmpeg の sine フィルタは -21dB しか出ないので使わない）
ffmpeg -v error -f lavfi -i "aevalsrc=0.1414*sin(2*PI*440*t):d=8:s=48000" -ac 2 -c:a pcm_s16le "$WORK/tone.wav" -y

# mic 系ケースは内蔵マイクに固定する。BT イヤホン接続中は既定入力がイヤホン側マイクへ
# 移り、スピーカーのトーンを拾えず環境依存で落ちるため（テストの対象は DSP であって
# OS のデバイス選択ではない）。sysrec は録音中だけ既定入力を切替えて復元する（Issue #1）。
MIC_UID=""
if "$BIN" list-devices 2>/dev/null | grep -q "BuiltInMicrophoneDevice"; then
  MIC_UID="BuiltInMicrophoneDevice"
fi

mean_of() { # $1=file [$2=ss $3=t] → mean dBFS（数値のみ）
  # macOS 同梱 bash 3.2 は set -u で空配列の展開がエラーになるため ${arr[@]+...} で守る
  local args=()
  [ $# -ge 3 ] && args=(-ss "$2" -t "$3")
  ffmpeg -hide_banner -nostats ${args[@]+"${args[@]}"} -i "$1" -af volumedetect -f null - 2>&1 \
    | grep -o 'mean_volume: [-0-9.]*' | awk '{print $2}'
}

in_range() { # $1=val $2=min $3=max
  awk -v v="$1" -v lo="$2" -v hi="$3" 'BEGIN{exit !(v>=lo && v<=hi)}'
}

# ---- 1) レベルマトリクス（9 ケース）--------------------------------
# $1=label $2=source $3=agc $4=manual $5=sysgain $6=micgain $7=min $8=max
run_case() {
  local label="$1" source="$2" agc="$3" manual="$4" sg="$5" mg="$6" lo="$7" hi="$8"
  local base="$WORK/$label" out="$WORK/$label.m4a"
  local args=(--out "$out" --source "$source" --samplerate 24000 --channels 1
              --agc "$agc" --status-file "$base.status" --pidfile "$base.pid"
              --mic-gate -34 --sys-gate -48)
  [ "$manual" = on ] && args+=(--manual on --system-gain "$sg" --mic-gain "$mg")
  [ "$source" != system ] && [ -n "$MIC_UID" ] && args+=(--mic-device "$MIC_UID")
  : > "$base.status"
  "$BIN" "${args[@]}" 1>/dev/null 2>"$base.log" &
  local pid=$!
  sleep 1
  afplay "$WORK/tone.wav" >/dev/null 2>&1 &
  local ap=$!
  sleep 6
  kill -TERM "$pid" 2>/dev/null; wait "$pid" 2>/dev/null; kill "$ap" 2>/dev/null

  # プラグインの停止時仕上げを再現（single/rescue→normalize・both→mix --normalize on）
  if [ "$source" = both ]; then
    if [ -s "$base.sys.m4a" ] && [ -s "$base.mic.m4a" ]; then
      "$BIN" mix --in "$base.sys.m4a" --in "$base.mic.m4a" --out "$out" \
             --agc "$agc" --normalize on --channels 1 --samplerate 24000 >/dev/null 2>&1
    fi
  else
    "$BIN" normalize --in "$out" --out "$out.norm" >/dev/null 2>&1
    local rc=$?
    if [ $rc -eq 0 ]; then mv "$out.norm" "$out"; else rm -f "$out.norm"; fi
    # rc=3（変更不要）は元ファイルのまま＝正しい挙動
  fi

  if [ ! -s "$out" ]; then say_result ng "$label" "(出力ファイルなし)"; return; fi
  local mv; mv=$(mean_of "$out")
  if [ -z "$mv" ]; then say_result ng "$label" "(計測不能)"; return; fi
  if in_range "$mv" "$lo" "$hi"; then say_result ok "$label" "(mean ${mv} dBFS)";
  else say_result ng "$label" "(mean ${mv} dBFS / 期待 [${lo}, ${hi}])"; fi
}

echo
echo "[1] レベルマトリクス（目標 -14 dBFS 近傍・トーン再生 6 秒録音 × 9）"
#         label               source  agc manual sg mg   min    max
run_case "sys_agc-on"         system  on  off    0  0   -18    -10
run_case "sys_agc-off"        system  off off    0  0   -18    -10
run_case "sys_manual+6dB"     system  off on     6  0   -18    -10
run_case "mic_agc-on"         mic     on  off    0  0   -20    -8
run_case "mic_agc-off"        mic     off off    0  0   -20    -8
run_case "mic_manual+6dB"     mic     off on     0  6   -20    -8
run_case "both_agc-on"        both    on  off    0  0   -18    -10
run_case "both_agc-off"       both    off off    0  0   -18    -10
run_case "both_manual_0dB"    both    off on     0  0   -18    -10

# ---- 2) デバイス切替の追従（2026-07-24 の実障害の回帰）--------------
echo
echo "[2] 録音中の既定出力デバイス切替 → システム音が追従して録れ続ける"
OTHER=$("$SWITCH" | grep -v '^\*' | grep -v BuiltInSpeakerDevice | head -1 | sed 's/.*\[\(.*\)\]/\1/')
if [ -z "$OTHER" ]; then
  echo "  - スキップ: 内蔵スピーカー以外の出力デバイスが無い（切替テスト不可）"
else
  # 別デバイス（例: BT イヤホン）で録音を開始 → 内蔵スピーカーへ切替 → トーン再生。
  # 「切替後の音が録れているか」だけを検証する（切替前の BT はアイドル状態次第で不安定なため）。
  "$SWITCH" "$OTHER" >/dev/null 2>&1
  sleep 0.5
  base="$WORK/devswitch"; out="$base.m4a"; : > "$base.status"
  "$BIN" --out "$out" --source system --samplerate 48000 --channels 1 --agc off \
         --status-file "$base.status" --pidfile "$base.pid" 1>/dev/null 2>"$base.log" &
  pid=$!
  sleep 2
  "$SWITCH" "BuiltInSpeakerDevice" >/dev/null 2>&1
  sleep 1.5
  afplay "$WORK/tone.wav" >/dev/null 2>&1 &
  ap=$!
  sleep 5
  kill -TERM "$pid" 2>/dev/null; wait "$pid" 2>/dev/null; kill "$ap" 2>/dev/null

  if grep -q "再接続" "$base.log"; then
    say_result ok "rebuild-log" "(sysrec が出力デバイス変更に追従した)"
  else
    say_result ng "rebuild-log" "(再接続ログなし: $(cat "$base.log" | head -1))"
  fi
  post=$(mean_of "$out" 4 3.5)
  if [ -n "$post" ] && in_range "$post" -35 0; then
    say_result ok "post-switch-audio" "(切替後の区間 mean ${post} dBFS)"
  else
    say_result ng "post-switch-audio" "(切替後の区間 mean ${post:-計測不能} dBFS / 期待 > -35)"
  fi
fi

# ---- 3) マイクのノイズリダクション（Issue #13）----------------------
# トーンはノイズとして消され得るため、読み上げ音声＋雑音を使う。
# 音源は「雑音だけ 5 秒 → 雑音＋読み上げ」。録音の先頭と再生の先頭は 1 秒前後ずれるので、
# 雑音区間は 2.5〜4.5 秒、読み上げ区間は 7.5〜10.5 秒の、余裕を持たせた範囲で測る。
echo
echo "[3] マイクのノイズリダクション（雑音＋読み上げを 12 秒録音 × 4）"

# $1=label $2=on|off $3=samplerate $4=channels
record_denoise() {
  local base="$WORK/$1"
  local args=(--out "$base.m4a" --source mic --samplerate "$3" --channels "$4"
              --agc off --mic-gate off --status-file "$base.status" --pidfile "$base.pid")
  [ "$2" = on ] && args+=(--mic-denoise on)
  [ -n "$MIC_UID" ] && args+=(--mic-device "$MIC_UID")
  : > "$base.status"
  "$BIN" "${args[@]}" 1>/dev/null 2>"$base.log" &
  local pid=$!
  sleep 1
  afplay "$WORK/speech-noise.wav" >/dev/null 2>&1 &
  local ap=$!
  sleep 11
  kill -TERM "$pid" 2>/dev/null; wait "$pid" 2>/dev/null; kill "$ap" 2>/dev/null
}

# オフの録音（$OFF_*）と比べる。$1=label $2=samplerate $3=channels
check_denoise() {
  local base="$WORK/$1" noise speech fmt
  if grep -q '"micDenoise":true' "$base.status"; then say_result ok "$1 started" "(micDenoise=true)";
  else say_result ng "$1 started" "(micDenoise=true の申告なし: $(head -1 "$base.log"))"; fi

  fmt=$(ffprobe -v error -select_streams a:0 -show_entries stream=sample_rate,channels \
        -of csv=p=0 "$base.m4a" 2>/dev/null)
  if [ "$fmt" = "$2,$3" ]; then say_result ok "$1 format" "($fmt)";
  else say_result ng "$1 format" "(${fmt:-計測不能} / 期待 $2,$3)"; fi

  noise=$(mean_of "$base.m4a" 2.5 2); speech=$(mean_of "$base.m4a" 7.5 3)
  if [ -z "$noise" ] || [ -z "$speech" ] || [ -z "$OFF_NOISE" ] || [ -z "$OFF_SPEECH" ]; then
    say_result ng "$1 level" "(計測不能)"; return
  fi
  if awk -v a="$noise" -v b="$OFF_NOISE" 'BEGIN{exit !(a <= b - 6)}'; then
    say_result ok "$1 noise" "(雑音 ${OFF_NOISE} → ${noise} dBFS)"
  else
    say_result ng "$1 noise" "(雑音 ${OFF_NOISE} → ${noise} dBFS / 期待 6dB 以上の低下)"
  fi
  if awk -v a="$speech" -v b="$OFF_SPEECH" 'BEGIN{exit !(a >= b - 6)}'; then
    say_result ok "$1 speech" "(読み上げ ${OFF_SPEECH} → ${speech} dBFS)"
  else
    say_result ng "$1 speech" "(読み上げ ${OFF_SPEECH} → ${speech} dBFS / 期待 低下 6dB 以内)"
  fi

  # 遅延ぶんを取りこぼしと誤認すると、短い録音でも必ず 1 回は無音で補完される。
  if ! grep -q "マイク: 取りこぼし" "$base.log"; then
    say_result ok "$1 padding" "(無音の補完なし)"
  elif [ "$OFF_PADDED" = 1 ]; then
    echo "  - 判定保留: $1 padding（オフの録音でも取りこぼしがあり、この環境では区別できない）"
  else
    say_result ng "$1 padding" "($(grep "マイク: 取りこぼし" "$base.log" | head -1))"
  fi
}

if ! "$BIN" --version | grep -q '"mic-denoise"'; then
  say_result ng "denoise-feature" "(--version に mic-denoise がない＝古い sysrec。npm run build-sysrec で作り直す)"
elif ! say -o "$WORK/speech.aiff" "1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14, 15, 16, 17, 18, 19, 20" \
  || ! ffmpeg -v error -i "$WORK/speech.aiff" -f lavfi -i "anoisesrc=d=20:c=pink:a=0.15:r=48000:s=1" \
       -filter_complex "[0:a]aresample=48000,adelay=5000:all=1[s];[1:a][s]amix=inputs=2:duration=first:normalize=0[m]" \
       -map "[m]" -t 20 -c:a pcm_s16le "$WORK/speech-noise.wav" -y; then
  say_result ng "denoise-fixture" "(音源を作れない)"
else
  record_denoise denoise_off off 48000 1
  OFF_NOISE=$(mean_of "$WORK/denoise_off.m4a" 2.5 2)
  OFF_SPEECH=$(mean_of "$WORK/denoise_off.m4a" 7.5 3)
  OFF_PADDED=0; grep -q "マイク: 取りこぼし" "$WORK/denoise_off.log" && OFF_PADDED=1
  # 48000 は素通し、24000 / 16000 はノイズ除去の後にレート変換が入る経路。
  record_denoise denoise_on_48k_mono on 48000 1;   check_denoise denoise_on_48k_mono 48000 1
  record_denoise denoise_on_24k_mono on 24000 1;   check_denoise denoise_on_24k_mono 24000 1
  record_denoise denoise_on_16k_stereo on 16000 2; check_denoise denoise_on_16k_stereo 16000 2
fi

echo
echo "=== audio-matrix: $PASS passed, $FAIL failed ==="
[ $FAIL -eq 0 ]
