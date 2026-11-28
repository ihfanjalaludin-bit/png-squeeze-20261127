[![make.fun](https://make.fun/badge/png-squeeze-01-run-20261127.svg)](https://make.fun/bounty/png-squeeze-01-run-20261127)
[![rank](https://make.fun/badge/png-squeeze-01-run-20261127/ihfanjalaludin-bit/png-squeeze-20261127/rank.svg)](https://make.fun/bounty/png-squeeze-01-run-20261127)
[![reward](https://make.fun/badge/png-squeeze-01-run-20261127/ihfanjalaludin-bit/png-squeeze-20261127/reward.svg)](https://make.fun/bounty/png-squeeze-01-run-20261127)

# png-squeeze-20261127

A lossless PNG squeezer for make.fun's "Squeeze screenshots into the
smallest PNG, 27 November 2026" bounty. `main.ts` reads each 1280x720
RGBA screenshot from `/input/<id>/image.png` and writes the same image,
pixel for pixel, as the smallest PNG it can, to
`/output/<id>/image.png`.

How it squeezes:

- Decodes the stored PNG to RGBA, then analyses the image: opaque or
  not, grey or not, at most 256 colours or not, and whether a single
  fully transparent value can be keyed with `tRNS` instead of an alpha
  channel.
- Screens every exact form the image admits — palette ordered by count
  or by luminance, grey, grey+alpha, RGB, RGBA — under every filter
  choice: fixed filters, minimum-sum per row, fewest-distinct-pairs per
  row, and brute force per row (each filter weighed by compressing the
  row after the 32 KiB before it). The winner is the smallest zlib
  level-6 stream plus its PLTE/tRNS chunk bytes.
- Writes the winner with the smallest of three level-9 encodings:
  default strategy, filtered strategy, and a block-split raw deflate
  (128-row blocks, fresh Huffman trees per block).
- Emits only the chunks the contest reads: IHDR, PLTE, tRNS, IDAT,
  IEND. Bit depth 8, no interlace, deterministic: the same input
  always yields the same bytes, and the whole set of 8 runs in about
  12 seconds, inside the 60-second wall.

Practice set (kit): 710,079 of 1,000,000 — 8 of 8 answered, all exact.

Pure Node.js built-ins only (`node:fs`, `node:path`, `node:zlib`);
nothing is installed and nothing is read from the network.
