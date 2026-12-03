// node dbgsnap.js build box.json from to: per frame the bot's snap (trapped/pressed/wrap/flee) and the wrapper's head relative to us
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
  const s = bot.state.snap, tr = bot.state.trap, me = f.me;
  const w = f.sn.find((e) => e.id === tr.wrapId) || f.sn.reduce((m, e) => (!m || Math.hypot(e.xx - me.xx, e.yy - me.yy) < Math.hypot(m.xx - me.xx, m.yy - me.yy) ? e : m), null);
  const hd = w ? Math.hypot(w.xx - me.xx, w.yy - me.yy) | 0 : -1, hb = w ? Math.atan2(w.yy - me.yy, w.xx - me.xx).toFixed(2) : '';
  console.log(String(k).padStart(3), ((f.t - t0) / 1000).toFixed(1), s.mode.padEnd(9), 'tr', +s.trapped, 'pr', +s.pressed, 'fl', +s.flee, 'wr', s.wrap, 'bend', s.bend,
    'gap', tr.gapWidth.toFixed(2), 'far', tr.farGap.toFixed(2), 'open', tr.openGap.toFixed(2), 'farOut', +tr.farOut, 'ringR', tr.ringR | 0,
    '| wrapper', w ? w.id : '-', 'len', w ? w.sct : '', 'head', hd, '@', hb, 'hang', w ? (((w.ang % 6.283) + 6.283) % 6.283).toFixed(2) : '', 'myAng', (((me.ang % 6.283) + 6.283) % 6.283).toFixed(2), 'me', me.sct);
}
