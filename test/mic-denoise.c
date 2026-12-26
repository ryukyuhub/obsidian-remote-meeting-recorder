/* mic_denoise.c のテスト。ビルドと実行は test/mic-denoise.sh が行う。
 *
 *   MIC_DENOISE_FAKE を定義 … RNNoise を「遅延するだけの恒等処理」に差し替え、
 *                              フレーム分割・総数一致・後始末を全サンプル照合で確かめる。
 *   未定義               … 本物の RNNoise をリンクし、遅延定数・ノイズ減・速度を確かめる。
 *                              `cli <ch>` を付けると標準入出力の float32 PCM を処理する。
 */
#include <math.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <time.h>

static int passed = 0, failed = 0;

static void check(int ok, const char *label) {
  if (ok) passed++; else failed++;
  printf("  %s %s\n", ok ? "✓" : "✗", label);
}

/* 実行環境によらず同じ列になる乱数（−1〜1） */
static unsigned rng = 1;
static unsigned next_random(void) {
  rng ^= rng << 13; rng ^= rng >> 17; rng ^= rng << 5;
  return rng;
}
static float noise(void) { return (float)(next_random() / 2147483648.0 - 1.0); }

#ifdef MIC_DENOISE_FAKE
/* ---- 偽 RNNoise でのテスト ---------------------------------------- */

/* ラッパーの確保と解放を数え、任意の回数目で失敗させる。 */
static int live_allocs = 0, total_allocs = 0, fail_alloc_at = 0;
static int init_calls = 0, fail_init_at = 0;

static void *hook_alloc(size_t size) {
  void *p;
  total_allocs++;
  if (total_allocs == fail_alloc_at) return NULL;
  p = malloc(size);
  if (p != NULL) { memset(p, 0xA5, size); live_allocs++; }
  return p;
}
static void *hook_calloc(size_t n, size_t size) {
  void *p = hook_alloc(n * size);
  if (p != NULL) memset(p, 0, n * size);
  return p;
}
static void hook_free(void *p) {
  if (p != NULL) live_allocs--;
  free(p);
}

#define malloc hook_alloc
#define calloc hook_calloc
#define free hook_free
#include "../native/sysrec/mic_denoise.c"
#undef malloc
#undef calloc
#undef free

struct DenoiseState { float line[MIC_DENOISE_DELAY]; int pos; };

int rnnoise_get_size(void) { return sizeof(DenoiseState); }
int rnnoise_get_frame_size(void) { return MIC_DENOISE_FRAME; }
int rnnoise_init(DenoiseState *st, RNNModel *model) {
  (void)model;
  if (++init_calls == fail_init_at) return -1;
  memset(st, 0, sizeof(*st));
  return 0;
}
float rnnoise_process_frame(DenoiseState *st, float *out, const float *in) {
  int i;
  for (i = 0; i < MIC_DENOISE_FRAME; i++) {
    float x = in[i];
    out[i] = st->line[st->pos];
    st->line[st->pos] = x;
    st->pos = (st->pos + 1) % MIC_DENOISE_DELAY;
  }
  return 0;
}

/* len フレームを chunk ずつ（0 なら乱数の長さで）流し、入力と全サンプル一致するか。
 * 出力は毎回ちょうど必要量のヒープ領域に受け、はみ出しを ASan に検出させる。 */
static int roundtrip(mic_denoise *d, int ch, int len, int chunk) {
  float *in = malloc(sizeof(float) * (size_t)(len * ch + 1));
  float *out = malloc(sizeof(float) * (size_t)((len + MIC_DENOISE_MAX_FLUSH) * ch));
  int i, pos = 0, got = 0, ok = 1, allocs = total_allocs;
  for (i = 0; i < len * ch; i++) in[i] = noise();
  for (;;) {
    int last = pos >= len, n = chunk ? chunk : (int)(next_random() % 2000), cap, w;
    float *tmp;
    if (n > len - pos) n = len - pos;
    cap = last ? MIC_DENOISE_MAX_FLUSH : MIC_DENOISE_MAX_OUT(n);
    tmp = malloc(sizeof(float) * (size_t)(cap * ch));
    w = last ? mic_denoise_flush(d, tmp) : mic_denoise_process(d, in + pos * ch, n, tmp);
    if (w < 0 || w > cap || got + w > len) { free(tmp); ok = 0; break; }
    memcpy(out + got * ch, tmp, sizeof(float) * (size_t)(w * ch));
    got += w;
    pos += n;
    free(tmp);
    if (last) break;
  }
  ok = ok && got == len && memcmp(in, out, sizeof(float) * (size_t)(len * ch)) == 0;
  ok = ok && total_allocs == allocs; /* 処理中に確保していない */
  free(in);
  free(out);
  return ok;
}

static void test_roundtrip(void) {
  static const int chunks[] = {1, 171, 480, 512, 4096, 0};
  static const int lens[] = {0, 1, 479, 480, 481, 959, 960, 961, 1439, 1440, 1441, 48000 * 3 + 7};
  char label[128];
  size_t i, j;
  int ch;
  for (ch = 1; ch <= 2; ch++)
    for (i = 0; i < sizeof(chunks) / sizeof(*chunks); i++) {
      int ok = 1;
      for (j = 0; j < sizeof(lens) / sizeof(*lens); j++) {
        mic_denoise *d = mic_denoise_create(ch);
        if (d == NULL || !roundtrip(d, ch, lens[j], chunks[i])) {
          printf("    不一致: 長さ %d\n", lens[j]);
          ok = 0;
        }
        mic_denoise_destroy(d);
      }
      if (chunks[i]) snprintf(label, sizeof(label), "%dch・%d フレームずつ: 総数と全サンプルが一致", ch, chunks[i]);
      else snprintf(label, sizeof(label), "%dch・不規則な長さ: 総数と全サンプルが一致", ch);
      check(ok, label);
    }
}

static void test_reuse_after_flush(void) {
  mic_denoise *d = mic_denoise_create(2);
  float out[MIC_DENOISE_MAX_FLUSH * 2];
  int ok = roundtrip(d, 2, 1234, 171);
  ok = ok && mic_denoise_flush(d, out) == 0;
  ok = ok && roundtrip(d, 2, 5000, 512) && roundtrip(d, 2, 1, 1);
  mic_denoise_destroy(d);
  check(ok, "flush 後の再 flush は 0、続けて別区間を流しても一致");
}

static void test_invalid_samples(void) {
  enum { LEN = 4800 };
  static float in[LEN], out[LEN + MIC_DENOISE_MAX_FLUSH];
  mic_denoise *d = mic_denoise_create(1);
  int i, n, ok = 1;
  for (i = 0; i < LEN; i++) in[i] = noise();
  in[100] = NAN; in[600] = INFINITY; in[601] = -INFINITY; in[1500] = 1e38f; in[1501] = -1e20f;
  n = mic_denoise_process(d, in, LEN, out);
  n += mic_denoise_flush(d, out + n);
  for (i = 0; i < LEN; i++) {
    int bad = i == 100 || i == 600 || i == 601 || i == 1500 || i == 1501;
    if (out[i] != (bad ? 0.0f : in[i])) ok = 0;
  }
  mic_denoise_destroy(d);
  check(ok && n == LEN, "NaN・Inf・異常値だけが 0 になり、前後は変わらない");
}

static void test_create_failure(void) {
  int at, ok = 1;
  check(mic_denoise_create(0) == NULL && mic_denoise_create(-1) == NULL &&
        mic_denoise_create(MIC_DENOISE_MAX_CHANNELS + 1) == NULL, "範囲外のチャンネル数は NULL");
  for (at = 1; at <= 2; at++) {
    init_calls = 0; fail_init_at = at;
    if (mic_denoise_create(2) != NULL || live_allocs != 0) ok = 0;
  }
  fail_init_at = 0;
  check(ok, "初期化失敗（1ch 目・2ch 目だけ）は NULL で、漏れがない");
  for (ok = 1, at = 1; at <= 3; at++) {
    total_allocs = 0; fail_alloc_at = at;
    if (mic_denoise_create(2) != NULL || live_allocs != 0) ok = 0;
  }
  fail_alloc_at = 0;
  check(ok, "メモリ確保の失敗（1〜3 回目）は NULL で、漏れがない");
  mic_denoise_destroy(NULL);
}

int main(void) {
  test_roundtrip();
  test_reuse_after_flush();
  test_invalid_samples();
  test_create_failure();
  check(live_allocs == 0, "全テスト後に解放漏れがない");
  check(mic_denoise_max_out(0) == 480 && mic_denoise_max_out(4096) == 4576, "mic_denoise_max_out がマクロと一致");
  printf("  成功 %d / 失敗 %d\n", passed, failed);
  return failed ? 1 : 0;
}

#else
/* ---- 本物の RNNoise でのテスト ------------------------------------ */
#include "../native/sysrec/mic_denoise.h"

#define RATE MIC_DENOISE_RATE

/* in 全体を 512 フレームずつ処理する（out は frames ぶん）。出力フレーム数を返す。 */
static int denoise_all(const float *in, float *out, int frames, int ch) {
  mic_denoise *d = mic_denoise_create(ch);
  float *tmp = malloc(sizeof(float) * (size_t)((512 + MIC_DENOISE_MAX_FLUSH) * ch));
  int pos = 0, got = 0;
  if (d == NULL) { free(tmp); return -1; }
  for (;;) {
    int n = frames - pos < 512 ? frames - pos : 512;
    int w = n > 0 ? mic_denoise_process(d, in + pos * ch, n, tmp) : mic_denoise_flush(d, tmp);
    if (got + w > frames) { got = -1; break; }
    memcpy(out + got * ch, tmp, sizeof(float) * (size_t)(w * ch));
    got += w;
    if (n <= 0) break;
    pos += n;
  }
  free(tmp);
  mic_denoise_destroy(d);
  return got;
}

static double level_db(const float *x, int from, int to) {
  double sum = 0;
  int i;
  for (i = from; i < to; i++) sum += (double)x[i] * x[i];
  return 10 * log10(sum / (to - from) + 1e-20);
}

/* 声に似せた音: 150Hz 前後で揺れる倍音列を、毎秒 3 回の音節状に区切る。 */
static void make_voice(float *x, int n, float gain) {
  double phase = 0;
  int i, k;
  for (i = 0; i < n; i++) {
    double t = (double)i / RATE, s = 0, env = sin(3.14159265 * 3 * t);
    phase += 2 * 3.14159265 * (150 + 30 * sin(2 * 3.14159265 * 0.7 * t)) / RATE;
    for (k = 1; k <= 20; k++) {
      double f = 150.0 * k;
      double formant = exp(-pow((f - 600) / 300, 2)) + 0.5 * exp(-pow((f - 1500) / 300, 2)) + 0.1;
      s += formant * sin(k * phase);
    }
    x[i] = (float)(gain * s * env * env);
  }
}

static void test_delay(void) {
  enum { LEN = RATE * 3, RANGE = 1200 };
  float *in = malloc(sizeof(float) * LEN), *out = malloc(sizeof(float) * LEN);
  double best = 0;
  int i, lag, best_lag = 9999, n;
  char label[128];
  for (i = 0; i < LEN; i++) in[i] = 0.1f * noise();
  n = denoise_all(in, out, LEN, 1);
  check(n == LEN, "本物でも総数が一致");
  for (lag = -RANGE; lag <= RANGE; lag++) {
    double sum = 0;
    for (i = RANGE; i < LEN - RANGE; i++) sum += (double)in[i] * out[i + lag];
    if (sum > best) { best = sum; best_lag = lag; }
  }
  snprintf(label, sizeof(label), "白色雑音の相互相関で補正後のずれが 0（実測 %d、処理遅延 %d）",
           best_lag, MIC_DENOISE_DELAY + best_lag);
  check(best_lag == 0, label);
  free(in);
  free(out);
}

static void test_reduction(void) {
  enum { LEN = RATE * 6 };
  float *in = malloc(sizeof(float) * LEN), *out = malloc(sizeof(float) * LEN);
  static const double levels[] = {-60, -45, -30};
  char label[160];
  double reduction, change;
  float lp;
  size_t k;
  int i, brown;
  for (brown = 0; brown <= 1; brown++)
    for (k = 0; k < sizeof(levels) / sizeof(*levels); k++) {
      float gain;
      for (lp = 0, i = 0; i < LEN; i++) in[i] = brown ? (lp = 0.95f * lp + noise()) : noise();
      gain = (float)pow(10, (levels[k] - level_db(in, 0, LEN)) / 20);
      for (i = 0; i < LEN; i++) in[i] *= gain;
      denoise_all(in, out, LEN, 1);
      reduction = level_db(in, RATE, LEN) - level_db(out, RATE, LEN);
      snprintf(label, sizeof(label), "定常ノイズ（%s・%.0f dBFS）が 10dB 以上減る（実測 %.1f dB）",
               brown ? "低域寄り" : "白色", levels[k], reduction);
      check(reduction >= 10, label);
    }
  /* ノイズが減っても声まで消えていれば意味がないので、声に似せた音が残ることも確かめる。 */
  make_voice(in, LEN, 0.05f);
  denoise_all(in, out, LEN, 1);
  change = level_db(out, RATE, LEN) - level_db(in, RATE, LEN);
  snprintf(label, sizeof(label), "声に似せた音は 3dB 以内の変化で残る（実測 %+.1f dB）", change);
  check(fabs(change) <= 3, label);
  free(in);
  free(out);
}

/* 録音側は「マイクが 0 のまま続く」ことを無音の警告に使う。静かな部屋の微かな雑音まで
 * 完全な 0 にすると誤発報するので、どの 1 秒間にも 0 でない出力が残ることを確かめる。 */
static void test_never_silent(void) {
  enum { SECONDS = 12, LEN = RATE * SECONDS };
  float *in = malloc(sizeof(float) * LEN), *out = malloc(sizeof(float) * LEN);
  static const double levels[] = {-90, -75, -60};
  char label[160];
  size_t k;
  int i, s;
  for (k = 0; k < sizeof(levels) / sizeof(*levels); k++) {
    double quietest = 0;
    float gain = (float)(pow(10, levels[k] / 20) * sqrt(3)); /* 一様乱数の実効値は 1/√3 */
    for (i = 0; i < LEN; i++) in[i] = gain * noise();
    denoise_all(in, out, LEN, 1);
    for (s = 0; s < SECONDS; s++) {
      double level = level_db(out, s * RATE, (s + 1) * RATE);
      if (level < quietest) quietest = level;
    }
    snprintf(label, sizeof(label), "%.0f dBFS の雑音でも出力が完全な 0 にならない（最も静かな 1 秒で %.0f dBFS）",
             levels[k], quietest);
    check(quietest > -190, label); /* level_db は完全な 0 で -200 を返す */
  }
  free(in);
  free(out);
}

static void test_robustness(void) {
  enum { LEN = RATE * 2 };
  float *in = malloc(sizeof(float) * LEN * 2), *out = malloc(sizeof(float) * LEN * 2);
  double left, right;
  int i, n, finite = 1;
  make_voice(out, LEN, 0.05f);
  /* 左は声のまま、右には先頭 1 秒に壊れたサンプルと過大入力を混ぜ、以降は左と同じ声を流す。 */
  for (i = 0; i < LEN; i++) {
    in[2 * i] = in[2 * i + 1] = out[i];
    if (i < RATE) in[2 * i + 1] = i % 97 == 0 ? NAN : i % 89 == 0 ? 1e38f : 900 * noise();
  }
  n = denoise_all(in, out, LEN, 2);
  for (i = 0; i < LEN * 2; i++) if (!isfinite(out[i])) finite = 0;
  for (left = right = 0, i = LEN - RATE / 2; i < LEN; i++) {
    left += (double)out[2 * i] * out[2 * i];
    right += (double)out[2 * i + 1] * out[2 * i + 1];
  }
  check(n == LEN && finite, "壊れたサンプルと過大入力でも出力は常に有限");
  check(right > left / 4 && right < left * 4, "壊れた入力の後に声が元の音量へ戻る（もう片方の ch と比較）");
  free(in);
  free(out);
}

#ifndef MIC_DENOISE_SANITIZED /* サニタイザ付きの速度には意味がない */
static void test_speed(double limit) {
  enum { LEN = RATE * 30 };
  float *in = calloc(LEN, sizeof(float)), *out = malloc(sizeof(float) * LEN);
  char label[128];
  double voiced, silent;
  clock_t start;
  int i;
  start = clock();
  denoise_all(in, out, LEN, 1);
  silent = (double)(clock() - start) / CLOCKS_PER_SEC / 30;
  make_voice(in, LEN, 0.05f);
  for (i = 0; i < LEN; i++) in[i] += 0.003f * noise();
  start = clock();
  denoise_all(in, out, LEN, 1);
  voiced = (double)(clock() - start) / CLOCKS_PER_SEC / 30;
  snprintf(label, sizeof(label), "1ch の処理時間は実時間の %.2f%%（完全な無音では %.2f%%）", voiced * 100, silent * 100);
  check(voiced < limit && silent < limit, label);
  free(in);
  free(out);
}
#endif

/* 標準入力の float32 PCM（48kHz・インターリーブ）を処理して標準出力へ書く。 */
static int run_cli(int ch) {
  enum { CHUNK = 4096 };
  static float in[CHUNK * MIC_DENOISE_MAX_CHANNELS];
  static float out[(CHUNK + MIC_DENOISE_MAX_FLUSH) * MIC_DENOISE_MAX_CHANNELS];
  mic_denoise *d = mic_denoise_create(ch);
  size_t n, w, frame = sizeof(float) * (size_t)ch;
  if (d == NULL) { fprintf(stderr, "初期化に失敗しました（ch=%d）\n", ch); return 1; }
  do {
    n = fread(in, frame, CHUNK, stdin);
    w = (size_t)(n > 0 ? mic_denoise_process(d, in, (int)n, out) : mic_denoise_flush(d, out));
    if (fwrite(out, frame, w, stdout) != w) { fprintf(stderr, "書き込みに失敗しました\n"); return 1; }
  } while (n > 0);
  mic_denoise_destroy(d);
  return ferror(stdin) || fflush(stdout) != 0;
}

int main(int argc, char **argv) {
  if (argc >= 2 && strcmp(argv[1], "cli") == 0) return run_cli(argc >= 3 ? atoi(argv[2]) : 1);
  test_delay();
  test_reduction();
  test_never_silent();
  test_robustness();
#ifndef MIC_DENOISE_SANITIZED
  test_speed(0.25);
#endif
  printf("  成功 %d / 失敗 %d\n", passed, failed);
  return failed ? 1 : 0;
}
#endif
