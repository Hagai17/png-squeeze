# PNG Squeeze

[![make.fun bounty](https://make.fun/badge/png-squeeze-01-run-20261127.svg)](https://make.fun/bounties/png-squeeze-01-run-20261127?utm_source=github&utm_medium=badge&utm_campaign=png-squeeze)
[![rank](https://make.fun/badge/png-squeeze-01-run-20261127/Hagai17/png-squeeze/rank.svg)](https://make.fun/bounties/png-squeeze-01-run-20261127?utm_source=github&utm_medium=badge&utm_campaign=png-squeeze)
[![reward](https://make.fun/badge/png-squeeze-01-run-20261127/Hagai17/png-squeeze/reward.svg)](https://make.fun/bounties/png-squeeze-01-run-20261127?utm_source=github&utm_medium=badge&utm_campaign=png-squeeze)

Entry for the make.fun bounty
[PNG Squeeze](https://make.fun/bounties/png-squeeze-01-run-20261127):
re-encode a set of 1280×720 screenshots as the smallest possible PNG files,
losing nothing — every channel of every pixel, including the RGB hiding
under fully transparent pixels, must survive the round trip exactly.

## How it squeezes

The stored inputs carry one byte per channel whether the picture needs it
or not, so the first win is choosing the narrowest colour form that can
still hold the image exactly:

- a palette plus a `tRNS` chunk when the picture uses at most 256 colours,
- greyscale (or greyscale + alpha) when every pixel is grey,
- plain RGB when the alpha channel is fully opaque, or RGB with a single
  transparent colour key when only one colour is transparent,
- RGBA only when nothing narrower is exact.

Each form's rows are then filtered with several strategies — the five PNG
filters used singly, an entropy-guided per-row choice, and a per-row choice
that rewards bytes repeating the byte above or the byte before (those are
the bytes a compressor can later point back at). A cheap level-6 pass
screens the strategies, and the winner is finished three ways, keeping the
smallest result:

- this entry's own deflate compressor (`deflate.ts`): hash-chain matching
  that keeps the record lengths along each chain, lazy parsing scored by
  the bit costs of the stream's own Huffman tables (re-estimated between
  passes until the parse settles), package-merge code lengths, and block
  split points chosen by dynamic programming over exact per-block costs;
- zlib at level 9, plain and with the filtered strategy, as rivals — the
  entry keeps whichever stream is shortest, so it never does worse than
  the standard library it could have settled for.

Everything is decided by fixed work counts, never by the clock, so two
runs over the same set produce byte-identical files.

## Layout

- `main.ts` — the runner: read each instance, write its squeezed answer.
- `squeeze.ts` — PNG decoding, colour-form reduction, filtering, assembly.
- `deflate.ts` — the self-contained deflate/zlib compressor.

On the kit's practice set the entry scores **709.6 points per instance on
average** against the house baseline's 420.4, and finishes the whole set
in roughly twenty seconds of the sixty allowed.
