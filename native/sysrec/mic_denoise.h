/* mic_denoise.h — マイク音声のノイズ除去（RNNoise のラッパー）。
 *
 * RNNoise が要求する 480 サンプル固定のフレーム分割、端数の持ち越し、処理遅延の補正、
 * 終了時の吐き出し、2ch の分離、振幅の換算（±1.0 ⇔ ±32768）をすべてここで引き受ける。
 * 呼び出し側（Swift）はバッファの受け渡しだけを行う。
 *
 * 音声形式: float32・±1.0・インターリーブ・48kHz 固定。
 *
 * 契約:
 *   - process と flush が返したフレーム数の合計は、渡したフレーム数の合計と必ず一致し、
 *     出力の n フレーム目は入力の n フレーム目と同じ時刻の音になる。
 *   - 1 つのインスタンスを複数スレッドから同時に呼ばないこと（別インスタンスなら可）。
 */
#ifndef MIC_DENOISE_H
#define MIC_DENOISE_H

/* 対応する唯一のサンプルレート（Hz）と、内部の処理単位・処理遅延（フレーム数）。
 * 遅延は「窓の重ね合わせ 1 フレーム＋ RNNoise v0.2 の先読み 1 フレーム」。
 * RNNoise を更新したら test/mic-denoise.sh の遅延検証で確かめ直すこと。 */
#define MIC_DENOISE_RATE 48000
#define MIC_DENOISE_FRAME 480
#define MIC_DENOISE_DELAY 960
#define MIC_DENOISE_MAX_CHANNELS 2

/* 出力バッファに必要なフレーム数。float の要素数にするにはチャンネル数を掛ける。 */
#define MIC_DENOISE_MAX_OUT(n) ((n) + MIC_DENOISE_FRAME)
#define MIC_DENOISE_MAX_FLUSH (MIC_DENOISE_FRAME + MIC_DENOISE_DELAY)

/* MIC_DENOISE_MAX_OUT の関数版。引数付きマクロは Swift に取り込まれないため用意している。 */
static inline int mic_denoise_max_out(int frames) {
  return MIC_DENOISE_MAX_OUT(frames);
}

typedef struct mic_denoise mic_denoise;

/* 作成。channels は 1〜MIC_DENOISE_MAX_CHANNELS。失敗したら NULL。 */
mic_denoise *mic_denoise_create(int channels);

/* frames フレームを処理し、out に書いたフレーム数（0〜MIC_DENOISE_MAX_OUT(frames)）を返す。
 * 遅延と端数を抱えるので、返る数は frames と一致しない（0 のこともある）。
 * in と out の領域を重ねてはならない。メモリ確保はしない。 */
int mic_denoise_process(mic_denoise *d, const float *in, int frames, float *out);

/* 抱えている残りをすべて out に書き、フレーム数（0〜MIC_DENOISE_MAX_FLUSH）を返す。
 * この後に process を呼ぶと、新しい区間の先頭として扱う。 */
int mic_denoise_flush(mic_denoise *d, float *out);

/* 破棄。NULL を渡してもよい。 */
void mic_denoise_destroy(mic_denoise *d);

#endif
