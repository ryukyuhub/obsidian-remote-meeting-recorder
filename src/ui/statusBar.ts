/**
 * ステータスバー制御（設計書 §9.4）。
 * 録音中の常時表示は行わず、「保存中」と「復旧待ちの録音がある」の 2 つだけを出す。
 * どちらを出すか（優先順位）は呼び出し側（main.ts の refreshStatusBar）が決める。
 * クリックで録音ビューを開く。
 */
export class StatusBarController {
  private el: HTMLElement;
  private onClick: (() => void) | null = null;

  constructor(el: HTMLElement) {
    this.el = el;
    this.el.addClass("rmr-statusbar");
    this.el.addEventListener("click", () => this.onClick?.());
    this.clear();
  }

  setClickHandler(handler: (() => void) | null): void {
    this.onClick = handler;
  }

  /** 録音の保存中（停止〜書き出し完了）の表示。毎秒呼んで経過秒を進める。 */
  setSaving(elapsedSec: number): void {
    this.el.setText(`⏳ 録音を保存中… ${elapsedSec} 秒`);
    this.el.removeClass("rmr-statusbar-warning");
    this.el.removeClass("rmr-hidden");
  }

  /** 保存が完了していない録音がある旨の表示（クリックで録音ビューへ）。 */
  setWarning(count: number): void {
    this.el.setText(`⚠ 未保存の録音 ${count} 件`);
    this.el.addClass("rmr-statusbar-warning");
    this.el.removeClass("rmr-hidden");
  }

  /** 非表示（保存中でも復旧待ちでもない）。 */
  clear(): void {
    this.el.setText("");
    this.el.removeClass("rmr-statusbar-warning");
    this.el.addClass("rmr-hidden");
  }
}
