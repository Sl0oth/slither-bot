# Slither Bot · Hunter

A slither.io bot that plays the game by itself, from inside the game's browser tab.
It never moves your mouse or presses keys on your computer. It reads the game's own
data in the page and writes the game's own steering values, so you can use other
windows while it plays.

## Install one Tampermonkey script

**[Open slither-bot.user.js](./slither-bot.user.js)**. This file contains the entire bot, including Hunter, the overlay, controls and auto-respawn. You only need Tampermonkey and this one file. No local server, build step or second script is required.

1. While signed in to GitHub, open the file above and click **Copy raw file**.
2. In Tampermonkey, open **Create a new script**, replace the entire template with the copied code and save. If you already have **Slither Bot** installed, replace its contents instead of creating a duplicate. Keep only one copy enabled.
3. Open or refresh [Slither.io](https://slither.io/). Look for **HUNTER RUNNING** in the top-left panel. Press **T** to pause or resume.

If you're already using the live-update version on your development Mac, keep that single script installed to retain hot swapping. The standalone file is for running Hunter independently.

## Hunter behavior

Hunter attacks snakes of any size. It runs close alongside the other head, then turns sharply across its path. It only commits to a new cutoff when the opponent is predicted to reach the trail within 0.32 seconds of the crossing. It accounts for steering delay, turns and how quickly its own tail will clear the lane.

When a snake charges, Hunter tries to turn into the attack and cut across its head. It accepts tighter passes against that opponent and keeps collision checks for bodies, bystanders and the arena edge. It can still evade a direct collision or break out of a closing ring. Hunter cancels a retreat immediately when a safe duel opens up. The HUD shows the cause of a retreat and how much space is open.

Between fights, Hunter favors large reachable rivals and snakes following a trail of dropped mass. It can sprint from farther away when the field is clear. These preferences never override a close cutoff.

A cutoff or a rival at Hunter’s shoulder takes priority over food, even when fuel is low. With two incoming snakes, Hunter can cross the faster one if the second leaves a clear exit. When Slither reports lag, Hunter keeps tracking the target and holds off on starting a pursuit sprint.

Hunter collects groups of at least three large pellets from a dead snake, plus small leftovers from its own kills. It can follow a curved trail or pick up mass along a chase. It remembers each kill trail for nine seconds even when another kill comes in. The drops line counts kills matched to a disappearing rival and shows the largest victim in body segments. Slither.io reports the actual kill count separately. At four segments Hunter can refuel on ordinary pellets up to six. It saves the last burst for a close cut or escape.

### Single-life challenge

The HUD tracks the largest kill count reported by Slither.io in a single life. At 20 kills it records the run and length, then tracks the highest length reached from that point on, including beyond 20,000. Hunter keeps attacking through milestones and respawns. The record is saved in this browser on the game origin under `slitherBot.challenge.v1`.

**Attack ON** runs Hunter. **Attack OFF** selects Grow, which scores food along the projected path and avoids closing rings. Press **A** to switch between them. Score records never switch modes.

## Optional live updates for development

On a paired Mac, save changes to `slither-bot.user.js`. The local updater runs the decision tests against that exact file and publishes it only if they pass. The running Slither.io tab picks up changes automatically. The HUD shows the build ID and the number of swaps since the page loaded. Controls, life statistics and kill counts carry over. The new bot recalculates routes immediately.

Tampermonkey caches the last working build. If the updater stops, the bot keeps playing. Running `./tools/build.sh` in a paired checkout starts the updater again if needed. The updater only listens on `127.0.0.1:18254`. Keep the ignored `.hunter-live` directory private. Stop the updater before switching to an untrusted branch because it tests and runs local code.

For a new Mac, run `node tools/hot/server.js` and open the generated `.hunter-live/Install Hunter.webloc` in Brave with Tampermonkey enabled. Install the script once, then open Slither.io. Keep this script installed for live updates. The Tampermonkey entry shows the original installer version and the game HUD shows the active build.

## Controls

Click the buttons in the top-left panel. Each one also has a keyboard key:

| Button | Key | Action |
| ------ | --- | ------ |
| Bot | T | Turn the bot on or off (off means you steer with the mouse as normal) |
| Attack | A | Switch between Hunter (on) and Grow (off) |
| Boost | B | Turn boosting on or off |
| Respawn | R | Turn auto-respawn on or off |
| Overlay | O | Show or hide what the bot is thinking |

If a key doesn't respond, an ad or other embedded frame on the page probably has keyboard
focus. Clicking a button always works.

Overlay colours:
- **Paths it considered**: green is safe, yellow is safe but an enemy could cut in, red crashes.
- **Path it picked**: white, or yellow while boosting.
- **Enemy heads**: the solid red line is where the head is really steering. The faint red
  lines are its sharpest possible turns, and the orange line is a boosted lunge at you.
- **Targets**: the blue circle is the food cluster it's heading for, the orange X is a
  cut-off target, and the purple ring is an encircle.
- **Pink arrow**: it's surrounded and breaking out through this gap.
- **Big red circle**: the map edge.

## Shared steering and classic strategy

The original strategy described below is available with `__slitherBot.CFG.hunter = false`. Hunter uses the same collision and escape planner.

Every frame (~60/s):

1. **Sees** every enemy body within ~2600 units, all food and prey within ~1600 units, and
   the map edge (which shrinks and grows).
2. **Predicts enemy heads** in four ways:
   - **Real steering**: where the head is actually steering. The game tells every client
     each snake's target direction, so this isn't a guess. Paths that cross it are forbidden.
   - **Hardest left turn** and **hardest right turn**: their worst cases.
   - **Lunge**: a boosted dash at where it's heading.

   The last three are "risk": the bot avoids them strongly, but they don't block a path.
3. **Simulates ~70 moves** up to 1.6–2.4 s ahead (bigger snakes look further). These are
   steering toward 64 directions, hard spins left and right, and special targets. Each one
   uses the game's exact turn rate, which was measured live and matches the game's formula.
   Each also includes network lag, which is measured live from how long the server takes
   to confirm a new direction (shown in the panel). That's how it makes the sharpest turn
   that still works and reacts as early as possible.
4. **Checks whether it's being surrounded**: it casts 48 rays out to 1400 units. If 60% or
   more hit bodies or the edge, it stops everything else and boosts out through the biggest gap.
5. **Scores the safe moves** by:
   - **Food**: a pellet's value grows with the square of its size, so big pellets matter most.
     It heads for the best cluster and boosts to big piles ("feast"). A dying snake's body
     counts as food right away.
   - **Hunting**: from 40 segments up, cut-off kills outrank food, and bigger victims are preferred.
   - **Encircle**: from 55 segments up, it circles snakes under 60% of its size and tightens
     the ring.
   - **Defense**: with 4+ enemy heads nearby it stops attacking. At 80+ segments it coils up,
     so its own body shields its head (you can't hit yourself). When threatened, it weighs
     open space three times as much.
6. **Reacts to attacks**:
   - **Dodge**: picks the move with the lowest risk, and boosts when boosting widens the gap.
   - **Escape**: if no move at normal speed is safe, it boosts along the move that survives longest.
   - **Breakout**: when surrounded, it boosts through the gap. If one snake curls around
     more than half of it, it leaves right away, while the gap is still wide.
   - **Counter**: if a snake comes after it from behind or the side, it wraps toward the
     chaser or cuts across its path so the chaser runs into its body.
7. **Plans two moves deep when in danger**: besides single moves, it tries combos like
   "swerve one way for 0.45 s, then go another way" (S-turns, swerve-then-cut). This search
   runs on a time budget (8 ms per frame) so it never slows the game down. "(deep)" in the
   panel means it's doing this.

Being aggressive: it hunts from 20 segments, attacks again 1.2 s after any danger, makes
turns up to about 140° to cut someone off, and boosts to cut off, counter, break out, and
race other snakes to food.

Panel modes: `feed`, `feast`, `cutoff`, `counter`, `encircle`, `dodge`, `spin`, `coil`,
`breakout`, `escape`, `evade`.

### Keeps working when the window isn't in focus

Browsers slow down or pause animation on pages that aren't visible or focused, and the
game only sends your steering from its animation loop. So the bot:
- runs its thinking on a background-worker timer, steady at 60 times a second;
- sends the steering and boost messages itself (in the game's own format) whenever the
  game's loop has stalled.

A fully hidden tab can still slow down the game's own updates, so for the best results
keep the slither.io tab visible.

### Stats

The panel shows kills and peak length for the current life, recent results, and the best run.
The **moves** row shows the share of steering decisions spent fighting, looting, refueling,
and retreating. The rest include scouting, dodging, and breaking out of rings. Between lives
it shows the previous run. The tab title shows the live score and action when the page is hidden.

The **arena** row reports how often Slither flagged lag. The **think** row shows decision
time and estimated steering delay. The last few seconds before each death are summarized
in the panel and available in `__slitherBot.state.deathLog`.

## Tuning

Values sit in `CFG` at the top of the script. You can also change them live from the console,
for example `__slitherBot.CFG.margin = 30`.

- `margin` / `headMargin`: how close it dares to get to bodies and heads.
- `riskWeight`: how strongly it avoids moves an enemy could cut into. Higher is more careful.
- `horizon` / `maxHorizon`: how far ahead it looks, in seconds.
- `trapCoverage`: how surrounded it must be before breaking out. Lower reacts earlier.
- `huntLen`: the length at which it starts hunting kills.

## Notes

- This relies on slither.io's in-page variable names (`slither`, `slithers`, `foods`,
  `flux_grd`, `xm`/`ym`, `setAcceleration`, `wang`). If the game renames them in an update,
  the bot stops working until the names are updated.

## Development

The test harness, replay/debug tools and live-patch hooks are in `tools/`; the workflow is in `CLAUDE.md`. Verify with `./tools/build.sh`.
