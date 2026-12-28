// ニセバイナリ E2E（設計書 §11-A）。実録音なしで状態機械を駆動し堅牢性を検証する。
// 実行: node test/e2e.mjs  （esbuild で src/ の状態機械をバンドルして読み込む）
import { build } from "esbuild";
import { pathToFileURL } from "url";
import * as fs from "fs";
import mutableFs from "fs";
import { syncBuiltinESMExports } from "module";
import * as os from "os";
import * as path from "path";
import { fileURLToPath } from "url";
import { spawn } from "child_process";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(__dirname, "..");
const fakeBin = path.join(repoRoot, "test", "fake-sysrec.sh");
fs.chmodSync(fakeBin, 0o755);

// --- 状態機械 API を obsidian 非依存でバンドル ---
const entry = `
export { startRecording, StartError, START_WAIT, resolveOutPath } from "./src/recorder/start";
export { stopRecording, finalizeSession, STOP_WAIT } from "./src/recorder/stop";
export { remix } from "./src/recorder/mix";
export { sweepOrphans } from "./src/recorder/sweep";
export { newSessionId, writeSessionMeta, readSessionMeta, listSessions } from "./src/state/sessionStore";
export { makePaths, sessionPaths } from "./src/state/paths";
export { intermediatePaths, existsWithSize } from "./src/util/fsx";
export { isAlive } from "./src/recorder/spawn";
export { SessionWatcher } from "./src/recorder/watch";
export { restoreInProgressSessions, inspectStopError } from "./src/recorder/restore";
export { nextAgcState, initialAgcState, rmsOf, AGC_TARGET_RMS, AGC_GATE_RMS, AGC_MAX_GAIN, AGC_MIN_GAIN } from "./src/recorder/agc";
export { nextNormalizerState, initialNormalizerState, NORM_TARGET_RMS, NORM_GATE_RMS, NORM_MAX_GAIN, NORM_MIN_GAIN, NORM_WARMUP_SEC } from "./src/recorder/agc";
export { nextGateState, initialGateState, gateOpenRmsOf, GATE_FLOOR, GATE_HOLD_SEC, GATE_OPEN_TAU, GATE_CLOSE_TAU } from "./src/recorder/agc";
export { isBlockedSpawnError, isBlockedExit, isMissingDllExit, describeExitCode } from "./src/util/winBlock";
export { createRecorderBackend } from "./src/recorder/backend";
export { WebRecorder } from "./src/recorder/webCapture";
export { startWebRecording } from "./src/recorder/startWeb";
export { SavingSessions } from "./src/recorder/savingSessions";
export { levelModeOf, levelFlagsOf, levelModeHint, LEVEL_MODES } from "./src/levelMode";
export { getMicNoiseReduction, setMicNoiseReduction, DEFAULT_MIC_NOISE_REDUCTION } from "./src/noiseReduction";
export { runDoctor } from "./src/doctor/diagnostics";
`;
const result = await build({
  stdin: { contents: entry, resolveDir: repoRoot, sourcefile: "e2e-entry.ts", loader: "ts" },
  bundle: true,
  format: "esm",
  platform: "node",
  external: ["obsidian"],
  write: false,
  // 本番コードは Obsidian レンダラ前提で window.setInterval 等を使う。
  // Node で走る E2E では window を globalThis に橋渡しして同等に動かす。
  banner: { js: "globalThis.window ??= globalThis;" },
});
const bundlePath = path.join(os.tmpdir(), `rmr-e2e-api-${process.pid}.mjs`);
fs.writeFileSync(bundlePath, result.outputFiles[0].text);
const api = await import(pathToFileURL(bundlePath).href);

// --- 設定の読み書きと録音ビューを本物のまま動かすためのバンドル（obsidian は空のクラスで代用） ---
const OBSIDIAN_CLASSES = [
  "FileSystemAdapter", "FuzzySuggestModal", "ItemView", "MarkdownView", "Menu", "Modal",
  "Notice", "Plugin", "PluginSettingTab", "TFile",
];
// 設定行のスタブ。作られた行を Setting.created に残し、テストから部品の onChange を呼べるようにする。
const SETTING_STUB = `
class Component {
  setValue(v) { this.value = v; return this; }
  onChange(cb) { this.change = cb; return this; }
}
for (const m of [
  "addOption", "onClick", "removeCta", "setButtonText", "setCta", "setDisabled",
  "setPlaceholder", "setTooltip",
]) Component.prototype[m] = function () { return this; };
export class Setting {
  static created = [];
  components = [];
  constructor() { Setting.created.push(this); }
  setName(name) { this.name = name; return this; }
  setDesc() { return this; }
  setHeading() { return this; }
}
for (const m of ["addButton", "addDropdown", "addText", "addToggle"]) {
  Setting.prototype[m] = function (build) {
    const c = new Component();
    this.components.push(c);
    build(c);
    return this;
  };
}
`;
const obsidianStub = {
  name: "obsidian-stub",
  setup(b) {
    b.onResolve({ filter: /^obsidian$/ }, () => ({ path: "obsidian", namespace: "stub" }));
    b.onLoad({ filter: /.*/, namespace: "stub" }, () => ({
      contents:
        OBSIDIAN_CLASSES.map((c) => `export class ${c} {}`).join("\n") +
        SETTING_STUB +
        "export const setIcon = () => {};\nexport const normalizePath = (p) => p;",
    }));
  },
};
const uiResult = await build({
  stdin: {
    contents: `
export { default as RemoteMeetingRecorderPlugin } from "./src/main";
export { RecordingView } from "./src/ui/RecordingView";
export { RMRSettingTab } from "./src/settings";
export { Setting } from "obsidian";
`,
    resolveDir: repoRoot,
    sourcefile: "e2e-ui-entry.ts",
    loader: "ts",
  },
  bundle: true,
  format: "esm",
  platform: "node",
  plugins: [obsidianStub],
  write: false,
});
const uiBundlePath = path.join(os.tmpdir(), `rmr-e2e-ui-${process.pid}.mjs`);
fs.writeFileSync(uiBundlePath, uiResult.outputFiles[0].text);
const ui = await import(pathToFileURL(uiBundlePath).href);

// --- テストユーティリティ ---
let pass = 0;
let fail = 0;
function ok(cond, msg) {
  if (cond) {
    pass++;
    console.log(`  \x1b[32m✓\x1b[0m ${msg}`);
  } else {
    fail++;
    console.log(`  \x1b[31m✗ ${msg}\x1b[0m`);
  }
}
function exists(p) {
  try {
    fs.accessSync(p);
    return true;
  } catch {
    return false;
  }
}
function makeCtx(tag) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), `rmr-e2e-${tag}-`));
  const stateDir = path.join(root, "state");
  const recDir = path.join(root, "rec");
  fs.mkdirSync(recDir, { recursive: true });
  const settings = {
    binPath: fakeBin,
    stateDir,
    sampleRate: 48000,
    channels: 2,
    defaultSource: "both",
  };
  const paths = api.makePaths(settings);
  const ctx = {
    app: null,
    settings,
    paths,
    pluginDir: repoRoot,
    resolveBinPath: () => fakeBin,
    getVaultBasePath: () => null,
  };
  return { ctx, root, recDir, paths };
}
const startOpts = (recDir, source, filename) => ({
  source,
  saveDir: recDir,
  filename,
  agc: true,
});

// ====================================================================
async function testSingle() {
  console.log("\n[1] 単一ソース（system）: start → stop → stopped");
  const { ctx, recDir, paths } = makeCtx("single");
  const { sessionId, out } = await api.startRecording(ctx, startOpts(recDir, "system", "single1"));
  ok(exists(api.sessionPaths(paths, sessionId).json), "起動後にセッション JSON が存在");
  ok(exists(api.sessionPaths(paths, sessionId).pid), "pidfile が存在");
  const ev = await api.stopRecording(ctx, sessionId);
  ok(ev.event === "stopped", `event=stopped（実際: ${ev.event}）`);
  ok(ev.path === out && exists(out), "最終 .m4a が出力パスに存在");
  ok(ev.bytes > 0, "bytes > 0");
  ok(!exists(api.sessionPaths(paths, sessionId).json), "停止後にセッション JSON が消える");
}

async function testBothMixOk() {
  console.log("\n[2] both（mix 成功）: 中間2ファイル → mix → 中間削除");
  const { ctx, recDir, paths } = makeCtx("both-ok");
  delete process.env.FAKE_MIX_FAIL;
  const { sessionId, out } = await api.startRecording(ctx, startOpts(recDir, "both", "both1"));
  const inter = api.intermediatePaths(out);
  const ev = await api.stopRecording(ctx, sessionId);
  ok(ev.event === "stopped", `event=stopped（実際: ${ev.event}）`);
  ok(exists(out), "最終 .m4a が存在");
  ok(!exists(inter.sys) && !exists(inter.mic), "中間ファイルが削除されている");
  ok(!exists(api.sessionPaths(paths, sessionId).json), "セッション JSON が消える");
}

async function testMixFailThenRemix() {
  console.log("\n[3] both（mix 失敗）→ stop-warning 温存 → remix 復旧");
  const { ctx, recDir, paths } = makeCtx("mixfail");
  const { sessionId, out } = await api.startRecording(ctx, startOpts(recDir, "both", "both2"));
  const inter = api.intermediatePaths(out);

  process.env.FAKE_MIX_FAIL = "1";
  const ev = await api.stopRecording(ctx, sessionId);
  ok(ev.event === "stop-warning", `event=stop-warning（実際: ${ev.event}）`);
  ok(exists(inter.sys) && exists(inter.mic), "中間ファイルが温存されている");
  ok(exists(api.sessionPaths(paths, sessionId).json), "セッション JSON が温存されている");
  ok(!exists(api.sessionPaths(paths, sessionId).pid), "pidfile は削除されている");
  ok(!exists(out), "最終ファイルはまだ無い");

  delete process.env.FAKE_MIX_FAIL;
  const rev = await api.remix(ctx, { sessionId });
  ok(rev.event === "remixed", `remix event=remixed（実際: ${rev.event}）`);
  ok(exists(out), "remix で最終 .m4a が生成");
  ok(!exists(inter.sys) && !exists(inter.mic), "remix 後に中間ファイル削除");
  ok(!exists(api.sessionPaths(paths, sessionId).json), "remix 後にセッション JSON が消える");
}

async function testRescueRename() {
  console.log("\n[4] both だが片方だけ → rescue-rename で救済");
  const { ctx, recDir, paths } = makeCtx("rescue");
  const id = api.newSessionId();
  const out = path.join(recDir, "rescue1.m4a");
  const inter = api.intermediatePaths(out);
  fs.writeFileSync(inter.sys, "only-sys-recorded"); // mic は無い
  const meta = {
    id,
    pid: 999999, // 死亡 pid
    platform: "darwin",
    source: "both",
    agc: "on",
    out,
    bin: fakeBin,
    startedAt: Date.now(),
  };
  api.writeSessionMeta(paths, meta);
  const ev = await api.finalizeSession(ctx, meta);
  ok(ev.event === "stopped", `event=stopped（実際: ${ev.event}）`);
  ok(exists(out), "sys を rename して最終 .m4a 化");
  ok(!exists(inter.sys), "元の中間ファイルは rename で消費");
  ok(!exists(api.sessionPaths(paths, id).json), "セッション JSON が消える");
}

async function testSweep() {
  console.log("\n[5] sweepOrphans: 中間ありは温存 / 中間なしは削除");
  const { ctx, recDir, paths } = makeCtx("sweep");

  // (a) 死亡 both + 中間あり → 温存
  const idA = api.newSessionId();
  const outA = path.join(recDir, "sweepA.m4a");
  const interA = api.intermediatePaths(outA);
  fs.writeFileSync(interA.sys, "s");
  fs.writeFileSync(interA.mic, "m");
  api.writeSessionMeta(paths, {
    id: idA, pid: 999999, platform: "darwin", source: "both", agc: "on",
    out: outA, bin: fakeBin, startedAt: Date.now(),
  });

  // (b) 死亡 system + 中間なし → 削除
  const idB = api.newSessionId();
  api.writeSessionMeta(paths, {
    id: idB, pid: 999998, platform: "darwin", source: "system", agc: "on",
    out: path.join(recDir, "sweepB.m4a"), bin: fakeBin, startedAt: Date.now(),
  });

  api.sweepOrphans(ctx);
  ok(exists(api.sessionPaths(paths, idA).json), "中間あり死亡セッションは温存（remix 待ち）");
  ok(!exists(api.sessionPaths(paths, idB).json), "中間なし死亡セッションは削除");
}

async function testStartError() {
  console.log("\n[6] 起動失敗（pidfile 無し）→ StartError");
  const { ctx, recDir, paths } = makeCtx("starterr");
  process.env.FAKE_NO_PIDFILE = "1";
  let threw = false;
  let sessionCountBefore = api.listSessions(paths).length;
  try {
    await api.startRecording(ctx, startOpts(recDir, "system", "err1"));
  } catch (e) {
    threw = true;
    ok(e.name === "StartError", `StartError が投げられる（実際: ${e.name}）`);
  }
  delete process.env.FAKE_NO_PIDFILE;
  ok(threw, "起動失敗で throw する");
  ok(api.listSessions(paths).length === sessionCountBefore, "失敗時にセッション JSON を残さない");
}

async function testRestoreClassify() {
  console.log("\n[7] restoreInProgressSessions: 生存=active / 死亡+中間=needsRemix");
  const { ctx, recDir, paths } = makeCtx("restore");
  delete process.env.FAKE_MIX_FAIL;

  // 生存セッション（実プロセス）
  const live = await api.startRecording(ctx, startOpts(recDir, "system", "live1"));

  // 死亡 both + 中間あり
  const deadId = api.newSessionId();
  const deadOut = path.join(recDir, "dead1.m4a");
  const inter = api.intermediatePaths(deadOut);
  fs.writeFileSync(inter.sys, "s");
  fs.writeFileSync(inter.mic, "m");
  api.writeSessionMeta(paths, {
    id: deadId, pid: 999999, platform: "darwin", source: "both", agc: "on",
    out: deadOut, bin: fakeBin, startedAt: Date.now(),
  });

  const r = api.restoreInProgressSessions(ctx);
  ok(r.active.some((m) => m.id === live.sessionId), "生存セッションが active に分類");
  ok(r.needsRemix.some((m) => m.id === deadId), "死亡+中間が needsRemix に分類");

  await api.stopRecording(ctx, live.sessionId); // 後始末
}

async function testWatcherExternalStop() {
  console.log("\n[8] SessionWatcher: 外部停止（蓋閉じ/クラッシュ相当）→ 自動 finalize");
  const { ctx, recDir } = makeCtx("watcher");
  delete process.env.FAKE_MIX_FAIL;
  const started = await api.startRecording(ctx, startOpts(recDir, "system", "watch1"));

  const terminal = await new Promise((resolve) => {
    const w = new api.SessionWatcher(
      ctx,
      started.meta,
      () => {},
      (ev) => resolve(ev)
    );
    w.start();
    // 外部から SIGTERM（sysrec 相当の fake が finalize してデータを残す）
    setTimeout(() => {
      try { process.kill(started.meta.pid, "SIGTERM"); } catch {}
    }, 300);
  });

  ok(terminal.event === "stopped", `watcher が stopped を検出（実際: ${terminal.event}）`);
  ok(exists(started.out), "外部停止でも録音ファイルが残る");
  ok(!exists(api.sessionPaths(ctx.paths, started.sessionId).json), "finalize でセッションが片付く");
}

// ====================================================================
// Issue #4: AutoGain オフ（手動ミキサー含む）は mix も AGC も通らないため、
// single ソースでは停止時に仕上げの正規化を掛ける。失敗しても録音は失わない。
async function testSingleNormalizeWhenAgcOff() {
  console.log("\n[9] single + AutoGain オフ: 停止時に normalize を通す");
  const { ctx, recDir, paths } = makeCtx("norm-off");
  delete process.env.FAKE_NORMALIZE_FAIL;
  const { sessionId, out } = await api.startRecording(ctx, {
    ...startOpts(recDir, "mic", "norm1"),
    agc: false,
  });
  const ev = await api.stopRecording(ctx, sessionId);
  ok(ev.event === "stopped", `event=stopped（実際: ${ev.event}）`);
  ok(exists(out), "最終 .m4a が存在");
  ok(
    fs.readFileSync(out, "utf8").includes("fake-normalized"),
    "AutoGain オフの single は normalize 済みファイルに差し替わる"
  );
  ok(!exists(`${out}.norm.m4a`), "normalize の一時ファイルが残らない");
  ok(!exists(api.sessionPaths(paths, sessionId).json), "停止後にセッション JSON が消える");
}

// 録音時 AGC はゲート（-42 dBFS）未満に反応しないので「AGC オン＝補正済み」は成り立たない。
// 実測で AutoGain オンの system 単独がオフより 18 dB 小さくなっていたため、AutoGain の
// 有無に関わらず normalize を通す（無駄な再エンコードは sysrec 側の exit 3 で防ぐ）。
async function testSingleNormalizeWhenAgcOn() {
  console.log("\n[10] single + AutoGain オン: normalize を通す（AGC はゲート未満に効かないため）");
  const { ctx, recDir } = makeCtx("norm-on");
  delete process.env.FAKE_NORMALIZE_FAIL;
  const { sessionId, out } = await api.startRecording(ctx, startOpts(recDir, "mic", "norm2"));
  const ev = await api.stopRecording(ctx, sessionId);
  ok(ev.event === "stopped", `event=stopped（実際: ${ev.event}）`);
  ok(
    fs.readFileSync(out, "utf8").includes("fake-normalized"),
    "AutoGain オンでも single は normalize 済みファイルに差し替わる"
  );
  ok(!exists(`${out}.norm.m4a`), "normalize の一時ファイルが残らない");
}

// 既に目標レベルなら sysrec は書き出しを省いて exit 3 を返す。呼び出し側は元ファイルを
// そのまま使う（＝意味の無い再エンコードをしない）。
async function testNormalizeUnchangedKeepsOriginal() {
  console.log("\n[10b] normalize が「変更不要」(exit 3) なら元ファイルを据え置く");
  const { ctx, recDir } = makeCtx("norm-skip");
  const { sessionId, out } = await api.startRecording(ctx, startOpts(recDir, "mic", "norm2b"));
  process.env.FAKE_NORMALIZE_UNCHANGED = "1";
  const ev = await api.stopRecording(ctx, sessionId);
  delete process.env.FAKE_NORMALIZE_UNCHANGED;
  ok(ev.event === "stopped", `event=stopped（実際: ${ev.event}）`);
  ok(
    !fs.readFileSync(out, "utf8").includes("fake-normalized"),
    "変更不要なら差し替えず元ファイルのまま"
  );
  ok(exists(out) && ev.bytes > 0, "録音ファイルは残る");
  ok(!exists(`${out}.norm.m4a`), "一時ファイルが残らない");
}

// バイナリはプラグイン本体と別配布なので「main.js だけ更新」が起きる。古いバイナリは
// 新しい引数を黙って無視して 0 バイトの録音を作るため、録音を始める前に弾く。
async function testOldBinaryRejectedAtStart() {
  console.log("\n[10c] 古い sysrec は録音開始前に弾く（版数ハンドシェイク）");
  const { ctx, recDir, paths } = makeCtx("old-bin");
  process.env.FAKE_OLD_BINARY = "1";
  let err = null;
  try {
    await api.startRecording(ctx, startOpts(recDir, "mic", "oldbin"));
  } catch (e) {
    err = e;
  } finally {
    delete process.env.FAKE_OLD_BINARY;
  }
  ok(err !== null, "古いバイナリでは startRecording が失敗する");
  ok(
    err && /古い/.test(err.message) && /sysrec を取得/.test(err.message),
    "原因と直し方（sysrec を取得）を伝える文言になっている"
  );
  // sysrec を起動する前に弾くので、セッションディレクトリすら作られない。
  const leftovers = exists(paths.sessionsDir) ? fs.readdirSync(paths.sessionsDir) : [];
  ok(leftovers.length === 0, "起動前に弾くのでセッションを残さない");
}

async function testNormalizeFailKeepsRecording() {
  console.log("\n[11] normalize 失敗でも録音は失わない（元ファイル温存）");
  const { ctx, recDir } = makeCtx("norm-fail");
  const { sessionId, out } = await api.startRecording(ctx, {
    ...startOpts(recDir, "mic", "norm3"),
    agc: false,
  });
  process.env.FAKE_NORMALIZE_FAIL = "1";
  const ev = await api.stopRecording(ctx, sessionId);
  delete process.env.FAKE_NORMALIZE_FAIL;
  ok(ev.event === "stopped", `normalize 失敗でも event=stopped（実際: ${ev.event}）`);
  ok(exists(out) && ev.bytes > 0, "元の録音ファイルがそのまま残る");
  ok(!exists(`${out}.norm.m4a`), "失敗した一時ファイルは掃除される");
}

// ====================================================================
// DSP 契約テスト: レベル処理の定数は Swift（sysrec 本体）と TypeScript（Windows 経路
// agc.ts）に二重実装されており、片側だけ変わる事故が実際に起きた。実バイナリの
// `dsp-spec` 出力と TS 定数を突き合わせ、両者の一致を機械的に保証する。
// 実バイナリが無い環境（CI の Linux 等）ではスキップする（fake では契約検証にならない）。
async function testDspContract() {
  console.log("\n[14] DSP 契約: sysrec dsp-spec と agc.ts の定数が一致");
  const bin = path.join(process.cwd(), "native", "sysrec", "sysrec");
  if (!exists(bin)) {
    console.log("  - スキップ: 実バイナリなし（npm run build-sysrec 後に検証されます）");
    return;
  }
  let spec;
  try {
    const { execFileSync } = await import("node:child_process");
    spec = JSON.parse(execFileSync(bin, ["dsp-spec"], { encoding: "utf8", timeout: 5000 }));
  } catch {
    ok(false, "実バイナリが dsp-spec に応答する（古いバイナリの可能性）");
    return;
  }
  // Float32 経由の丸めがあるため相対誤差 1e-4 で比較する。
  const near = (a, b) => Math.abs(a - b) <= Math.abs(b) * 1e-4;
  const pairs = [
    ["agc.targetRms", spec.agc?.targetRms, api.AGC_TARGET_RMS],
    ["agc.gateRms", spec.agc?.gateRms, api.AGC_GATE_RMS],
    ["agc.minGain", spec.agc?.minGain, api.AGC_MIN_GAIN],
    ["agc.maxGain", spec.agc?.maxGain, api.AGC_MAX_GAIN],
    ["norm.targetRms", spec.norm?.targetRms, api.NORM_TARGET_RMS],
    ["norm.gateRms", spec.norm?.gateRms, api.NORM_GATE_RMS],
    ["norm.minGain", spec.norm?.minGain, api.NORM_MIN_GAIN],
    ["norm.maxGain", spec.norm?.maxGain, api.NORM_MAX_GAIN],
    ["gate.floor", spec.gate?.floor, api.GATE_FLOOR],
    ["gate.holdSec", spec.gate?.holdSec, api.GATE_HOLD_SEC],
    ["gate.openTau", spec.gate?.openTau, api.GATE_OPEN_TAU],
    ["gate.closeTau", spec.gate?.closeTau, api.GATE_CLOSE_TAU],
  ];
  for (const [name, swiftVal, tsVal] of pairs) {
    ok(
      typeof swiftVal === "number" && near(swiftVal, tsVal),
      `${name}: Swift=${swiftVal} ≒ TS=${tsVal}`
    );
  }
}

// ====================================================================
// Windows の仕上げ正規化（取り込み時）。macOS の `sysrec normalize` に相当する段で、
// 狙いは「録音レベルを OS の出力音量から独立させる」こと。Windows 実機が無いので、
// 中核の純関数を数値で検証する。
function testWebNormalizerCore() {
  console.log("\n[13] Windows 仕上げ正規化の中核ロジック（出力音量からの独立）");
  const dt = 0.1;

  // ヘルパ: 一定 RMS を sec 秒ぶん流したあとの状態。
  const feed = (rms, sec, s = api.initialNormalizerState()) => {
    for (let i = 0; i < Math.round(sec / dt); i++) s = api.nextNormalizerState(rms, s, dt);
    return s;
  };

  // 1) ウォームアップ中はゲインを動かさない（冒頭の一瞬で暴れない）。
  const warm = feed(0.05, api.NORM_WARMUP_SEC - 0.3);
  ok(warm.gain === 1, `有音 ${api.NORM_WARMUP_SEC}s 未満ではゲイン 1.0 のまま（実際: ${warm.gain}）`);

  // 2) 十分流せば目標 -14 dBFS へ収束する。
  const conv = feed(0.05, 40);
  const want = api.NORM_TARGET_RMS / 0.05;
  ok(
    Math.abs(conv.gain - want) / want < 0.02,
    `目標 -14 dBFS へ収束（狙い ${want.toFixed(2)} / 実際 ${conv.gain.toFixed(2)}）`
  );

  // 3) **これが本題**: 出力音量で入力が半分になっても、最終的な出力レベルは同じになる。
  //    Windows のループバックは出力音量の影響を受けるため、ここが独立していないと困る。
  const loud = feed(0.08, 40);
  const quiet = feed(0.04, 40); // 出力音量を半分に絞った相当（-6 dB）
  const outLoud = 0.08 * loud.gain;
  const outQuiet = 0.04 * quiet.gain;
  ok(
    Math.abs(outLoud - outQuiet) / outLoud < 0.02,
    `入力が半分でも出力レベルは一致＝出力音量から独立（${outLoud.toFixed(3)} vs ${outQuiet.toFixed(3)}）`
  );

  // 4) 上限クランプ +18 dB。ゲート超え(>0.0079)だが目標まで 8 倍以上要る入力で確認する。
  const tiny = feed(0.01, 60);
  ok(
    Math.abs(tiny.gain - api.NORM_MAX_GAIN) / api.NORM_MAX_GAIN < 0.02,
    `小さい入力は +18 dB でクランプ（実際: ${tiny.gain.toFixed(2)}）`
  );
  // 過大入力は下げる（RMS は 1.0 が上限なので下限クランプ -18dB には実際には届かない）。
  // 期待値は定数から導出する（目標値を変えたときにテストが黙って古い前提に留まらないように）。
  const huge = feed(0.9, 60);
  const hugeWant = api.NORM_TARGET_RMS / 0.9;
  ok(
    Math.abs(huge.gain - hugeWant) / hugeWant < 0.05 && huge.gain >= api.NORM_MIN_GAIN,
    `過大入力は下げる・下限を割らない（狙い ${hugeWant.toFixed(3)} / 実際 ${huge.gain.toFixed(3)}）`
  );

  // 5) 出力音量を絞りすぎて素材全体がゲート(-42 dBFS)未満でも救済する（macOS と同じ）。
  //    ここが無いと「一番救済が要る素材ほど無補正」になる（Issue #4 と同じ穴）。
  const belowGate = feed(0.004, 60);
  ok(
    belowGate.gain > 4,
    `全体がゲート未満でもゲート無しで測り直して持ち上げる（実際: ${belowGate.gain.toFixed(2)}）`
  );

  // 6) ただし実質デジタル無音（-74 dBFS 未満）は素通し（ノイズを増幅しない）。
  const silent = feed(0.00005, 60);
  ok(silent.gain === 1, `実質無音では素通し（実際: ${silent.gain}）`);

  // 6) 無音区間は測定に含めない（会話の合間でゲインが動かない＝静的に保たれる）。
  const speech = feed(0.05, 30);
  const withGaps = feed(api.NORM_GATE_RMS / 2, 30, feed(0.05, 30));
  ok(
    Math.abs(withGaps.gain - speech.gain) / speech.gain < 0.02,
    `無音を挟んでもゲインは動かない（${speech.gain.toFixed(3)} → ${withGaps.gain.toFixed(3)}）`
  );

  // 7) 収束後は安定＝静的ゲインとして振る舞う（累積平均なので後半ほど動かない）。
  const a = feed(0.05, 60);
  const b = feed(0.05, 10, a);
  ok(
    Math.abs(b.gain - a.gain) / a.gain < 0.005,
    `収束後は静的（60s: ${a.gain.toFixed(4)} → 70s: ${b.gain.toFixed(4)}）`
  );
}

// ====================================================================
// Windows(Web Audio) の AGC 中核。macOS の sysrec AGCProcessor と同じ挙動になっているかを
// 数値で確認する（Windows 実機が無くても回帰を検出できるようにするため）。
function testWebAgcCore() {
  console.log("\n[12] Windows AGC の中核ロジック（macOS AGCProcessor と同値）");
  const dt = 0.1;

  // 1) 小さい音（-40 dBFS ≒ 0.01）は目標 -20 dBFS(0.1) へ向けて持ち上げる。冒頭は即時追従。
  const quiet = api.nextAgcState(0.01, api.initialAgcState(), dt);
  ok(quiet.locked, "最初の有音チャンクで即時追従（locked）");
  ok(
    Math.abs(quiet.gain - api.AGC_MAX_GAIN) < 1e-9,
    `小さい音は最大ゲイン +12dB でクランプ（実際: ${quiet.gain.toFixed(3)}）`
  );

  // 2) 過大入力は下げる。ただし最小ゲイン -18dB でクランプ。
  const loud = api.nextAgcState(1.0, api.initialAgcState(), dt);
  ok(
    Math.abs(loud.gain - api.AGC_MIN_GAIN) < 1e-9,
    `過大入力は最小ゲイン -18dB でクランプ（実際: ${loud.gain.toFixed(3)}）`
  );

  // 3) ちょうど目標レベルなら 1.0 のまま。
  const onTarget = api.nextAgcState(api.AGC_TARGET_RMS, api.initialAgcState(), dt);
  ok(Math.abs(onTarget.gain - 1) < 1e-9, "目標レベルちょうどならゲイン 1.0");

  // 4) ゲート未満（無音・ノイズ床）はブーストせず 1.0 へ戻り、再アームされる。
  let s = { gain: 4, locked: true };
  for (let i = 0; i < 40; i++) s = api.nextAgcState(api.AGC_GATE_RMS / 2, s, dt);
  ok(s.gain === 1 && !s.locked, `無音ではゲインが 1.0 へ戻り再アーム（実際: ${s.gain}）`);

  // 5) 上げは遅く・下げは速い（tau 3.0 / 0.4）。同じ dt での移動量で比較する。
  const up = api.nextAgcState(0.01, { gain: 1, locked: true }, dt).gain - 1;
  const down = 1 - api.nextAgcState(1.0, { gain: 1, locked: true }, dt).gain;
  ok(down > up, `下げのほうが速く追従する（上げ ${up.toFixed(4)} < 下げ ${down.toFixed(4)}）`);

  // 6) RMS 計算（フルスケール正弦波は 1/√2 ≒ 0.707）。
  const sine = new Float32Array(1024);
  for (let i = 0; i < sine.length; i++) sine[i] = Math.sin((2 * Math.PI * i) / 64);
  ok(Math.abs(api.rmsOf(sine) - Math.SQRT1_2) < 0.01, "rmsOf: 正弦波の RMS が 1/√2");
  ok(api.rmsOf(new Float32Array(256)) === 0, "rmsOf: 無音は 0");
}

// ====================================================================
// Windows(Web Audio) のノイズゲート中核。macOS の sysrec NoiseGate（DspKit.swift）と
// 同じ挙動になっているかを数値で確認する（Windows 実機が無くても回帰を検出できるように）。
function testWebGateCore() {
  console.log("\n[15] Windows ノイズゲートの中核ロジック（macOS NoiseGate と同値）");
  const dt = 0.1;
  const open = api.gateOpenRmsOf("-40"); // 10^(-40/20) = 0.01

  // 1) 閾値の解釈: "off"/不正値は無効、dBFS 文字列は線形 RMS へ。
  ok(api.gateOpenRmsOf("off") === null, `"off" はゲート無効（null）`);
  ok(api.gateOpenRmsOf("ほげ") === null, "不正値はゲート無効（null）");
  ok(Math.abs(open - 0.01) < 1e-12, `"-40" の開閾値は線形 0.01（実際: ${open}）`);

  // 2) 有音（閾値超え）なら 1 tick でほぼ全開する（開 8ms ≪ dt。語頭を切らない）。
  let s = { gain: 0, hold: 0 };
  s = api.nextGateState(0.02, open, s, dt);
  ok(s.gain > 0.99, `有音で 1 tick で開く（実際: ${s.gain.toFixed(4)}）`);

  // 3) 無音になっても hold(0.2s) の間は開いたまま（息継ぎ・語間で切れない）。
  s = api.nextGateState(0.001, open, s, dt);
  ok(s.gain > 0.99, `無音 ${dt}s では hold で開いたまま（実際: ${s.gain.toFixed(4)}）`);

  // 4) hold が切れたら緩やかに閉じ始める（閉 150ms。1 tick で全閉しない＝チャタリング防止）。
  const beforeClose = s.gain;
  s = api.nextGateState(0.001, open, s, dt);
  ok(
    s.gain < beforeClose && s.gain > 0.3,
    `hold 後は緩やかに閉じる（${beforeClose.toFixed(3)} → ${s.gain.toFixed(3)}）`
  );

  // 5) 無音が続けば floor（0）までほぼ全閉する。
  for (let i = 0; i < 20; i++) s = api.nextGateState(0.001, open, s, dt);
  ok(s.gain < 0.01, `無音 2s でほぼ全閉（実際: ${s.gain.toExponential(2)}）`);

  // 6) 全閉からの再有音でも 1 tick で開き直す（再アーム不要・語頭を切らない）。
  s = api.nextGateState(0.02, open, s, dt);
  ok(s.gain > 0.99, `全閉から即再開する（実際: ${s.gain.toFixed(4)}）`);

  // 7) 境界: 閾値ちょうどは有音（>= 判定・sysrec と同じ）。
  const at = api.nextGateState(open, open, { gain: 0, hold: 0 }, dt);
  ok(at.gain > 0.99, "閾値ちょうどの入力は有音として開く（>= 判定）");
}

// ====================================================================
// [16] Windows のセキュリティ機能による whisper ブロックの判定（Issue #8）。
// Windows 実機が無くても回帰を検出できるよう、platform を注入して両 OS を検証する。
function testWinBlockDetection() {
  console.log("\n[16] Windows の実行ブロック判定（whisper・Issue #8）");
  const WIN = "win32";
  const MAC = "darwin";
  const INVALID_IMAGE_HASH = 3221226024; // 0xC0000428 署名検証で拒否
  const DLL_NOT_FOUND = 3221225781; // 0xC0000135 依存 DLL 不足

  // 1) 出力ゼロのまま署名エラーで落ちた＝実行前に止められている。
  ok(
    api.isBlockedExit(INVALID_IMAGE_HASH, false, WIN),
    "出力ゼロ＋STATUS_INVALID_IMAGE_HASH をブロックと判定する"
  );

  // 2) 何か出力していれば whisper は実際に走っている＝ブロックではない（誤検出防止）。
  ok(
    !api.isBlockedExit(INVALID_IMAGE_HASH, true, WIN),
    "出力があればブロックと判定しない（whisper 自身の失敗）"
  );

  // 3) POSIX の終了コードは 0-255 なので、同じ値でも Windows 以外では判定しない。
  ok(!api.isBlockedExit(225, false, MAC), "macOS では exit 225 をブロックと判定しない");
  ok(api.isBlockedExit(225, false, WIN), "Windows では ERROR_VIRUS_INFECTED をブロックと判定する");

  // 4) CreateProcess 自体が失敗する経路（libuv がマップできず UNKNOWN になる）。
  ok(
    api.isBlockedSpawnError({ code: "UNKNOWN" }, WIN),
    "spawn の UNKNOWN をブロックと判定する（Windows）"
  );
  ok(
    !api.isBlockedSpawnError({ code: "EACCES" }, MAC),
    "macOS の EACCES はブロックと判定しない（実行権限の問題）"
  );
  ok(
    !api.isBlockedSpawnError({ code: "ENOENT" }, WIN),
    "ENOENT はブロックと判定しない（ファイルが無いだけ）"
  );
  ok(
    !api.isBlockedSpawnError({ code: "ETIMEDOUT" }, WIN),
    "ETIMEDOUT はブロックと判定しない（タイムアウト）"
  );

  // 5) DLL 不足はブロックとは別問題（案内も再取得と異なる）。
  ok(api.isMissingDllExit(DLL_NOT_FOUND, WIN), "STATUS_DLL_NOT_FOUND を DLL 不足と判定する");
  ok(
    !api.isBlockedExit(DLL_NOT_FOUND, false, WIN),
    "DLL 不足はブロックと判定しない（取り違え防止）"
  );

  // 6) サポート用に終了コードを人間が読める形にする。
  ok(
    api.describeExitCode(INVALID_IMAGE_HASH).includes("STATUS_INVALID_IMAGE_HASH"),
    "既知コードは名前付きで説明する"
  );
  ok(api.describeExitCode(3).includes("exit 3"), "未知コードは exit 値をそのまま出す");
}

// ====================================================================
// [17] 録音レベルのモードと agc / manualMix の対応（Issue #12）。
function testLevelMode() {
  console.log("\n[17] 録音レベル（自動／手動／調整なし）の対応");
  for (const [agc, manualMix, expected] of [
    [true, false, "auto"],
    [false, true, "manual"],
    [false, false, "none"],
    [true, true, "manual"], // 旧設定で両方オンなら手動を優先
  ]) {
    const mode = api.levelModeOf(agc, manualMix);
    ok(mode === expected, `agc=${agc} manualMix=${manualMix} → ${expected}（実際: ${mode}）`);
  }
  const expectedFlags = {
    auto: { agc: true, manualMix: false },
    manual: { agc: false, manualMix: true },
    none: { agc: false, manualMix: false },
  };
  ok(api.LEVEL_MODES.length === 3, "モードは 3 つ");
  for (const mode of api.LEVEL_MODES) {
    ok(!api.levelModeHint(mode, false).includes("Windows"), `${mode}: macOS では Windows の断りを出さない`);
    ok(
      api.levelModeHint(mode, true).includes("Windows") === (mode !== "auto"),
      `${mode}: Windows の断りは手動・調整なしだけに出す`
    );
  }
  for (const mode of api.LEVEL_MODES) {
    const f = api.levelFlagsOf(mode);
    const e = expectedFlags[mode];
    ok(
      f.agc === e.agc && f.manualMix === e.manualMix,
      `${mode} → agc=${e.agc} manualMix=${e.manualMix}`
    );
    ok(api.levelModeOf(f.agc, f.manualMix) === mode, `${mode} は往復しても変わらない`);
  }
}

// ====================================================================
// [18] 停止〜保存完了の「保存中」状態と、watcher からの通知（Issue #11）。
function testSavingSessions() {
  console.log("\n[18] 保存中状態（SavingSessions）: 開始・重複開始・解除");
  const s = new api.SavingSessions();
  ok(s.size === 0 && !s.has("a") && s.startTimeOf("a") === null, "初期状態は保存中なし");
  ok(s.longestElapsedSec(5000) === 0, "保存中が無ければ経過は 0 秒");

  ok(s.begin("a", 1000) === true, "開始できる");
  ok(s.has("a") && s.size === 1 && s.startTimeOf("a") === 1000, "保存中になり開始時刻を持つ");
  ok(s.begin("a", 9000) === false, "重複開始は false（二重停止の防止）");
  ok(s.startTimeOf("a") === 1000, "重複開始で開始時刻は変わらない");
  ok(s.elapsedSec("a", 4900) === 3, "経過秒は切り捨て");
  ok(s.elapsedSec("a", 0) === 0, "時計が巻き戻っても負にならない");

  s.begin("b", 3000);
  ok(s.longestElapsedSec(6000) === 5, "複数あるときは最も長い経過秒を返す");
  ok(s.end("a") === true && !s.has("a") && s.has("b"), "解除は対象のセッションだけに効く");
  ok(s.end("a") === false, "二重の解除は何もしない");
  ok(s.end("b") === true && s.size === 0, "全件解除で 0 件に戻る");
  ok(s.begin("a", 7000) === true, "解除後は再び開始できる");
}

/** 死亡 pid のセッションを watcher に渡し、終端までの通知順を記録する。 */
async function runWatcherOnDeadSession(ctx, meta, onFinalizing = () => {}) {
  const calls = [];
  let w;
  const ev = await new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error("watcher が終端に届かない")), 15000);
    w = new api.SessionWatcher(
      ctx,
      meta,
      () => {},
      (e) => {
        calls.push("terminal");
        clearTimeout(timer);
        resolve(e);
      },
      () => {
        calls.push("finalizing");
        onFinalizing();
      }
    );
    w.start();
  }).finally(() => w.stop());
  return { ev, calls };
}

async function testWatcherNotifiesFinalizing() {
  console.log("\n[18b] SessionWatcher: finalize 開始を onTerminal より前に 1 回だけ通知");
  const { ctx, recDir, paths } = makeCtx("saving-watch");
  const out = path.join(recDir, "saving1.m4a");
  fs.writeFileSync(out, "recorded");
  const meta = {
    id: api.newSessionId(), pid: 999999, platform: "darwin", source: "system", agc: "on",
    out, bin: fakeBin, startedAt: Date.now(),
  };
  api.writeSessionMeta(paths, meta);
  const { ev, calls } = await runWatcherOnDeadSession(ctx, meta);
  // 終端後も tick が残っていれば再通知されるので、次の判定周期（3 秒）を越えて待つ
  await new Promise((r) => setTimeout(r, 3500));
  ok(ev.event === "stopped", `event=stopped（実際: ${ev.event}）`);
  ok(calls.join(",") === "finalizing,terminal", `通知順（実際: ${calls.join(",")}）`);
}

async function testWatcherSurvivesNotifyFailure() {
  console.log("\n[18e] SessionWatcher: 保存開始の通知が例外でも保存して終端に届く");
  const { ctx, recDir, paths } = makeCtx("saving-throw");
  const out = path.join(recDir, "throw1.m4a");
  fs.writeFileSync(out, "recorded");
  const meta = {
    id: api.newSessionId(), pid: 999999, platform: "darwin", source: "system", agc: "on",
    out, bin: fakeBin, startedAt: Date.now(),
  };
  api.writeSessionMeta(paths, meta);
  const { ev, calls } = await muteErrors(() =>
    runWatcherOnDeadSession(ctx, meta, () => { throw new Error("ui failed"); })
  );
  ok(ev.event === "stopped", `event=stopped（実際: ${ev.event}）`);
  ok(calls.join(",") === "finalizing,terminal", `通知順（実際: ${calls.join(",")}）`);
}

/** 想定内のエラーログで結果を読みにくくしない。 */
async function muteErrors(fn) {
  const original = console.error;
  console.error = () => {};
  try {
    return await fn();
  } finally {
    console.error = original;
  }
}

async function testStopErrorRecovery() {
  console.log("\n[18f] stop-error: 音声が残っていれば復旧できる・録音中なら復旧させない");
  const { ctx, recDir, paths } = makeCtx("stop-error");
  const newSession = (name, pid) => {
    const out = path.join(recDir, `${name}.m4a`);
    const inter = api.intermediatePaths(out);
    fs.writeFileSync(inter.sys, `${name}-sys`);
    const meta = {
      id: api.newSessionId(), pid, platform: "darwin", source: "both", agc: "on",
      out, bin: fakeBin, startedAt: Date.now(),
    };
    api.writeSessionMeta(paths, meta);
    return { out, inter, meta };
  };

  // 最終ファイルの位置をディレクトリで塞ぎ、rescue の rename を失敗させる（root でも失敗する）
  const a = newSession("blocked", 999999);
  fs.mkdirSync(a.out);
  const err = await api.finalizeSession(ctx, a.meta).then(() => null, (e) => e);
  ok(err !== null, "前提: 保存処理が例外で落ちる");
  ok(exists(a.inter.sys), "中間ファイルは残っている");
  const state = api.inspectStopError(ctx, a.meta.id);
  ok(state.kind === "recoverable" && state.meta.id === a.meta.id, `復旧できると判定（実際: ${state.kind}）`);
  fs.rmdirSync(a.out);
  const rev = await api.remix(ctx, { sessionId: a.meta.id });
  ok(rev.event === "remixed", `原因の解消後は復旧できる（実際: ${rev.event}）`);
  ok(fs.readFileSync(a.out, "utf8").startsWith("blocked-sys"), "元の音声が最終ファイルになる");

  // 生存中の録音: stopped が記録されるまでは対象にしない
  const b = newSession("alive", process.pid);
  ok(api.inspectStopError(ctx, b.meta.id).kind === "still-recording", "録音中なら復旧対象にしない");
  fs.writeFileSync(api.sessionPaths(paths, b.meta.id).status, '{"durationSec":3,"event":"stopped"}\n');
  ok(api.inspectStopError(ctx, b.meta.id).kind === "recoverable", "stopped 記録後なら終了待ちの間でも対象にする");

  // 素材が無い / セッションが無い
  const c = newSession("empty", 999999);
  fs.unlinkSync(c.inter.sys);
  ok(api.inspectStopError(ctx, c.meta.id).kind === "none", "中間ファイルが無ければ対象にしない");
  ok(api.inspectStopError(ctx, "no-such-session").kind === "none", "セッションが無ければ対象にしない");
}

async function testStopTimeoutKeepsRecording() {
  console.log("\n[18g] 停止要求後も sysrec が終わらない: ファイルに触らず、終了後に復旧できる");
  const { ctx, root, recDir, paths } = makeCtx("stop-timeout");
  ok(api.STOP_WAIT.tries * api.STOP_WAIT.everyMs === 20000, "本番の待ち時間は 20 秒のまま");

  const gate = path.join(root, "gate");
  process.env.FAKE_STOP_GATE = gate;
  const started = await api
    .startRecording(ctx, startOpts(recDir, "both", "slow"))
    .finally(() => delete process.env.FAKE_STOP_GATE);
  const { sessionId, out, pid } = started;
  const inter = api.intermediatePaths(out);
  const sp = api.sessionPaths(paths, sessionId);
  try {
    const ev = await api.stopRecording(ctx, sessionId, undefined, { tries: 15, everyMs: 100 });
    ok(ev.event === "stop-error", `event=stop-error（実際: ${ev.event}）`);
    ok(/録音が続いている可能性/.test(ev.message), `録音が続いている可能性を伝える（実際: ${ev.message}）`);
    ok(api.isAlive(pid), "sysrec を強制終了しない");
    ok(
      fs.readFileSync(inter.sys, "utf8") === "partial-sys\n" &&
        fs.readFileSync(inter.mic, "utf8") === "partial-mic\n",
      "書き込み中の中間ファイルは無傷"
    );
    ok(!exists(out), "最終ファイルを作らない");
    ok(exists(sp.json) && exists(sp.pid), "セッション JSON と pid が残る");
    ok(api.inspectStopError(ctx, sessionId).kind === "still-recording", "still-recording と判定する");
    ok(
      api.restoreInProgressSessions(ctx).active.some((m) => m.id === sessionId),
      "終了前に再起動したら録音中として復元する"
    );
  } finally {
    fs.writeFileSync(gate, "");
  }

  for (let i = 0; i < 50 && api.isAlive(pid); i++) await new Promise((r) => setTimeout(r, 100));
  ok(!api.isAlive(pid), "前提: 終了処理が終わりプロセスが消える");
  ok(
    api.restoreInProgressSessions(ctx).needsRemix.some((m) => m.id === sessionId),
    "終了後に再起動したら復旧待ちになる"
  );
  const rev = await api.remix(ctx, { sessionId });
  const text = exists(out) ? fs.readFileSync(out, "utf8") : "";
  ok(rev.event === "remixed", `復旧できる（実際: ${rev.event}）`);
  ok(text.includes("fake-sys") && text.includes("fake-mic"), "書き終わった両方の音声が揃う");
}

// ====================================================================
// [24]〜[26] 録音中にセッション JSON が読めなくなった場合（Issue #15）。
const waitUntilDead = async (pid) => {
  for (let i = 0; i < 50 && api.isAlive(pid); i++) await new Promise((r) => setTimeout(r, 100));
  return !api.isAlive(pid);
};
const killQuietly = (pid) => {
  try { process.kill(pid, "SIGKILL"); } catch {}
};
/** セッションのファイルが 1 つも残っていないか。 */
const leftSessionFiles = (paths, id) =>
  fs.readdirSync(paths.sessionsDir).filter((f) => f.startsWith(id));

async function testStopWithoutSessionJson() {
  console.log("\n[24] セッション JSON が読めなくても、手元の meta で停止・保存する");
  const { ctx, root, recDir, paths } = makeCtx("no-json");
  const breakers = {
    "消失": (json) => fs.unlinkSync(json),
    "破損": (json) => fs.writeFileSync(json, '{"id":"rec_'),
    // 位置をディレクトリで塞ぎ、書き直しも失敗させる
    "書き直し不可": (json) => { fs.unlinkSync(json); fs.mkdirSync(json); },
  };
  for (const [name, breakJson] of Object.entries(breakers)) {
    const { sessionId, out, pid, meta } = await api.startRecording(ctx, startOpts(recDir, "both", name));
    const { json } = api.sessionPaths(paths, sessionId);
    try {
      breakJson(json);
      const ev = await muteErrors(() => api.stopRecording(ctx, sessionId, meta));
      ok(ev.event === "stopped" && ev.path === out, `${name}: event=stopped（実際: ${ev.event} ${ev.message ?? ""}）`);
      ok(await waitUntilDead(pid), `${name}: sysrec が終了する`);
      const text = exists(out) ? fs.readFileSync(out, "utf8") : "";
      ok(text.includes("fake-sys") && text.includes("fake-mic"), `${name}: 両方の音声が最終ファイルに入る`);
      if (name === "書き直し不可") fs.rmdirSync(json);
      const left = leftSessionFiles(paths, sessionId);
      ok(left.length === 0, `${name}: セッションファイルが残らない（実際: ${left.join(",") || "なし"}）`);
    } finally {
      killQuietly(pid);
    }
  }

  // mix 失敗: JSON を書き直しておかないと remix が対象を見つけられない
  const m = await api.startRecording(ctx, startOpts(recDir, "both", "mixfail"));
  const mJson = api.sessionPaths(paths, m.sessionId).json;
  fs.unlinkSync(mJson);
  process.env.FAKE_MIX_FAIL = "1";
  const warned = await api
    .stopRecording(ctx, m.sessionId, m.meta)
    .finally(() => { delete process.env.FAKE_MIX_FAIL; killQuietly(m.pid); });
  ok(warned.event === "stop-warning" && warned.recoverable, `mix 失敗: stop-warning（実際: ${warned.event}）`);
  ok(
    JSON.stringify(api.readSessionMeta(mJson)) === JSON.stringify(m.meta),
    "mix 失敗: JSON が元の内容で書き直されている"
  );
  const rev = await api.remix(ctx, { sessionId: m.sessionId });
  ok(rev.event === "remixed" && exists(m.out), `mix 失敗: remix で復旧できる（実際: ${rev.event}）`);
  ok(leftSessionFiles(paths, m.sessionId).length === 0, "mix 失敗: 復旧後にセッションファイルが残らない");

  // sysrec の終了後に pid が無関係のプロセスへ再利用された状態
  const r = await api.startRecording(ctx, startOpts(recDir, "both", "reused"));
  const other = spawn("sleep", ["60"], { stdio: "ignore" });
  let otherExited = false;
  other.on("exit", () => (otherExited = true));
  try {
    process.kill(r.pid, "SIGTERM");
    ok(await waitUntilDead(r.pid), "pid 再利用: 前提 - 本物の sysrec は終了済み");
    fs.unlinkSync(api.sessionPaths(paths, r.sessionId).json);
    const ev = await api.stopRecording(ctx, r.sessionId, { ...r.meta, pid: other.pid });
    await new Promise((res) => setTimeout(res, 200)); // シグナルが届いていれば exit が来るまで待つ
    ok(!otherExited && api.isAlive(other.pid), "pid 再利用: 無関係のプロセスは生き残る");
    ok(ev.event === "stopped" && exists(r.out), `pid 再利用: 録音は保存される（実際: ${ev.event}）`);

    // 別プロセスの pid を JSON に残すと、再起動後に録音中とみなされ、次の停止で巻き添えになる
    const id = api.newSessionId();
    const out = path.join(recDir, "reused-mixfail.m4a");
    const inter = api.intermediatePaths(out);
    for (const f of [inter.sys, inter.mic]) fs.writeFileSync(f, "recorded");
    process.env.FAKE_MIX_FAIL = "1";
    const failed = await api
      .stopRecording(ctx, id, { ...r.meta, id, out, pid: other.pid })
      .finally(() => delete process.env.FAKE_MIX_FAIL);
    ok(failed.event === "stop-warning", `pid 再利用＋mix 失敗: stop-warning（実際: ${failed.event}）`);
    const restored = api.restoreInProgressSessions(ctx);
    ok(
      !restored.active.some((s) => s.id === id) && restored.needsRemix.some((s) => s.id === id),
      "pid 再利用＋mix 失敗: 再起動後は録音中ではなく復旧待ちになる"
    );
    const again = await api.remix(ctx, { sessionId: id });
    ok(again.event === "remixed" && exists(out), `pid 再利用＋mix 失敗: remix で復旧できる（実際: ${again.event}）`);
    await new Promise((res) => setTimeout(res, 200));
    ok(!otherExited && api.isAlive(other.pid), "pid 再利用＋mix 失敗: 無関係のプロセスは生き残る");
  } finally {
    other.kill("SIGKILL");
    killQuietly(r.pid);
  }

  // ps を実行できない・meta が無い・id が違う: どれもシグナルを送らない
  const n = await api.startRecording(ctx, startOpts(recDir, "both", "undecided"));
  const nJson = api.sessionPaths(paths, n.sessionId).json;
  const originalPath = process.env.PATH;
  try {
    fs.unlinkSync(nJson);
    for (const [name, meta] of [["meta 無し", undefined], ["id 不一致", { ...n.meta, id: "rec_other" }]]) {
      const ev = await api.stopRecording(ctx, n.sessionId, meta);
      ok(
        ev.event === "stop-error" && ev.message === "セッションが見つかりません",
        `${name}: 従来どおり stop-error（実際: ${ev.event} ${ev.message}）`
      );
    }
    ok(fs.readdirSync(paths.sessionsDir).every((f) => !f.endsWith(".json")), "meta 無し・id 不一致: JSON を作らない");

    process.env.PATH = path.join(root, "no-such-dir");
    const ev = await muteErrors(() => api.stopRecording(ctx, n.sessionId, n.meta));
    process.env.PATH = originalPath;
    ok(
      ev.event === "stop-error" && /録音が続いている可能性/.test(ev.message),
      `ps 失敗: 録音が続いている可能性を伝える（実際: ${ev.event} ${ev.message}）`
    );
    ok(api.inspectStopError(ctx, n.sessionId).kind === "still-recording", "ps 失敗: 復旧の対象にしない");
    await new Promise((res) => setTimeout(res, 500)); // シグナルが届いていれば終了している時間
    ok(api.isAlive(n.pid), "どの場合も sysrec にシグナルを送らない");
    ok(
      api.restoreInProgressSessions(ctx).active.some((s) => s.id === n.sessionId),
      "ps 失敗: 再起動すれば録音中として復元できる"
    );
    ok((await api.stopRecording(ctx, n.sessionId)).event === "stopped", "ps 失敗: その後に停止し直せる");
  } finally {
    process.env.PATH = originalPath;
    killQuietly(n.pid);
  }
}

async function testFinalizeWithoutSessionJson() {
  console.log("\n[25] 終了検知からの保存: JSON が無ければ書き直し、正常終了なら残さない");
  const { ctx, recDir, paths } = makeCtx("finalize-no-json");
  fs.mkdirSync(paths.sessionsDir, { recursive: true });
  const newMeta = (name, source) => {
    const out = path.join(recDir, `${name}.m4a`);
    const inter = api.intermediatePaths(out);
    for (const f of source === "both" ? [inter.sys, inter.mic] : [out]) fs.writeFileSync(f, name);
    return {
      id: api.newSessionId(), pid: 999999, platform: "darwin", source, agc: "on",
      out, bin: fakeBin, startedAt: Date.now(),
    };
  };

  const failed = newMeta("watch-mixfail", "both");
  process.env.FAKE_MIX_FAIL = "1";
  const { ev } = await runWatcherOnDeadSession(ctx, failed).finally(() => delete process.env.FAKE_MIX_FAIL);
  ok(ev.event === "stop-warning", `mix 失敗: stop-warning（実際: ${ev.event}）`);
  const rev = await api.remix(ctx, { sessionId: failed.id });
  ok(rev.event === "remixed", `mix 失敗: remix で復旧できる（実際: ${rev.event}）`);

  for (const source of ["both", "system"]) {
    const meta = newMeta(`twice-${source}`, source);
    const both = await Promise.all([api.finalizeSession(ctx, meta), api.finalizeSession(ctx, meta)]);
    ok(both.every((e) => e.event === "stopped"), `${source}: 同時に 2 回呼んでも stopped`);
    ok(leftSessionFiles(paths, meta.id).length === 0, `${source}: 正常終了なら JSON が残らない`);
    await api.finalizeSession(ctx, meta);
    ok(leftSessionFiles(paths, meta.id).length === 0, `${source}: 保存後にもう一度呼んでも JSON が残らない`);
    ok(exists(meta.out), `${source}: 保存済みの録音は残る`);
  }
}

// ====================================================================
// [29][30] セッション JSON が無いまま sysrec を動かし続けない（Issue #18）。
/**
 * pattern に合うファイル（既定はセッション JSON）の書き込みだけを、途中まで書いて ENOSPC で失敗させる。
 * onFail は失敗の直前に呼ぶ（その瞬間の周囲の状態を変えるため）。
 */
async function withWriteFailure(fn, { pattern = /\.json(\.tmp-\d+)?$/, onFail = () => {} } = {}) {
  const original = mutableFs.writeFileSync;
  mutableFs.writeFileSync = (p, data, ...rest) => {
    if (!pattern.test(String(p))) return original(p, data, ...rest);
    onFail();
    original(p, String(data).slice(0, 5), ...rest);
    throw Object.assign(new Error("ENOSPC: no space left on device, write"), { code: "ENOSPC" });
  };
  syncBuiltinESMExports();
  try {
    return await fn();
  } finally {
    mutableFs.writeFileSync = original;
    syncBuiltinESMExports();
  }
}

async function testAbortedStartLeavesNoSysrec() {
  console.log("\n[29] 開始に失敗したら、起動済みの sysrec を終了させて片付ける");
  ok(
    api.START_WAIT?.pidTries * api.START_WAIT?.everyMs === 3000 &&
      api.START_WAIT?.exitTries * api.START_WAIT?.everyMs === 5000,
    "本番の待ち時間は pidfile 3 秒・終了 5 秒"
  );
  const wait = { pidTries: 10, exitTries: 30, everyMs: 100 };
  /** 開始を失敗させ、StartError・sysrec の pid・残ったファイルを返す。 */
  const attempt = async (tag, source, { env = {}, jsonFails = false, onFail, prepare = () => {}, waits = wait }) => {
    const { ctx, root, recDir, paths } = makeCtx(tag);
    fs.mkdirSync(paths.sessionsDir, { recursive: true });
    prepare({ recDir, paths });
    const pidCopy = path.join(root, "pid");
    Object.assign(process.env, { FAKE_PID_COPY: pidCopy, ...env });
    const start = () => api.startRecording(ctx, startOpts(recDir, source, "rec"), waits).then(() => null, (e) => e);
    const err = await (jsonFails ? withWriteFailure(start, { onFail: () => onFail?.(recDir) }) : start()).finally(() => {
      for (const k of ["FAKE_PID_COPY", ...Object.keys(env)]) delete process.env[k];
    });
    const pid = Number(fs.readFileSync(pidCopy, "utf8"));
    return {
      err, pid, recDir, paths,
      alive: api.isAlive(pid),
      state: fs.readdirSync(paths.sessionsDir).filter((f) => !f.endsWith(".log")),
      recordings: fs.readdirSync(recDir).sort(),
    };
  };

  const cases = {
    "JSON を書けない": ["both", { jsonFails: true }, /状態ディレクトリ.*ENOSPC/],
    "pidfile を書けない": ["system", { env: { FAKE_NO_PIDFILE: "keep" } }, /起動を確認できません/],
  };
  for (const [name, [source, options, reason]] of Object.entries(cases)) {
    const r = await attempt("abort", source, options);
    killQuietly(r.pid);
    ok(r.err?.name === "StartError" && reason.test(r.err.message), `${name}: 原因の分かる StartError（実際: ${r.err?.message}）`);
    ok(!/録音が続いている/.test(r.err?.message), `${name}: 終了を確認できたので録音継続の警告は出さない`);
    ok(!r.alive, `${name}: sysrec が終了している`);
    ok(r.state.length === 0, `${name}: 状態ファイルと tmp が残らない（実際: ${r.state.join(",") || "なし"}）`);
    ok(r.recordings.length === 0, `${name}: 録音ファイルが残らない（実際: ${r.recordings.join(",") || "なし"}）`);
  }

  // SIGTERM を送っても終わらない: 書き込み中なので触らない
  const gate = path.join(fs.mkdtempSync(path.join(os.tmpdir(), "rmr-e2e-gate-")), "gate");
  const stuck = await attempt("abort-stuck", "both", {
    jsonFails: true, env: { FAKE_STOP_GATE: gate }, waits: { ...wait, exitTries: 10 },
  });
  try {
    ok(stuck.err?.name === "StartError" && /録音が続いている可能性/.test(stuck.err.message), "終了しない: 録音が続いている可能性を伝える");
    ok(stuck.alive, "終了しない: 強制終了しない");
    const exts = stuck.state.map((f) => path.extname(f)).sort().join(",");
    ok(exts === ".control,.level,.pid,.status", `終了しない: 状態ファイルを残す（実際: ${exts}）`);
    ok(stuck.recordings.join(",") === "rec.mic.m4a,rec.sys.m4a", `終了しない: 録音ファイルを残す（実際: ${stuck.recordings.join(",")}）`);
  } finally {
    fs.writeFileSync(gate, "");
    if (!(await waitUntilDead(stuck.pid))) killQuietly(stuck.pid);
  }

  // 既存の録音・同じ名前を使っている別の録音は消さない
  const existing = await attempt("abort-existing", "both", {
    jsonFails: true,
    prepare: ({ recDir }) => {
      for (const f of ["rec.m4a", "rec-2.sys.m4a", "other.m4a"]) fs.writeFileSync(path.join(recDir, f), f);
    },
  });
  killQuietly(existing.pid);
  ok(
    existing.err && existing.recordings.join(",") === "other.m4a,rec-2.sys.m4a,rec.m4a" &&
      existing.recordings.every((f) => fs.readFileSync(path.join(existing.recDir, f), "utf8") === f),
    `既存のファイルは消えない（実際: ${existing.recordings.join(",")}）`
  );
  const shared = await attempt("abort-shared", "system", {
    jsonFails: true,
    prepare: ({ recDir, paths }) => api.writeSessionMeta(paths, {
      id: "rec_other", pid: process.pid, platform: "darwin", source: "system", agc: "on",
      out: path.join(recDir, "rec.m4a"), bin: fakeBin, startedAt: Date.now(),
    }),
  });
  killQuietly(shared.pid);
  ok(shared.err && shared.recordings.join(",") === "rec.m4a", "別のセッションが同じ出力先なら録音ファイルを消さない");
  ok(shared.state.join(",") === "rec_other.json", "別のセッションの JSON は残る");
  const appeared = await attempt("abort-appeared", "both", {
    jsonFails: true, onFail: (recDir) => fs.writeFileSync(path.join(recDir, "rec.m4a"), "someone else"),
  });
  killQuietly(appeared.pid);
  ok(
    appeared.err && appeared.recordings.join(",") === "rec.m4a",
    `両方の録音では、開始中に現れた同名の最終ファイルを消さない（実際: ${appeared.recordings.join(",") || "なし"}）`
  );

  // ps が使えなくても、自分で起動した子なので止められる（PATH は起動後に壊す）
  const originalPath = process.env.PATH;
  const noPs = await muteErrors(() => attempt("abort-no-ps", "both", {
    jsonFails: true, onFail: () => { process.env.PATH = "/no-such-dir"; },
  })).finally(() => (process.env.PATH = originalPath));
  killQuietly(noPs.pid);
  ok(
    !noPs.alive && noPs.state.length === 0 && !/録音が続いている/.test(noPs.err?.message),
    "ps が使えなくても sysrec を終了させて片付ける"
  );

  // 起動前の書き込み失敗: sysrec は動いていないので、状態ファイルだけ片付ける
  const { ctx, recDir, paths } = makeCtx("abort-prespawn");
  const early = await withWriteFailure(
    () => api.startRecording(ctx, startOpts(recDir, "both", "rec"), wait).then(() => null, (e) => e),
    { pattern: /\.control$/ }
  );
  ok(
    early?.name === "StartError" && /状態ディレクトリ.*ENOSPC.*空き容量/.test(early.message),
    `起動前の書き込み失敗: 原因の分かる StartError（実際: ${early?.message}）`
  );
  const earlyLeft = fs.readdirSync(paths.sessionsDir);
  ok(earlyLeft.length === 0, `起動前の書き込み失敗: 状態ファイルが残らない（実際: ${earlyLeft.join(",") || "なし"}）`);
}

async function testWatcherRestoresSessionJson() {
  console.log("\n[30] SessionWatcher: 録音中に JSON が消えたら書き直し、後始末済みなら残さない");
  const { ctx, recDir, paths } = makeCtx("watch-json");
  const breakers = {
    "消失": (json) => fs.unlinkSync(json),
    "破損": (json) => fs.writeFileSync(json, '{"id":"rec_'),
  };
  // 実際の周期で動かす（2 件を並行させて待ち時間を 1 回分にする）
  await Promise.all(Object.entries(breakers).map(async ([name, breakJson]) => {
    const { sessionId, out, pid, meta } = await api.startRecording(ctx, startOpts(recDir, "both", name));
    const { json } = api.sessionPaths(paths, sessionId);
    const w = new api.SessionWatcher(ctx, meta, () => {}, () => {});
    try {
      breakJson(json);
      w.start();
      for (let i = 0; i < 40 && !api.readSessionMeta(json); i++) await new Promise((r) => setTimeout(r, 100));
      ok(JSON.stringify(api.readSessionMeta(json)) === JSON.stringify(meta), `${name}: 数秒以内に元の内容で書き直す`);
      ok(
        api.restoreInProgressSessions(ctx).active.some((s) => s.id === sessionId),
        `${name}: 再起動すると録音中として復元される`
      );
      w.stop();
      const ev = await api.stopRecording(ctx, sessionId);
      ok(ev.event === "stopped" && exists(out), `${name}: 停止すると保存される（実際: ${ev.event}）`);
      ok(leftSessionFiles(paths, sessionId).length === 0, `${name}: 停止後にセッションファイルが残らない`);
    } finally {
      w.stop();
      killQuietly(pid);
    }
  }));

  /** 3 秒ごとの確認を、待たずに 1 回実行する。 */
  const check = (w) => { w.tick = 2; return w.onInterval(); };
  const newMeta = (name, source, pid) => ({
    id: api.newSessionId(), pid, platform: "darwin", source, agc: "on",
    out: path.join(recDir, `${name}.m4a`), bin: fakeBin, startedAt: Date.now(),
  });

  // 別の vault が保存・後始末した直後: status も JSON も無いが、sysrec はまだ終了しきっていない
  for (const source of ["both", "system"]) {
    const proc = spawn("sleep", ["60"], { stdio: "ignore" });
    const meta = newMeta(`other-vault-${source}`, source, proc.pid);
    fs.writeFileSync(meta.out, "saved by other vault");
    let terminal = null;
    const w = new api.SessionWatcher(ctx, meta, () => {}, (ev) => (terminal = ev));
    try {
      await check(w);
      ok(exists(api.sessionPaths(paths, meta.id).json), `別 vault（${source}）: 前提 - 生存中なので書き直される`);
      proc.kill("SIGKILL");
      await waitUntilDead(proc.pid);
      await check(w);
      ok(terminal !== null, `別 vault（${source}）: 次の確認で終了を検知する`);
      ok(leftSessionFiles(paths, meta.id).length === 0, `別 vault（${source}）: 最終的に JSON が残らない`);
      ok(exists(meta.out), `別 vault（${source}）: 保存済みの録音は残る`);
    } finally {
      proc.kill("SIGKILL");
    }
  }

  // sysrec が stopped を残さず終了し、pid が無関係のプロセスに再利用された状態で停止する
  for (const [name, rewritten] of [["書き直した JSON", true], ["元からある JSON", false]]) {
    const proc = spawn("sleep", ["60"], { stdio: "ignore" });
    let exited = false;
    proc.on("exit", () => (exited = true));
    const meta = newMeta(`reused-${rewritten}`, "system", proc.pid);
    fs.writeFileSync(meta.out, "recorded");
    try {
      if (rewritten) await check(new api.SessionWatcher(ctx, meta, () => {}, () => {}));
      else api.writeSessionMeta(paths, meta);
      ok(api.readSessionMeta(api.sessionPaths(paths, meta.id).json)?.pid === proc.pid, `${name}: 前提 - 再利用された pid が入っている`);
      const ev = await api.stopRecording(ctx, meta.id, meta, { tries: 5, everyMs: 100 });
      await new Promise((r) => setTimeout(r, 200));
      ok(!exited && api.isAlive(proc.pid), `${name}: 停止しても無関係のプロセスは生き残る`);
      ok(
        ev.event === "stopped" && leftSessionFiles(paths, meta.id).length === 0,
        `${name}: 録音は保存され、セッションファイルは残らない（実際: ${ev.event}）`
      );
    } finally {
      proc.kill("SIGKILL");
    }
  }

  // JSON が読めるなら、ps を実行できなくても従来どおり止める
  const n = await api.startRecording(ctx, startOpts(recDir, "system", "no-ps"));
  const originalPath = process.env.PATH;
  try {
    const ev = await muteErrors(() => {
      process.env.PATH = "/no-such-dir";
      const stopping = api.stopRecording(ctx, n.sessionId, n.meta);
      process.env.PATH = originalPath; // ps は起動済み。以降の処理（caffeinate など）には影響させない
      return stopping;
    });
    ok(ev.event === "stopped" && (await waitUntilDead(n.pid)), `JSON あり＋ps 失敗: 従来どおり停止できる（実際: ${ev.event}）`);
  } finally {
    process.env.PATH = originalPath;
    killQuietly(n.pid);
  }

  // 書けない状態が続く間は、エラーを 1 回だけ出して試し続ける
  const meta = newMeta("blocked", "system", process.pid);
  const { json } = api.sessionPaths(paths, meta.id);
  const w = new api.SessionWatcher(ctx, meta, () => {}, () => {});
  fs.mkdirSync(json);
  let errors = 0;
  const originalError = console.error;
  console.error = () => errors++;
  try {
    for (let i = 0; i < 3; i++) await check(w);
  } finally {
    console.error = originalError;
  }
  ok(errors === 1, `書けない間のエラーは 1 回だけ（実際: ${errors}）`);
  ok(leftSessionFiles(paths, meta.id).join(",") === path.basename(json), "書けない間も tmp を残さない");
  fs.rmdirSync(json);
  await check(w);
  ok(api.readSessionMeta(json)?.id === meta.id, "書けるようになれば書き直す");
}

async function testStopSessionPassesMeta() {
  console.log("\n[26] main: 停止時に watcher の meta をバックエンドへ渡す");
  const meta = { id: "rec_main" };
  let received;
  await ui.RemoteMeetingRecorderPlugin.prototype.stopSession.call(
    {
      beginSaving: () => true,
      watchers: new Map([[meta.id, { meta }]]),
      backend: { stop: async (_id, m) => ((received = m), { event: "stopped" }) },
      handleTerminal: () => {},
    },
    meta.id
  );
  ok(received === meta, "watchers から外す前の meta が渡る");
}

/**
 * ブラウザの録音 API を最小限のスタブに差し替えて fn を実行する（開始処理を通しで動かすため）。
 * fn に渡す env: mode（"track-ended" / "start-fails" で異常を再現）、track（最後に渡したマイクの
 * トラック）、ctxClosed、trackSettings（getSettings の戻り値）、debugLogs（console.debug の引数）、
 * onGetUserMedia(constraints)（例外を投げると取得失敗になる）。
 */
async function withWebAudioStubs(fn) {
  const env = {
    mode: "normal", track: null, ctxClosed: false, trackSettings: {}, debugLogs: [],
    onGetUserMedia: () => {},
  };
  const node = () => ({
    gain: { value: 1 }, threshold: {}, knee: {}, ratio: {}, attack: {}, release: {},
    fftSize: 256, frequencyBinCount: 128, stream: {},
    connect() {}, disconnect() {}, getFloatTimeDomainData() {}, getByteTimeDomainData() {},
  });
  class FakeAudioContext {
    state = "running";
    currentTime = 0;
    sampleRate = 48000;
    async resume() {}
    async close() { env.ctxClosed = true; }
  }
  for (const m of [
    "createMediaStreamDestination", "createDynamicsCompressor", "createMediaStreamSource",
    "createGain", "createAnalyser",
  ]) FakeAudioContext.prototype[m] = node;
  class FakeMediaRecorder {
    static isTypeSupported() { return true; }
    state = "inactive";
    start() {
      if (env.mode === "start-fails") throw new Error("start failed");
      this.state = "recording";
      setTimeout(() => {
        if (env.mode === "track-ended") env.track.readyState = "ended";
        this.onstart?.();
      }, 10);
    }
    stop() { this.state = "inactive"; setTimeout(() => this.onstop?.(), 0); }
  }
  const stubs = {
    AudioContext: FakeAudioContext,
    MediaRecorder: FakeMediaRecorder,
    MediaStream: class {},
    navigator: {
      mediaDevices: {
        enumerateDevices: async () => [],
        getUserMedia: async (constraints) => {
          env.onGetUserMedia(constraints);
          const track = (env.track = {
            readyState: "live", released: false, label: "",
            stop() { this.released = true; }, addEventListener() {},
            getSettings: () => env.trackSettings,
          });
          return { getAudioTracks: () => [track], getTracks: () => [track] };
        },
      },
    },
  };
  const originals = Object.keys(stubs).map((k) => [k, Object.getOwnPropertyDescriptor(globalThis, k)]);
  for (const [k, value] of Object.entries(stubs)) {
    Object.defineProperty(globalThis, k, { value, configurable: true, writable: true });
  }
  const originalDebug = console.debug;
  console.debug = (...args) => env.debugLogs.push(args);
  try {
    await fn(env);
  } finally {
    console.debug = originalDebug;
    for (const [k, d] of originals) {
      if (d) Object.defineProperty(globalThis, k, d);
      else delete globalThis[k];
    }
  }
}

async function testWebTrackEndedWhileStarting() {
  console.log("\n[20] Windows: 起動待ちの間に切れたトラックは録音開始の失敗にする");
  const { ctx, recDir, paths } = makeCtx("web-start");
  Object.assign(ctx.settings, { micNoiseGate: "off", sysNoiseGate: "off" });

  await withWebAudioStubs(async (env) => {
    const attempt = async (m) => {
      env.mode = m;
      env.ctxClosed = false;
      let error = null;
      let started = null;
      let notified = 0;
      try {
        started = await api.startWebRecording(ctx, startOpts(recDir, "mic", m), () => notified++);
      } catch (e) {
        error = e;
      }
      return { error, started, notified, released: env.track.released, ctxClosed: env.ctxClosed };
    };
    const normal = await attempt("normal");
    ok(normal.error === null, `前提: 切れていなければ開始できる（実際: ${normal.error?.message ?? "成功"}）`);
    await normal.started?.recorder.stop();
    const sessionsBefore = api.listSessions(paths).length;

    const ended = await attempt("track-ended");
    const failed = await attempt("start-fails"); // 既存の開始失敗（比較用）
    ok(
      ended.error?.name === "StartError" && ended.error.message.includes("切断"),
      `StartError になる（実際: ${ended.error?.message}）`
    );
    ok(ended.released && ended.ctxClosed, "マイクと AudioContext を解放する");
    ok(ended.notified === 0, "開始失敗なので予期しない終了の通知は出さない");
    ok(api.listSessions(paths).length === sessionsBefore, "セッション JSON を残さない");
    const left = (m) => fs.statSync(path.join(recDir, `${m}.m4a`), { throwIfNoEntry: false })?.size;
    ok(
      failed.error?.name === "StartError" && failed.released && left("track-ended") === left("start-fails"),
      `作りかけのファイルの扱いは既存の開始失敗と同じ（実際: ${left("track-ended")} / ${left("start-fails")} バイト）`
    );
  });
}

// ====================================================================
// [21]〜[23] マイクのノイズリダクション（Issue #13）。
async function testMicNoiseReductionSettings() {
  console.log("\n[21] ノイズリダクションの設定: 既定値・OS 別の独立・値の無い data.json");
  const load = async (data) => {
    const plugin = new ui.RemoteMeetingRecorderPlugin();
    plugin.loadData = async () => data;
    await plugin.loadSettings();
    return plugin.settings;
  };
  for (const [label, data] of [["data.json 無し", null], ["キーの無い data.json", { micNoiseGate: "-34" }]]) {
    const s = await load(data);
    ok(
      s.micNoiseReductionMac === false && s.micNoiseReductionWin === true,
      `${label}: 従来の動作になる（macOS=オフ・Windows=オン）`
    );
  }
  const saved = await load({ micNoiseReductionMac: true, micNoiseReductionWin: false });
  ok(saved.micNoiseReductionMac && !saved.micNoiseReductionWin, "保存済みの値は既定値より優先する");

  for (const [isWindows, on] of [[true, false], [false, true]]) {
    const s = { ...api.DEFAULT_MIC_NOISE_REDUCTION };
    const other = api.getMicNoiseReduction(s, !isWindows);
    api.setMicNoiseReduction(s, isWindows, on);
    ok(
      api.getMicNoiseReduction(s, isWindows) === on && api.getMicNoiseReduction(s, !isWindows) === other,
      `${isWindows ? "Windows" : "macOS"} で変えてももう片方の OS の値は変わらない`
    );
  }
}

/** Obsidian の createDiv / createEl などを持つ最小限の DOM 要素。 */
function fakeElement(options = {}) {
  const children = [];
  const listeners = {};
  const create = (o) => {
    const child = fakeElement(o);
    children.push(child);
    return child;
  };
  return {
    text: options.text ?? "", type: options.attr?.type, children, listeners,
    createDiv: create, createSpan: create, createEl: (_tag, o) => create(o),
    empty() {}, setText() {}, addClass() {}, removeClass() {},
    addEventListener: (type, cb) => (listeners[type] = cb),
  };
}

function testMicNoiseReductionRow() {
  console.log("\n[21b] 録音ビュー: ノイズ低減の行（設定と直結・ロック・音源で出し分け）");
  const isWindows = process.platform === "win32";
  const build = (vSource, active = null) => {
    let saves = 0;
    const settings = { ...api.DEFAULT_MIC_NOISE_REDUCTION, micNoiseGate: "-40", sysNoiseGate: "off" };
    const view = Object.create(ui.RecordingView.prototype);
    view.vSource = vSource;
    view.plugin = { settings, activeRecording: active, saveSettings: async () => void saves++ };
    const panel = fakeElement();
    view.buildNoiseRows(panel, active != null);
    const flatten = (el) => [el, ...el.children.flatMap(flatten)];
    const row = panel.children.find((r) => r.children[0].text === "ノイズ低減");
    return {
      settings,
      saves: () => saves,
      checkbox: row && flatten(row).find((el) => el.type === "checkbox"),
    };
  };

  const idle = build("both");
  const before = api.getMicNoiseReduction(idle.settings, isWindows);
  ok(idle.checkbox?.checked === before && !idle.checkbox.disabled, "設定値を表示し、待機中は変更できる");
  idle.checkbox.checked = !before;
  idle.checkbox.listeners.change();
  ok(
    api.getMicNoiseReduction(idle.settings, isWindows) === !before && idle.saves() === 1,
    "切り替えると設定に入り、すぐ保存する"
  );
  ok(build("mic").checkbox && !build("system").checkbox, "音源がシステム音声だけのときは出さない");
  ok(build("system", { source: "both" }).checkbox?.disabled === true, "録音中・保存中はロックする");
}

async function testMicNoiseReductionSettingTab() {
  console.log("\n[21c] 設定画面: トグルは実行中の OS のキーだけを変えて保存する");
  const original = Object.getOwnPropertyDescriptor(process, "platform");
  // もう片方の OS の値が違う場合（表示の取り違えが分かる）と同じ場合（両方への書き込みが分かる）を試す
  for (const [platform, key, otherKey, other] of [
    ["win32", "micNoiseReductionWin", "micNoiseReductionMac", false],
    ["win32", "micNoiseReductionWin", "micNoiseReductionMac", true],
    ["darwin", "micNoiseReductionMac", "micNoiseReductionWin", false],
    ["darwin", "micNoiseReductionMac", "micNoiseReductionWin", true],
  ]) {
    const plugin = new ui.RemoteMeetingRecorderPlugin();
    plugin.loadData = async () => ({ [key]: true, [otherKey]: other });
    await plugin.loadSettings();
    const saved = [];
    Object.assign(plugin, {
      manifest: { name: "test", version: "0.0.0" },
      getPluginDir: () => repoRoot,
      listMicDevices: async () => [],
      saveSettings: async () => void saved.push({ ...plugin.settings }),
    });
    const before = { ...plugin.settings };
    const tab = new ui.RMRSettingTab(null, plugin);
    tab.containerEl = fakeElement();

    Object.defineProperty(process, "platform", { ...original, value: platform });
    try {
      ui.Setting.created.length = 0;
      tab.display();
      const toggle = ui.Setting.created.find((s) => s.name === "マイクのノイズリダクション")?.components[0];
      ok(
        toggle?.value === before[key],
        `${platform}（${otherKey}=${other}）: ${key} の値を表示する（実際: ${toggle?.value}）`
      );
      await toggle?.change(!before[key]);
    } finally {
      Object.defineProperty(process, "platform", original);
    }
    const changed = Object.keys(before).filter((k) => saved[0]?.[k] !== before[k]);
    ok(
      saved.length === 1 && changed.join() === key && saved[0][key] === !before[key],
      `${platform}（${otherKey}=${other}）: ${key} だけを変えて保存する（実際に変わったキー: ${changed.join() || "なし"}）`
    );
  }
}

async function testMicDenoiseArgv() {
  console.log("\n[22] macOS: sysrec へのノイズリダクションの渡し方");
  const { ctx, recDir, root } = makeCtx("denoise");
  Object.assign(ctx.settings, { micNoiseGate: "-40", sysNoiseGate: "off" });
  const argvFile = path.join(root, "argv.txt");
  const run = async (name, source, on, { unsupported = false } = {}) => {
    ctx.settings.micNoiseReductionMac = on;
    // Windows 側の値を見ていないことも確かめるため、常に逆にしておく
    ctx.settings.micNoiseReductionWin = !on;
    process.env.FAKE_ARGV_FILE = argvFile;
    if (unsupported) process.env.FAKE_NO_DENOISE = "1";
    const notices = [];
    try {
      const backend = api.createRecorderBackend({
        getCtx: () => ctx, notify: (m) => notices.push(m), onFinalizing: () => {}, onTerminal: () => {},
      });
      const { sessionId } = await backend.start(startOpts(recDir, source, name));
      const argv = fs.readFileSync(argvFile, "utf8").trimEnd().split("\n");
      const ev = await backend.stop(sessionId);
      return { argv, notices, stopped: ev.event === "stopped" };
    } finally {
      delete process.env.FAKE_ARGV_FILE;
      delete process.env.FAKE_NO_DENOISE;
    }
  };
  const flags = (argv) => argv.filter((a) => a.startsWith("--")).join(" ");
  const baseFlags =
    "--out --source --samplerate --channels --agc --status-file --pidfile " +
    "--control-file --level-file --mic-gate --sys-gate";

  const off = await run("off", "both", false);
  ok(flags(off.argv) === baseFlags, `オフ: 引数は従来と同じ（実際: ${flags(off.argv)}）`);
  ok(off.notices.length === 0, "オフ: 通知しない");

  const on = await run("on", "both", true);
  ok(
    flags(on.argv) === `${baseFlags} --mic-denoise` && on.argv.at(-1) === "on",
    `オン: --mic-denoise on だけが増える（実際の末尾: ${on.argv.slice(-2).join(" ")}）`
  );
  ok(on.notices.length === 0, "オン: 対応版なら通知しない");
  ok((await run("mic", "mic", true)).argv.includes("--mic-denoise"), "マイク単独でも渡す");

  const old = await run("old", "both", true, { unsupported: true });
  ok(flags(old.argv) === baseFlags && old.stopped, "オン＋非対応の sysrec: 引数を渡さず録音は続く");
  ok(
    old.notices.length === 1 && /ノイズリダクション/.test(old.notices[0]) && /sysrec を取得/.test(old.notices[0]),
    "オン＋非対応の sysrec: 更新方法を 1 回だけ通知する"
  );
  const oldOff = await run("old-off", "both", false, { unsupported: true });
  ok(flags(oldOff.argv) === baseFlags && oldOff.notices.length === 0, "オフ＋非対応の sysrec: 何も変わらない");

  for (const unsupported of [false, true]) {
    const sys = await run(`sys-${unsupported}`, "system", true, { unsupported });
    ok(
      flags(sys.argv) === baseFlags && sys.notices.length === 0,
      `システム音声だけ（${unsupported ? "非対応" : "対応"}の sysrec）: 引数も通知も出さない`
    );
  }
}

async function testMicDenoiseDoctor() {
  if (process.platform === "win32") return; // sysrec の診断は Windows では行わない
  console.log("\n[22b] 診断: ノイズリダクションがオンなのに非対応の sysrec なら WARN");
  const { ctx } = makeCtx("denoise-doctor");
  const check = async (on, { unsupported = false, pluginVersion = "0.6.1" } = {}) => {
    Object.assign(ctx, { pluginVersion });
    ctx.settings.micNoiseReductionMac = on;
    if (unsupported) process.env.FAKE_NO_DENOISE = "1";
    try {
      return (await api.runDoctor(ctx)).find((c) => c.id === "binary-version");
    } finally {
      delete process.env.FAKE_NO_DENOISE;
    }
  };
  const warn = await check(true, { unsupported: true });
  ok(
    warn.status === "warn" && /ノイズリダクション/.test(warn.detail) && !!warn.fix,
    `オン＋非対応: WARN と取得ボタン（実際: ${warn.status}）`
  );
  ok((await check(false, { unsupported: true })).status === "ok", "オフ＋非対応: OK のまま");
  const good = await check(true);
  ok(good.status === "ok" && !good.fix, "オン＋対応: OK");
  const both = await check(true, { unsupported: true, pluginVersion: "9.9.9" });
  ok(
    both.status === "warn" && /古いまま/.test(both.detail) && /ノイズリダクション/.test(both.detail),
    "版数も古いときは両方を伝える"
  );
}

async function testDarwinBackendPassesMeta() {
  console.log("\n[28] macOS: バックエンド経由の停止でも、JSON が無ければ渡された meta を使う（Issue #15）");
  const { ctx, recDir, paths } = makeCtx("mac-backend");
  const original = Object.getOwnPropertyDescriptor(process, "platform");
  Object.defineProperty(process, "platform", { ...original, value: "darwin" });
  let backend;
  try {
    backend = api.createRecorderBackend({
      getCtx: () => ctx, notify: () => {}, onFinalizing: () => {}, onTerminal: () => {},
    });
  } finally {
    Object.defineProperty(process, "platform", original);
  }
  const { sessionId, out, pid, meta } = await api.startRecording(ctx, startOpts(recDir, "both", "backend"));
  try {
    fs.unlinkSync(api.sessionPaths(paths, sessionId).json);
    const ev = await backend.stop(sessionId, meta);
    ok(ev.event === "stopped" && exists(out), `event=stopped（実際: ${ev.event}）`);
    ok(await waitUntilDead(pid), "sysrec が終了する");
  } finally {
    killQuietly(pid);
  }
}

async function testWebStopWithoutSessionJson() {
  console.log("\n[27] Windows: セッション JSON が無くても、開始時の meta で保存完了になる（Issue #15）");
  const { ctx, recDir, paths } = makeCtx("web-no-json");
  Object.assign(ctx.settings, { micNoiseGate: "off", sysNoiseGate: "off" });
  await withWebAudioStubs(async () => {
    let terminal = null;
    const original = Object.getOwnPropertyDescriptor(process, "platform");
    Object.defineProperty(process, "platform", { ...original, value: "win32" });
    let backend;
    try {
      backend = api.createRecorderBackend({
        getCtx: () => ctx, notify: () => {}, onFinalizing: () => {}, onTerminal: (e) => (terminal = e),
      });
    } finally {
      Object.defineProperty(process, "platform", original);
    }
    const stops = {
      "明示停止": (r) => backend.stop(r.sessionId, r.meta),
      "予期しない終了": async (r) => {
        await backend.onUnexpectedEnd(r.sessionId);
        return terminal;
      },
    };
    for (const [name, stop] of Object.entries(stops)) {
      const r = await backend.start(startOpts(recDir, "mic", name));
      fs.appendFileSync(r.out, "recorded");
      fs.unlinkSync(api.sessionPaths(paths, r.sessionId).json);
      const ev = await stop(r);
      ok(ev?.event === "stopped" && ev.path === r.out, `${name}: event=stopped（実際: ${ev?.event}）`);
      ok(leftSessionFiles(paths, r.sessionId).length === 0, `${name}: セッションファイルが残らない`);
    }
  });
}

async function testWebNoiseSuppression() {
  console.log("\n[23] Windows: getUserMedia の noiseSuppression が設定に連動する");
  const { ctx, recDir } = makeCtx("web-ns");
  Object.assign(ctx.settings, { micNoiseGate: "off", sysNoiseGate: "off" });
  await withWebAudioStubs(async (env) => {
    const run = async (name, on, { micDevice, missing = false } = {}) => {
      ctx.settings.micNoiseReductionWin = on;
      ctx.settings.micNoiseReductionMac = !on; // macOS 側の値を見ていないことも確かめる
      const requests = [];
      env.debugLogs.length = 0;
      env.trackSettings = { noiseSuppression: "applied" }; // 要求値ではなく実際の値を記録するか
      env.onGetUserMedia = ({ audio }) => {
        requests.push(audio);
        if (missing && audio.deviceId) throw new Error("NotFoundError");
      };
      const r = await api.startWebRecording(ctx, { ...startOpts(recDir, "mic", name), micDevice }, () => {});
      await r.recorder.stop();
      return requests;
    };
    for (const on of [true, false]) {
      const [audio, ...rest] = await run(`ns-${on}`, on);
      ok(
        audio.noiseSuppression === on && rest.length === 0,
        `${on ? "オン" : "オフ"}: noiseSuppression=${on} を明示する（実際: ${audio.noiseSuppression}）`
      );
      ok(audio.echoCancellation === true && audio.autoGainControl === true, "ほかの音声処理は変えない");
      const log = env.debugLogs.find(([m]) => m.includes("マイクの音声処理"))?.[1];
      ok(
        log?.noiseSuppression === "applied" && log.requestedNoiseSuppression === on,
        "要求した値と実際に適用された値を debug ログに残す"
      );
      const retry = await run(`ns-retry-${on}`, on, { micDevice: "missing-device", missing: true });
      ok(
        retry.length === 2 && !!retry[0].deviceId && !retry[1].deviceId &&
          retry.every((a) => a.noiseSuppression === on),
        `指定デバイス失敗後の再試行でも noiseSuppression=${on}`
      );
    }
  });
}

async function testKeepIntermediatesOnSameTitle() {
  console.log("\n[19] 中間ファイルだけ残る録音と同じタイトルで録音しても上書きしない");
  const { ctx, recDir } = makeCtx("same-title");
  const first = path.join(recDir, "meeting.m4a");
  const inter = api.intermediatePaths(first);
  fs.writeFileSync(inter.sys, "precious-sys");
  fs.writeFileSync(inter.mic, "precious-mic");

  const { sessionId, out } = await api.startRecording(ctx, startOpts(recDir, "both", "meeting"));
  const ev = await api.stopRecording(ctx, sessionId);
  ok(out === path.join(recDir, "meeting-2.m4a"), `連番が進む（実際: ${path.basename(out)}）`);
  ok(ev.event === "stopped" && exists(out), "2 本目は普通に保存できる");
  ok(
    fs.readFileSync(inter.sys, "utf8") === "precious-sys" &&
      fs.readFileSync(inter.mic, "utf8") === "precious-mic",
    "元の中間ファイルは無傷"
  );

  fs.writeFileSync(api.intermediatePaths(path.join(recDir, "solo.m4a")).mic, "m");
  ok(
    path.basename(api.resolveOutPath(recDir, "solo")) === "solo-2.m4a",
    "片方の中間ファイルだけでも連番が進む"
  );
  ok(path.basename(api.resolveOutPath(recDir, "fresh")) === "fresh.m4a", "何も無ければ連番は付かない");
}

async function testWatcherFinalizeFailure() {
  console.log("\n[18c] SessionWatcher: finalize が例外でも stop-error で onTerminal に届く");
  const { ctx } = makeCtx("saving-fail");
  const meta = {
    id: api.newSessionId(), pid: 999999, platform: "darwin", source: "both", agc: "on",
    out: undefined, // 壊れた meta（中間ファイルのパスを組み立てられず finalize が reject する）
    bin: fakeBin, startedAt: Date.now(),
  };
  let rejected = false;
  await api.finalizeSession(ctx, meta).catch(() => (rejected = true));
  ok(rejected, "前提: この meta では finalizeSession が reject する");

  const originalError = console.error;
  console.error = () => {}; // 想定内のエラーログで結果を読みにくくしない
  try {
    const { ev, calls } = await runWatcherOnDeadSession(ctx, meta);
    ok(ev.event === "stop-error", `event=stop-error（実際: ${ev.event}）`);
    ok(ev.sessionId === meta.id && !!ev.message, "対象セッションと原因を伝える");
    ok(calls.join(",") === "finalizing,terminal", `通知順（実際: ${calls.join(",")}）`);
  } finally {
    console.error = originalError;
  }
}

// Windows のトラック切断など。実機なしで検証するため platform と recorder を差し替える。
async function testWebUnexpectedEnd() {
  console.log("\n[18d] Windows の予期しない終了: 保存開始 → 停止 → 終端の順に 1 回ずつ通知");
  const { ctx, recDir, paths } = makeCtx("saving-web");
  const run = async (getCtx, id, { onFinalizing = () => {}, rec } = {}) => {
    const calls = [];
    let ev = null;
    const original = Object.getOwnPropertyDescriptor(process, "platform");
    Object.defineProperty(process, "platform", { ...original, value: "win32" });
    let backend;
    try {
      backend = api.createRecorderBackend({
        getCtx,
        notify: () => {},
        onFinalizing: () => {
          calls.push("finalizing");
          onFinalizing();
        },
        onTerminal: (e) => {
          calls.push("terminal");
          ev = e;
        },
      });
    } finally {
      Object.defineProperty(process, "platform", original);
    }
    if (rec) return { calls, backend, terminal: () => ev };
    backend.webRecorders.set(id, { stop: async () => void calls.push("stop") });
    await Promise.all([backend.onUnexpectedEnd(id), backend.onUnexpectedEnd(id)]);
    return { calls: calls.join(","), ev };
  };

  const id = api.newSessionId();
  const out = path.join(recDir, "web1.m4a");
  fs.writeFileSync(out, "recorded");
  api.writeSessionMeta(paths, {
    id, pid: process.pid, platform: "win32", source: "both", agc: "on",
    out, bin: "", startedAt: Date.now(),
  });
  const good = await run(() => ctx, id);
  ok(good.calls === "finalizing,stop,terminal", `通知順（実際: ${good.calls}）`);
  ok(good.ev?.event === "stopped", `event=stopped（実際: ${good.ev?.event}）`);

  const originalError = console.error;
  console.error = () => {}; // 想定内のエラーログで結果を読みにくくしない
  try {
    const bad = await run(() => { throw new Error("ctx failed"); }, "web-bad");
    ok(bad.calls === "finalizing,terminal", `停止が例外でも終端に届く（実際: ${bad.calls}）`);
    ok(
      bad.ev?.event === "stop-error" && bad.ev.message === "ctx failed",
      `event=stop-error（実際: ${bad.ev?.event}）`
    );
  } finally {
    console.error = originalError;
  }

  const notifyFailed = await muteErrors(() =>
    run(() => ctx, "web-notify", { onFinalizing: () => { throw new Error("ui failed"); } })
  );
  ok(
    notifyFailed.calls === "finalizing,stop,terminal",
    `保存開始の通知が例外でも停止して終端に届く（実際: ${notifyFailed.calls}）`
  );

  // 切断の瞬間に「保存中」を通知し、終端は書き切りが終わってから届く
  const id2 = api.newSessionId();
  api.writeSessionMeta(paths, {
    id: id2, pid: process.pid, platform: "win32", source: "both", agc: "on",
    out, bin: "", startedAt: Date.now(),
  });
  const live = await run(() => ctx, id2, { rec: true });
  const cut = new api.WebRecorder({
    out, source: "both", onTerminated: () => void live.backend.onUnexpectedEnd(id2),
  });
  let flushed;
  cut.writeChain = new Promise((r) => (flushed = r));
  live.backend.webRecorders.set(id2, cut);
  cut.handleUnexpectedEnd();
  ok(live.calls.join(",") === "finalizing", `書き切りを待たずに保存開始を通知（実際: ${live.calls.join(",")}）`);
  await new Promise((r) => setTimeout(r, 50));
  ok(live.calls.join(",") === "finalizing", "書き切り中は終端に届かない");
  flushed();
  await new Promise((r) => setTimeout(r, 50));
  ok(
    live.calls.join(",") === "finalizing,terminal" && live.terminal()?.event === "stopped",
    `書き切り後に 1 回だけ終端に届く（実際: ${live.calls.join(",")}）`
  );

  // 受け手が知らない録音（起動途中など）でも、自分でファイルを閉じる
  let closed = 0;
  const orphan = new api.WebRecorder({ out, source: "both", onTerminated: () => {} });
  orphan.fileStream = { end: (cb) => { closed++; cb(); } };
  orphan.handleUnexpectedEnd();
  await new Promise((r) => setTimeout(r, 50));
  ok(closed === 1, "受け手が stop を呼ばなくてもファイルを閉じる");

  // 切断による書き切りの最中に停止が重なっても、ファイルが閉じるまで完了しない
  const rec = new api.WebRecorder({ out, source: "both" });
  let release;
  rec.writeChain = new Promise((r) => (release = r));
  const first = rec.stop();
  let secondDone = false;
  const second = rec.stop().then((r) => ((secondDone = true), r));
  await new Promise((r) => setTimeout(r, 50));
  ok(!secondDone, "書き切り中の 2 回目の stop は完了扱いにならない");
  release();
  const [a, b] = await Promise.all([first, second]);
  ok(a.bytes === b.bytes && b.bytes > 0, "2 回とも同じ確定バイト数を返す");
}

// ====================================================================
try {
  testWinBlockDetection();
  testLevelMode();
  testSavingSessions();
  await testMicNoiseReductionSettings();
  testMicNoiseReductionRow();
  await testMicNoiseReductionSettingTab();
  testWebAgcCore();
  testWebNormalizerCore();
  testWebGateCore();
  await testDspContract();
  await testSingle();
  await testBothMixOk();
  await testMixFailThenRemix();
  await testRescueRename();
  await testSweep();
  await testStartError();
  await testRestoreClassify();
  await testWatcherExternalStop();
  await testWatcherNotifiesFinalizing();
  await testWatcherFinalizeFailure();
  await testWatcherSurvivesNotifyFailure();
  await testStopErrorRecovery();
  await testStopTimeoutKeepsRecording();
  await testStopWithoutSessionJson();
  await testFinalizeWithoutSessionJson();
  await testAbortedStartLeavesNoSysrec();
  await testWatcherRestoresSessionJson();
  await testStopSessionPassesMeta();
  await testWebStopWithoutSessionJson();
  await testDarwinBackendPassesMeta();
  await testKeepIntermediatesOnSameTitle();
  await testWebTrackEndedWhileStarting();
  await testWebUnexpectedEnd();
  await testMicDenoiseArgv();
  await testMicDenoiseDoctor();
  await testWebNoiseSuppression();
  await testSingleNormalizeWhenAgcOff();
  await testSingleNormalizeWhenAgcOn();
  await testNormalizeUnchangedKeepsOriginal();
  await testOldBinaryRejectedAtStart();
  await testNormalizeFailKeepsRecording();
} catch (e) {
  console.error("\n予期しないエラー:", e);
  fail++;
} finally {
  try { fs.unlinkSync(bundlePath); } catch {}
  try { fs.unlinkSync(uiBundlePath); } catch {}
}

console.log(`\n=== ${pass} passed, ${fail} failed ===`);
process.exit(fail === 0 ? 0 : 1);
