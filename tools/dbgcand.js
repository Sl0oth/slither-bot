// node dbgcand.js build box.json frame [frame...]: the top candidates and the ones near the escape heading, with their sims
const fs = require('fs');
const { setWorld, bot, step } = require('./env');
const box = JSON.parse(fs.readFileSync(process.argv[3], 'utf8'));
const want = new Set(process.argv.slice(4).map(Number));
const obj = (s) => { const pts = []; for (let i = 0; i < s.pts.length; i += 2) pts.push({ xx: s.pts[i], yy: s.pts[i + 1] }); return Object.assign({}, s, { pts }); };
bot.state.overlay = false;
const last = Math.max(...want);
for (let k = Math.max(0, Math.min(...want) - 20); k <= last; k++) {
  const f = box.frames[k];
  setWorld(obj(f.me), f.sn.map(obj), [], f.fg);
  global.grd = f.grd;
  for (let i = 0; i < 5; i++) step();
  if (!want.has(k)) continue;
  const d = bot.state.debug, tr = bot.state.trap;
  const fmt = (r) => ({ c: r.cand.spin ? 'spin' + r.cand.spin : r.cand.target.toFixed(2), then: r.then ? (r.then.spin ? 'spin' + r.then.spin : r.then.target.toFixed(2)) : '', dir: +r.dir.toFixed(2), score: +r.score.toFixed(1), safe: +r.safe, soft: +!!r.sim.soft, tHit: r.sim.tHit === Infinity ? 'inf' : +r.sim.tHit.toFixed(2), risk: +r.sim.risk.toFixed(2), minGap: r.sim.minGap | 0, prog: r.progress !== undefined ? +r.progress.toFixed(2) : '' });
  const rs = d.results.slice().sort((a, b) => b.score - a.score);
  console.log('frame', k, 'mode', bot.state.mode, 'escape', tr.escape.toFixed(2), 'choice', fmt(d.choice));
  console.table(rs.slice(0, 6).map(fmt));
  console.log('near escape:'); console.table(rs.filter((r) => !r.then && !r.cand.spin && Math.abs(((r.cand.target - tr.escape + 9.42) % 6.283) - 3.14) < 0.5).slice(0, 6).map(fmt));
}
