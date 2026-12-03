// node dbgbreak.js build box.json frame...: breakout routes (progress-scored) per frame, best first, plus its trap view
const fs = require('fs');
const { setWorld, bot, step } = require('./env');
const box = JSON.parse(fs.readFileSync(process.argv[3], 'utf8'));
const want = new Set(process.argv.slice(4).map(Number));
const foodsOf = (fd) => { const out = []; for (let i = 0; i < fd.length; i += 3) out.push({ xx: fd[i], yy: fd[i + 1], sz: fd[i + 2] }); return out; };
const obj = (s) => { const pts = []; for (let i = 0; i < s.pts.length; i += 2) pts.push({ xx: s.pts[i], yy: s.pts[i + 1] }); return Object.assign({}, s, { pts }); };
bot.state.overlay = false;
for (let k = Math.max(0, Math.min(...want) - 20); k <= Math.max(...want); k++) {
  const f = box.frames[k];
  setWorld(obj(f.me), f.sn.map(obj), foodsOf(f.fd || []), f.fg); global.grd = f.grd;
  for (let i = 0; i < 5; i++) step();
  if (!want.has(k)) continue;
  const d = bot.state.debug, tr = bot.state.trap, N = tr.hit.length;
  const rays = []; for (let i = 0; i < N; i += 3) rays.push(tr.hit[i] / 100 | 0);
  console.log('frame', k, 'mode', bot.state.mode, 'escape', tr.escape.toFixed(2), 'ringR', tr.ringR | 0, 'myAng', f.me.ang.toFixed(2), 'hit/100 every 3rd ray:', rays.join(' '));
  const br = d.results.filter((r) => r.progress !== undefined).sort((a, b) => b.score - a.score);
  const row = (r) => ({ dir: +r.dir.toFixed(2), B: +!!r.boosted, score: +r.score.toFixed(0), prog: +r.progress.toFixed(2), soft: +!!r.sim.soft, risk: +r.sim.risk.toFixed(2), minGap: r.sim.minGap | 0, end: Math.hypot(r.sim.x - f.me.xx, r.sim.y - f.me.yy) | 0 });
  console.table(br.slice(0, 5).map(row));
  const nearEsc = br.filter((r) => Math.abs(Math.atan2(Math.sin(r.dir - tr.escape), Math.cos(r.dir - tr.escape))) < 0.4);
  console.log('near escape:'); console.table(nearEsc.slice(0, 4).map(row));
}
