# RNNoise（取り込み）

マイク録音のノイズ除去に使う [RNNoise](https://github.com/xiph/rnnoise) のソース。`native/sysrec/mic_denoise.c` からだけ使う。

| 項目 | 値 |
|---|---|
| 版 | v0.2 |
| 取得元 | https://github.com/xiph/rnnoise/releases/download/v0.2/rnnoise-0.2.tar.gz |
| tarball の SHA-256 | `90fce4b00b9ff24c08dbfe31b82ffd43bae383d85c5535676d28b0a2b11c0d37` |
| ライセンス | BSD（`COPYING` は原文のまま。個別ファイルの権利者はリポジトリ直下の `THIRD_PARTY_NOTICES.md` に集約） |

## 取り込んだ範囲

ライブラリのビルドに必要な `.c` 10 個と、そこから include されるヘッダーだけ。学習用ツール・サンプル・autotools 一式・x86 の実行時 CPU 判別（RTCD）は含めない。

重みは tarball 同梱の通常版 `src/rnnoise_data.c`（約 4.9MB）。

## 上流からの変更

`src/vec_neon.h` だけ。v0.2 は存在しない `os_support.h` を include していて arm64 でコンパイルできないため、上流コミット `372f7b4b` と同じ修正を当てた。

- `#include "os_support.h"` → `#include "opus_types.h"` と `#include "common.h"`
- `OPUS_CLEAR(out, rows)` → `RNN_CLEAR(out, rows)`

`src/vec.h` にも同じ include があるが、SSE2 も NEON も無い CPU だけが通る分岐なので変更していない。

## ビルド

```
cc -O3 -DDISABLE_DEBUG_FLOAT -Iinclude -Isrc -c src/*.c
```

`DISABLE_DEBUG_FLOAT` は上流の `configure` の既定に合わせた指定（v0.2 の配布ソースには参照箇所がなく、付けなくても結果は同じ）。`-ffast-math` は付けない。

## 更新するとき

1. tarball を取得して SHA-256 を記録し、必要なファイルを置き換える。
2. `vec_neon.h` の変更がまだ必要か確認する。
3. `npm run test:dsp` を実行する。処理遅延が変わっていれば、相互相関のテストが失敗して新しい値を表示する。`mic_denoise.h` の `MIC_DENOISE_DELAY` を合わせる。
4. 権利者の表示が変わっていれば `THIRD_PARTY_NOTICES.md` を直す。
