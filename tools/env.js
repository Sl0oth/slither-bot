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
  Worker: function () { throw new Error('no worker'); },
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

let fake = 0;
const perfNow = performance.now.bind(performance);
performance.now = () => perfNow() + fake;
function step() { fake += 20; rafCb(); }
module.exports = { snake, setWorld, bot, step, G, perfNow };
