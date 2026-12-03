// node dbgterms.js build box.json frame [frame...]: score terms of the best candidate vs the one nearest the escape heading (TERMS patch)
const fs = require('fs');
process.env.TERMS = '1';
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
  const d = bot.state.debug, tr = bot.state.trap;
  const single = d.results.filter((r) => r.terms && !r.then);
  const best = single.slice().sort((a, b) => b.score - a.score)[0];
  const esc = single.filter((r) => !r.cand.spin).sort((a, b) => Math.abs(Math.atan2(Math.sin(a.cand.target - tr.escape), Math.cos(a.cand.target - tr.escape))) - Math.abs(Math.atan2(Math.sin(b.cand.target - tr.escape), Math.cos(b.cand.target - tr.escape))))[0];
  console.log('frame', k, 'escape', tr.escape.toFixed(2), 'goal', d.goal ? d.goal.b.toFixed(2) + ' sum ' + d.goal.sum.toFixed(0) : '-', 'lastTarget', bot.state.lastTarget && bot.state.lastTarget.toFixed(2));
  if (!esc) { console.log('  no safe single moves (unsafe ones return no terms)'); continue; }
  console.log('  best', best.cand.target !== undefined ? best.cand.target.toFixed(2) : 'spin', best.score.toFixed(1), JSON.stringify(best.terms));
  console.log('  esc ', esc.cand.target.toFixed(2), esc.score.toFixed(1), JSON.stringify(esc.terms));
}
