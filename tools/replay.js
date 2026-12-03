// node replay.js build box.json from to: per frame the bot's own trap view (gap, escape, open rays at 700) vs its choice
const fs = require('fs');
const { setWorld, bot, step } = require('./env');
const box = JSON.parse(fs.readFileSync(process.argv[3], 'utf8'));
const from = +process.argv[4] || 0, to = +process.argv[5] || box.frames.length;
const foodsOf = (fd) => { const out = []; for (let i = 0; i < fd.length; i += 3) out.push({ xx: fd[i], yy: fd[i + 1], sz: fd[i + 2] }); return out; };
const obj = (s) => { const pts = []; for (let i = 0; i < s.pts.length; i += 2) pts.push({ xx: s.pts[i], yy: s.pts[i + 1] }); return Object.assign({}, s, { pts }); };
bot.state.overlay = false;
const t0 = box.frames[0].t;
for (let k = from; k < to; k++) {
  const f = box.frames[k];
  setWorld(obj(f.me), f.sn.map(obj), foodsOf(f.fd || []), f.fg);
  global.grd = f.grd;
  for (let i = 0; i < 5; i++) step();
  const tr = bot.state.trap, d = bot.state.debug, N = tr.hit.length;
  const open = []; for (let i = 0; i < N; i++) if (tr.hit[i] >= 700) open.push(+(i / N * 2 * Math.PI).toFixed(1));
  const far = []; for (let i = 0; i < N; i++) if (tr.hit[i] >= 1400) far.push(+(i / N * 2 * Math.PI).toFixed(1));
  const c = d.choice;
  console.log(String(k).padStart(3), ((f.t - t0) / 1000).toFixed(1).padStart(5), 'live', (f.m + (f.b ? '+B' : '')).padEnd(10), 'now', (bot.state.mode + (bot.state.boosting ? '+B' : '')).padEnd(10),
    'myAng', (((f.me.ang % 6.283) + 6.283) % 6.283).toFixed(2), 'gap', tr.gapWidth.toFixed(2), 'esc', tr.escape.toFixed(2), 'dir', c.cand.spin ? 'spin' + c.cand.spin : c.dir.toFixed(2),
    'open700', JSON.stringify(open), 'open1400', JSON.stringify(far));
}
