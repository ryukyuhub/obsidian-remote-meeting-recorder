import * as path from "path";
import type { RecorderContext } from "../context";
import type { PendingRecovery, SessionMeta } from "../types";
import { listSessions, finalizeCleanup, readSessionMeta } from "../state/sessionStore";
import { sessionPaths } from "../state/paths";
import { isAlive } from "./spawn";
import { parseDurationSec, statusHasStopped } from "./stop";
import { sweepOrphans, hasSalvageableIntermediate } from "./sweep";

export interface RestoreResult {
  /** 生存中 — SessionWatcher + status bar を復元する対象 */
  active: SessionMeta[];
  /** 死亡かつ中間ファイルあり — 「異常終了・Remix 実行を」Notice の対象 */
  needsRemix: SessionMeta[];
  /** Windows のレンダラ内録音で中断されたもの — 部分ファイルは保存済み・状態のみ後始末 */
  interruptedWeb: SessionMeta[];
}

/**
 * 起動時のセッション再発見（設計書 §7）。
 * sweepOrphans で掃除後、残ったセッションを「生存＝復元」「死亡＋中間＝要 remix」に分類する。
 * （死亡かつ中間なしは sweep 済みなので残らない）
 * Windows(win32) の録音はレンダラ内で走るため Obsidian 再起動をまたげない。
 * 起動時に残っている win32 セッションは中断分として扱い、部分ファイル(meta.out)は残して状態のみ後始末する。
 */
export function restoreInProgressSessions(ctx: RecorderContext): RestoreResult {
  sweepOrphans(ctx);

  const active: SessionMeta[] = [];
  const needsRemix: SessionMeta[] = [];
  const interruptedWeb: SessionMeta[] = [];
  for (const meta of listSessions(ctx.paths)) {
    if (meta.platform === "win32") {
      finalizeCleanup(ctx.paths, meta.id);
      interruptedWeb.push(meta);
      continue;
    }
    if (isAlive(meta.pid)) {
      active.push(meta);
    } else if (hasSalvageableIntermediate(meta)) {
      needsRemix.push(meta);
    }
  }
  return { active, needsRemix, interruptedWeb };
}

/** 停止・保存処理が例外で終わった（stop-error）セッションの状態。 */
export type StopErrorState =
  | { kind: "recoverable"; meta: SessionMeta } // 中間ファイルが残っていて復旧（remix）できる
  | { kind: "still-recording" } // sysrec がまだ録音中か終了処理中。中間ファイルに触ってはいけない
  | { kind: "none" }; // 復旧できる素材が無い

/**
 * stop-error の後に復旧へ誘導してよいかを判定する。復旧は中間ファイルを mix・削除するので、
 * watcher と同じ条件（stopped 記録あり or プロセス死亡）で録音の終了を確かめてから許可する。
 */
export function inspectStopError(ctx: RecorderContext, id: string): StopErrorState {
  const sp = sessionPaths(ctx.paths, id);
  const meta = readSessionMeta(sp.json); // remix が JSON を読むので、無ければ復旧もできない
  if (!meta || meta.platform === "win32") return { kind: "none" };
  if (isAlive(meta.pid) && !statusHasStopped(sp.status)) return { kind: "still-recording" };
  return hasSalvageableIntermediate(meta) ? { kind: "recoverable", meta } : { kind: "none" };
}

/**
 * 復旧待ち録音の表示情報を組み立てる（どの録音かを利用者に示すため・Issue #6）。
 * 長さは status ファイルの stopped 行から拾う（無ければ省略）。
 */
export function toPendingRecovery(ctx: RecorderContext, meta: SessionMeta): PendingRecovery {
  return {
    sessionId: meta.id,
    label: meta.label ?? path.basename(meta.out, path.extname(meta.out)),
    startedAt: meta.startedAt,
    durationSec: parseDurationSec(sessionPaths(ctx.paths, meta.id).status),
  };
}
