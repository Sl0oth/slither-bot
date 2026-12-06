// Headless harness: fakes the slither.io globals, loads the bot, runs decide() via its tick loop.
const fs = require('fs');
let src = fs.readFileSync(process.argv[2], "utf8");
// TERMS=1 (set by dbgterms/dbgdirs): make evaluate() also return its score terms per candidate.
// Kept out of the real build so the hot path allocates nothing extra.
if (process.env.TERMS) {
  const sub = (re, f) => { if (!re.test(src)) throw new Error('TERMS patch no longer matches: ' + re); src = src.replace(re, f); };
  sub(/return \{ safe, score: (food \+ gb \+ att \+ esc \+ space .*?) \};/, (m, s) =>
    `return { safe, score: ${s}, terms: { food: +food.toFixed(1), gb: +gb.toFixed(1), att: +att.toFixed(1), esc: +esc.toFixed(1), space: +space.toFixed(1), flee: +flee.toFixed(1), open: +(openW * open).toFixed(1), keep: +(CFG.keepW * keep).toFixed(1), risk: +(sim.risk * riskW).toFixed(1) } };`);
  sub(/consider\(\{ cand, dir, sim, safe: ev\.safe, score: ev\.score \}\);/, 'consider({ cand, dir, sim, safe: ev.safe, score: ev.score, terms: ev.terms });');
}

const el = () => ({ style: {}, appendChild() {}, addEventListener() {}, remove() {}, getContext: () => new Proxy({}, { get: () => () => {} }) });
let rafCb = null;
Object.assign(global, {
  window: global,
  document: { createElement: el, body: { appendChild() {} } },
  localStorage: { getItem: () => null, setItem() {} },
  requestAnimationFrame: (cb) => { rafCb = cb; return 1; },
  cancelAnimationFrame() {},
  addEventListener() {}, removeEventListener() {},
  innerWidth: 1200, innerHeight: 800, devicePixelRatio: 1,
  // the bot's hidden-page ticker: kept so a scenario can fire it by hand (onmessage), never fires on its own
  Worker: class { constructor() { (global.__workers = global.__workers || []).push(this); } terminate() {} postMessage() {} },
});

function snake(id, x, y, ang, len, extra = {}) {
  const pts = [];
  for (let i = len; i > 0; i--) pts.push({ xx: x - Math.cos(ang) * i * 10, yy: y - Math.sin(ang) * i * 10 });
  return Object.assign({ id, xx: x, yy: y, ang, wang: ang, sp: 5.78, sc: 1 + len / 200, scang: 0.9, spang: 1, sct: len, pts, fam: 0 }, extra);
}

const G = 21600;
function setWorld(me, enemies, foods, edgeR) {
  global.grd = G; global.flux_grd = edgeR || G * 0.98;
  global.playing = true; global.slither = me;
  global.slithers = [me, ...enemies];
  global.foods = foods; global.preys = [];
  global.view_xx = me.xx; global.view_yy = me.yy; global.gsc = 0.9;
  global.setAcceleration = (v) => { global.__boost = v; };
}

const me0 = snake(1, G, G, 0, 60);
setWorld(me0, [], []);
eval(src);
const bot = global.__slitherBot;
bot.state.overlay = false;
// ARM=B: every tool (harness, replays) runs with that arm's CFG overrides (tools/arms.json, the same arms the live A/B uses)
if (process.env.ARM) Object.assign(bot.CFG, require('./arms.json')[process.env.ARM]);
// CFG='{"tailGone":true}': ad-hoc overrides on top, for trying a knob before it goes into an arm
if (process.env.CFG) Object.assign(bot.CFG, JSON.parse(process.env.CFG));
// LAT=0.14: pin the latency estimate (replays otherwise adapt it from the recorded wang, starting at CFG.latency)
if (process.env.LAT) { const L = +process.env.LAT; Object.defineProperty(bot.state, 'lat', { get: () => L, set() {} }); }

let fake = 0;
const perfNow = performance.now.bind(performance);
performance.now = () => perfNow() + fake;
function step() { fake += 20; rafCb(); }
// skip(ms): time passes with no animation frame (a hidden page); the clock stays monotonic for later scenarios
const skip = (ms) => { fake += ms; };
// every scenario starts from the same bot state: no leftover trap/flee/hunt, frame parity (trapCheck runs every
// other frame), boost, latency estimate or edge-shrink rate from the scenario before. lat: the live estimate
// (state.lat on the page, 2026-12-04); scenarios used to inherit ~0.05 from whatever ran before them
const LIVE_LAT = 0.14;
const fresh = () => { global.__boost = 0; Object.assign(bot.state, { lastTarget: null, trap: null, trapFrame: 0, flee: null,
  attack: true, record: { kills: 0, length: 0, lives: 0 }, player: null, lifeId: 0, lifePeak: 0, wasPlaying: false, snaps: [], corner: null,
  encircle: null, encircleSkip: null, lastGoal: null, lastDangerT: 0, coilSide: 0, shieldSide: 0, breakDir: null, mode: 'idle',
  debug: null, crossing: null, fueled: false, drop: null, lostVictim: null, killAt: null, lastKills: 0, boosting: false, lat: LIVE_LAT, cmdAng: null, cmdPending: false, edgeRate: 0, edgePrev: 0, edgeT: 0 }); };
module.exports = { snake, setWorld, bot, step, skip, G, perfNow, fresh, LIVE_LAT };
