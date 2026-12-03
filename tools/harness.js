const { snake, setWorld, bot, step, G, perfNow } = require('./env');

const results = [];
function scenario(name, build, check) {
  const { me, enemies, foods, edgeR } = build();
  setWorld(me, enemies, foods, edgeR);
  bot.state.lastTarget = null; bot.state.trap = null; bot.state.flee = null; bot.state.encircle = null; bot.state.lastGoal = null; bot.state.lastDangerT = 0; bot.state.coilSide = 0; bot.state.breakDir = null;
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
scenario('kill: intercept a turning enemy', () => {
  const me = snake(1, G, G, 0, 80);
  const e = snake(2, G + 350, G - 250, Math.PI / 2, 70);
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
scenario('trap: big snake wrapping, wide gap -> boost out early', () => {
  const me = snake(1, G, G, Math.PI, 120);
  const pts = [];
  for (let a = -2.0; a <= 2.0; a += 0.04) pts.push({ xx: G + Math.cos(a + Math.PI) * 650, yy: G + Math.sin(a + Math.PI) * 650 });
  const h = pts[pts.length - 1];
  const e = snake(2, h.xx, h.yy, 2.0 + Math.PI + Math.PI / 2, 10);
  e.pts = pts; e.sct = 250; e.sc = 2.2;
  return { me, enemies: [e], foods: pile(G - 300, G, 25) };
}, (d) => bot.state.mode === 'breakout' && global.__boost === 1 && angAbs(d.choice.dir) < 1.2);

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
const sequence = (name, key, n, keep, ok) => {
  const seq = FX[key].slice(0, n), o = G - seq[0].grd;
  Object.assign(bot.state, { lastTarget: null, trap: null, flee: null, encircle: null, lastGoal: null, lastDangerT: 0, coilSide: 0, breakDir: null });
  const dirs = [];
  seq.forEach((f, i) => {
    const foods = [];
    for (let j = 0; j < f.fd.length; j += 3) foods.push({ xx: f.fd[j] + o, yy: f.fd[j + 1] + o, sz: f.fd[j + 2] });
    setWorld(fxObj(f.me, o), f.sn.map((s) => fxObj(s, o)), foods, f.fg);
    for (let j = 0; j < 5; j++) step();
    const c = bot.state.debug.choice;
    if (!c.cand.spin && keep(i)) dirs.push(+c.dir.toFixed(2));
  });
  results.push({ name, ok: ok(dirs), mode: bot.state.mode, tier: dirs.join(' '), boost: bot.state.boosting, ms: '-', steer: 0 });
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
// wide way out behind us (~-3.0) while it is open
sequence('live 4988: small snake curling round a kill pile: leave', '4988_seq', 26, (i) => i >= 17 && i <= 25,
  (dirs) => dirs.length >= 7 && dirs.every((a) => angAbs(a + 3.0) < 0.8));

console.table(results);
const fails = results.filter((r) => !r.ok).length;
console.log(fails ? `${fails} FAILED` : 'ALL PASSED');
process.exitCode = fails ? 1 : 0;
