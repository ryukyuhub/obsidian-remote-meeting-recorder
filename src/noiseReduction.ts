/**
 * マイクのノイズリダクションの設定（Issue #13）。obsidian 非依存の純粋モジュール。
 * macOS は sysrec（`--mic-denoise`）、Windows は Chromium（getUserMedia の noiseSuppression）が処理する。
 * 表示名と説明文は録音ビューと設定画面で共用するため、ここにだけ置く。
 */

/**
 * OS ごとに既定値が違うのでキーを分ける。saveSettings() は既定値を混ぜた全設定を書き戻すため、
 * 1 キーだと Windows で保存した値が Vault の同期で macOS に渡り、勝手にオンになる。
 */
export interface MicNoiseReductionSettings {
  /** macOS でマイクのノイズリダクションを掛けるか */
  micNoiseReductionMac: boolean;
  /** Windows でマイクのノイズリダクションを掛けるか */
  micNoiseReductionWin: boolean;
}

/** 既定値は、この設定が無かった頃の動作と同じ（macOS は処理なし・Windows は常に有効）。 */
export const DEFAULT_MIC_NOISE_REDUCTION: Readonly<MicNoiseReductionSettings> = {
  micNoiseReductionMac: false,
  micNoiseReductionWin: true,
};

export function getMicNoiseReduction(s: MicNoiseReductionSettings, isWindows: boolean): boolean {
  return isWindows ? s.micNoiseReductionWin : s.micNoiseReductionMac;
}

/** 実行中の OS のキーだけを書き換える。 */
export function setMicNoiseReduction(
  s: MicNoiseReductionSettings,
  isWindows: boolean,
  on: boolean
): void {
  if (isWindows) s.micNoiseReductionWin = on;
  else s.micNoiseReductionMac = on;
}

export const MIC_NOISE_REDUCTION_LABEL = "マイクのノイズリダクション";

/** 録音ビューの行ラベル（ラベル列は 7 文字幅なので短くし、正式名は説明文に書く）。 */
export const MIC_NOISE_REDUCTION_SHORT_LABEL = "ノイズ低減";

/** 録音ビューのチェックボックスに添える説明文。 */
export const MIC_NOISE_REDUCTION_HINT = `${MIC_NOISE_REDUCTION_LABEL}（相手の声には掛かりません・変更は次の録音から）`;

/** 設定画面の説明文。 */
export function micNoiseReductionDescription(isWindows: boolean): string {
  const desc =
    "空調などの環境ノイズを録音中に減らします。マイクのみに掛かり、相手の声には掛かりません。" +
    "変更は次の録音から反映されます。";
  if (isWindows) return desc;
  // 雑音より小さい声は、除去そのもので弱くなる（実測で雑音より 7dB 小さい声が約 32dB 低下）。
  return (
    `${desc}雑音より小さい声は、一緒に弱くなることがあります。` +
    "対応した版の sysrec が必要です（診断で確認できます）。"
  );
}
