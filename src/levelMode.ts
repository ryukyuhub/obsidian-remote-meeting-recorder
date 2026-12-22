/**
 * 録音レベルの扱い（自動／手動／調整なし）。obsidian 非依存の純粋モジュール。
 * 設定・録音エンジンは従来どおり agc / manualMix の 2 値を使い、UI だけがこの 3 値で扱う（Issue #12）。
 * 表示名と説明文は録音ビューと設定画面で共用するため、ここにだけ置く。
 */
export type LevelMode = "auto" | "manual" | "none";

/** 表示順。 */
export const LEVEL_MODES: readonly LevelMode[] = ["auto", "manual", "none"];

export const LEVEL_MODE_LABELS: Readonly<Record<LevelMode, string>> = {
  auto: "自動",
  manual: "手動",
  none: "調整なし",
};

export const LEVEL_MODE_DESCRIPTIONS: Readonly<Record<LevelMode, string>> = {
  auto: "小さい声は上げ、大きい声は下げて、録音中に自動でそろえます",
  manual: "システム音とマイクをフェーダーで個別に調整します（自動調整は無効）",
  none: "録音中の自動調整はせず、仕上げで全体の音量だけそろえます",
};

/**
 * 録音ビューに出す説明文。Windows はマイク取得時に Chromium の自動音量調整が常に掛かる
 * （webCapture.ts の autoGainControl）ため、「自動調整なし」と読めるモードでは断りを足す。
 */
export function levelModeHint(mode: LevelMode, isWindows: boolean): string {
  const desc = LEVEL_MODE_DESCRIPTIONS[mode];
  if (!isWindows || mode === "auto") return desc;
  return `${desc}。Windows では、マイクに標準の自動音量調整が掛かります`;
}

/** 2 値の組からモードを求める。両方オンなら手動を優先（start.ts / startWeb.ts と同じ規則）。 */
export function levelModeOf(agc: boolean, manualMix: boolean): LevelMode {
  if (manualMix) return "manual";
  return agc ? "auto" : "none";
}

/** モードを設定・録音エンジンが使う 2 値の組に戻す。 */
export function levelFlagsOf(mode: LevelMode): { agc: boolean; manualMix: boolean } {
  return { agc: mode === "auto", manualMix: mode === "manual" };
}
