import * as fs from "fs";
import type { RecorderContext } from "../context";
import type { SessionMeta, TerminalEvent } from "../types";
import { sessionPaths } from "../state/paths";
import { readSessionMeta, finalizeCleanup, restoreSessionMeta } from "../state/sessionStore";
import { checkSessionProcess, isAlive } from "./spawn";
import { mixOrRescue, normalizeFile, savedTerminalEvent } from "./mix";
import { delay } from "../util/delay";
import { existsWithSize, safeUnlink } from "../util/fsx";

/** status ファイルに stopped イベントが現れたか（キーは sortedKeys でこの並び）。 */
export function statusHasStopped(statusPath: string): boolean {
  try {
    return /"event":"stopped"/.test(fs.readFileSync(statusPath, "utf8"));
  } catch {
    return false;
  }
}

/** stopped 行から durationSec を取り出す（表示用・失敗は致命でない）。 */
export function parseDurationSec(statusPath: string): number | undefined {
  try {
    const lines = fs.readFileSync(statusPath, "utf8").trim().split(/\r?\n/).reverse();
    for (const line of lines) {
      if (line.includes('"event":"stopped"')) {
        const obj: unknown = JSON.parse(line);
        const dur = (obj as { durationSec?: unknown } | null)?.durationSec;
        if (typeof dur === "number") return dur;
      }
    }
  } catch {
    // 無視
  }
  return undefined;
}

/** 停止要求後に sysrec の終了を待つ上限（既定 0.1s×200 = 20s）。 */
export const STOP_WAIT = { tries: 200, everyMs: 100 };

/**
 * 録音停止（設計書 §5.3）。SIGTERM → status の stopped or pid 死亡を
 * 0.1s×200(=20s) ポーリング → finalizeSession。
 * 待っても終了を確認できなければ finalize へ進まず stop-error を返す。書き込み中の中間ファイルを
 * mix・削除すると録音を失うため、ファイルにもセッション情報にも触らず、後の復旧に委ねる。
 * セッション JSON が読めなければ fallbackMeta（録音中にメモリで保持している meta）で停止する。
 * 止めずに終わると sysrec が裏で録音を続けるため（Issue #15）。
 * wait はテストで待ち時間を縮めるためのもの（本番は既定値のまま使う）。
 */
export async function stopRecording(
  ctx: RecorderContext,
  id: string,
  fallbackMeta?: SessionMeta,
  wait: { tries: number; everyMs: number } = STOP_WAIT
): Promise<TerminalEvent> {
  const sp = sessionPaths(ctx.paths, id);
  const saved = readSessionMeta(sp.json);
  const meta = saved ?? (fallbackMeta?.id === id ? fallbackMeta : null);
  if (!meta) {
    return { event: "stop-error", sessionId: id, message: "セッションが見つかりません" };
  }

  // sysrec が既に終了し、pid が別プロセスに再利用されていることがある。JSON が読めても watcher が
  // 書き直したものかもしれないので、シグナルを送る前に必ず確かめる。
  const state = await checkSessionProcess(meta.pid, id);
  // JSON が無ければ finalize がこの meta で書き直す。別プロセスの pid を残すと再起動後に録音中と
  // みなされるので、無効値にして渡す。
  if (state === "gone") return finalizeSession(ctx, { ...meta, pid: 0 });
  if (!saved) {
    restoreSessionMeta(ctx.paths, meta);
    if (state === "unknown") {
      return stopErrorEvent(
        id,
        new Error("sysrec の状態が分からず、録音が続いている可能性があります")
      );
    }
  }

  if (isAlive(meta.pid)) {
    try {
      process.kill(meta.pid, "SIGTERM");
    } catch {
      // 既に死亡していれば finalize へ
    }
  }

  const hasEnded = () => statusHasStopped(sp.status) || !isAlive(meta.pid);
  for (let i = 0; i < wait.tries && !hasEnded(); i++) await delay(wait.everyMs);
  if (!hasEnded()) {
    return stopErrorEvent(
      id,
      new Error("sysrec が終了せず、録音が続いている可能性があります")
    );
  }

  return finalizeSession(ctx, meta);
}

// 冪等化: 同一セッションの finalize は 1 回だけ実行し、同じ Promise を返す
// （stopRecording と watcher が同時に検出しても二重 mix しない・設計書 §7）
const inflight = new Map<string, Promise<TerminalEvent>>();

export function finalizeSession(ctx: RecorderContext, meta: SessionMeta): Promise<TerminalEvent> {
  const existing = inflight.get(meta.id);
  if (existing) return existing;
  const p = doFinalize(ctx, meta).finally(() => inflight.delete(meta.id));
  inflight.set(meta.id, p);
  return p;
}

/** 保存処理そのものが例外で落ちたときの終端イベント（UI を「録音中」「保存中」のまま固めない）。 */
export function stopErrorEvent(id: string, e: unknown): TerminalEvent {
  return {
    event: "stop-error",
    sessionId: id,
    message: e instanceof Error ? e.message : String(e),
  };
}

async function doFinalize(ctx: RecorderContext, meta: SessionMeta): Promise<TerminalEvent> {
  restoreSessionMeta(ctx.paths, meta); // mix に失敗したとき remix が JSON を読む
  const sp = sessionPaths(ctx.paths, meta.id);
  const durationSec = parseDurationSec(sp.status);

  if (meta.source === "both") {
    const outcome = await mixOrRescue(ctx, meta.bin, meta.out, meta.agc, meta.id);
    switch (outcome.kind) {
      case "mixed":
      case "rescued":
        return savedTerminalEvent("stopped", meta.id, meta.source, meta.out, durationSec);
      case "mix-failed":
        // 中間+json+log を温存 / pid+status+control+level のみ rm → stop-warning（remix で復旧可）
        safeUnlink(sp.pid);
        safeUnlink(sp.status);
        safeUnlink(sp.control);
        safeUnlink(sp.level);
        return {
          event: "stop-warning",
          sessionId: meta.id,
          source: "both",
          message: "システム音とマイクの結合に失敗しました（元の音声は残しています）。",
          parts: { system: outcome.sys, mic: outcome.mic },
          recoverable: true,
        };
      case "no-data":
        finalizeCleanup(ctx.paths, meta.id);
        return {
          event: "stop-warning",
          sessionId: meta.id,
          source: "both",
          message: "録音データがありません（マイク権限やデバイスを確認してください）。",
          recoverable: false,
        };
    }
  }

  // single
  if (existsWithSize(meta.out)) {
    // single は mix を通らない＝正規化されない。AutoGain の有無で掛け分けない:
    // 録音時 AGC はゲート（-42 dBFS）未満に反応しないので「AGC オン＝補正済み」は成り立たず、
    // 実測で AutoGain オンの system 単独がオフより 18 dB 小さくなっていた（Issue #4）。
    // 既に目標レベルなら sysrec が終了コード 3 で書き出しを省くため無駄な再エンコードは無い。
    // 失敗しても元ファイルは無傷なのでそのまま stopped を返す。
    await normalizeFile(meta.bin, meta.out);
    finalizeCleanup(ctx.paths, meta.id);
    return savedTerminalEvent("stopped", meta.id, meta.source, meta.out, durationSec);
  }
  finalizeCleanup(ctx.paths, meta.id);
  return {
    event: "stop-warning",
    sessionId: meta.id,
    source: meta.source,
    message: "録音ファイルが生成されませんでした。",
    recoverable: false,
  };
}
