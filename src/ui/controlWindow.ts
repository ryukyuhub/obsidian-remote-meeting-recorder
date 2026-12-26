import * as fs from "fs";
import * as os from "os";
import * as path from "path";
import {
  getElectronRemote,
  type BrowserWindowLike,
  type ElectronRemoteLike,
  type IpcMainLike,
} from "../platform/electron";
import { CONTROL_WINDOW_HTML } from "./controlWindowHtml";

export interface ControlWindowConfig {
  source: string;
  accent: string;
  label: string;
  /** 手動ミキサー（Manual モード）: ソース別フェーダーを出す。 */
  manual: boolean;
  systemGainDb: number;
  micGainDb: number;
}

// 窓の幅。手動はフェーダーの操作幅が要るぶん広い（Issue #3）
const WIDTH_MANUAL = 300;
const WIDTH_COMPACT = 220;

/** ソース別レベル（0..1）。 */
export interface SourceLevels {
  system: number;
  mic: number;
}

const CH_STOP = "rmr:stop";
const CH_LEVEL = "rmr:level";
const CH_TICK = "rmr:tick";
const CH_CONFIG = "rmr:config";
const CH_SAVING = "rmr:saving"; // 親 → 子（保存中の経過秒。初回で保存中表示へ切り替わる）
const CH_GAIN = "rmr:gain"; // 子 → 親（フェーダー操作）

/**
 * 常時前面ミニ制御ウィンドウ（設計書 §9.4・§14.3）。
 * frameless/transparent/alwaysOnTop の BrowserWindow を remote 経由で生成し、
 * 会議アプリの前面に波形＋停止を浮かべる。レベルは親のマイクタップから forward。
 * 停止後は保存が終わるまで「保存中」を表示し、終端で閉じる（Issue #11）。
 * unload/終端で確実に破棄（ゾンビ窓防止）。remote 不在環境では open()=false。
 */
export class ControlWindowManager {
  private win: BrowserWindowLike | null = null;
  private ipcMain: IpcMainLike | null = null;
  private stopHandler: ((...args: unknown[]) => void) | null = null;
  private gainHandler: ((...args: unknown[]) => void) | null = null;
  private levelTimer: number | null = null;
  /** 保存中の経過秒（保存中でなければ null）。窓の読み込み完了前に保存へ入った場合の再送用。 */
  private savingSec: number | null = null;
  /** 親（Obsidian 本体）の背景抑制を解除したか。cleanup で必ず戻すために持つ。 */
  private parentThrottlingDisabled = false;

  open(
    config: ControlWindowConfig,
    onStop: () => void,
    getSourceLevels: () => SourceLevels,
    onGain: (which: "system" | "mic", db: number) => void
  ): boolean {
    const remote = getElectronRemote() as ElectronRemoteLike | null;
    const BrowserWindow = remote?.BrowserWindow;
    if (!remote || !BrowserWindow) return false;
    this.close(); // 既存があれば閉じる

    // HTML はバンドル埋め込み → 一時ファイルへ書き出して file: で読む（同梱漏れに強い）
    const htmlPath = writeControlWindowHtml();
    if (!htmlPath) return false;

    const W = config.manual ? WIDTH_MANUAL : WIDTH_COMPACT;
    // 縦型ピル: 上段(録音ドット+時間+停止)=40 + ソース行(ラベル+フェーダー+メーター)=34×行数
    // + 上下マージン16。both は 2 行、単体は 1 行。
    const rows = config.source === "both" ? 2 : 1;
    const H = 40 + rows * 34 + 16;
    let x: number | undefined;
    let y: number | undefined;
    try {
      const wa = remote.screen?.getPrimaryDisplay?.().workAreaSize;
      if (wa) {
        x = Math.floor(wa.width / 2 - W / 2);
        y = wa.height - H - 40;
      }
    } catch {
      /* 位置は既定に任せる */
    }

    let win: BrowserWindowLike;
    try {
      win = new BrowserWindow({
        width: W,
        height: H,
        x,
        y,
        frame: false,
        transparent: true,
        backgroundColor: "#00000000",
        hasShadow: false,
        alwaysOnTop: true,
        resizable: false,
        skipTaskbar: true,
        fullscreenable: false,
        minimizable: false,
        maximizable: false,
        webPreferences: {
          nodeIntegration: true,
          contextIsolation: false,
          backgroundThrottling: false,
        },
      });
    } catch {
      this.win = null;
      return false;
    }
    this.win = win;

    try {
      win.setAlwaysOnTop(true, "screen-saver");
      win.setVisibleOnAllWorkspaces?.(true, { visibleOnFullScreen: true });
    } catch {
      /* 非対応なら無視 */
    }

    win.loadFile(htmlPath);
    win.webContents.on("did-finish-load", () => {
      this.safeSend(CH_CONFIG, config);
      if (this.savingSec != null) this.safeSend(CH_SAVING, this.savingSec);
    });

    // 停止・ゲイン操作（子 → 親）: ipcMain 経由で親レンダラのハンドラを呼ぶ
    this.ipcMain = remote.ipcMain ?? null;
    if (this.ipcMain) {
      this.stopHandler = () => onStop();
      this.gainHandler = (...args: unknown[]) => {
        const msg = args[1] as { which?: unknown; db?: unknown } | undefined;
        if ((msg?.which === "system" || msg?.which === "mic") && typeof msg.db === "number") {
          onGain(msg.which, msg.db);
        }
      };
      try {
        this.ipcMain.on(CH_STOP, this.stopHandler);
        this.ipcMain.on(CH_GAIN, this.gainHandler);
      } catch {
        /* noop */
      }
    }

    // ソース別レベル送出（親 → 子・~16fps）
    this.levelTimer = window.setInterval(() => this.safeSend(CH_LEVEL, getSourceLevels()), 60);
    this.keepParentAwake(remote);

    win.on("closed", () => this.cleanup());
    return true;
  }

  /**
   * 親（Obsidian 本体）の背景抑制を解除する（Issue #9）。
   *
   * レベルはこのレンダラのタイマーが読んで子へ送っている。ミニ窓を使う場面では会議アプリが
   * 前面＝Obsidian は背面（別の仮想デスクトップ／別 Space）になるが、背景化したウィンドウの
   * setInterval は Chromium に 1 秒間隔まで絞られるため、送出が止まってメーターが凍る。
   * ミニ窓を開いている間だけ解除し、閉じるときに必ず戻す。
   */
  private keepParentAwake(remote: ElectronRemoteLike): void {
    try {
      const parent = remote.getCurrentWindow?.();
      const wc = parent?.webContents;
      if (!wc?.setBackgroundThrottling) return;
      wc.setBackgroundThrottling(false);
      this.parentThrottlingDisabled = true;
    } catch {
      /* 非対応なら諦める（可視時は従来どおり動く） */
    }
  }

  /** 親の背景抑制を元に戻す（解除したときだけ）。 */
  private restoreParentThrottling(): void {
    if (!this.parentThrottlingDisabled) return;
    this.parentThrottlingDisabled = false;
    try {
      const remote = getElectronRemote() as ElectronRemoteLike | null;
      remote?.getCurrentWindow?.()?.webContents?.setBackgroundThrottling?.(true);
    } catch {
      /* noop */
    }
  }

  tick(elapsedSec: number): void {
    this.safeSend(CH_TICK, Math.floor(elapsedSec));
  }

  /** 保存中表示にして経過秒を更新する（保存中は毎秒呼ぶ）。窓は終端時の close() で閉じる。 */
  setSaving(elapsedSec: number): void {
    if (!this.win) return;
    this.savingSec = elapsedSec;
    this.stopLevelTimer(); // メーターは隠れるので送らない
    this.safeSend(CH_SAVING, elapsedSec);
  }

  private stopLevelTimer(): void {
    if (this.levelTimer == null) return;
    window.clearInterval(this.levelTimer);
    this.levelTimer = null;
  }

  private safeSend(channel: string, data: unknown): void {
    try {
      if (this.win && !this.win.isDestroyed?.()) this.win.webContents.send(channel, data);
    } catch {
      /* 破棄済み等は無視 */
    }
  }

  close(): void {
    try {
      if (this.win && !this.win.isDestroyed?.()) this.win.close();
    } catch {
      /* noop */
    }
    this.cleanup();
  }

  /** unload 時に確実に破棄。 */
  destroy(): void {
    try {
      if (this.win && !this.win.isDestroyed?.()) this.win.destroy();
    } catch {
      /* noop */
    }
    this.cleanup();
  }

  private cleanup(): void {
    this.stopLevelTimer();
    this.savingSec = null;
    this.restoreParentThrottling();
    if (this.ipcMain) {
      try {
        if (this.stopHandler) this.ipcMain.removeListener(CH_STOP, this.stopHandler);
        if (this.gainHandler) this.ipcMain.removeListener(CH_GAIN, this.gainHandler);
      } catch {
        /* noop */
      }
    }
    this.stopHandler = null;
    this.gainHandler = null;
    this.win = null;
  }
}

/**
 * 埋め込み HTML を一時ファイルへ書き出してパスを返す。失敗時は null。
 *
 * ファイル名は毎回ユニークにする。固定名だと Chromium が file:// を
 * ディスクキャッシュし、HTML を更新しても旧版の窓が読み込まれてしまうため
 * （＝CSS 変更が反映されない）。併せて過去の一時ファイルを掃除して蓄積を防ぐ。
 */
function writeControlWindowHtml(): string | null {
  try {
    const dir = os.tmpdir();
    try {
      for (const f of fs.readdirSync(dir)) {
        if (/^rmr-control-window.*\.html$/.test(f)) fs.unlinkSync(path.join(dir, f));
      }
    } catch {
      /* 掃除失敗は無視（本処理には影響しない） */
    }
    const p = path.join(dir, `rmr-control-window-${Date.now()}.html`);
    fs.writeFileSync(p, CONTROL_WINDOW_HTML);
    return p;
  } catch {
    return null;
  }
}
