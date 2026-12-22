# Kuroi teaser

41.6 seconds, in a wide and a vertical cut, with an original score. Everything is drawn and played in code.

| File | What it is |
|---|---|
| `teaser.html` | The scene. `draw(t)` paints any moment. Open it in a browser (`?w=1080&h=1920` for vertical, `?t=17.6` for one frame). |
| `score.py` | The score. 150 BPM, so one beat is 0.4 s, one Monad block. |
| `render.cjs` | Turns the scene into video or stills. |
| `build.sh` | Builds everything into `out/`. |
| `logo-k.png`, `logo-bolt.png` | The logo, cut out in two parts so the bolt can move. |

```bash
./build.sh
```

## Where the numbers come from

- **$602 and $546.72**: the full liquidation test, a real loan at block 129,816,896 replayed on a copy of Monad with no
  rival bots (`bot/test/liquidation.fork.test.ts`).
- **72 tests**: 41 contract tests and 31 bot tests.
- **0 blocks missed**: the live watch-only runs so far, each about a minute long.
- **$20**: about $10-12 of hosting and a few dollars of gas for a month, with room to spare.
- The two price lines are an illustration, not market data.

Change a number in `teaser.html` if the fact behind it changes. If you move a moment, move it in `score.py` too.
