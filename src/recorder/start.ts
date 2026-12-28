import type { ChildProcess } from "child_process";
import * as fs from "fs";
import * as path from "path";
import type { RecorderContext } from "../context";
import type { RecorderSource, SessionMeta, StartOptions } from "../types";
import { sessionPaths, type SessionFilePaths } from "../state/paths";
import { listSessions, newSessionId, writeSessionMeta } from "../state/sessionStore";
import { sweepOrphans } from "./sweep";
import { isAlive, pollPidFile, spawnCaffeinate, spawnDetached } from "./spawn";
import { delay } from "../util/delay";
import { defaultFilename } from "../util/time";
import { ensureDir, exists, intermediatePaths, safeUnlink, tailFile } from "../util/fsx";
import {
  isSysrecCompatible,
  micDenoiseUnsupportedMessage,
  probeSysrecVersion,
  supportsMicDenoise,
  sysrecIncompatibleMessage,
} from "../util/sysrecVersion";
import { getMicNoiseReduction } from "../noiseReduction";

export interface StartResult {
  sessionId: string;
  out: string;
  pid: number;
  /** 永続化されたセッションメタ（startedAt を含む・watcher/UI はこれを正とする） */
  meta: SessionMeta;
  /** 録音は始まったが、利用者に知らせることがあるときの文言 */
  notice?: string;
}

/** 起動失敗（ログ tail 付き）。UI は start-error として扱う。 */
export class StartError extends Error {
  logTail?: string;
  constructor(message: string, logTail?: string) {
    super(message);
    this.name = "StartError";
    this.logTail = logTail;
  }
}

/** pidfile を待つ上限（既定 3s）と、開始に失敗したとき sysrec の終了を待つ上限（既定 5s）。 */
export const START_WAIT = { pidTries: 30, exitTries: 50, everyMs: 100 };

/**
 * 録音開始（設計書 §5.2）。順序厳守:
 * sweep → ensureDir → 保存先/ファイル名解決（.m4a 強制・衝突連番）→ status 空 truncate
 * → argv → spawnDetached → pollPidFile → isAlive → 生存 OK のときだけ JSON → caffeinate。
 * 失敗時は pid/status を rm し JSON は書かず、log tail を添えて throw。
 * 起動した後の失敗では sysrec を終了させてから片付ける（Issue #18）。
 * wait はテストで待ち時間を縮めるためのもの（本番は既定値のまま使う）。
 */
export async function startRecording(
  ctx: RecorderContext,
  o: StartOptions,
  wait: typeof START_WAIT = START_WAIT
): Promise<StartResult> {
  const bin = ctx.resolveBinPath();
  if (!bin) {
    throw new StartError(
      "sysrec バイナリが見つかりません。設定または診断（doctor）で確認してください。"
    );
  }

  // 0. バイナリの版数照合。古いバイナリは引数を黙って無視して 0 バイトの出力を作り、
  //    停止時に「録音ファイルが生成されませんでした」という原因の分からない形で表面化する。
  //    録音を始める前に、直せる形で止める。
  const ver = probeSysrecVersion(bin);
  if (!isSysrecCompatible(ver)) {
    throw new StartError(sysrecIncompatibleMessage(ver, bin));
  }

  // マイクのノイズリダクション。非対応の sysrec は引数を黙って無視するので、渡さずに知らせる。
  const wantsMicDenoise = o.source !== "system" && getMicNoiseReduction(ctx.settings, false);
  const micDenoise = wantsMicDenoise && supportsMicDenoise(ver);
  const notice = wantsMicDenoise && !micDenoise ? micDenoiseUnsupportedMessage(ver) : undefined;

  // 1. 孤児掃除（開始前に状態をきれいにする）
  sweepOrphans(ctx);

  // 2. 保存先/ファイル名解決
  ensureDir(o.saveDir);
  const out = resolveOutPath(o.saveDir, o.filename);

  // 3. セッション ID/パス、status を空初期化（sysrec が append する）
  const id = newSessionId();
  const sp = sessionPaths(ctx.paths, id);
  try {
    ensureDir(ctx.paths.sessionsDir);
    fs.writeFileSync(sp.status, "");
    // 手動ミキサー: control（プラグイン→sysrec ゲイン）/ level（sysrec→プラグイン RMS）を初期化。
    // sysrec は両ファイルを polling/出力する（メーターは Auto/Manual 両モードで動く）。
    fs.writeFileSync(
      sp.control,
      JSON.stringify({ systemGainDb: o.systemGainDb ?? 0, micGainDb: o.micGainDb ?? 0 })
    );
    fs.writeFileSync(sp.level, JSON.stringify({ system: 0, mic: 0 }));
  } catch (e) {
    cleanupFailed(sp);
    throw new StartError(stateWriteFailedMessage(ctx, e));
  }

  // 4. argv
  const argv = buildArgv(ctx, o, out, sp, micDenoise);

  // 5. 起動 → pidfile 待ち → 生存確認
  let child: ChildProcess;
  try {
    child = spawnDetached(bin, argv, sp.log);
  } catch (e) {
    cleanupFailed(sp);
    throw new StartError(`起動に失敗しました: ${(e as Error).message}`, tailFile(sp.log, 20));
  }

  // 起動後の pid は pidfile 由来を正とする。pidfile を書けなくても sysrec は録音を続けるので、
  // 起動を確認できないときも止める。
  const polled = await pollPidFile(sp.pid, wait.pidTries, wait.everyMs);
  if (polled == null || !isAlive(polled)) {
    throw await abortStart(
      ctx,
      { id, child, source: o.source, out },
      "録音プロセスの起動を確認できませんでした（マイク権限やデバイスを確認してください）。",
      wait
    );
  }

  // 6. 生存 OK → ここで初めて JSON を書く
  const meta: SessionMeta = {
    id,
    pid: polled,
    platform: "darwin",
    source: o.source,
    agc: o.manualMix ? "off" : o.agc ? "on" : "off",
    manualMix: o.manualMix,
    out,
    bin,
    startedAt: Date.now(),
    label: o.label,
  };
  try {
    writeSessionMeta(ctx.paths, meta);
  } catch (e) {
    throw await abortStart(
      ctx,
      { id, child, source: o.source, out },
      stateWriteFailedMessage(ctx, e),
      wait
    );
  }

  // 7. スリープ抑止の保険（pid 終了で自動終了）
  spawnCaffeinate(polled);

  return { sessionId: id, out, pid: polled, meta, notice };
}

/**
 * 保存先＋ファイル名から最終 out パスを決める（拡張子強制・衝突連番 2 始まり）。
 * 最終ファイルが無くても中間ファイルが残っていれば衝突とみなす。復旧待ちの録音は中間ファイル
 * しか無く、同じ名前で録音すると唯一の音声を上書きして失うため。
 * ext 既定は `.m4a`（macOS/sysrec）。Windows Web Audio 経路は mime に応じて `.m4a`/`.webm` を渡す。
 */
export function resolveOutPath(saveDir: string, filename: string, ext = ".m4a"): string {
  let stem = (filename || "").trim().replace(/\.(m4a|mp4|webm)$/i, "");
  // パス区切り・Windows 不正文字を除去。`/` を含むタイトルは保存先が別ディレクトリに
  // ずれて出力に失敗し、録音がサイレント消失していた（E2E UI-03 で検出）。
  stem = stem.replace(/[\\/:*?"<>|]/g, "-").replace(/[. ]+$/, "");
  if (!stem) stem = defaultFilename();

  let candidate = path.join(saveDir, `${stem}${ext}`);
  let n = 2;
  while (isOutPathTaken(candidate)) {
    candidate = path.join(saveDir, `${stem}-${n}${ext}`);
    n++;
  }
  return candidate;
}

/** 最終ファイルか、その中間ファイル（復旧待ちの音声）が既にあるか。 */
function isOutPathTaken(out: string): boolean {
  const { sys, mic } = intermediatePaths(out);
  return exists(out) || exists(sys) || exists(mic);
}

function buildArgv(
  ctx: RecorderContext,
  o: StartOptions,
  out: string,
  sp: SessionFilePaths,
  micDenoise: boolean
): string[] {
  // Manual モードは AGC を使わない（手動ゲインで置き換え）。
  const agc = o.manualMix ? "off" : o.agc ? "on" : "off";
  const argv = [
    "--out", out,
    "--source", o.source,
    "--samplerate", String(o.sampleRate ?? ctx.settings.sampleRate),
    "--channels", String(o.channels ?? ctx.settings.channels),
    "--agc", agc,
    "--status-file", sp.status,
    "--pidfile", sp.pid,
    // メーター/ミキサー用（Auto/Manual 両モードで level は出力される）。
    "--control-file", sp.control,
    "--level-file", sp.level,
    // ノイズゲート閾値（"off" もしくは dBFS）。マイク／システム音で独立。AGC・手動ミキサーの
    // どちらとも独立に効く（切りたいときはゲート自体を "off" にする）。
    "--mic-gate", ctx.settings.micNoiseGate,
    "--sys-gate", ctx.settings.sysNoiseGate,
  ];
  if (o.manualMix) {
    argv.push(
      "--manual", "on",
      "--system-gain", String(o.systemGainDb ?? 0),
      "--mic-gain", String(o.micGainDb ?? 0)
    );
  }
  if (o.micDevice) argv.push("--mic-device", o.micDevice);
  if (micDenoise) argv.push("--mic-denoise", "on");
  return argv;
}

function stateWriteFailedMessage(ctx: RecorderContext, e: unknown): string {
  return (
    `録音の管理情報を状態ディレクトリ（${ctx.paths.stateDir}）に書き込めませんでした` +
    `（${(e as Error).message}）。空き容量と書き込み権限を確認してください。`
  );
}

/**
 * sysrec を起動した後に開始を諦めるときの後始末。投げるべき StartError を返す。
 * 終了を確認できなければ、後から特定できるよう何も消さない。
 */
async function abortStart(
  ctx: RecorderContext,
  started: { id: string; child: ChildProcess; source: RecorderSource; out: string },
  reason: string,
  wait: typeof START_WAIT
): Promise<StartError> {
  const { id, child, source, out } = started;
  const sp = sessionPaths(ctx.paths, id);
  if (!(await terminateSysrec(child, wait))) {
    return new StartError(
      `${reason}\nsysrec が終了せず、録音が続いている可能性があります。`,
      tailFile(sp.log, 20)
    );
  }
  cleanupFailed(sp);
  // sysrec が出力を作るのは音声が届いてからなので、その前に始まった別の録音（別の vault など）が
  // 同じ名前を選んでいることがある。その録音は消さない。
  if (!listSessions(ctx.paths).some((s) => s.out === out)) {
    // この sysrec が書くファイルだけを消す（both は out を書かないので、あれば他人のもの）
    const { sys, mic } = intermediatePaths(out);
    for (const f of source === "both" ? [sys, mic] : [out]) safeUnlink(f);
  }
  return new StartError(reason, tailFile(sp.log, 20));
}

/**
 * 起動した sysrec に SIGTERM を送り、終了を確認できたら true。
 * pid ではなく ChildProcess を使うので、終了済みの子の pid が再利用されていても巻き添えにしない。
 * SIGKILL は送らない（録音中に変えた既定マイクを、sysrec が停止処理で元に戻すため）。
 */
async function terminateSysrec(child: ChildProcess, wait: typeof START_WAIT): Promise<boolean> {
  const hasExited = () => child.exitCode !== null || child.signalCode !== null;
  child.kill("SIGTERM");
  for (let i = 0; i < wait.exitTries && !hasExited(); i++) await delay(wait.everyMs);
  return hasExited();
}

/** 起動失敗時: pid/status/control/level を rm（JSON は書いていない・log は tail 用に残す）。 */
function cleanupFailed(sp: SessionFilePaths): void {
  safeUnlink(sp.pid);
  safeUnlink(sp.status);
  safeUnlink(sp.control);
  safeUnlink(sp.level);
}
