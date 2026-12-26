/**
 * 保存中（停止〜結合・正規化・書き出し完了）のセッション一覧（Issue #11）。
 *
 * 長時間録音では保存に数十秒〜数分かかるため、その間であることを UI に出すための状態。
 * Obsidian に依存させず、test/e2e.mjs から直接検証できるようにしている。
 */
export class SavingSessions {
  /** セッション id → 保存開始時刻（epoch ミリ秒） */
  private readonly startedAt = new Map<string, number>();

  /** 保存中にする。既に保存中なら何もせず false（二重停止の判定に使う）。 */
  begin(id: string, now: number = Date.now()): boolean {
    if (this.startedAt.has(id)) return false;
    this.startedAt.set(id, now);
    return true;
  }

  /** 保存中を解除する。保存中でなければ何もせず false。 */
  end(id: string): boolean {
    return this.startedAt.delete(id);
  }

  has(id: string): boolean {
    return this.startedAt.has(id);
  }

  get size(): number {
    return this.startedAt.size;
  }

  /** 保存開始時刻（epoch ミリ秒）。保存中でなければ null。 */
  startTimeOf(id: string): number | null {
    return this.startedAt.get(id) ?? null;
  }

  /** 保存開始からの経過秒（切り捨て）。保存中でなければ 0。 */
  elapsedSec(id: string, now: number = Date.now()): number {
    const start = this.startedAt.get(id);
    return start === undefined ? 0 : toElapsedSec(start, now);
  }

  /** 最も長く保存中のセッションの経過秒（ステータスバー用）。保存中が無ければ 0。 */
  longestElapsedSec(now: number = Date.now()): number {
    if (this.startedAt.size === 0) return 0;
    return toElapsedSec(Math.min(...this.startedAt.values()), now);
  }

  clear(): void {
    this.startedAt.clear();
  }
}

/** 時計が巻き戻っても負にしない。 */
function toElapsedSec(start: number, now: number): number {
  return Math.max(0, Math.floor((now - start) / 1000));
}
