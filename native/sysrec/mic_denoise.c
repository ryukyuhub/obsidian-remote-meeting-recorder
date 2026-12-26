/* mic_denoise.c — RNNoise のラッパー。契約は mic_denoise.h を参照。
 *
 * ファイル名を denoise.c にしないこと（RNNoise 側に同名ファイルがありオブジェクトが衝突する）。
 */
#include "mic_denoise.h"

#include <math.h>
#include <stdlib.h>
#include <string.h>

#include "rnnoise.h"

/* RNNoise は 16bit 整数相当の振幅を前提にしている。2 のべき乗なので往復で誤差が出ない。 */
#define SAMPLE_SCALE 32768.0f

/* これを超える振幅（+60 dBFS 超）は壊れたサンプルとみなす。有限でも巨大な値は、
 * RNNoise 内の二乗で Inf になり NaN と同じ被害を出すため。 */
#define SAMPLE_LIMIT 1024.0f

struct mic_denoise {
  int channels;
  int fill; /* in に溜まっているフレーム数（0〜MIC_DENOISE_FRAME-1） */
  int skip; /* 先頭の遅延ぶんとして、まだ捨てるべき出力フレーム数 */
  int owed; /* 受け取ったがまだ出力していないフレーム数 */
  DenoiseState *state[MIC_DENOISE_MAX_CHANNELS];
  float in[MIC_DENOISE_MAX_CHANNELS][MIC_DENOISE_FRAME];
};

/* NaN・Inf・異常な大きさを 0 にする。RNNoise は再帰型で、一度でも NaN が状態に入ると
 * 以降の出力がすべて壊れる。NaN との比較は偽になるので、この 1 条件で全部を拾える。 */
static float sanitize(float x) {
  return fabsf(x) <= SAMPLE_LIMIT ? x : 0.0f;
}

mic_denoise *mic_denoise_create(int channels) {
  mic_denoise *d;
  int c;
  if (channels < 1 || channels > MIC_DENOISE_MAX_CHANNELS) return NULL;
  if (rnnoise_get_frame_size() != MIC_DENOISE_FRAME) return NULL;
  d = calloc(1, sizeof(*d));
  if (d == NULL) return NULL;
  d->channels = channels;
  d->skip = MIC_DENOISE_DELAY;
  for (c = 0; c < channels; c++) {
    /* rnnoise_create は確保の失敗を検査せずに書き込むため、確保と初期化を分けて行う。 */
    d->state[c] = malloc((size_t)rnnoise_get_size());
    if (d->state[c] == NULL || rnnoise_init(d->state[c], NULL) != 0) {
      mic_denoise_destroy(d);
      return NULL;
    }
  }
  return d;
}

void mic_denoise_destroy(mic_denoise *d) {
  int c;
  if (d == NULL) return;
  for (c = 0; c < d->channels; c++) free(d->state[c]);
  free(d);
}

/* 溜まった 1 フレームを処理し、遅延ぶんを除いて最大 limit フレームを out に書く。 */
static int run_frame(mic_denoise *d, float *out, int limit) {
  float buf[MIC_DENOISE_FRAME];
  int skip = d->skip < MIC_DENOISE_FRAME ? d->skip : MIC_DENOISE_FRAME;
  int n = MIC_DENOISE_FRAME - skip;
  int c, i;
  if (n > limit) n = limit;
  for (c = 0; c < d->channels; c++) {
    rnnoise_process_frame(d->state[c], buf, d->in[c]);
    for (i = 0; i < n; i++) out[i * d->channels + c] = buf[skip + i] / SAMPLE_SCALE;
  }
  d->skip -= skip;
  d->owed -= n;
  d->fill = 0;
  return n;
}

int mic_denoise_process(mic_denoise *d, const float *in, int frames, float *out) {
  int written = 0;
  while (frames > 0) {
    int n = MIC_DENOISE_FRAME - d->fill;
    int c, i;
    if (n > frames) n = frames;
    for (c = 0; c < d->channels; c++)
      for (i = 0; i < n; i++)
        d->in[c][d->fill + i] = sanitize(in[i * d->channels + c]) * SAMPLE_SCALE;
    d->fill += n;
    d->owed += n;
    in += n * d->channels;
    frames -= n;
    if (d->fill == MIC_DENOISE_FRAME)
      written += run_frame(d, out + written * d->channels, MIC_DENOISE_FRAME);
  }
  return written;
}

int mic_denoise_flush(mic_denoise *d, float *out) {
  int written = 0;
  while (d->owed > 0) {
    /* 残りが出てくるまで無音を足して押し出す。足したぶんは limit で切り捨てる。 */
    int c;
    for (c = 0; c < d->channels; c++)
      memset(&d->in[c][d->fill], 0, sizeof(float) * (size_t)(MIC_DENOISE_FRAME - d->fill));
    written += run_frame(d, out + written * d->channels, d->owed);
  }
  /* 次の区間の先頭から遅延ぶんを捨て直せば、RNNoise 内に残る無音は出力に混ざらない。 */
  d->skip = MIC_DENOISE_DELAY;
  return written;
}
