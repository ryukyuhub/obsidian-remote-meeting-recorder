import { ItemView, Notice, TFile, WorkspaceLeaf, setIcon } from "obsidian";
import type RemoteMeetingRecorderPlugin from "../main";
import type { ActiveSavingInfo } from "../main";
import type { RecorderSource } from "../types";
import type { MicDevice } from "../recorder/devices";
import {
  LEVEL_MODES,
  LEVEL_MODE_LABELS,
  levelFlagsOf,
  levelModeHint,
  levelModeOf,
  type LevelMode,
} from "../levelMode";
import {
  MIC_NOISE_REDUCTION_HINT,
  MIC_NOISE_REDUCTION_SHORT_LABEL,
  getMicNoiseReduction,
  setMicNoiseReduction,
} from "../noiseReduction";
import { WaveformRenderer } from "../audio/waveform";
import { defaultFilename, formatElapsed } from "../util/time";
import { pickMarkdownNote } from "./NotePicker";
import { describePendingRecovery } from "./RecoveryPicker";
import {
  resolveWhisperModel,
  DEFAULT_WHISPER_MODEL,
  WHISPER_MODEL_OPTIONS,
} from "../transcribe/resolveWhisper";

export const RECORDING_VIEW_TYPE = "rmr-recording-view";

/** ラジオの name をビューごとに分けるための連番（同名だと 2 つ開いたとき選択を奪い合う）。 */
let viewSeq = 0;

/** ノイズゲート選択肢（設定画面と同じ値・録音ビュー向けの短い表示名）。 */
const GATE_OPTIONS: [string, string][] = [
  ["off", "オフ"],
  ["-48", "弱（-48）"],
  ["-40", "標準（-40）"],
  ["-34", "強（-34）"],
  ["-28", "最強（-28）"],
];

/**
 * 主要 UI（設計書 §9.1）。タイトル → ライブ波形 → トランスポート → 設定パネル。
 * 録音の都度 Source / Save to を確認する。
 */
export class RecordingView extends ItemView {
  plugin: RemoteMeetingRecorderPlugin;

  // 録音ごとの編集値（設定でプリセット・録音中は lock）
  private vSource: RecorderSource;
  private vSaveDir: string;
  private vTitle: string;
  private vMicDevice: string;
  private vMonitor: boolean;
  // 録音レベル（自動／手動／調整なし）と、手動時のソース別ゲイン(dB)
  private vLevelMode: LevelMode;
  private vSystemGainDb: number;
  private vMicGainDb: number;

  // 埋め込み先ノート（未選択なら停止時に埋め込みしない）
  private vEmbedFile: TFile | null = null;

  // マイクデバイス一覧（list-devices・onOpen で取得）
  private micDevices: MicDevice[] = [];

  // ライブ波形/メーター（ソースごとに 1 本。レベルは plugin.getSourceLevels() から読む）
  private waveforms: WaveformRenderer[] = [];
  private meterCanvases: { source: "system" | "mic"; canvas: HTMLCanvasElement }[] = [];

  // DOM 参照
  private timerEl: HTMLElement | null = null;
  private savingEl: HTMLElement | null = null; // 「保存中… N 秒」（保存中だけ存在）
  private waveWrapEl: HTMLElement | null = null;

  // 「詳細設定」セクションの開閉（再描画をまたいで保つ・既定は閉じる）
  private advancedOpen = false;

  // このビュー専用のラジオグループ名（本文ペインとサイドバーに同時に開いても独立させる）
  private readonly viewId = ++viewSeq;
  private readonly sourceRadioGroup = `rmr-source-${this.viewId}`;
  private readonly levelRadioGroup = `rmr-level-${this.viewId}`;

  constructor(leaf: WorkspaceLeaf, plugin: RemoteMeetingRecorderPlugin) {
    super(leaf);
    this.plugin = plugin;
    const s = plugin.settings;
    this.vSource = s.defaultSource;
    this.vSaveDir = s.defaultSaveDir;
    this.vTitle = defaultFilename();
    this.vMicDevice = s.inputDeviceUid;
    this.vMonitor = s.monitor;
    this.vLevelMode = levelModeOf(s.defaultAgc, s.enableManualMixer);
    this.vSystemGainDb = s.defaultSystemGainDb;
    this.vMicGainDb = s.defaultMicGainDb;
  }

  getViewType(): string {
    return RECORDING_VIEW_TYPE;
  }
  getDisplayText(): string {
    return "会議録音";
  }
  getIcon(): string {
    return "circle-dot";
  }

  async onOpen(): Promise<void> {
    this.plugin.registerRecordingView(this);
    this.render();
    // マイク一覧を取得して Input ドロップダウンを更新
    try {
      this.micDevices = await this.plugin.listMicDevices();
      if (!this.plugin.activeRecording) this.render();
    } catch {
      // 取得失敗は「既定」のみで続行
    }
    // 録音中にビューを開き直したらメーターを復帰（buildWaveArea が canvas を用意済み。
    // 保存中は canvas を作らないので波形は再開しない）
    if (this.plugin.activeRecording && this.meterCanvases.length) {
      this.startWaveform();
    }
  }

  async onClose(): Promise<void> {
    this.stopWaveform(); // タップはプラグイン所有なので止めない
    this.plugin.unregisterRecordingView(this);
  }

  private get recording(): boolean {
    return this.plugin.activeRecording != null;
  }

  /** 外部から呼ばれる: 録音状態・設定が変わったので再描画。録音中はメーターも繋ぎ直す。 */
  refresh(): void {
    this.render();
    if (this.plugin.activeRecording && this.meterCanvases.length) {
      this.startWaveform();
    }
  }

  /**
   * 外部から呼ばれる: 設定画面で「録音レベルの既定」が変わったので、このビューの選択も合わせる。
   * 録音中の表示は activeRecording 由来なので変わらず、次の録音から新しい値になる。
   */
  setLevelMode(mode: LevelMode): void {
    this.vLevelMode = mode;
    if (!this.recording) this.render();
  }

  /** 外部（ファイル右クリック等）から埋め込み先ノートを設定して再描画。録音中は変更不可。 */
  setEmbedTarget(file: TFile): void {
    if (this.recording) {
      new Notice("録音中は埋め込み先を変更できません。");
      return;
    }
    this.vEmbedFile = file;
    this.render();
    new Notice(`「${file.basename}」に録音を埋め込みます。録音を開始してください。`);
  }

  /** 外部から呼ばれる: 経過時間の更新（status bar と同期）。 */
  setElapsed(sec: number): void {
    if (this.timerEl) this.timerEl.setText(formatElapsed(sec));
  }

  /** 外部から呼ばれる: 保存中に入ったので波形を止め、保存中の表示へ切り替える。 */
  onSaving(): void {
    this.stopWaveform();
    this.render();
  }

  /** 外部から呼ばれる（保存中・毎秒）: 経過秒だけを書き換える（全体は再描画しない）。 */
  setSavingElapsed(sec: number): void {
    this.savingEl?.setText(savingText(sec));
  }

  /** 終端イベント受信: 波形停止 + 再描画。 */
  onTerminal(): void {
    this.stopWaveform();
    this.render();
  }

  // ================================================================
  /**
   * 画面構成（Issue #7 で整理）。窮屈さを避けるため、
   * 幅の広い本文ペインでも 1 カラムの読みやすい幅（rmr-shell）に収め、
   * 設定は「録音設定 / 音量 / 詳細設定（折りたたみ）」の 3 グループに分ける。
   */
  private render(): void {
    const root = this.contentEl;
    root.empty();
    root.addClass("rmr-view");
    const shell = root.createDiv({ cls: "rmr-shell" });

    // 保存中も active は非 null（設定のロックは録音中と同じ扱い）
    const active = this.plugin.activeRecording;
    const saving = this.plugin.getActiveSaving();

    // --- 復旧バナー（保存が完了しなかった録音がある間ずっと出す） ---
    this.buildRecoveryBanner(shell);

    // --- タイトル ---
    const titleRow = shell.createDiv({ cls: "rmr-title-row" });
    if (active) {
      titleRow.createEl("div", { cls: "rmr-title-static", text: active.label || this.vTitle });
    } else {
      const titleInput = titleRow.createEl("input", {
        cls: "rmr-title-input",
        attr: { type: "text", placeholder: defaultFilename() },
      });
      titleInput.value = this.vTitle;
      titleInput.addEventListener("input", () => (this.vTitle = titleInput.value));
    }

    // --- 波形 / 経過 / トランスポート（録音操作のかたまり） ---
    const deck = shell.createDiv({ cls: "rmr-deck" });
    this.waveWrapEl = deck.createDiv({ cls: "rmr-wave" });
    // 保存中は tick が来ないので、確定した録音時間をここで出す
    this.timerEl = deck.createDiv({
      cls: "rmr-timer",
      text: formatElapsed(saving?.recordedSec ?? 0),
    });
    this.buildWaveArea(saving);

    const transport = deck.createDiv({ cls: "rmr-transport" });
    this.addTransportButton(transport, "rmr-btn-rec", "circle", " 録音", this.recording, () =>
      void this.onRecord()
    );
    if (saving) {
      const btn = transport.createEl("button", { cls: "rmr-btn rmr-btn-stop rmr-btn-saving" });
      btn.createSpan({ cls: "rmr-spinner" });
      btn.createSpan({ text: "保存中…" });
      btn.disabled = true;
    } else {
      this.addTransportButton(transport, "rmr-btn-stop", "square", " 停止", !this.recording, () =>
        void this.onStop()
      );
    }

    if (active && saving) {
      // 停止後の結合（mix）があるのは macOS の both だけ（Windows は録音しながら混ぜている）
      const mixes = active.source === "both" && process.platform !== "win32";
      const work = mixes ? "結合・書き出し中" : "書き出し中";
      deck.createDiv({
        cls: "rmr-recording-note",
        text: `保存中（${work}）— 完了までお待ちください`,
      });
    } else if (active) {
      deck.createDiv({
        cls: "rmr-recording-note",
        text: `録音中（${sourceLabel(active.source)}）— 設定は停止までロックされます`,
      });
    }

    // --- 設定: 録音のたびに確認するもの ---
    const basic = this.addSection(shell, "録音設定");
    this.buildSourceRow(basic, active != null);
    this.buildSaveRow(basic, active != null);
    if (!active) this.buildEmbedRow(basic);
    this.buildInputRow(basic, active != null);

    // --- 設定: 音量（録音中もライブで触る） ---
    const level = this.addSection(shell, "音量");
    this.buildMonitorRow(level);
    this.buildLevelRows(level, active != null);

    // --- 設定: めったに変えないもの（既定は折りたたみ） ---
    const advanced = this.addSection(shell, "詳細設定", true);
    this.buildNoiseRows(advanced, active != null);
    this.buildStaticRow(advanced, "形式", "M4A（固定）");
    this.buildControlWindowRow(advanced);
    this.buildWhisperModelRow(advanced);

    shell.createDiv({
      cls: "rmr-warn",
      text:
        process.platform === "win32"
          ? "⚠ ノート PC の蓋を閉じる／スリープすると録音は止まります"
          : "⚠ MacBook の蓋を閉じる／スリープすると録音は止まります",
    });
  }

  /**
   * 設定セクション（見出し＋行の入れ物）を作り、行を足す親要素を返す。
   * collapsible=true なら details で折りたたむ（開閉状態は再描画をまたいで保つ）。
   */
  private addSection(parent: HTMLElement, title: string, collapsible = false): HTMLElement {
    if (!collapsible) {
      const sec = parent.createDiv({ cls: "rmr-section" });
      sec.createDiv({ cls: "rmr-section-title", text: title });
      return sec.createDiv({ cls: "rmr-rows" });
    }
    const sec = parent.createEl("details", { cls: "rmr-section rmr-section-fold" });
    sec.open = this.advancedOpen;
    sec.addEventListener("toggle", () => (this.advancedOpen = sec.open));
    sec.createEl("summary", { cls: "rmr-section-title", text: title });
    return sec.createDiv({ cls: "rmr-rows" });
  }

  /**
   * 保存が完了しなかった録音の復旧バナー（Issue #6）。Notice は数秒で消えてしまい
   * 手がかりが残らないため、復旧するまでここに出し続ける。1 件ごとにボタンを置く。
   */
  private buildRecoveryBanner(root: HTMLElement): void {
    const pending = this.plugin.getPendingRecoveries();
    if (pending.length === 0) return;

    const banner = root.createDiv({ cls: "rmr-recovery" });
    banner.createDiv({
      cls: "rmr-recovery-title",
      text: `⚠ 保存が完了しなかった録音が ${pending.length} 件あります`,
    });
    banner.createDiv({
      cls: "rmr-recovery-desc",
      text: "音声そのものは残っています。復旧すると 1 本の録音ファイルにまとめ直します。",
    });
    for (const p of pending) {
      const row = banner.createDiv({ cls: "rmr-recovery-row" });
      row.createSpan({ cls: "rmr-recovery-name", text: describePendingRecovery(p) });
      const btn = row.createEl("button", { cls: "rmr-recovery-btn", text: "復旧" });
      btn.addEventListener("click", () => {
        btn.disabled = true;
        btn.setText("復旧中…");
        void this.plugin.recoverRecording(p.sessionId);
      });
    }
  }

  /** 現在の source で表示すべきメーターのソース列（both=2本、単体=1本）。 */
  private meterSourcesFor(source: RecorderSource): ("system" | "mic")[] {
    if (source === "both") return ["system", "mic"];
    if (source === "system") return ["system"];
    return ["mic"];
  }

  private buildWaveArea(saving: ActiveSavingInfo | null): void {
    const wrap = this.waveWrapEl;
    if (!wrap) return;
    wrap.empty();
    this.meterCanvases = [];
    this.savingEl = null;
    const active = this.plugin.activeRecording;
    if (saving) {
      this.savingEl = wrap.createDiv({ cls: "rmr-wave-msg", text: savingText(saving.elapsedSec) });
    } else if (active) {
      // ソースごとに「ラベル＋メーター」を1行ずつ（system メーターも sysrec の RMS で表示）。
      for (const src of this.meterSourcesFor(active.source)) {
        const meter = wrap.createDiv({ cls: "rmr-meter" });
        meter.createDiv({
          cls: "rmr-meter-label",
          text: src === "system" ? "システム音" : "マイク",
        });
        const canvas = meter.createEl("canvas", { cls: "rmr-canvas" });
        this.meterCanvases.push({ source: src, canvas });
      }
    } else {
      wrap.createDiv({ cls: "rmr-wave-msg", text: "待機中" });
    }
  }

  /** 設定パネルの1行（ラベル＋コントロール枠）を作り、コントロール枠を返す。 */
  private addRow(panel: HTMLElement, label: string, controlCls?: string): HTMLElement {
    const row = panel.createDiv({ cls: "rmr-row" });
    row.createDiv({ cls: "rmr-row-label", text: label });
    const cls = controlCls ? `rmr-row-control ${controlCls}` : "rmr-row-control";
    return row.createDiv({ cls });
  }

  /** トランスポートボタン（アイコン＋任意ラベル）を作る。text 空ならアイコンのみ。 */
  private addTransportButton(
    parent: HTMLElement,
    cls: string,
    icon: string,
    text: string,
    disabled: boolean,
    onClick?: () => void
  ): HTMLButtonElement {
    const btn = parent.createEl("button", { cls: `rmr-btn ${cls}` });
    setIcon(btn.createSpan(), icon);
    if (text) btn.createSpan({ text });
    btn.disabled = disabled;
    if (onClick) btn.addEventListener("click", onClick);
    return btn;
  }

  private buildSourceRow(panel: HTMLElement, locked: boolean): void {
    const opts = this.addRow(panel, "音源", "rmr-radios");
    const active = this.plugin.activeRecording;
    const current = active ? active.source : this.vSource;
    (["both", "system", "mic"] as RecorderSource[]).forEach((src) => {
      const lbl = opts.createEl("label", { cls: "rmr-radio" });
      if (locked) lbl.addClass("rmr-disabled");
      const input = lbl.createEl("input", { attr: { type: "radio", name: this.sourceRadioGroup } });
      input.checked = current === src;
      input.disabled = locked;
      input.addEventListener("change", () => {
        if (!input.checked) return;
        this.vSource = src;
        // 録音レベルが手動のときはソースでフェーダー本数が変わるので再描画（非録音時のみ）。
        if (!locked) this.render();
      });
      lbl.createSpan({ text: sourceLabel(src) });
    });
  }

  private buildSaveRow(panel: HTMLElement, locked: boolean): void {
    const control = this.addRow(panel, "保存先");
    const input = control.createEl("input", {
      cls: "rmr-save-input",
      attr: { type: "text", placeholder: "Recordings" },
    });
    input.value = this.vSaveDir;
    input.disabled = locked;
    input.addEventListener("input", () => (this.vSaveDir = input.value));
    control.createSpan({
      cls: "rmr-hint",
      text: this.plugin.settings.saveInVault ? "（Vault 内）" : "（絶対パス）",
    });
  }

  /** 埋め込み先ノートの選択。停止時埋め込みが有効なときだけ表示。未選択なら埋め込みしない。 */
  private buildEmbedRow(panel: HTMLElement): void {
    if (!this.plugin.settings.insertEmbedOnStop) return;
    const control = this.addRow(panel, "埋め込み先", "rmr-embed-control");

    const pickBtn = control.createEl("button", { cls: "rmr-embed-pick" });
    const clearBtn = control.createEl("button", { cls: "rmr-embed-clear", text: "×" });
    clearBtn.setAttr("aria-label", "選択を解除");
    const hint = control.createSpan({ cls: "rmr-hint" });

    const sync = (): void => {
      if (this.vEmbedFile) {
        pickBtn.setText(this.vEmbedFile.basename);
        clearBtn.removeClass("rmr-hidden");
        hint.setText("");
      } else {
        pickBtn.setText("ノートを選択…");
        clearBtn.addClass("rmr-hidden");
        hint.setText("未選択のまま録音すると埋め込みしません");
      }
    };
    sync();

    pickBtn.addEventListener("click", () => void this.chooseEmbedNote(sync));
    clearBtn.addEventListener("click", () => {
      this.vEmbedFile = null;
      sync();
    });
  }

  /** 埋め込み先ノートをモーダルで選ばせる。選択後に UI を同期。 */
  private async chooseEmbedNote(sync: () => void): Promise<void> {
    const file = await pickMarkdownNote(this.app);
    if (file) this.vEmbedFile = file;
    sync();
  }

  private buildInputRow(panel: HTMLElement, locked: boolean): void {
    const control = this.addRow(panel, "入力");
    const select = control.createEl("select", { cls: "rmr-select dropdown" });
    const optDefault = select.createEl("option", { text: "既定", value: "" });
    if (!this.vMicDevice) optDefault.selected = true;
    for (const dev of this.micDevices) {
      const opt = select.createEl("option", { text: dev.name, value: dev.uid });
      if (dev.uid === this.vMicDevice) opt.selected = true;
    }
    select.disabled = locked;
    select.addEventListener("change", () => (this.vMicDevice = select.value));
  }

  /**
   * ラベル付きチェックボックス行の共通生成（試聴 / ノイズ低減 / ミニ制御窓）。
   * 説明文まで含めて label にするので、文字のどこを押しても切り替わる（Issue #7）。
   */
  private buildCheckboxRow(
    panel: HTMLElement,
    label: string,
    opts: {
      checked: boolean;
      disabled?: boolean;
      hint: string;
      onChange: (checked: boolean) => void;
    }
  ): void {
    const control = this.addRow(panel, label);
    const box = control.createEl("label", { cls: "rmr-check" });
    if (opts.disabled) box.addClass("rmr-disabled");
    const cb = box.createEl("input", { attr: { type: "checkbox" } });
    cb.checked = opts.checked;
    if (opts.disabled) cb.disabled = true;
    cb.addEventListener("change", () => opts.onChange(cb.checked));
    box.createSpan({ cls: "rmr-check-text", text: opts.hint });
  }

  private buildMonitorRow(panel: HTMLElement): void {
    this.buildCheckboxRow(panel, "試聴", {
      checked: this.vMonitor,
      hint: "入力を試聴（ヘッドホン推奨）",
      onChange: (checked) => {
        this.vMonitor = checked;
        this.plugin.setMonitor(checked); // 録音中でも表示専用タップに即反映
      },
    });
  }

  private buildStaticRow(panel: HTMLElement, label: string, value: string): void {
    this.addRow(panel, label, "rmr-static").setText(value);
  }

  /**
   * 録音レベルの行群。モード（自動／手動／調整なし）のラジオと選択中モードの説明文を出し、
   * 手動のときだけソース別フェーダーを足す。
   * モード切替は録音中ロック。フェーダーは試聴と同じく録音中もライブ変更可。
   */
  private buildLevelRows(panel: HTMLElement, locked: boolean): void {
    const active = this.plugin.activeRecording;
    const mode = active ? levelModeOf(active.agc === "on", active.manualMix) : this.vLevelMode;

    const opts = this.addRow(panel, "録音レベル", "rmr-radios");
    opts.parentElement?.addClass("rmr-level-row");
    for (const m of LEVEL_MODES) {
      const lbl = opts.createEl("label", { cls: "rmr-radio" });
      if (locked) lbl.addClass("rmr-disabled");
      const input = lbl.createEl("input", {
        attr: { type: "radio", name: this.levelRadioGroup },
      });
      input.checked = mode === m;
      input.disabled = locked;
      input.addEventListener("change", () => {
        if (!input.checked) return;
        this.vLevelMode = m;
        this.render(); // 説明文とフェーダーの有無が変わる
      });
      lbl.createSpan({ text: LEVEL_MODE_LABELS[m] });
    }
    opts.createDiv({
      cls: "rmr-hint rmr-level-desc",
      text: levelModeHint(mode, process.platform === "win32"),
    });

    if (mode === "manual") {
      const src = active ? active.source : this.vSource;
      if (src !== "mic") {
        this.buildFaderRow(panel, "システム音", this.vSystemGainDb, (db) => {
          this.vSystemGainDb = db;
          this.plugin.setSystemGain(db); // 録音中でもライブ反映
        });
      }
      if (src !== "system") {
        this.buildFaderRow(panel, "マイク", this.vMicGainDb, (db) => {
          this.vMicGainDb = db;
          this.plugin.setMicGain(db);
        });
      }
    }
  }

  /**
   * マイクのノイズリダクションとノイズゲート（無音カット）の行群。録音レベルのどのモードでも
   * 効く（切るのは各設定の「オフ」のみ・設定画面と双方向同期）。録音開始時に固定される値
   * （macOS: sysrec 引数 / Windows: Web 録音の初期化）なので、録音中はロック（次の録音から反映）。
   */
  private buildNoiseRows(panel: HTMLElement, locked: boolean): void {
    const active = this.plugin.activeRecording;
    const s = this.plugin.settings;
    const gateSrc = active ? active.source : this.vSource;
    if (gateSrc !== "system") {
      this.buildMicNoiseReductionRow(panel, locked);
      this.buildGateRow(panel, "マイクゲート", locked, () => s.micNoiseGate, (v) => {
        s.micNoiseGate = v;
      });
    }
    if (gateSrc !== "mic") {
      this.buildGateRow(panel, "システムゲート", locked, () => s.sysNoiseGate, (v) => {
        s.sysNoiseGate = v;
      });
    }
  }

  /** マイクのノイズリダクション行（設定値と直結・変更は即保存）。 */
  private buildMicNoiseReductionRow(panel: HTMLElement, locked: boolean): void {
    const s = this.plugin.settings;
    const isWindows = process.platform === "win32";
    this.buildCheckboxRow(panel, MIC_NOISE_REDUCTION_SHORT_LABEL, {
      checked: getMicNoiseReduction(s, isWindows),
      disabled: locked,
      hint: MIC_NOISE_REDUCTION_HINT,
      onChange: (checked) => {
        setMicNoiseReduction(s, isWindows, checked);
        void this.plugin.saveSettings();
      },
    });
  }

  /** ノイズゲート行（設定値と直結・変更は即保存）。 */
  private buildGateRow(
    panel: HTMLElement,
    label: string,
    locked: boolean,
    get: () => string,
    set: (v: string) => void
  ): void {
    const control = this.addRow(panel, label);
    const select = control.createEl("select", { cls: "rmr-select dropdown" });
    for (const [value, text] of GATE_OPTIONS) {
      const opt = select.createEl("option", { text, value });
      if (value === get()) opt.selected = true;
    }
    select.disabled = locked;
    select.addEventListener("change", () => {
      set(select.value);
      void this.plugin.saveSettings();
    });
    control.createSpan({ cls: "rmr-hint", text: "無音カット" });
  }

  /** 常時前面ミニ制御ウィンドウ（設定値と直結・録音中も切り替えるとその場で開閉）。 */
  private buildControlWindowRow(panel: HTMLElement): void {
    this.buildCheckboxRow(panel, "ミニ制御窓", {
      checked: this.plugin.settings.enableControlWindow,
      hint: "録音中、波形と停止ボタンを最前面に表示",
      onChange: (checked) => {
        this.plugin.settings.enableControlWindow = checked;
        this.plugin.applyControlWindowSetting();
        void this.plugin.saveSettings();
      },
    });
  }

  /** Whisper モデル行（設定値と直結・未取得なら注意を出す）。 */
  private buildWhisperModelRow(panel: HTMLElement): void {
    const s = this.plugin.settings;
    const current = (s.whisperCppModel || DEFAULT_WHISPER_MODEL).trim();
    const control = this.addRow(panel, "Whisper");
    const select = control.createEl("select", { cls: "rmr-select dropdown" });
    for (const [value, text] of WHISPER_MODEL_OPTIONS) {
      const opt = select.createEl("option", { text, value });
      if (value === current) opt.selected = true;
    }
    select.addEventListener("change", () => {
      s.whisperCppModel = select.value;
      void this.plugin.saveSettings();
    });
    if (!resolveWhisperModel(this.plugin.getPluginDir(), current)) {
      control.createSpan({ cls: "rmr-hint rmr-model-missing", text: "未取得（設定画面でDL）" });
    }
  }

  /** dB フェーダー行（-24〜+24dB）。録音中もロックせずライブ変更。 */
  private buildFaderRow(
    panel: HTMLElement,
    label: string,
    valueDb: number,
    onChange: (db: number) => void
  ): void {
    const control = this.addRow(panel, label, "rmr-fader-control");
    const range = control.createEl("input", {
      cls: "rmr-fader",
      attr: { type: "range", min: "-24", max: "24", step: "1" },
    });
    range.value = String(valueDb);
    const val = control.createSpan({ cls: "rmr-fader-val", text: fmtDb(valueDb) });
    range.addEventListener("input", () => {
      const db = Number(range.value);
      val.setText(fmtDb(db));
      onChange(db);
    });
  }

  // ================================================================
  private async onRecord(): Promise<void> {
    if (this.recording) return;
    try {
      await this.plugin.startRecordingFromView({
        source: this.vSource,
        saveDirDisplay: this.vSaveDir,
        filename: this.vTitle,
        ...levelFlagsOf(this.vLevelMode),
        label: this.vTitle,
        micDevice: this.vMicDevice,
        monitor: this.vMonitor,
        systemGainDb: this.vSystemGainDb,
        micGainDb: this.vMicGainDb,
        embedNotePath: this.vEmbedFile?.path,
      });
    } catch (e) {
      new Notice(`録音を開始できませんでした: ${(e as Error).message}`);
      this.render();
      return;
    }
    // 先に録音状態で再描画（canvas を生成）してからメーターを繋ぐ（タップはプラグインが起動）
    this.render();
    if (this.plugin.activeRecording) {
      this.startWaveform();
    }
  }

  private async onStop(): Promise<void> {
    if (!this.recording) return;
    // 保存中・終端時の表示の切り替えは、プラグインからの onSaving / onTerminal で行う
    await this.plugin.stopActiveRecording();
  }

  /** 各ソースのメーターに、plugin.getSourceLevels() のソース別レベルを流して描く。 */
  private startWaveform(): void {
    this.stopWaveform();
    for (const { source, canvas } of this.meterCanvases) {
      const r = new WaveformRenderer(canvas, () =>
        source === "system"
          ? this.plugin.getSourceLevels().system
          : this.plugin.getSourceLevels().mic
      );
      r.start();
      this.waveforms.push(r);
    }
  }

  private stopWaveform(): void {
    for (const r of this.waveforms) r.stop();
    this.waveforms = [];
  }
}

function sourceLabel(src: RecorderSource): string {
  switch (src) {
    case "mic":
      return "マイク";
    case "system":
      return "システム音声";
    case "both":
      return "両方";
  }
}

/** 波形エリアに出す保存中の文言。 */
function savingText(sec: number): string {
  return `保存中… ${sec} 秒`;
}

/** ゲイン(dB)の表示（+付き・0dB も明示）。 */
function fmtDb(db: number): string {
  return `${db > 0 ? "+" : ""}${db} dB`;
}
