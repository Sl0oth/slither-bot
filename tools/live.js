// Dev hooks for live tuning. Run once per page load in the slither.io page (console or javascript_tool).
//   __loadBot(src)     run a build (the text of tools/bot.min.js) so __applyOps can patch it later
//   __applyOps(patch)  live-patch the running bot with tools/patch.json (checks base and result hash)
//   __mark()           count lives from here on (call after each patch)
//   __st()             { hash, sc, think, newLives, modes, newBoxes }: poll this
//   __boxes            one black-box recording per death (last ~90 s: 10 Hz for 6 s, then 3.3 Hz)
//   __exportBox(i, n)  JSON of the last n frames of box i (default: newest box, 60 frames, food within 1500)
(() => {
  const W = window, R = Math.round;
  W.__fnv = (s) => { let h = 0x811c9dc5; for (let k = 0; k < s.length; k++) { h ^= s.charCodeAt(k); h = Math.imul(h, 16777619) >>> 0; } return h.toString(16); };
  // same wrapping as mkpatch.js: "function () {" is line 0, so file line i is line i + 1
  W.__loadBot = (src) => { W.__botSrcFn = (0, eval)('(function () {\n' + src + '\n})'); W.__botSrcFn(); return W.__fnv(String(W.__botSrcFn)); };
  W.__applyOps = (P) => {
    if (!W.__botSrcFn) return { ok: false, err: 'no __botSrcFn: __loadBot(build) first' };
    const s = String(W.__botSrcFn);
    if (W.__fnv(s) !== P.base) return { ok: false, err: 'base ' + W.__fnv(s) + ' != ' + P.base };
    const L = s.split('\n');
    for (const [a, d, ins] of P.ops.slice().reverse()) L.splice(a, d, ...ins);
    const t = L.join('\n');
    if (W.__fnv(t) !== P.hash) return { ok: false, err: 'result hash ' + W.__fnv(t) };
    W.__botSrcFn = (0, eval)('(' + t + ')'); W.__botSrcFn();
    return { ok: true, hash: W.__fnv(t), running: !!W.__slitherBot };
  };

  W.__lives = W.__lives || []; W.__boxes = W.__boxes || [];
  W.__mark = () => { W.__patchLife = W.__lives.length; W.__seenBoxes = W.__boxes.length; W.__modes = {}; };
  // re-running keeps an existing mark
  if (W.__patchLife === undefined) W.__mark();
  W.__modes = W.__modes || {}; if (W.__seenBoxes === undefined) W.__seenBoxes = W.__boxes.length;

  // one 100 ms loop: life tracking, mode counts, black box
  clearInterval(W.__devIv);
  let life = null, lastId = null, tick = 0, buf = [];
  const snap = (s, me, full) => {
    const pts = [];
    for (const p of s.pts) { if (p.dying) continue; const dx = p.xx - me.xx, dy = p.yy - me.yy; if (full || dx * dx + dy * dy < 4e6) pts.push(R(p.xx), R(p.yy)); }
    return { id: s.id, xx: R(s.xx), yy: R(s.yy), ang: +s.ang.toFixed(3), wang: +s.wang.toFixed(3), sp: +s.sp.toFixed(2), sc: +s.sc.toFixed(3), scang: +s.scang.toFixed(3), spang: +s.spang.toFixed(3), sct: s.sct, fam: +s.fam.toFixed(3), pts };
  };
  W.__devIv = setInterval(() => {
    const me = W.slither, bot = W.__slitherBot, live = W.playing && me && !me.dead_amt && bot;
    if (!live) {
      if (life) { W.__lives.push({ max: life.max, min: R((performance.now() - life.t0) / 6000) / 10 }); life = null; }
      if (buf.length > 5) W.__boxes.push({ at: Date.now(), frames: buf });
      buf = []; return;
    }
    const st = bot.state;
    if (lastId !== me.id) { buf = []; lastId = me.id; }
    if (!life) life = { t0: performance.now(), max: 0 };
    life.max = Math.max(life.max, st.lastScore);
    W.__modes[st.mode] = (W.__modes[st.mode] || 0) + 1;
    const sn = [], fd = [];
    for (const s of W.slithers) { if (!s || s === me || s.dead_amt) continue; const dx = s.xx - me.xx, dy = s.yy - me.yy; if (dx * dx + dy * dy < 1.225e7) sn.push(snap(s, me, false)); }
    for (const f of W.foods) { if (!f || f.eaten) continue; const dx = f.xx - me.xx, dy = f.yy - me.yy; if (dx * dx + dy * dy < 3.24e6) fd.push(R(f.xx), R(f.yy), +f.sz.toFixed(1)); }
    buf.push({ t: performance.now() | 0, k: tick++, grd: W.grd, fg: W.flux_grd, me: snap(me, me, true), sn, fd, m: st.mode, tier: st.tier, b: st.boosting ? 1 : 0, xm: R(W.xm), ym: R(W.ym) });
    // keep every frame of the newest 6 s, every 3rd before that, ~90 s in all
    if (buf.length > 60) { const i = buf.length - 61; if (buf[i].k % 3 !== 0) buf.splice(i, 1); }
    if (buf.length > 340) buf.shift();
  }, 100);

  W.__st = () => {
    const st = W.__slitherBot ? W.__slitherBot.state : {}, tot = Object.values(W.__modes).reduce((a, b) => a + b, 0) || 1;
    const modes = Object.entries(W.__modes).sort((a, b) => b[1] - a[1]).map(([m, n]) => m + ' ' + R(n / tot * 100) + '%').join(', ');
    const nb = W.__boxes.length - (W.__seenBoxes || 0);
    return { hash: W.__botSrcFn ? W.__fnv(String(W.__botSrcFn)) : '(not loaded by __loadBot)', sc: st.lastScore, think: st.decideMs && +st.decideMs.toFixed(1),
      newLives: W.__lives.slice(W.__patchLife).map((l) => l.max + '/' + l.min + 'm').join(' '), modes, newBoxes: nb > 0 ? nb : undefined };
  };
  W.__exportBox = (i = W.__boxes.length - 1, n = 60, foodR = 1500) => {
    const b = W.__boxes[i];
    return JSON.stringify({ at: b.at, frames: b.frames.slice(-n).map((f) => {
      const fd = [];
      for (let j = 0; j < f.fd.length; j += 3) if (Math.hypot(f.fd[j] - f.me.xx, f.fd[j + 1] - f.me.yy) < foodR) fd.push(f.fd[j], f.fd[j + 1], f.fd[j + 2]);
      return Object.assign({}, f, { fd });
    }) });
  };
  return 'dev hooks ready';
})();
