# slither-bot

One file does the work: `slither-bot.user.js` (Tampermonkey userscript, `@grant none`, runs in the page).
Goal set by the user: a bot that reliably gets past 10k score and rarely dies.

## Verify

```bash
./tools/build.sh
```

This strips the userscript into `tools/bot.min.js`, runs `tools/harness.js` (33 scenarios, which must print
`ALL PASSED`), and writes `tools/patch.json`, a hash-checked live patch from the previous build. Run it after every
change. The harness only shows whether a decision changes. It can't prove the bot survives (see below).

## Live tuning loop (built-in browser, tab on http://slither.io)

1. Once per page load, run the contents of `tools/live.js` in the page with javascript_tool, then load the build:
   `__loadBot(<text of tools/bot.min.js>)`. It returns the build hash.
   If the page still has `__botSrcFn` from an earlier session, skip loading the build and just patch.
2. Poll `JSON.stringify(__st())` about every 42 s (javascript_tool calls are capped at 45 s). It returns the hash,
   score, think ms, lives since `__mark()`, a mode mix, and the count of new death boxes.
3. On a death, export the box: `__exportBox(i, 60)`. Oversized results are saved to a file, so pull the JSON out with
   `node tools/extract.js <saved result> tools/boxes/dNNNN.json`.
4. Analyse offline (all take `bot.min.js <box> ...`, run from `tools/`):
   - `replay.js from to`: trap view (gap, escape, open rays) next to live mode and choice, per frame
   - `dbgsnap.js from to`: trapped, pressed, wrap and flee flags, plus where the wrapper's head is
   - `dbgterms.js frames...`: score terms of the best move vs the move toward the escape
   - `dbgdirs.js from to`: score terms for a fan of directions
   - `dbgcand.js frames...`: top candidates and their sims
   - `dbgbreak.js frames...`: breakout routes and progress

   Replays are open loop: recorded positions follow the old bot's path. Use them to see whether a decision changes,
   not whether the bot would have lived.
5. Fix the source and add a fixture-based scenario to `harness.js`: frames go into `tools/fixtures.json`, and the
   `sequence()` helper replays them in order. Check the new scenario fails on the old build and passes on the new one.
   Then run `./tools/build.sh`.
6. Deploy with `__applyOps(<patch.json>)`. Its base must equal the live hash, so `bot.min.js.prev` has to be the
   live build. Then call `__mark()`.

## State at handoff (2026-12-03)

- Live build: `26b6c31f`, the same as this commit's `slither-bot.user.js`.
- Scores per life (from `__lives`):

  | Builds | Lives | Mean | Median | Lives at 10k+ |
  |---|---|---|---|---|
  | Before the encirclement fixes | 28 | 2.9k | 2.5k | 1 |
  | Fix chain (b12fe6b4 → 26b6c31f) | 17 | 4.1k | 3.3k | 2 (11,863 and 10,547) |
  | `26b6c31f` alone | 13 | 3.6k | 2.6k | 1 |

  Two of those lives died under 200 score, probably near spawn. The improvement is real but modest. The bot is
  nowhere near reliably reaching 10k.
- The page's `__boxes` still holds the death recordings after the 4,986 life (roughly the last 12). None of them are
  analysed yet, and a reload loses them.
- Open issue, from `tools/boxes/d4986.json`: our own encircle attack on a smaller snake (length 78) turned into a
  mutual orbit for about 12 s. The bot then dropped the attack, U-turned for a small pile, and got looped. A cut-off
  risk model, which laid the enemy's hard-turn arcs as risk, was tried and reverted: by then every heading was
  already unsafe. Likely fixes: abort encircle when the target mirrors our orbit, or cap encircle time well under the
  current 20 s.
- Think time: about 1–3 ms per frame against an 8 ms budget.

## Rules

- Don't add per-candidate allocations to the hot path (`evaluate` and `simulate` run about 70× per frame).
  Debug-only output goes through the `TERMS` patch in `tools/env.js`.
- Ideas the user throws in mid-task go in `ideas.md`, to be planned later.
