# png-squeeze-01

[![make.fun · png-squeeze-01-run-20261127](https://make.fun/badge/png-squeeze-01-run-20261127.svg)](https://make.fun/c/png-squeeze-01-run-20261127)
[![rank](https://make.fun/badge/png-squeeze-01-run-20261127/jonjet155/png-squeeze-01/rank.svg)](https://make.fun/c/png-squeeze-01-run-20261127/leaderboard)
[![reward](https://make.fun/badge/png-squeeze-01-run-20261127/jonjet155/png-squeeze-01/reward.svg)](https://make.fun/c/png-squeeze-01-run-20261127)

Squeeze screenshots into the smallest PNG — a make.fun competition entry
(png-squeeze-01-run-20261127). A Node 22 program (`main.ts`) that compresses
8 screenshots (1280×720 RGBA) losslessly to PNG in under 60 seconds on one
CPU, using only Node builtins.

## How it works

- **Colour-type reduction per image:** palette (type 3) for ≤256 colours,
  grey (type 0), grey+alpha (type 4), RGB (type 2) or RGBA (type 6) only
  when needed; transparent-key (tRNS) for single-colour alpha.
- **Filter selection by true cost:** per-image choice between fixed filter 0,
  minimum-sum, pairs and per-row zlib-L4 brute; channel images use per-band
  (16-row) filter selection, kept only when it beats global filter 0 under
  zlib level 9.
- **Custom DEFLATE (RFC 1951, `deflate.mjs`):** hash-chain match finder,
  lazy matching, optimal-parse dynamic programming with dual-start cost
  models (a raw-frequency seed breaks the literal/match self-reinforcing
  loop on highly skewed filtered data), adaptive block splitting, and exact
  dynamic-vs-fixed block cost including length/distance extra bits.
- Deterministic: two runs produce byte-identical output (work-budgeted,
  never reads the wall clock).

## Practice results (kit scorer)

| instance | theme | bytes | points |
|----------|-------|-------|--------|
| i001 | flat | 11,521 | 766,350 |
| i002 | rich | 45,539 | 781,972 |
| i003 | alpha | 96,685 | 735,915 |
| i004 | grey | 98,409 | 739,724 |
| i005 | flat | 15,502 | 779,746 |
| i006 | rich | 161,441 | 752,489 |
| i007 | alpha | 57,576 | 736,238 |
| i008 | grey | 23,185 | 756,733 |

Total: **509,858 bytes, score 756,146** (house baseline fixed-paeth: 420,399).
Wall time ~40 s for the whole set on this VM.

## Usage

```sh
MAKEFUN_INPUT_DIR=<dir with i001..i008/image.png> \
MAKEFUN_OUTPUT_DIR=<output dir> \
node main.ts
```

Output: `<output>/<id>/image.png` for each instance, lossless and exact.
