// node dbgdirs.js build box.json from to: per frame, score terms for a fan of directions
const fs = require('fs');
process.env.TERMS = '1';
const { setWorld, bot, step } = require('./env');
const box = JSON.parse(fs.readFileSync(process.argv[3], 'utf8'));
const from = +process.argv[4], to = +process.argv[5];
const foodsOf = (fd) => { const o = []; for (let i = 0; i < fd.length; i += 3) o.push({ xx: fd[i], yy: fd[i + 1], sz: fd[i + 2] }); return o; };
const obj = (s) => { const p = []; for (let i = 0; i < s.pts.length; i += 2) p.push({ xx: s.pts[i], yy: s.pts[i + 1] }); return Object.assign({}, s, { pts: p }); };
const ad = (a, b) => Math.abs(Math.atan2(Math.sin(a - b), Math.cos(a - b)));
bot.state.overlay = false;
for (let k = Math.max(0, from - 20); k <= to; k++) {
  const f = box.frames[k];
  setWorld(obj(f.me), f.sn.map(obj), foodsOf(f.fd || []), f.fg); global.grd = f.grd;
  for (let i = 0; i < 5; i++) step();
  if (k < from) continue;
  const d = bot.state.debug;
  const rs = d.results.filter((r) => !r.then && !r.cand.spin && r.terms);
  console.log('frame', k, 'myAng', f.me.ang.toFixed(2), 'choice', d.choice.cand.spin ? 'spin' : d.choice.dir.toFixed(2));
  if (!rs.length) { console.log('  no safe moves (unsafe ones return no terms)'); continue; }
  const pick = [...new Set([0, 0.8, 1.6, 2.4, 3.2, 4, 4.8, 5.6].map((a) => rs.reduce((m, r) => (!m || ad(r.dir, a) < ad(m.dir, a) ? r : m), null)))];
  console.table(pick.map((r) => ({ dir: +r.dir.toFixed(2), score: +r.score.toFixed(1), safe: +r.safe, soft: +!!r.sim.soft, risk: +r.sim.risk.toFixed(2), tHit: r.sim.tHit === Infinity ? 'inf' : +r.sim.tHit.toFixed(2), minGap: r.sim.minGap | 0, ...r.terms })));
}
