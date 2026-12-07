const { snake, setWorld, bot, step, skip, G, perfNow, fresh } = require('./env');

const hunterDefault = bot.CFG.hunter;
// Historical food and A/B fixtures exercise the classic strategy.
bot.CFG.hunter = false;
const results = [];
// pre(): optional, runs after the state reset (to start a scenario mid-hunt, say)
function scenario(name, build, check, pre) {
  const { me, enemies, foods, edgeR } = build();
  setWorld(me, enemies, foods, edgeR);
  fresh();
  if (pre) pre();
  const t0 = perfNow();
  for (let i = 0; i < 5; i++) step();
  const ms = (perfNow() - t0) / 5;
  const d = bot.state.debug;
  const ok = check(d, me);
  results.push({ name, ok, mode: bot.state.mode, tier: bot.state.tier, boost: bot.state.boosting, ms: ms.toFixed(1),
    steer: +(Math.atan2(global.ym, global.xm)).toFixed(2) });
}
const ang = () => Math.atan2(global.ym, global.xm);
const angAbs = (a) => Math.abs(Math.atan2(Math.sin(a), Math.cos(a)));

// 1. open field with food straight ahead and to the left: should go for the big pile
scenario('food: picks big pile', () => {
  const me = snake(1, G, G, 0, 60);
  const foods = [];
  for (let i = 0; i < 30; i++) foods.push({ xx: G + 50 * Math.cos(i), yy: G - 600 + 50 * Math.sin(i), sz: 10 }); // big pile up
  for (let i = 0; i < 5; i++) foods.push({ xx: G + 300 + i * 20, yy: G, sz: 3 }); // small pellets ahead
  return { me, enemies: [], foods };
}, (d) => d.goal && d.goal.y < G - 400);

// 2. enemy head coming straight at us: must not stay on collision course
scenario('dodge: head-on enemy', () => {
  const me = snake(1, G, G, 0, 60);
  const e = snake(2, G + 350, G, Math.PI, 80);
  return { me, enemies: [e], foods: [] };
}, (d) => d.choice.safe && angAbs(ang()) > 0.3);

// 3. enemy just crossed our path going up: its fresh body ahead must block straight-ahead
scenario('trail: body laid by crossing enemy', () => {
  const me = snake(1, G, G, 0, 60);
  const e = snake(2, G + 260, G - 120, -Math.PI / 2, 30); // head above our line moving up; body trails down through our line? place head ON line moving up
  e.xx = G + 260; e.yy = G + 40; e.pts = [{ xx: G + 260, yy: G + 300 }, { xx: G + 260, yy: G + 200 }, { xx: G + 260, yy: G + 120 }];
  return { me, enemies: [e], foods: [{ xx: G + 500, yy: G, sz: 12 }, { xx: G + 520, yy: G, sz: 12 }] };
}, (d) => {
  // straight-ahead candidate must be unsafe because the enemy's body will be across our line
  const straight = d.results.find((r) => !r.then && r.cand.target !== undefined && angAbs(r.cand.target) < 0.03);
  return straight && !straight.safe;
});

// 4. surrounded by a big snake ring with one gap: must head for the gap
scenario('trap: ring with gap', () => {
  const me = snake(1, G, G, 0, 40);
  const pts = [];
  for (let a = 0.6; a < Math.PI * 2 - 0.6; a += 0.05) pts.push({ xx: G + Math.cos(a) * 500, yy: G + Math.sin(a) * 500 });
  const e = snake(2, pts[pts.length - 1].xx, pts[pts.length - 1].yy, Math.PI / 2, 10);
  e.pts = pts; e.sct = 300;
  return { me, enemies: [e], foods: [] };
}, (d) => d.trap && angAbs(d.trap.escape) < 0.4 && d.choice.safe);

// 5. near map edge heading out: must turn back
scenario('edge: heading into wall', () => {
  const me = snake(1, G + G * 0.98 - 350, G, 0, 60);
  return { me, enemies: [], foods: [] };
}, (d) => d.choice.safe && angAbs(ang()) > 0.5);

// 6. busy scene: 12 snakes around, check think time stays sane and a safe plan exists
scenario('crowd: 12 snakes perf', () => {
  const me = snake(1, G, G, 0, 120);
  const enemies = [];
  for (let i = 0; i < 12; i++) {
    const a = (i / 12) * Math.PI * 2;
    enemies.push(snake(10 + i, G + Math.cos(a) * (500 + i * 60), G + Math.sin(a) * (500 + i * 60), a + 2, 150));
  }
  const foods = [];
  for (let i = 0; i < 1500; i++) foods.push({ xx: G + (Math.random() - 0.5) * 4000, yy: G + (Math.random() - 0.5) * 4000, sz: 2 + Math.random() * 6 });
  return { me, enemies, foods };
}, (d) => !!d.choice);

const pile = (cx, cy, n, sz = 10) => Array.from({ length: n }, (_, i) => ({ xx: cx + 40 * Math.cos(i * 2.4) * Math.sqrt(i / n), yy: cy + 40 * Math.sin(i * 2.4) * Math.sqrt(i / n), sz }));

// 7. sitting on top of a pile: goal must be the next pile, not the one under the head
scenario('food: on a pile -> next pile', () => {
  const me = snake(1, G, G, 0, 60);
  return { me, enemies: [], foods: [...pile(G + 5, G, 30), ...pile(G + 700, G + 300, 20)] };
}, (d) => d.goal && d.goal.d > 100 && d.goal.x > G + 500);

// 8. a rival is right on top of the closer pile and aimed at it: pick the other one
scenario('food: skip pile rival wins', () => {
  const me = snake(1, G, G, 0, 60);
  const rival = snake(2, G + 450, G - 380, Math.PI / 2, 40); // 80 above pile A, heading down into it
  return { me, enemies: [rival], foods: [...pile(G + 450, G - 300, 25), ...pile(G - 200, G + 900, 25)] };
}, (d) => d.goal && d.goal.y > G + 500);

// 9. rival heading for a big pile we can only win by boosting: race it
scenario('food: boost to win race', () => {
  const me = snake(1, G, G, 0, 60);
  const rival = snake(2, G + 900, G + 650, -Math.PI / 2, 40); // 650 below pile, aimed up at it
  return { me, enemies: [rival], foods: pile(G + 900, G, 60, 12) };
}, (d) => d.goal && d.goal.race && global.__boost === 1);

// 10. enemy curving across in front of us: cut-off target must lie on its curved path, not its straight line
// (200 ahead, not 250: at live latency, 0.14 s, the 250 one is just out of cutT reach)
scenario('kill: intercept a turning enemy', () => {
  const me = snake(1, G, G, 0, 80);
  const e = snake(2, G + 350, G - 200, Math.PI / 2, 70);
  e.wang = Math.PI; // turning left (toward -x) as it comes down
  return { me, enemies: [e], foods: [] };
}, (d) => {
  if (!d.attack || d.attack.kind !== 'cutoff') return false;
  // the straight-line guess would be at x = G+500; the curving path bends toward smaller x
  return d.attack.x < G + 330;
});

// 11. big snake 75% around us, its head closing the gap, we face away from the gap: turn and boost out
scenario('trap: closing ring -> boost out', () => {
  const me = snake(1, G, G, Math.PI, 60);
  const pts = [];
  for (let a = 0.8; a <= Math.PI * 2 - 0.8; a += 0.04) pts.push({ xx: G + Math.cos(a) * 600, yy: G + Math.sin(a) * 600 });
  const hx = G + Math.cos(-0.8) * 600, hy = G + Math.sin(-0.8) * 600;
  const e = snake(2, hx, hy, -0.8 + Math.PI / 2, 10);
  e.pts = pts; e.sct = 400; e.sc = 2.5;
  return { me, enemies: [e], foods: [] };
}, (d) => bot.state.mode === 'breakout' && global.__boost === 1 && d.choice.progress > 0.25);

// 12. food straight ahead, an enemy far off to the side pointing away: don't turn back
scenario('bold: food past a distant enemy', () => {
  const me = snake(1, G, G, 0, 60);
  const e = snake(2, G + 300, G + 700, Math.PI / 2, 60);
  return { me, enemies: [e], foods: pile(G + 650, G, 25) };
}, (d) => angAbs(ang()) < 0.4);

// 13. closer pile sits behind a snake body; a clear pile is a bit farther: take the clear one
scenario('food: skip pile behind a body', () => {
  const me = snake(1, G, G, 0, 60);
  const wall = snake(2, G + 300, G - 700, -Math.PI / 2, 10);
  wall.pts = []; for (let y = G + 700; y >= G - 700; y -= 20) wall.pts.push({ xx: G + 300, yy: y }); wall.sct = 150;
  return { me, enemies: [wall], foods: [...pile(G + 450, G, 25), ...pile(G - 250, G - 550, 25)] };
}, (d) => d.goal && d.goal.x < G);

// 14. long straight body alongside us: that's a wall, not a trap; keep eating ahead
scenario('trap: wall on one side is not a trap', () => {
  const me = snake(1, G, G, 0, 60);
  const wall = snake(2, G - 1500, G - 200, Math.PI, 10);
  wall.pts = []; for (let x = G + 1500; x >= G - 1500; x -= 20) wall.pts.push({ xx: x, yy: G - 200 }); wall.sct = 300;
  return { me, enemies: [wall], foods: pile(G + 600, G + 50, 25) };
}, (d) => !d.trap && bot.state.mode !== 'breakout' && angAbs(ang()) < 0.5);

// 15. curved food trail (dead snake): aim at actual food, not the empty middle of the arc
scenario('food: aim on a curved trail', () => {
  const me = snake(1, G, G, 0, 60);
  const foods = [];
  for (let a = -1.4; a <= 1.4; a += 0.05) foods.push({ xx: G + 500 + Math.cos(a) * 300, yy: G + Math.sin(a) * 300, sz: 12 });
  return { me, enemies: [], foods };
}, (d) => d.goal && global.foods.some((f) => Math.hypot(f.xx - d.goal.x, f.yy - d.goal.y) < 60));

// 16. busy server: snakes all around but 900-1300 away: not a trap, keep feeding, no boost
scenario('trap: distant crowd is not a trap', () => {
  const me = snake(1, G, G, 0, 60);
  const enemies = [];
  for (let i = 0; i < 7; i++) {
    const a = (i / 7) * Math.PI * 2 + 0.3, R = 950 + (i % 3) * 150;
    const e = snake(20 + i, G + Math.cos(a) * R, G + Math.sin(a) * R, a + Math.PI / 2, 10);
    e.pts = []; for (let s = -8; s <= 8; s++) e.pts.push({ xx: G + Math.cos(a + s * 0.03) * R, yy: G + Math.sin(a + s * 0.03) * R }); e.sct = 80;
    enemies.push(e);
  }
  return { me, enemies, foods: pile(G + 400, G + 100, 25) };
}, (d) => !d.trap && bot.state.mode !== 'breakout' && global.__boost !== 1);

// 17. the live death: a 2x snake already 60% around us, ring ~650, opening still wide (behind us).
// must stop feeding, head for the opening and boost while the gap is wide
function wideGap() {
  const me = snake(1, G, G, Math.PI, 120);
  const pts = [];
  for (let a = -2.0; a <= 2.0; a += 0.04) pts.push({ xx: G + Math.cos(a + Math.PI) * 650, yy: G + Math.sin(a + Math.PI) * 650 });
  const h = pts[pts.length - 1];
  const e = snake(2, h.xx, h.yy, 2.0 + Math.PI + Math.PI / 2, 10);
  e.pts = pts; e.sct = 250; e.sc = 2.2;
  return { me, enemies: [e], foods: pile(G - 300, G, 25) };
}
scenario('trap: big snake wrapping, wide gap -> boost out early', wideGap,
  (d) => bot.state.mode === 'breakout' && global.__boost === 1 && angAbs(d.choice.dir) < 1.2);

// 18. live false alarm: a big snake's long straight body passes 300 away (head off-screen): a wall, not a wrap
scenario('trap: big straight body passing is not pressed', () => {
  const me = snake(1, G, G, 0, 50);
  const wall = snake(2, G + 3000, G - 300, 0, 10);
  wall.pts = []; for (let x = G - 1600; x <= G + 1600; x += 20) wall.pts.push({ xx: x, yy: G - 300 }); wall.sct = 400; wall.sc = 3;
  return { me, enemies: [wall], foods: pile(G + 600, G - 100, 25) };
}, (d) => !bot.state.snap.pressed && !bot.state.snap.trapped && bot.state.mode === 'feast' && angAbs(ang() + 0.16) < 0.5);

// 19. the second live death: we sit off-center inside a bigger snake's curl (ring hits at very uneven
// distances), food nearby, opening on the far side: must treat it as a wrap and head for the opening
scenario('trap: off-center inside a curl -> leave, ignore food', () => {
  const me = snake(1, G, G, Math.PI / 2, 100);
  const cx = G + 250, pts = [];
  for (let a = 0.9; a <= Math.PI * 2 - 0.9; a += 0.04) pts.push({ xx: cx + Math.cos(a) * 450, yy: G + Math.sin(a) * 450 });
  const h = pts[pts.length - 1];
  const e = snake(2, h.xx, h.yy, Math.PI * 2 - 0.9 + Math.PI / 2, 10);
  e.pts = pts; e.sct = 250; e.sc = 2.2;
  return { me, enemies: [e], foods: pile(G - 50, G + 150, 25) };
}, (d) => bot.state.snap.trapped && bot.state.mode === 'breakout' && angAbs(d.choice.dir) < 1.0);

// 20. a 5x snake's head cruising alongside 450 away: drift away from it (no food to distract)
scenario('bully: keep away from a much bigger head', () => {
  const me = snake(1, G, G, 0, 50);
  const big = snake(2, G, G - 450, 0, 250); big.sc = 2.5;
  return { me, enemies: [big], foods: [] };
}, (d) => ang() > 0.1);

// 21. small snake to circle, but a much bigger snake is 1000 away: don't start hunting
scenario('hunt: no encircle with a big snake around', () => {
  const me = snake(1, G, G, 0, 80);
  const small = snake(2, G + 300, G + 100, Math.PI / 2, 30);
  const big = snake(3, G - 1100, G - 600, Math.PI / 2, 300); big.sc = 2.6;
  return { me, enemies: [small, big], foods: [] };
}, (d) => !d.attack || (d.attack.kind !== 'encircle' && d.attack.kind !== 'cutoff'));

// 22. same small snake, nothing big around: encircle it
scenario('hunt: encircle a small snake when safe', () => {
  const me = snake(1, G, G, 0, 80);
  const small = snake(2, G + 300, G + 100, Math.PI / 2, 30);
  return { me, enemies: [small], foods: [] };
}, (d) => d.attack && d.attack.kind === 'encircle');

// run fn with CFG overrides, then put the old values back
function withCfg(over, fn) {
  const keep = {};
  for (const k in over) { keep[k] = bot.CFG[k]; bot.CFG[k] = over[k]; }
  try { fn(); } finally { Object.assign(bot.CFG, keep); bot.state.encircleSkip = null; }
}

// 22b. live 4986: circled the same small snake on and on. the time cap used to re-pick it the very next
// frame with a fresh timer; after giving up it must leave that target alone for the cooldown
withCfg({ encircleCooldownMs: 30000 }, () => scenario('hunt: give up circling -> same target not re-picked', () => {
  const me = snake(1, G, G, 0, 80);
  const small = snake(2, G + 300, G + 100, Math.PI / 2, 30);
  return { me, enemies: [small], foods: [] };
}, (d) => !(d.attack && d.attack.kind === 'encircle' && d.attack.id === 2),
() => { bot.state.encircleSkip = null; bot.state.encircle = { id: 2, R: 300, since: performance.now() - bot.CFG.encircleMaxMs - 1000 }; }));

// arm B (tools/arms.json), the aggressive bot. both fail with the old defaults (arm A)
const armB = require('./arms.json').B;
// 22c. near-miss: a pile right beside the head is too close to be the long-range goal (d < minD), so the old
// goal term turned us toward the far pile and the pellets beside us were never eaten. path food: eat it first
withCfg(armB, () => scenario('B food: eat the pile beside the head before the far goal', () => {
  const me = snake(1, G, G, 0, 60);
  const foods = [];
  for (let i = 0; i < 12; i++) foods.push({ xx: G + 80 + 25 * Math.cos(i * 2.4), yy: G + 70 + 25 * Math.sin(i * 2.4), sz: 9 });
  for (let i = 0; i < 30; i++) foods.push({ xx: G + 600 + 50 * Math.cos(i), yy: G - 200 + 50 * Math.sin(i * 1.3), sz: 10 });
  return { me, enemies: [], foods };
}, (d) => ang() > 0.4 && d.choice.sim.food > 50));
// 22d. live: a 1.2x bigger snake within 1500 blocked every hunt, and on a full server there nearly always is one.
// one 1000 away, not coming at us, no longer stops an encircle
withCfg(armB, () => scenario('B hunt: encircle with a big snake 1000 away', () => {
  const me = snake(1, G, G, 0, 80);
  const small = snake(2, G + 300, G + 100, Math.PI / 2, 30);
  const big = snake(3, G - 1000, G - 300, Math.PI / 2, 300); big.sc = 2.6;
  return { me, enemies: [small, big], foods: [] };
}, (d) => d.attack && d.attack.kind === 'encircle'));
// 22e. a snake crossing ahead: the bit of body on our line is its tail end, gone (pulled back along the body)
// before we get there. static bodies made us swerve round it; tailGone: straight on, close behind the tail
withCfg(armB, () => scenario('B tail: cut behind a crossing tail, not round it', () => {
  const me = snake(1, G, G, 0, 60);
  return { me, enemies: [snake(2, G + 250, G - 440, -Math.PI / 2, 50)], foods: pile(G + 600, G, 30) };
}, (d) => !d.choice.cand.spin && Math.abs(d.choice.dir) < 0.15 && d.choice.safe));
// 22f. live (3590, 10996): a small snake's head just inside our head margin (70 off, running alongside). every
// candidate broke the margin in the first step, so all "died" at 0.05 s and evade picked a heading at random.
// startSoft: the margin we're already in is risk, only contact is a hit: turn away from it
withCfg(armB, () => scenario('B start: small head alongside -> turn away, not evade', () => {
  const me = snake(1, G, G, 0, 100);
  return { me, enemies: [snake(2, G + 20, G + 70, 0, 10)], foods: [] };
}, (d) => bot.state.mode !== 'evade' && d.choice.safe && !d.choice.cand.spin && d.choice.dir < -0.2));

// ring centred on (cx, cy): a big snake's body all the way round, head at the end moving on along it
function ringSnake(id, cx, cy, R, len, sc) {
  const pts = [];
  for (let a = 0; a <= Math.PI * 2 + 0.3; a += 0.04) pts.push({ xx: cx + Math.cos(a) * R, yy: cy + Math.sin(a) * R });
  const h = pts[pts.length - 1];
  const e = snake(id, h.xx, h.yy, Math.PI * 2 + 0.3 + Math.PI / 2, 10);
  e.pts = pts; e.sct = len; e.sc = sc;
  return e;
}

// 23. live: fully wrapped, it chased food round the pocket until the ring touched it. hold the middle, spinning
scenario('trap: closed ring -> spin in the middle, ignore food', () => {
  const me = snake(1, G, G, 0, 60);
  return { me, enemies: [ringSnake(2, G, G, 330, 300, 2.6)], foods: pile(G + 180, G + 60, 25) };
}, (d) => bot.state.mode === 'hold' && !!d.choice.cand.spin);

// 23b. wider closed ring: "straight for a moment, then spin" must not win (only the first leg ever runs)
scenario('trap: wide closed ring -> spin now, not later', () => {
  const me = snake(1, G, G, 0, 60);
  return { me, enemies: [ringSnake(2, G, G, 450, 300, 2.6)], foods: [] };
}, (d) => !!d.choice.cand.spin);

// 24. closed ring, we're near one side: go toward the middle (or spin back toward it), not along the near wall
scenario('trap: closed ring off-centre -> back to the middle', () => {
  const me = snake(1, G, G, Math.PI / 2, 60);
  return { me, enemies: [ringSnake(2, G + 230, G, 430, 300, 2.6)], foods: [] };
}, (d) => bot.state.snap.trapped && (d.choice.cand.spin ? d.choice.cand.spin === -1 : Math.cos(d.choice.dir) > 0.3));

// 25. a much bigger head coming at us across the food: leave before it can curl round us
const predatorWorld = () => {
  const me = snake(1, G, G, 0, 60);
  const big = snake(2, G + 800, G + 200, Math.atan2(-200, -800), 250); big.sc = 2.4;
  return { me, enemies: [big], foods: pile(G + 400, G + 100, 25) };
};
scenario('flee: bigger head approaching -> leave early', predatorWorld,
  (d) => !!bot.state.flee && Math.cos(d.choice.dir - Math.PI) > 0.3);

// 26. live: the flee ran out with the hunter still ~1000 away; the bot went back to feeding beside it and got wrapped
{
  const w = predatorWorld();
  setWorld(w.me, w.enemies, w.foods);
  bot.state.flee = null; bot.state.trap = null; bot.state.lastTarget = null; bot.state.coilSide = 0;
  for (let i = 0; i < 5; i++) step();
  const armed = !!bot.state.flee;
  const lingering = snake(2, G + 1000, G + 600, 0, 250); lingering.sc = 2.4;
  setWorld(w.me, [lingering], w.foods);
  for (let i = 0; i < 600; i++) step();   // 12 s: past the 10 s memory
  const held = !!bot.state.flee;
  const gone = snake(2, G + 1700, G + 600, 0, 250); gone.sc = 2.4;
  setWorld(w.me, [gone], w.foods);
  for (let i = 0; i < 200; i++) step();   // 4 s
  const released = !bot.state.flee;
  results.push({ name: 'flee: holds while the hunter lingers, then ends', ok: armed && held && released, mode: bot.state.mode,
    tier: `armed ${armed} held ${held} released ${released}`, boost: bot.state.boosting, ms: '-', steer: 0 });
}

// recorded live frames (100 ms recorder): world exactly as the page saw it
const FX = JSON.parse(require('fs').readFileSync(__dirname + '/fixtures.json', 'utf8'));
// shifted so the live map centre lands on G, keeping the live edge radius (it was ~1300 away here)
const fxObj = (s, o) => { const pts = []; for (let i = 0; i < s.pts.length; i += 2) pts.push({ xx: s.pts[i] + o, yy: s.pts[i + 1] + o }); return Object.assign({}, s, { xx: s.xx + o, yy: s.yy + o, pts }); };
const fixture = (name) => () => { const f = FX[name], o = G - f.grd; return { me: fxObj(f.me, o), enemies: f.sn.map((s) => fxObj(s, o)), foods: [], edgeR: f.fg }; };
const towards = (d, a, tol) => !d.choice.cand.spin && angAbs(d.choice.dir - a) < tol;

// 27-29. live death (3046): ring forming, the only way out clear to 1400 was a window beside us; it turned
// back into the pocket (the middle of the 700-clear arc) instead. must head for the window
scenario('live 3046 @5.4s: take the window that clears the ring', fixture('3046_18'), (d) => bot.state.snap.trapped && towards(d, 1.95, 0.7));
scenario('live 3046 @6.0s: window moved, follow it', fixture('3046_20'), (d) => bot.state.snap.trapped && towards(d, 2.25, 0.7));
scenario('live 3046 @6.6s: window moved, follow it', fixture('3046_22'), (d) => bot.state.snap.trapped && towards(d, 2.5, 0.8));
// recorded frames fed in order (state carries over); keep(i) picks the frames whose steering is checked
// mod(enemies, me): optional, edits each frame's snakes (to add one, say)
const sequence = (name, key, n, keep, ok, mod) => {
  const seq = FX[key].slice(0, n), o = G - seq[0].grd;
  fresh();
  const dirs = [], extra = [], all = [];
  seq.forEach((f, i) => {
    const foods = [];
    for (let j = 0; j < f.fd.length; j += 3) foods.push({ xx: f.fd[j] + o, yy: f.fd[j + 1] + o, sz: f.fd[j + 2] });
    const me = fxObj(f.me, o), sn = f.sn.map((s) => fxObj(s, o));
    if (mod) mod(sn, me);
    setWorld(me, sn, foods, f.fg);
    for (let j = 0; j < 5; j++) step();
    const c = bot.state.debug.choice;
    if (keep(i)) all.push({ boost: global.__boost === 1, mode: bot.state.mode, spin: c.cand.spin || 0, dir: c.cand.spin ? null : c.dir });
    if (!c.cand.spin && keep(i)) { dirs.push(+c.dir.toFixed(2)); extra.push({ boost: global.__boost === 1, mode: bot.state.mode, tHit: c.sim.tHit }); }
  });
  results.push({ name, ok: ok(dirs, extra, all), mode: bot.state.mode, tier: dirs.join(' '), boost: bot.state.boosting, ms: '-', steer: 0 });
};
// 30. live death (2905): two exits on opposite sides; it swung between them (U-turn each time) until both
// closed. replay the recorded frames in order while the recorded heading still points at the first exit
// (later the recorded snake turns round underneath us, which a replay can't undo): stay with that exit
sequence('live 2905: commit to one exit (recorded sequence)', '2905_seq', 8, () => bot.state.mode === 'breakout',
  (dirs) => dirs.length >= 4 && dirs.every((a) => angAbs(a - 1.9) < 1.0));
// 31. live death (11863): an equal-size snake curled round us from behind; its body centre was beside us, so
// "flee away from it" pointed at the far wall and beat the way out behind us for 3 s. must turn for the way out
sequence('live 11863: flee through the opening, not into the curl', '11863_seq', 21, (i) => i >= 6,
  (dirs) => dirs.length >= 10 && dirs.every((a) => angAbs(a - 0.1) < 1.0));
// 32. live death (4988): a len-64 snake boosted round us (bent over half a turn) at a 1650 kill pile; too
// small to count as a wrap, so we kept feasting until only a needle-thin window was left. leave for the
// wide way out behind us (~-3.0) while it is open. at live latency the last two frames dodge a head to ~2.2:
// still away from the curl (within 90 deg of the exit), so those only need to stay on that side.
// with coilSmall (every snake there is under 0.4x) a frame may instead spin in place without boosting: arm B
// leaves while the curler's head is beyond coilRange and starts the shield once it comes closer
const exit4988 = (a, i) => angAbs(a + 3.0) < (i < 7 ? 0.8 : Math.PI / 2);
sequence('live 4988: small snake curling round a kill pile: leave', '4988_seq', 26, (i) => i >= 17 && i <= 25,
  (dirs, ex, all) => (dirs.length >= 7 && dirs.every(exit4988)) || (bot.CFG.coilSmall > 0 && all.length === 9 &&
    all.every((x, i) => (x.mode === 'shield' && !x.boost) || (x.dir !== null && exit4988(x.dir, i)))));

// 33. live death (3787, arm B): small snakes (0.3x, boosting at 14) curled round us read as a ring; we boosted out
// for 1 s through a crowd of small heads and a lag jump put us on a tiny one. a ring of small snakes only: still
// leave, but at normal speed where normal speed gets out (the live build boosts in 8 of the 10 frames; in 2 of the
// ones left no normal-speed route gets out at all, so boosting there is the intended fallback)
// smallWrapK left arm B on night 2 (tools/sim.js: old B was worst in every scenario, mostly through it); pinned here
// so the knob stays covered. coilSmall off: with it these frames spin instead (see 36)
withCfg({ ...armB, smallWrapK: 0.5, coilSmall: 0, pacerBoost: 0 }, () => sequence('B 3787: ring of small snakes -> leave without boosting', '3787_seq', 10, () => true,
  (dirs, ex) => ex.length >= 8 && ex.filter((x) => x.boost).length <= 3 && ex.filter((x) => x.mode === 'breakout').length >= 6));
// 34. live death (2811): a tiny snake (len 10) boosting at our head from 230-280 (bearing ~0.33). every route entered
// its head margin within 0.3 s, before a new command lands, so all tied at "dies at 0.25-0.3" and the pick was
// arbitrary. counting only contact: in the first frame its worst-case lunge still reaches every route (latest at
// 0.4 s), in the second a route stays clear for 2 s. take those, turned away from the head (old build: 0.3 / 0.25)
// softBoostHead off: with it a boosting head's margin is a hit again, so these tHits drop by design (47 checks the turn)
withCfg({ ...armB, coilSmall: 0, softBoostHead: false }, () => sequence('B 2811: all routes hit a margin -> pick one clear of contact', '2811_seq', 2, () => true,
  (dirs, ex) => dirs.length === 2 && ex.every((x) => x.mode === 'evade') && ex[0].tHit >= 0.35 && ex[1].tHit >= 1.5 &&
    dirs.every((a) => angAbs(a - 0.33) > 0.8)));
// 35. hidden page (live, morning of night 2): the steps we drive from the worker ran the game's redraw (~2 ms, most of
// the step) and let it queue an animation frame each time. a hidden page never runs those: 531k piled up, all due in
// one frame when the page shows again. keep the scoreboard fresh without a frame backlog, and restore both globals
(() => {
  fresh();
  const tk = (global.__workers || [])[global.__workers.length - 1];
  const rd = () => { global.__drawn++; };
  Object.assign(global, { __drawn: 0, __rafQ: 0, __runs: 0, redraw: rd, no_raf: false, raf: () => ++global.__rafQ,
    oef() { global.__runs++; global.redraw(); if (!global.no_raf) global.raf(global.oef); } });
  skip(5000); // no animation frame for 5 s
  for (let i = 0; i < 5; i++) tk.onmessage();
  const ok = global.__runs === 5 && global.__drawn === 1 && global.__rafQ === 0 && global.redraw === rd && global.no_raf === false;
  results.push({ name: 'hidden: refresh the scoreboard once without queuing frames', ok, mode: '-',
    tier: 'runs ' + global.__runs + ' drawn ' + global.__drawn + ' queued ' + global.__rafQ, boost: false, ms: '-', steer: 0 });
  delete global.oef;
})();
// 36. live death (3846, A): two x0.19 flankers boosted along both sides of us; A boosted 5 s to break out, gained
// nothing (they're as fast and turn tighter) and died when it slowed. coilSmall: spin at normal speed, no boost
// (tools/sim.js flank2: 12/32 survive as A, 29/32 with the shield)
withCfg({ coilSmall: 0.5 }, () => sequence('coilSmall 3846: small flankers -> spin, no boost', '3846_seq', 8, () => true,
  (dirs, ex, all) => all.length === 8 && all.every((x) => x.mode === 'shield' && x.spin && !x.boost)));
// 37. the same frames with a 1.6x snake 1100 away: it could wrap our coil, so no shield
withCfg({ coilSmall: 0.5 }, () => sequence('coilSmall: no shield with a bigger snake around', '3846_seq', 8, () => true,
  (dirs, ex, all) => all.length === 8 && all.every((x) => x.mode !== 'shield'),
  (sn, me) => sn.push(snake(999, me.xx + 1100, me.yy, 0, Math.round(me.sct * 1.6)))));
// 38. live death (1724, B): the first shields were against x0.03-0.11 snakes cruising round us; we spun ~4 s as a
// predictable target and our sweeping head met one (also 1819, 2349). too tiny to flank us: no shield (coilMinK)
withCfg({ coilSmall: 0.5 }, () => sequence('coilSmall 1724: x0.11 snake near -> no shield', '1724_seq', 8, () => true,
  (dirs, ex, all) => all.length === 8 && all.every((x) => x.mode !== 'shield')));
// 39. live death (6987, B): spinning, a x0.18 snake's body lay against our coil and the body check (model contact,
// wider than the game's) vetoed the spin; evade turned out of the coil and hit it. it was boosting head first into
// the coil at the time. once spinning, a pest's body must not end the shield
withCfg({ coilSmall: 0.5 }, () => sequence('coilSmall 6987: pest against the coil -> keep spinning', '6987_seq', 8, () => true,
  (dirs, ex, all) => all.length === 8 && all.every((x) => x.mode === 'shield' && !x.boost)));

// 40. live death (7038, A; 5177 the same): a x1.47 snake fed beside us, its head pointed at us from ~860. Under the
// 1.5x predator gate nothing reacted until it had curled round us 5.4 s later, then 26 s of breakout inside its
// spiral and death in the closed ring. At 1.3x the flee starts at the first frame and we head for the way out
{ const fl = []; withCfg({ predatorK: 1.3 }, () => sequence('predatorK 7038: x1.47 head pointed at us -> flee early', '7038_seq', 6,
  () => { fl.push(bot.state.flee ? bot.state.flee.id : null); return true; },
  (dirs) => fl.length >= 6 && fl.every((id) => id === 109) && dirs.length >= 4 && dirs.every((a) => angAbs(a - 1.4) < 1.0))); }

// 41. live death (7059, B): breakout from 2025 out headed straight for the map edge (0.03 rad off it), since the
// rays only see trapRange and the edge looked like open space; 13 s later 275 pinned us against it. With the
// edge band as wall for outward rays the way out points back into the map
{ const esc = [], seq = FX['7059_seq'];
  withCfg({ edgeRayBuf: 700 }, () => sequence('edgeRayBuf 7059: breakout exit not into the map edge', '7059_seq', 4,
    (i) => { if (esc.length <= i) esc.push(bot.state.trap ? bot.state.trap.escape : null); return true; },
    () => esc.length === 4 && esc.every((a, i) => a !== null &&
      angAbs(a - Math.atan2(seq[i].me.yy - seq[i].grd, seq[i].me.xx - seq[i].grd)) > 1.5))); }

// 42. live death (A 11143, best life so far): x0.44 and x0.74 boosters paced us one on each side, behind-beside, for
// 9 s. Every time no route was safe and boosting didn't add 0.05 s we dropped to normal speed; they gained, got level
// and cut across our front. With pacerBoost a smaller booster behind-beside keeps us boosting (sim flank2 13 -> 24/32).
// Old build: 5 of 14 frames boost (7 as B); new: 14 (13 as B: evadeSoft's contact-only plan outlasts the boost on the last)
withCfg({ pacerBoost: 1 }, () => sequence('pacerBoost 11143: boosters pacing behind-beside -> keep boosting', '11143_seq', 14, () => true,
  (dirs, ex, all) => all.length === 14 && all.filter((x) => x.boost).length >= 13));

// 43. live death (B 4394, caused by pacerBoost 1489ed94): two tiny pacers (x0.05, x0.08) kept us in escape+B for 9 s on
// a heading 0-0.9 rad off outward, from 2000 out into the map edge. Tiny snakes aren't pacers (< 0.1x), and there is
// no pacer boost within 1200 of the edge: frames 32-45 evade at normal speed as without the knob (1489ed94: all boost)
withCfg(armB, () => sequence('pacerBoost 4394: tiny pacers near the edge -> no pacer boost', '4394_seq', 14, () => true,
  (dirs, ex, all) => all.length === 14 && all.every((x) => !x.boost)));

// 44. live death (B 2671): a x0.15 booster circled us; for the last 0.5 s every plan hit at the same time, the tie went to
// the first candidate (straight behind us), re-aimed each frame: commands -2.29, -1.66, 1.16, -2.30 on a heading of
// ~1, so the game turned a random side every frame and we ran straight into its body. tieKeepW keeps last tick's
// command through ties: frames 75-78 stay on one world heading
withCfg({ ...armB, tieKeepW: 2 }, () => sequence('tieKeepW 2671: all plans hit -> keep one heading, no re-aim behind', '2671_seq', 5, (i) => i >= 1,
  (dirs) => dirs.length === 4 && dirs.every((a) => angAbs(a - dirs[0]) < 0.4)));

// 45. live death (B 3777): a x1.25 snake boosted round us (sp 14) with the gap still 2.2-3.9 rad wide. Breakout found
// full-progress routes every frame but took them at normal speed (boosting scored 7-9 lower: no hurry yet, boost cost);
// the gap turned faster than we turned to follow it, shut, and 40 s later we died inside its coil. wrapBoost: a 0.8x+
// wrapper that is boosting -> breakout boosts (sim curlbig B: 58 -> 64 of 64). frames 8-11 of the box (1.2 s apart)
withCfg({ ...armB, wrapBoost: 1 }, () => sequence('wrapBoost 3777: bigger wrapper boosting round us -> boost out', '3777_seq', 4, () => true,
  (dirs, ex, all) => all.length === 4 && all.every((x) => x.boost && x.mode === 'breakout')));

// 46. live death (B 9544, caused by tieKeepW 537566f): on the edge every plan "hits" at the first step (tHit 0.05, same
// gap), so tieKeepW kept last tick's command: one heading, 0.9-1.5 rad off outward, for the whole 48 s box, sliding
// along the edge until we died there. A first-step hit near the edge breaks ties toward the centre instead
{ const seq = FX['9544_seq'];
  withCfg(armB, () => sequence('edgeTieD 9544: pinned on the edge, all plans hit -> turn for the centre', '9544_seq', 5, () => true,
    (dirs) => dirs.length === 5 && dirs.every((a, i) => angAbs(a - Math.atan2(seq[i].grd - seq[i].me.yy, seq[i].grd - seq[i].me.xx)) < 0.5))); }

// 47. live B 5023 / 4302: a len-5 snake boosting straight at our head. evadeSoft ranked routes by contact alone, so its
// margin was only risk and the pick ran straight on into it. softBoostHead keeps a boosting head's margin a hit there
{ const seq = FX['5023_seq'], ram = (f) => { const s = f.sn.find((q) => q.id === 244); return Math.atan2(s.yy - f.me.yy, s.xx - f.me.xx); };
  withCfg({ ...armB, softBoostHead: true }, () => sequence('softBoostHead 5023: tiny snake boosting at our head -> steer off its line', '5023_seq', 5, () => true,
    (dirs) => dirs.length === 5 && dirs.every((a, i) => angAbs(a - ram(seq[i])) > 0.6))); }
withCfg({ ...armB, coilSmall: 0, softBoostHead: true }, () => sequence('softBoostHead 2811: tiny head boosting at us -> still turn away from it', '2811_seq', 2, () => true,
  (dirs, ex) => dirs.length === 2 && ex.every((x) => x.mode === 'evade') && dirs.every((a) => angAbs(a - 0.33) > 0.8)));

bot.CFG.hunter = hunterDefault;
// No route has the full safety margin here. A hard turn buys two
// more ticks before predicted contact, even after a slow frame.
for (const thinkBudgetMs of [0, 40]) {
  withCfg({ thinkBudgetMs }, () => scenario('hunter: keep the longer clear turn with ' + thinkBudgetMs + ' ms left', () => {
    const f = FX['6987_seq'][6], o = G - f.grd;
    return { me: fxObj(f.me, o), enemies: f.sn.map(s => fxObj(s, o)), foods: [], edgeR: f.fg };
  }, d => bot.state.mode === 'evade' && d.choice.sim.tHit >= 0.4));
}
for (const side of [-1, 1]) {
  // Run 5452. The predicted path of a three-segment snake looked
  // like a closed ring even though its tail clears the lane.
  scenario('hunter: counter a short rush through an open lane, side ' + side, () => ({
    me: snake(1, G, G, side * 0.922, 189, { wang: side * 2.602, sc: 2.764, scang: 0.564, sp: 6.56 }),
    enemies: [snake(2, G + 86, G - side * 330, side * 1.914, 3, {
      sc: 1.009, scang: 0.997, sp: 5.79,
      pts: [[95,-422],[102,-381],[90,-341]].map(([x,y]) => ({ xx: G + x, yy: G + side * y })),
    })], foods: [],
  }), d => bot.state.trap.coverage > 0.6 && !bot.state.snap.flee && d.choice.safe &&
    bot.state.mode === 'counter' && d.attack.id === 2 && ang() * side < -0.8);
  // Run 4394. There's no room for the outside turn and a booster is
  // matching our speed on the inside. Braking lets it pass our head.
  scenario('hunter: brake beside a parallel booster at the edge, side ' + side, () => {
    const x = G - 10832, y = G - side * 10898;
    return {
      me: snake(1, x, y, side * 2.361, 166, { wang: side * 2.233, sp: 14, sc: 2.547, scang: 0.609 }),
      enemies: [snake(2, x + 84, y + side * 61, side * 2.479, 7, {
        sp: 14, sc: 1.047, scang: 0.986,
        pts: [[310,52],[288,43],[260,39],[227,34],[190,32],[148,34],[107,43]]
          .map(([dx, dy]) => ({ xx: x + dx, yy: y + side * dy })),
      })], foods: [], edgeR: 15518.69,
    };
  }, d => !bot.state.boosting && !d.choice.cand.spin && d.choice.sim.tHit >= 0.65 &&
    angAbs(ang() - side * 2.361) < 0.1);
}
{
  const overlay = bot.state.overlay;
  const { me, enemies, foods } = wideGap();
  me.ang = me.wang = 0;
  fresh();
  setWorld(me, enemies, foods);
  bot.state.overlay = true;
  step();
  const { choice } = bot.state.debug;
  const [x, y] = choice.sim.path[6];
  const distance = Math.hypot(x - G, y - G);
  results.push({ name: 'hunter: accelerate through a gap from cruise speed',
    ok: bot.state.mode === 'breakout' && bot.state.boosting && choice.safe &&
      distance > 50 && distance < 75 && choice.sim.x > G + 650 });
  bot.state.overlay = overlay;
}
sequence('hunter 7038: do not chase the inside of a forming ring', '7038_seq', 6, i => i >= 1,
  dirs => dirs.length === 5 && dirs.every(a => angAbs(a - 1.4) < 0.6));
sequence('hunter 3777: take the opening despite a straight neck', '3777_seq', 4, () => true,
  (dirs, ex) => dirs.length === 4 && ex.every(s => s.mode === 'breakout'));
const hunterScene = (len, enemies = []) => ({
  me: snake(1, G, G, 0, len), enemies, foods: pile(G, G - 500, 45, 5),
});
scenario('hunter: ignore loose pellets with fuel', () => hunterScene(60),
  d => !d.goal && !d.attack && d.choice.safe && bot.state.mode === 'scout');
for (const len of [5, 40, 140]) {
  scenario('hunter: keep pursuing a nearby rival over an open drop after 20 kills, length ' + len, () => ({
    me: snake(1, G, G, 0, 40, { kill_count: 25 }),
    enemies: [snake(2, G + 395, G + 110, 0, len)],
    foods: pile(G - 430, G - 250, 30, 15),
  }), d => !d.goal && d.attack?.id === 2 && d.choice.safe && bot.state.boosting && bot.state.mode === 'pursue');
}
for (const side of [-1, 1]) {
  scenario('hunter: stay on a reachable flank over a distant drop, side ' + side, () => ({
    ...hunterScene(30, [snake(2, G + 715, G + side * 150, side * 0.4, 60)]),
    foods: pile(G - 460, G - side * 220, 30, 15),
  }), d => !d.goal && d.attack?.id === 2 && d.choice.safe && bot.state.mode === 'pursue');
}
for (const side of [-1, 1]) {
  scenario('hunter: take drops in the pursuit lane without leaving the chase, side ' + side, () => ({
    ...hunterScene(40, [snake(2, G + 820, G + side * 120, 0, 45)]),
    foods: Array.from({ length: 8 }, (_, i) => ({ xx: G + 225 + i * 12, yy: G + side * 60, sz: 14 })),
  }), d => !d.goal && d.attack.id === 2 && d.choice.safe && bot.state.mode === 'pursue' &&
    angAbs(ang() - d.attack.b) < 0.16 && d.choice.sim.food > 100);
}
for (const side of [-1, 1]) for (const offset of [70, 170]) {
  const overlay = bot.state.overlay;
  bot.state.overlay = true;
  scenario('hunter: sweep the near edge without leaving pursuit, offset ' + side * offset, () => ({
    ...hunterScene(50, [snake(2, G + 850, G + side * 80, 0, 6)]),
    foods: Array.from({ length: 8 }, (_, i) => ({ xx: G + 240 + i * 15, yy: G + side * offset, sz: 14 })),
  }), (d, me) => {
    const radius = bot.CFG.eatR * (14.5 * me.sc + 1);
    const hits = global.foods.filter(f => d.choice.sim.path.some(([x,y]) =>
      Math.hypot(f.xx - x, f.yy - y) < radius)).length;
    return !d.goal && d.attack?.id === 2 && bot.state.mode === 'pursue' && bot.state.boosting &&
      d.choice.safe && !d.choice.sim.soft && angAbs(ang() - d.attack.b) < 0.25 && hits === (offset === 70 ? 8 : 0);
  });
  bot.state.overlay = overlay;
}
global.lagging = true;
scenario('hunter: keep tracking on stale updates without boosting blind', () => hunterScene(40, [
  snake(2, G + 820, G + 120, 0, 45),
]), d => d.attack.id === 2 && bot.state.mode === 'pursue' && d.choice.safe && !bot.state.boosting);
delete global.lagging;
for (const side of [-1, 1]) {
  scenario('hunter: set up the more valuable of two open flanks, side ' + side, () => hunterScene(45, [
    snake(2, G + 515, G - side * 200, 0, 6), snake(3, G + 690, G + side * 200, 0, 100),
  ]), d => d.attack?.id === 3 && d.choice.safe && bot.state.mode === 'pursue' && ang() * side > 0);
  for (const near of [true, false]) {
    scenario('hunter: sprint for a giant unless already dueling, side ' + side + ', near ' + near, () => hunterScene(40, [
      snake(2, G + (near ? 360 : 720), G - side * 190, 0, 5), snake(3, G + 1190, G + side * 365, 0, 155),
    ]), d => d.attack?.id === (near ? 2 : 3) && d.choice.safe && bot.state.mode === 'pursue' &&
      (near || bot.state.boosting) && ang() * side * (near ? -1 : 1) > 0);
  }
  for (const ahead of [true, false]) {
    scenario('hunter: intercept a feeder only with a trail ahead, side ' + side + ', ahead ' + ahead, () => ({
      ...hunterScene(40, [snake(2, G + 620, G - side * 245, 0, 30), snake(3, G + 730, G + side * 245, 0, 30)]),
      foods: Array.from({ length: 8 }, (_, i) => ({
        xx: G + 730 + (ahead ? 1 : -1) * (60 + 22 * i), yy: G + side * 245, sz: 15,
      })),
    }), d => !d.goal && d.choice.safe && bot.state.mode === 'pursue' && d.attack.id === (ahead ? 3 : 2) &&
      ang() * side * (ahead ? 1 : -1) > 0);
  }
}
const pullingAway = () => snake(2, G + 360, G + 40, 0, 7, { sp: 14 });
{
  fresh();
  const me = snake(1, G, G, 0, 45);
  const target = (dx, closer) => {
    setWorld(me, [snake(2, G + 1150 + dx, G + 340, 0, 105),
      snake(3, G + 1150, G - 340, 0, 105), ...(closer ? [closer] : [])], []);
    step();
    return bot.state.debug.attack?.id;
  };
  const first = target(-180), passing = target(100), better = target(480);
  results.push({ name: 'hunter: keep a large target through a near tie but change for a clear advantage',
    ok: first === 2 && passing === 2 && better === 3 });
  const rush = target(480, snake(4, G - 350, G + 60, -0.2, 7, { sp: 13 }));
  results.push({ name: 'hunter: immediately turn on a small attacker during a long chase',
    ok: rush === 4 && bot.state.mode === 'counter' && bot.state.debug.choice.safe });
}
scenario('hunter: keep closing on a distant giant past a small passer', () => hunterScene(42, [
  snake(2, G + 520, G - 180, 0, 5), snake(3, G + 1820, G + 380, 0, 140),
]), d => d.attack?.id === 3 && bot.state.boosting && d.choice.safe && ang() > 0.1);
scenario('hunter: conserve boost when a sprint cannot close the gap', () => hunterScene(30, [pullingAway()]),
  d => d.attack?.id === 2 && !bot.state.boosting && d.choice.safe);
scenario('hunter: leave a losing race for a reachable flank', () => hunterScene(30, [
  pullingAway(), snake(3, G + 600, G - 650, Math.PI / 2, 40),
]), d => d.attack?.id === 3 && bot.state.boosting && d.choice.safe && d.choice.sim.x !== undefined &&
  angAbs(ang() - d.attack.b) > 0.05 && angAbs(ang() - d.attack.b) < 0.22);
scenario('hunter: a collision on the final rounded step is unsafe', () => hunterScene(30, [
  snake(2, G + 380, G + 300, Math.PI / 2, 65),
]), d => d.results.some(r => r.sim.x === undefined && r.sim.tHit >= 1.875) &&
  d.results.every(r => !r.safe || r.sim.x !== undefined));
scenario('hunter: refuel when short', () => hunterScene(4),
  d => d.goal && bot.state.mode === 'refuel' && ang() < -1 && !bot.state.boosting);
scenario('hunter: refuel from sparse pellets', () => ({
  ...hunterScene(4), foods: [{xx: G, yy: G + 340, sz: 3}],
}), d => bot.state.mode === 'refuel' && d.choice.safe && ang() > 1);
for (const [len, distance] of [[3, 340], [4, 340], [4, 750]]) {
  scenario('hunter: stay on the flank with ' + len + ' segments at distance ' + distance, () => ({
    ...hunterScene(len, [snake(2, G + distance, G + 100, 0, 7)]),
    foods: pile(G - 320, G - 200, 25, 5),
  }), d => !d.goal && d.attack?.id === 2 && d.choice.safe && bot.state.mode === 'pursue');
}
scenario('hunter: abandon fuel to turn on a chaser', () => hunterScene(4, [snake(2, G - 320, G + 70, -0.2, 9)]),
  d => !bot.state.snap.flee && !d.goal && d.attack?.kind === 'counter' && d.choice.safe && Math.cos(ang()) < 0);
for (const len of [5, 60, 250]) {
  scenario('hunter: flank length ' + len, () => hunterScene(30, [snake(2, G + 850, G + 150, 0.4, len)]),
    d => d.attack?.kind === 'pursue' && d.attack.id === 2 && !d.goal && d.choice.safe && bot.state.mode === 'pursue');
  scenario('hunter: turn into a boosting chaser of length ' + len, () => hunterScene(30, [
    snake(2, G - 390, G + 90, -0.2, len, { sp: 13 }),
  ]), d => d.attack?.kind === 'counter' && d.attack.id === 2 && !d.goal && !bot.state.snap.flee &&
    d.choice.safe && !d.choice.sim.soft && Math.cos(ang()) < -0.5);
}
scenario('hunter: take a crossing cutoff against a giant', () => hunterScene(50, [
  snake(2, G + 380, G - 400, Math.PI / 2, 200),
]), d => bot.state.mode === 'cutoff' && bot.state.boosting && d.choice.safe && !d.choice.sim.soft && !d.goal);

// Runs 4986 and 1541. The narrow winning angle was between the
// original hook headings, so both approaches ended in a dodge.
for (const side of [-1, 1]) {
  const crossing = d => bot.state.mode === 'cutoff' && d.attack.id === 2 && bot.state.boosting &&
    d.choice.safe && !d.choice.sim.soft && d.attack.lead > 0 && d.attack.lead <= 0.32;
  scenario('hunter: cut across a cruising rival on a broad turn, side ' + side, () => ({
    me: snake(1, G, G, side * 2.686, 180, { wang: side * 3.24, sc: 2.679, scang: 0.581, sp: 6.44 }),
    enemies: [snake(2, G + 182, G - side * 449, side * 2.847, 78, { sc: 1.717, scang: 0.804, sp: 6.05 })],
    foods: [],
  }), d => crossing(d) && ang() * side < -1.5);
  scenario('hunter: turn into the second crossing lane, side ' + side, () => ({
    me: snake(1, G, G, side * 5.13, 82, { wang: side * 2.994, sc: 1.755, scang: 0.795, sp: 7.67 }),
    enemies: [snake(2, G - 220, G + side * 343, side * 4.295, 38, { sc: 1.34, scang: 0.904, sp: 5.89 })],
    foods: [],
  }), d => crossing(d) && ang() * side > 2.4);
}
// Enter the target's forward cone on an active cutoff. A sudden boost
// invalidates the old heading, but a fresh close counter can still win.
{
  const rival = (y) => snake(2, G + 380, G - y, Math.PI / 2, 60);
  setWorld(snake(1, G, G, 0, 50), [rival(400)], []);
  fresh(); step();
  const heading = ang();
  const target = rival(190);
  setWorld(snake(1, G + 300, G, 0, 50, { sp: 13.5 }), [target], []);
  step();
  results.push({ name: 'hunter: finish a safe crossing as the target comes into line',
    ok: bot.state.mode === 'cutoff' && bot.state.boosting && angAbs(ang() - heading) < 0.01 });
  target.sp = 14;
  step();
  const { attack, choice } = bot.state.debug;
  results.push({ name: 'hunter: recalculate a close counter when the target accelerates',
    ok: bot.state.mode === 'counter' && attack?.id === 2 && attack.lead > 0 && attack.lead <= 0.32 &&
      choice.safe && !choice.sim.soft && angAbs(ang() - heading) > 0.2 });
}
scenario('hunter: counter a tiny head-on rusher with a close pass', () => hunterScene(150, [
  snake(2, G + 470, G + 70, Math.PI, 7, { sp: 14 }),
]), d => bot.state.mode === 'counter' && d.attack.lead < 0.25 && d.choice.safe && ang() > 0);
for (const len of [7, 40, 130]) {
  scenario('hunter: cut across a rusher with a second pursuer behind, length ' + len, () => hunterScene(len, [
    snake(2, G + 470, G + 70, Math.PI, 7, { sp: 14 }),
    snake(3, G - 470, G + 70, 0, 40),
  ]), d => bot.state.snap.threat === 2 && !bot.state.snap.flee && bot.state.mode === 'counter' &&
    d.attack.id === 2 && d.attack.lead <= 0.32 && d.choice.safe && !d.choice.sim.soft);
}
scenario('hunter: reject a crossing when the second head blocks the exit', () => hunterScene(40, [
  snake(2, G + 470, G + 70, Math.PI, 7, { sp: 14 }),
  snake(3, G + 390, G + 310, -2.5, 40),
]), d => bot.state.snap.threat === 2 && !d.attack && d.choice.safe);
const growthScenario = (name, build, check) => scenario(name, build, check, () => { bot.state.attack = false; });
// Relative positions and speeds from live 1902, frame 193.
for (const kills of [0, 20]) {
  (kills ? growthScenario : scenario)((kills ? 'growth' : 'hunter') + ': shield against two tiny boosters', () => ({
    me: snake(1, G, G, 1.438, 96, { wang: 1.424, sc: 1.887, sp: 8.22, scang: 0.762, kill_count: kills }),
    enemies: [
      snake(2, G + 175, G + 157, 3.559, 4, { sc: 1.019, sp: 11.33, scang: 0.995 }),
      snake(3, G - 128, G - 77, 2.626, 4, { sc: 1.019, sp: 14, scang: 0.995 }),
    ], foods: [],
  }), d => bot.state.mode === 'shield' && !bot.state.boosting && d.choice.sim.tHit >= 1 &&
    d.choice.cand.spin === 1); // The other turn meets the incoming head.
}
for (const short of [true, false]) {
  scenario('hunter: a medium coil needs a full turn of usable body, shortened ' + short, () => {
    const me = snake(1, G, G, 1.438, 65, { wang: 1.424, sc: 1.65, sp: 8.22, scang: 0.762 });
    if (short) for (const pt of me.pts.slice(0, 40)) pt.dying = true;
    return { me, enemies: [
      snake(2, G + 175, G + 157, 3.559, 4, { sc: 1.019, sp: 11.33, scang: 0.995 }),
      snake(3, G - 128, G - 77, 2.626, 4, { sc: 1.019, sp: 14, scang: 0.995 }),
    ], foods: [] };
  }, d => short ? bot.state.mode !== 'shield' :
    bot.state.mode === 'shield' && d.choice.cand.spin === 1 && !bot.state.boosting);
}
growthScenario('growth: when two flankers close in only one needs to be boosting', () => ({
  me: snake(1, G, G, 1.438, 96, { wang: 1.424, sc: 1.887, sp: 8.22, scang: 0.762, kill_count: 20 }),
  enemies: [
    snake(2, G + 175, G + 157, 3.559, 21, { sc: 1.18, sp: 11.33, scang: 0.995 }),
    snake(3, G - 128, G - 77, 2.626, 21, { sc: 1.18, sp: 5.8, scang: 0.995 }),
  ], foods: [],
}), d => bot.state.mode === 'shield' && !bot.state.boosting && d.choice.cand.spin === 1);
for (const side of [-1, 1]) {
  scenario('hunter: sprint inside before the turn, side ' + side, () => hunterScene(50, [
    snake(2, G - 45, G + side * 105, 0, 25),
  ]), d => bot.state.boosting && d.choice.safe && ang() * side > 0.2 && d.attack.id === 2 &&
    d.attack.x > G + 155 && (d.attack.y - G) * side > 25);
  scenario('hunter: hook across the same rival when already at speed, side ' + side, () => ({
    me: snake(1, G, G, 0, 50, { sp: 13.5 }),
    enemies: [snake(2, G - 45, G + side * 105, 0, 25)], foods: [],
  }), d => bot.state.mode === 'cutoff' && d.choice.safe && ang() * side > 1 &&
    d.attack.lead < 0.2 && d.attack.crossTime < 0.7);
  scenario('hunter: turn hard across a parallel rival, side ' + side, () => hunterScene(50, [
    snake(2, G - 140, G + side * 105, 0, 25),
  ]), d => bot.state.mode === 'cutoff' && d.choice.safe && ang() * side > 1 && d.attack.lead < 0.23);
}
// Reduced arcs from runs 446 and 1147. Mirror the neck and the
// approach together so a sign error in the bend test fails on one side.
for (const side of [-1, 1]) {
  const arc = pts => pts.map(([x, y]) => ({ xx: G + x, yy: G + side * y }));
  scenario('hunter: reengage across the open half of a distant curl, side ' + side, () => ({
    me: snake(1, G, G, 0.293 * side, 27, { wang: 0.319 * side, sc: 1.236, sp: 5.83 }),
    enemies: [snake(2, G - 575, G - 20 * side, 0.147 * side, 61, {
      sp: 6, sc: 1.557, pts: arc([[135,-581],[82,-655],[17,-717],[-60,-762],[-146,-785],[-236,-785],
        [-327,-765],[-415,-732],[-494,-686],[-558,-621],[-601,-539],[-627,-448],[-639,-353],
        [-641,-258],[-641,-157],[-596,-23]]),
    })], foods: pile(G + 250, G, 30, 15),
  }), d => !bot.state.snap.flee && !d.goal && d.attack?.id === 2 && d.choice.safe &&
    d.attack.kind === 'pursue' && Math.cos(ang()) < -0.8,
  () => { bot.state.flee = { id: 2, until: performance.now() + 250 }; });
  scenario('hunter: face an incoming curved trail with an open counter, side ' + side, () => ({
    me: snake(1, G, G, -0.016 * side, 28, { wang: 1.374 * side, sc: 1.245, sp: 5.83 }),
    enemies: [snake(2, G - 502, G + side * 104, 0.128 * side, 61, {
      wang: -0.123 * side, sp: 7.72, sc: 1.557, pts: arc([[-798,-917],[-938,-846],[-1039,-728],
        [-1087,-574],[-1099,-409],[-1075,-257],[-968,-165],[-819,-99],[-673,-15],[-564,88]]),
    })], foods: [],
  }), d => !bot.state.snap.flee && d.choice.safe && bot.state.mode === 'counter' && ang() * side > 2);
  scenario('hunter: pursue outside a bend instead of fleeing the arc, side ' + side, () => ({
    me: snake(1, G, G, 2.179 * side, 64, { wang: 1.89 * side, sc: 1.585, sp: 6 }),
    enemies: [snake(2, G + 312, G - side * 90, -1.914 * side, 173, {
      sp: 14, sc: 2.613, pts: arc([[1289,-561],[1431,-518],[1580,-523],[1729,-556],[1799,-193],
        [1655,-109],[1508,-27],[1353,43],[1187,83],[1023,102],[875,162],[735,245],[575,266],[430,198],[340,-11]]),
    })], foods: [],
  }), d => !bot.state.snap.flee && d.choice.safe && bot.state.mode === 'pursue' && ang() * side < -0.6);
}
scenario('hunter: turn back for a slow pursuer', () => hunterScene(150, [
  snake(2, G - 470, G + 70, 0, 7),
]), d => bot.state.mode === 'counter' && d.attack?.id === 2 && d.choice.safe && Math.cos(ang()) < 0);
scenario('hunter: cross close enough to leave less than a third of a second', () => hunterScene(50, [
  snake(2, G + 380, G - 300, Math.PI / 2, 60),
]), d => bot.state.mode === 'cutoff' && d.attack.lead > 0 && d.attack.lead < 1 / 3 && d.choice.safe);
// Same crossing at two entry speeds. A snake already sprinting reaches
// this lane too early. A fresh start still has to accelerate into it.
for (const sp of [5.78, 13.5]) {
  scenario('hunter: time the same pass from entry speed ' + sp, () => ({
    me: snake(1, G, G, 0, 50, { sp }),
    enemies: [snake(2, G + 380, G - 500, Math.PI / 2, 60)], foods: [],
  }), d => d.choice.safe && ang() < -0.3 && (sp > 10 ? d.attack?.kind === 'pursue' :
    d.attack?.kind === 'cutoff' && d.attack.crossTime > 1.2 && d.attack.lead <= 0.32 && bot.state.boosting));
}
scenario('hunter: approach from the side if a cutoff would be too early', () => hunterScene(50, [
  snake(2, G + 380, G - 650, Math.PI / 2, 60),
]), d => d.attack?.kind === 'pursue' && d.choice.safe && ang() < -0.3);
{
  const overlay = bot.state.overlay;
  bot.state.overlay = true;
  for (const sp of [5.78, 13.5]) {
    fresh();
    setWorld(snake(1, G, G, 0, 50, { sp }), [snake(2, G + 380, G - 300, Math.PI / 2, 60)], []);
    step();
    const { attack, choice } = bot.state.debug;
    const [x, y] = choice.sim.path[6];
    const distance = Math.hypot(x - G, y - G);
    results.push({ name: 'hunter: first 300 ms of a boost from speed ' + sp,
      ok: attack.kind === 'cutoff' && bot.state.boosting && (sp > 10 ? distance > 120 : distance > 50 && distance < 75) });
  }
  bot.state.overlay = overlay;
}
// Recorded at 1724. The smaller snake was still turning and accelerated
// across the original long cut. Stay on its flank until it commits.
scenario('hunter: keep pressure on a turning booster without overshooting', () => ({
  me: snake(1, G, G, 4.957, 89, { wang: 0.736, sp: 6.11, sc: 1.821, scang: 0.778 }),
  enemies: [snake(2, G + 7, G + 213, 0.455, 10, { wang: 6.013, sp: 6.22, sc: 1.075, scang: 0.978,
    pts: [[180,44],[169,63],[154,79],[135,92],[113,102],[86,111],[58,128],[22,139],[-5,171],[5,212]]
      .map(([x, y]) => ({ xx: G + x, yy: G + y })),
  })], foods: [],
}), d => d.attack?.id === 2 && d.choice.safe && bot.state.mode === 'pursue' && !bot.state.boosting);

scenario('hunter: collect an existing pile without witnessing the kill', () => ({
  ...hunterScene(60), foods: pile(G + 510, G + 30, 8, 13.6),
}), d => d.goal?.killDrop && d.choice.safe && bot.state.mode === 'loot');
for (const side of [-1, 1]) {
  scenario('hunter: follow the bend in a kill trail, side ' + side, () => ({
    ...hunterScene(50), foods: Array.from({ length: 14 }, (_, i) =>
      ({ xx: G + 50 + i * 23, yy: G + side * Math.sin(i * 0.23) * 120, sz: 14 })),
  }), d => d.goal?.killDrop && d.choice.safe && d.choice.sim.food > 270 && ang() * side > 0.45);
  // Measure distinct pickups on the whole path. The second leg
  // starts inside the first cluster and must not count it again.
  const overlay = bot.state.overlay;
  bot.state.overlay = true;
  withCfg({ thinkBudgetMs: 40 }, () => scenario('hunter: follow a right-angle drop once, side ' + side, () => ({
    ...hunterScene(50), foods: Array.from({ length: 20 }, (_, i) => ({
      xx: G + 40 + Math.min(i, 10) * 13, yy: G + side * Math.max(0, i - 10) * 26, sz: 14,
    })),
  }), (d, me) => {
    const radius = bot.CFG.eatR * (14.5 * me.sc + 1);
    const hits = global.foods.filter(f => d.choice.sim.path.some(([x,y]) =>
      Math.hypot(f.xx - x, f.yy - y) < radius)).length;
    return d.goal?.killDrop && d.choice.safe && d.choice.then && hits >= 19 &&
      d.results.every(r => r.sim.food <= 20 * 14 * 14 / 6);
  }));
  bot.state.overlay = overlay;
}
scenario('hunter: skip isolated large pellets', () => ({
  ...hunterScene(60), foods: pile(G + 510, G + 30, 2, 13.6),
}), d => !d.goal && bot.state.mode === 'scout');
scenario('hunter: take a safe cutoff before an open pile', () => ({
  ...hunterScene(50, [snake(2, G + 380, G - 400, Math.PI / 2, 200)]), foods: pile(G, G + 300, 20, 13.6),
}), d => !d.goal && d.choice.safe && bot.state.mode === 'cutoff');
for (const count of [9, 12]) {
  scenario('hunter: take only a substantial trail in front between fights, count ' + count, () => ({
    ...hunterScene(40, [snake(2, G + 820, G + 200, 0, 15)]),
    foods: pile(G + 225, G - 70, count, 13.6),
  }), d => d.choice.safe && (count < 10 ? !d.goal && d.attack?.id === 2 :
    d.goal?.killDrop && bot.state.mode === 'loot' && !bot.state.boosting));
}
scenario('hunter: a close rival beats a substantial trail right ahead', () => ({
  ...hunterScene(40, [snake(2, G + 350, G + 110, 0, 15)]),
  foods: pile(G + 225, G - 70, 25, 13.6),
}), d => !d.goal && d.choice.safe && d.attack?.id === 2);

function dropTest(contested, credited, jackpot = false) {
  const me = snake(1, G, G, 0, 45);
  const victim = snake(2, G - 80, G + 20, Math.PI, 35);
  setWorld(me, [victim], []);
  fresh(); step();
  const rival = snake(3, G + 310, G + 120, Math.PI / 2, 25);
  const others = jackpot ? [snake(4, G + (contested ? 820 : 910), G + 240, 0, 20)] : contested ? [rival] : [];
  setWorld(me, others, [...pile(G + 230, G + 20, credited ? 2 : 15, 13.6), ...pile(G, G - 600, 50, jackpot ? 15 : 5)]);
  step();
  if (credited) me.kill_count = 1;
  step();
  const d = bot.state.debug;
  results.push({ name: jackpot ? (contested ? 'hunter: skip our drop under a lunge' : 'hunter: another pile must not hide our own confirmed drop') : 'hunter: ' + (contested ? 'abandon contested' : 'collect safe') + (credited ? ' credited drop' : ' third-party drop'),
    ok: contested ? !d.goal : d.goal?.x > G + 160 && d.choice.safe && bot.state.mode === 'loot',
    mode: bot.state.mode });
}
dropTest(false, true);
dropTest(false, true, true);
dropTest(true, true, true);
dropTest(true, true);
dropTest(false, false);
{
  const me = snake(1, G, G, 0, 45);
  const first = snake(2, G - 80, G + 20, Math.PI, 45);
  const second = snake(3, G - 240, G - 20, 0, 10);
  const passing = snake(4, G + 910, G + 240, 0, 20);
  fresh();
  setWorld(me, [first, second], []);
  step();
  me.kill_count = 1;
  setWorld(me, [second], []);
  step();
  skip(3000);
  me.kill_count = 2;
  setWorld(me, [passing], pile(G + 230, G + 20, 2, 13.6));
  step();
  const st = bot.state;
  results.push({ name: 'hunter: keep an earlier drop through a second kill',
    ok: st.mode === 'loot' && st.debug.goal?.x > G + 160 && st.actions.tracked === 2 && st.actions.biggest === 45 });
  skip(6500);
  step();
  results.push({ name: 'hunter: the second kill cannot extend the earlier drop',
    ok: !!st.drop && !st.debug.goal && st.debug.attack?.id === 4 });
  skip(3000);
  step();
  results.push({ name: 'hunter: expire the last trail independently', ok: !st.drop });
}
dropTest(true, false);

// Check the phase transition against individual lives, never the session sum.
for (const gap of [1200, 2100]) {
  const x = G + 11000 - gap;
  growthScenario('growth: choose a pile with turning room, edge distance ' + gap, () => ({
    me: snake(1, x, G, 0, 170, { kill_count: 20 }), enemies: [], edgeR: 11000,
    foods: [-1, 1].flatMap(side => Array.from({ length: side < 0 ? 8 : 18 }, (_, i) =>
      ({ xx: x + side * (650 + i), yy: G + 4, sz: side < 0 ? 5 : 13 }))),
  }), d => d.choice.safe && (gap === 1200 ? d.choice.sim.x < x : d.choice.sim.x > x));
}
for (const count of [1, 3]) {
  growthScenario('growth: approach a single head but steer around groups, heads ' + count, () => ({
    me: snake(1, G, G, 0, 70, { kill_count: 20 }),
    enemies: [-230, 0, 230].slice(0, count).map((dy, i) =>
      snake(i + 2, G + 1250, G + dy, Math.PI / 2, 10)),
    foods: Array.from({ length: 10 }, (_, i) => ({ xx: G + 410 + i, yy: G + 4, sz: 3 })),
  }), d => d.choice.safe && (count === 1 ? angAbs(ang()) < 0.3 : ang() < -0.6));
}
growthScenario('growth: stay outside a long rival approaching the feeding lane', () => ({
  me: snake(1, G, G, 0, 70, { kill_count: 20 }),
  enemies: [snake(2, G + 1250, G + 430, Math.PI, 75)],
  foods: Array.from({ length: 10 }, (_, i) => ({ xx: G + 410 + i, yy: G + 4, sz: 3 })),
}), d => d.choice.safe && ang() < -0.6);
for (const sp of [5.8, 14]) {
  growthScenario('growth: leave a pile for a charging flanker, speed ' + sp, () => ({
    me: snake(1, G, G, 0, 135, { kill_count: 20 }),
    enemies: [snake(2, G - 930, G + 280, 0, 155, { sp })],
    foods: Array.from({ length: 30 }, (_, i) => ({ xx: G + 300 + i, yy: G + 290, sz: 14 })),
  }), d => d.choice.safe && (sp > 10 ? !d.goal && bot.state.boosting && ang() < 0 :
    d.goal && !bot.state.boosting && bot.state.mode === 'feast'));
}
growthScenario('growth: ignore a jackpot when a rival is closing the exit', () => {
  const scene = wideGap();
  scene.me.kill_count = 20;
  scene.foods = pile(G - 300, G, 80, 16);
  return scene;
}, d => !d.goal && bot.state.mode === 'breakout' && angAbs(d.choice.dir) < 1.2);
scenario('challenge: at 19 still take an open cutoff with a slower tail estimate', () => ({
  me: snake(1, G, G, 0, 50, { kill_count: 19 }),
  enemies: [snake(2, G + 380, G - 400, Math.PI / 2, 200)], foods: [],
}), d => !bot.state.record.twenty && bot.state.mode === 'cutoff' && d.choice.safe &&
  d.world.gStep < bot.CFG.tailSp * bot.CFG.unitsPerSp * bot.CFG.simDt);
{
  fresh();
  const st = bot.state;
  const first = snake(1, G, G, 0, 50, { kill_count: 12 });
  setWorld(first, [], []);
  step();
  global.playing = false;
  step();
  const second = snake(2, G, G, 0, 50, { kill_count: 8 });
  setWorld(second, [], pile(G + 350, G, 30, 5));
  step();
  results.push({ name: 'challenge: separate lives do not count toward 20',
    ok: !st.record.twenty && st.record.kills === 12 && st.record.last.kills === 12 && !st.debug.goal });
  second.kill_count = 20;
  step();
  results.push({ name: 'challenge: 20 in one life records the milestone and keeps hunting',
    ok: st.record.twenty?.life === st.lifeId && st.record.kills === 20 && !st.debug.goal });
  global.playing = false;
  step();
  setWorld(snake(3, G, G, 0, 50), [], pile(G, G - 350, 30, 5));
  step();
  results.push({ name: 'challenge: keep hunting after respawn with a saved record',
    ok: st.lastKills === 0 && st.record.kills === 20 && !st.debug.goal });
  setWorld(global.slither, [snake(4, G + 380, G - 400, Math.PI / 2, 200)], pile(G, G - 350, 30, 5));
  step();
  results.push({ name: 'challenge: saved record cannot override a live attack',
    ok: st.mode === 'cutoff' && st.boosting && !st.debug.goal });
  results.push({ name: 'hunter: count actual decisions for this life only',
    ok: st.actions.total === 2 && st.actions.fight === 1 && st.actions.loot === 0 &&
      st.record.last.actions.total === 2 && st.record.last.actions.fight === 0 });
  // The game uses lookup tables for the displayed length.
  global.fpsls = { 50: 1334.7 };
  global.fmlts = { 50: 1 };
  step();
  const firstMark = st.record.twentyK;
  global.fpsls[50] += 30;
  step();
  results.push({ name: 'challenge: keep the 20k milestone and track further growth',
    ok: st.record.twenty.run === 2 && firstMark?.run === 3 && st.record.twentyK === firstMark &&
      firstMark.length >= 20000 && st.record.length > firstMark.length && st.record.lengthRun === 3 });
  delete global.fpsls;
  delete global.fmlts;
}

{
  fresh();
  let reloads = 0;
  const saved = new Map();
  global.location = { reload() { reloads++; } };
  global.sessionStorage = { getItem: k => saved.get(k) || null, setItem: (k, v) => saved.set(k, v) };
  global.playing = false;
  global.connecting = true;
  step(); skip(45000); step();
  const slowJoin = reloads === 0;
  setWorld(snake(1, G, G, 0, 50), [], []);
  skip(20000); step();
  global.playing = false;
  step(); skip(20000); step();
  const newAttempt = reloads === 0;
  skip(45000); step(); skip(66000); step();
  results.push({ name: 'respawn: recover a stuck connection without interrupting play or looping',
    ok: slowJoin && newAttempt && reloads === 1 });
  delete global.location; delete global.sessionStorage; delete global.connecting;
}
console.table(results);
const fails = results.filter((r) => !r.ok).length;
console.log(fails ? `${fails} FAILED` : 'ALL PASSED');
process.exitCode = fails ? 1 : 0;
