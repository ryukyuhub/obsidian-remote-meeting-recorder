import { spawn } from "child_process";
import * as fs from "fs";
import { delay } from "../util/delay";
import { execFileAsync } from "../util/exec";

/**
 * pid が生存しているか（設計書 §8.1）。
 * EPERM は「他ユーザ所有だが存在する」= 生存扱い。
 */
export function isAlive(pid: number): boolean {
  if (!pid || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (e) {
    return (e as NodeJS.ErrnoException).code === "EPERM";
  }
}

/**
 * pid がこのセッションの sysrec かを調べる（pid の再利用で無関係のプロセスを止めないため）。
 * sysrec の引数には `<id>.pid` などセッション ID を含むパスが必ず入る。
 * "unknown" は ps を実行できず、どちらとも言えないとき。
 */
export async function checkSessionProcess(
  pid: number,
  sessionId: string
): Promise<"running" | "gone" | "unknown"> {
  if (!isAlive(pid)) return "gone";
  try {
    const { stdout } = await execFileAsync("ps", ["-ww", "-o", "command=", "-p", String(pid)], {
      timeout: 5000,
    });
    return stdout.includes(sessionId) ? "running" : "gone";
  } catch (e) {
    // ps は対象が無いだけでも失敗を返すので、調べる間に終了したのかを見分ける
    if (!isAlive(pid)) return "gone";
    console.error("[remote-meeting-recorder] 録音プロセスを確認できません", e);
    return "unknown";
  }
}

/**
 * pidfile を最大 tries×everyMs だけ待って pid を読む（既定 0.1s×30 = 3s）。
 * バイナリが pidfile を書くまでの起動ハンドシェイク（設計書 §3.3）。
 */
export async function pollPidFile(
  pidPath: string,
  tries = 30,
  everyMs = 100
): Promise<number | null> {
  for (let i = 0; i < tries; i++) {
    try {
      const txt = fs.readFileSync(pidPath, "utf8").trim();
      const pid = parseInt(txt, 10);
      if (Number.isFinite(pid) && pid > 0) return pid;
    } catch {
      // まだ書かれていない
    }
    await delay(everyMs);
  }
  return null;
}

/**
 * detached でバイナリを起動し pid を返す。stderr はログファイルへ。
 * unref でレンダラ終了後もプロセスが生存継続できるようにする（設計書 §6-7）。
 */
export function spawnDetached(bin: string, argv: string[], logPath: string): number {
  const logFd = fs.openSync(logPath, "a");
  try {
    const child = spawn(bin, argv, {
      detached: true,
      stdio: ["ignore", "ignore", logFd],
    });
    child.unref();
    const pid = child.pid;
    if (!pid) throw new Error("spawn 失敗: pid を取得できません");
    return pid;
  } finally {
    // 子は fd の dup を保持するので親側は閉じてよい
    fs.closeSync(logFd);
  }
}

/**
 * caffeinate -i -m -w <pid> を detached 起動（スリープ抑止の保険）。
 * 対象 pid の終了で caffeinate も自動終了（消し忘れゼロ）。
 */
export function spawnCaffeinate(pid: number): void {
  try {
    const child = spawn("caffeinate", ["-i", "-m", "-w", String(pid)], {
      detached: true,
      stdio: "ignore",
    });
    // ENOENT 等は同期 throw ではなく "error" イベントで届く——未捕捉だとプロセス全体が落ちる
    child.on("error", () => {});
    child.unref();
  } catch {
    // caffeinate が無くても録音自体は継続する（バイナリ内でも抑止している）
  }
}
