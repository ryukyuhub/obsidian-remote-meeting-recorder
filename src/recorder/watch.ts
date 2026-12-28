import type { RecorderContext } from "../context";
import type { SessionMeta, TerminalEvent } from "../types";
import { sessionPaths } from "../state/paths";
import { restoreSessionMeta } from "../state/sessionStore";
import { isAlive } from "./spawn";
import { finalizeSession, statusHasStopped, stopErrorEvent } from "./stop";

export type TickHandler = (elapsedSec: number) => void;
export type TerminalHandler = (ev: TerminalEvent) => void;

/**
 * セッション監視（設計書 §7）。1 秒 tick で elapsed を通知、3 tick 毎に
 * liveness + status を確認し、stopped 検出 or pid 死亡で onFinalizing → finalize → onTerminal。
 * 明示停止・蓋閉じ・クラッシュの全経路をここへ集約する。
 * fs.watch ではなく poll（sleep/wake をまたぐ append に強い・elapsed 時計にも必要）。
 */
export class SessionWatcher {
  private timer: number | null = null;
  private tick = 0;
  private finalizing = false;
  private metaWriteFailed = false;

  constructor(
    private ctx: RecorderContext,
    public meta: SessionMeta,
    private onTick: TickHandler,
    private onTerminal: TerminalHandler,
    /** finalize（結合・書き出し）に入る直前に 1 回だけ呼ぶ。「保存中」表示の起点。 */
    private onFinalizing?: () => void
  ) {}

  start(): void {
    if (this.timer) return;
    this.timer = window.setInterval(() => void this.onInterval(), 1000);
    void this.onInterval(); // 即時 1 回
  }

  /** interval を止めるだけ（sysrec は殺さない・設計書 §6-7）。 */
  stop(): void {
    if (this.timer) {
      window.clearInterval(this.timer);
      this.timer = null;
    }
  }

  get sessionId(): string {
    return this.meta.id;
  }

  private async onInterval(): Promise<void> {
    const elapsed = (Date.now() - this.meta.startedAt) / 1000;
    this.onTick(elapsed);

    // Windows（レンダラ内録音）は外部プロセスの pid/status-file を持たない。
    // 終了検知は WebRecorder のイベント経由（main.ts の onWebTerminated）で行うため、
    // ここでは elapsed の tick のみを担い、liveness/status ポーリングはしない。
    if (this.meta.platform === "win32") return;

    this.tick++;
    if (this.tick % 3 !== 0) return;

    const sp = sessionPaths(this.ctx.paths, this.meta.id);
    const stopped = statusHasStopped(sp.status);
    const dead = !isAlive(this.meta.pid);
    if (!stopped && !dead) {
      // JSON が無いまま Obsidian を再起動すると、動いている sysrec を見つけられず止められなくなる
      this.metaWriteFailed = !restoreSessionMeta(this.ctx.paths, this.meta, this.metaWriteFailed);
      return;
    }
    if (!this.finalizing) {
      this.finalizing = true;
      this.stop();
      try {
        this.onFinalizing?.();
      } catch (e) {
        // 表示側の失敗で保存を止めない
        console.error("[remote-meeting-recorder] 保存開始の通知に失敗", e);
      }
      let ev: TerminalEvent;
      try {
        ev = await finalizeSession(this.ctx, this.meta);
      } catch (e) {
        console.error("[remote-meeting-recorder] 保存処理に失敗", e);
        ev = stopErrorEvent(this.meta.id, e);
      }
      this.onTerminal(ev);
    }
  }
}
