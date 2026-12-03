// ==UserScript==
// @name         Slither Bot
// @namespace    slither-bot
// @version      5.0.0
// @description  Autonomous slither.io bot — full-screen vision, perfect food AI, unbeatable evasion.
// @match        *://slither.io/*
// @match        *://www.slither.io/*
// @run-at       document-idle
// @grant        none
// ==/UserScript==

/*
 * Full-screen vision: reads ALL foods / enemies the server has sent (no artificial radius cap).
 * Decision loop runs at ~60 Hz via a background worker so it never misses frames.
 *
 * Each tick:
 *  1. Build spatial grid from every enemy body segment visible.
 *  2. Predict each enemy head along its real target (wang) + worst-case turns + boost lunge.
 *  3. 128 steer-to-angle candidates + spins + special targets — all simulated with real
 *     turn rate, measured network lag, and edge-shrink tracking.
 *  4. When in danger: two-stage search (swerve A for N steps, then do B).
 *  5. Global food map: cluster all visible foods, pick highest value/distance/safety pile.
 *     Boost to it when safe; boost harder when rival snakes are racing us.
 *  6. Encirclement rays, counter-attack, coil shield, jackpot racing.
 *
 * Keys: T bot on/off, O overlay, A attacks, B boost, R auto-respawn
 */

(function () {
  'use strict';

  if (window.__slitherBot) {
    try { window.__slitherBot.destroy(); } catch (e) {}
  }

  // ---------------------------------------------------------------- settings
  const CFG = {
    candidates: 128,       // steer-to-angle manoeuvres per frame
    simDt: 0.05,
    horizon: 1.8,          // base look-ahead (s); grows with size
    maxHorizon: 2.8,
    // safety margins: aggression comes from goal weights, never from shrinking these
    margin: 16,
    headMargin: 36,
    headUncertainty: 0.25,
    edgeMargin: 100,
    unitsPerSp: 31.25,
    turnPerSec: 4.125,
    turnSafety: 0.97,
    latency: 0.08,
    boostSp: 13.5,
    minBoostLen: 10,
    huntLen: 12,
    cutoffMaxTurn: 2.6,
    attackCooldown: 0.3,
    attackGap: 8,          // extra clearance on attack paths beyond the normal safety margins
    reactTime: 0.6,        // s: worst-case enemy moves landing sooner than this (+ lag) veto a path
    breakoutW: 300,        // when trapped: pull toward routes that get out through the open side
    switchTime: 0.40,
    thinkBudgetMs: 8,
    counterRange: 600,     // only a chaser this close can be made to run into our body
    cutT: 1.4,             // s: longer intercepts never land (the target just turns), so don't chase them
    encircleLen: 45,
    encircleRatio: 0.65,
    encircleMinLen: 20,    // live: newborn targets (len ~7) never died and drop next to nothing
    crowdRadius: 700,
    crowdLimit: 3,
    coilLen: 80,
    trapRange: 1400,       // rays: bodies + predicted head trails, out to this far
    trapNear: 700,         // trapped = the arc of rays clear to this distance is narrow
    trapArc: 1.9,          // rad: largest open arc below this = trapped (a wall on one side leaves ~3.1)
    warnArc: 2.8,          // rad: below this the ring is forming: lean toward the opening early
    spaceW: 12,            // prefer heading into open space (x3 while a ring is forming)
    fleeMs: 10000,         // keep moving away from a bigger snake this long after it pressed/wrapped us
    fleeW: 90,             // live: at 50 it went back to grazing beside the hunter and got re-wrapped
    predatorRange: 1100,   // a 1.5x+ bigger head this close and pointed at us starts the flee (live: hunter sat at 1000-1100)
    fleeHoldRange: 1300,   // flee doesn't run out while its head is this close (live: expired at ~1000, re-wrapped)
    holdW: 60,             // fully enclosed: bonus for spinning round the middle of the pocket
    breakStick: 60,        // trapped: bonus for staying on last tick's way out (live: swung between two exits)
    bullyW: 60,            // push away from heads of snakes 2x+ our length within 800
    encircleAlarm: 0.45,
    riskWeight: 35,
    attackW: 220,
    counterW: 240,
    encircleW: 160,
    foodLocalW: 0.7,
    goalDiv: 3,
    goalMaxW: 350,
    jackpot: 200,
    trailRange: 1600,      // enemies whose predicted new body (laid behind the moving head) is a hard obstacle
    boostCostPerSec: 12,   // food value lost per second of boosting (live: ~4 score/s at ~0.4 score per unit)
    keepW: 10,             // hysteresis: stick with the current heading unless something is clearly better
    goalStick: 1.35,       // hysteresis: value bonus for the food pile we were already going for
    boostFoodMin: 40,      // boosting burns length: only for piles worth more than that
  };

  const state = {
    enabled: true, overlay: true, attack: true, boost: true, respawn: true,
    lastTarget: null, boosting: false, mode: 'idle',
    encircle: null, coilSide: 0, trap: null, trapFrame: 0, breakDir: null,
    lat: CFG.latency, cmdAng: null, cmdT: 0, cmdPending: false,
    lastDangerT: 0, edgeRate: 0, edgePrev: 0, edgeT: 0, deep: false, decideMs: 0,
    snap: null, snaps: [], deathLog: [], spawnT: 0, lifeSum: 0, lives: 0, killsTotal: 0, lastKills: 0,
    debug: null, deaths: 0, best: 0, lastScore: 0, wasPlaying: false,
    diedAt: 0, lastRespawnTry: 0, fps: 0, frames: 0, fpsT: performance.now(), tier: '-', lastGoal: null, flee: null,
  };
  try { state.best = +localStorage.getItem('slitherBot.best') || 0; } catch (e) {}

  let curHorizon = CFG.horizon;

  // ---------------------------------------------------------------- helpers
  const TAU = Math.PI * 2;
  const angNorm = (a) => { a %= TAU; if (a > Math.PI) a -= TAU; else if (a < -Math.PI) a += TAU; return a; };
  const angDiff = (a, b) => angNorm(a - b);
  const clamp = (v, lo, hi) => (v < lo ? lo : v > hi ? hi : v);
  const gauss = (off, sd) => Math.exp(-(off * off) / (2 * sd * sd));
  const bodyRadius = (s) => 14.5 * (s.sc || 1) + 1;
  const turnRate = (s) => CFG.turnPerSec * (s.scang || 0.9) * (s.spang || 1);

  function scoreOf(s) {
    try { return Math.floor(15 * (window.fpsls[s.sct] + s.fam / window.fmlts[s.sct] - 1) - 5); }
    catch (e) { return s.sct || 0; }
  }

  function segDist2(px, py, ax, ay, bx, by) {
    const dx = bx - ax, dy = by - ay;
    const l2 = dx * dx + dy * dy;
    let t = l2 > 0 ? ((px - ax) * dx + (py - ay) * dy) / l2 : 0;
    t = t < 0 ? 0 : t > 1 ? 1 : t;
    const ex = ax + t * dx - px, ey = ay + t * dy - py;
    return ex * ex + ey * ey;
  }

  // ---------------------------------------------------------------- world model
  class Grid {
    constructor(cell) { this.cell = cell; this.map = new Map(); }
    key(cx, cy) { return cx * 73856093 ^ cy * 19349663; }
    add(seg) {
      const c = this.cell;
      const k = this.key(Math.floor((seg.ax + seg.bx) / 2 / c), Math.floor((seg.ay + seg.by) / 2 / c));
      let b = this.map.get(k);
      if (!b) { b = []; this.map.set(k, b); }
      b.push(seg);
    }
    // kMax: ignore predicted segments (s.k) that won't exist yet at that simulation step
    gap(x, y, myR, margin, kMax = Infinity) {
      const c = this.cell;
      const cx = Math.floor(x / c), cy = Math.floor(y / c);
      let best = Infinity;
      for (let i = -1; i <= 1; i++) {
        for (let j = -1; j <= 1; j++) {
          const b = this.map.get(this.key(cx + i, cy + j));
          if (!b) continue;
          for (let n = 0; n < b.length; n++) {
            const s = b[n];
            if (s.k > kMax) continue;
            const d = Math.sqrt(segDist2(x, y, s.ax, s.ay, s.bx, s.by)) - (s.r + myR + margin);
            if (d < best) best = d;
          }
        }
      }
      return best;
    }
    hitId(x, y, myR, kMax = Infinity) {
      const c = this.cell;
      const cx = Math.floor(x / c), cy = Math.floor(y / c);
      for (let i = -1; i <= 1; i++) {
        for (let j = -1; j <= 1; j++) {
          const b = this.map.get(this.key(cx + i, cy + j));
          if (!b) continue;
          for (let n = 0; n < b.length; n++) {
            const s = b[n];
            if (s.k > kMax) continue;
            const rr = s.r + myR;
            if (segDist2(x, y, s.ax, s.ay, s.bx, s.by) < rr * rr) return s.sid;
          }
        }
      }
      return null;
    }
  }

  function buildWorld(me) {
    const list = window.slithers || [];
    // a 3x3 cell lookup must cover the widest collision distance: two body radii + margin + half a segment
    let maxSc = me.sc || 1;
    for (let i = 0; i < list.length; i++) if (list[i] && list[i].sc > maxSc) maxSc = list[i].sc;
    const cell = clamp(Math.ceil(2 * (14.5 * maxSc + 3) + CFG.margin + 60), 128, 512);
    const grid = new Grid(cell);
    const heads = [], enemies = [], dyingFood = [];
    const mx = me.xx, my = me.yy;

    for (let i = 0; i < list.length; i++) {
      const s = list[i];
      if (!s || s === me || s.id === me.id || !s.pts || !s.pts.length) continue;
      if (s.dead_amt > 0) {
        for (let k = 0; k < s.pts.length; k += 2) {
          const p = s.pts[k];
          dyingFood.push({ x: p.xx, y: p.yy, v: 20 * (s.sc || 1) });
        }
        continue;
      }
      const hdx = s.xx - mx, hdy = s.yy - my;
      const r = bodyRadius(s);
      const pts = s.pts;
      // bend = net turning of the body part near us: ~0 for a body passing straight by, large for one
      // curling around us (whatever our position inside the curl); bc = centroid of that part
      let px = null, py = null, pa = null, bend = 0, bcx = 0, bcy = 0, bn = 0;
      for (let k = 0; k < pts.length; k++) {
        const p = pts[k];
        if (p.dying) { px = null; pa = null; continue; }
        if (px !== null) {
          grid.add({ ax: px, ay: py, bx: p.xx, by: p.yy, r, sid: s.id });
          const ddx = p.xx - mx, ddy = p.yy - my;
          if (ddx * ddx + ddy * ddy < CFG.trapRange * CFG.trapRange) {
            const a = Math.atan2(p.yy - py, p.xx - px);
            if (pa !== null) bend += angDiff(a, pa);
            pa = a; bcx += p.xx; bcy += p.yy; bn++;
          } else pa = null;
        } else grid.add({ ax: p.xx, ay: p.yy, bx: p.xx, by: p.yy, r, sid: s.id });
        px = p.xx; py = p.yy;
      }
      if (px !== null) grid.add({ ax: px, ay: py, bx: s.xx, by: s.yy, r: r + 2, sid: s.id });
      const dist = Math.hypot(hdx, hdy);
      const e = {
        s, id: s.id, x: s.xx, y: s.yy, ang: s.ang,
        wang: typeof s.wang === 'number' ? s.wang : s.ang,
        v: (s.sp || 5.8) * CFG.unitsPerSp, om: turnRate(s), r,
        dist, len: s.sct || pts.length, boosting: (s.sp || 0) > 7.5,
        bend, bcx: bn ? bcx / bn : s.xx, bcy: bn ? bcy / bn : s.yy,
      };
      enemies.push(e);
      // heads for prediction: extend range vs v4 — predict all snakes within 2400 units
      if (e.dist < 2400) heads.push(e);
    }

    const foods = [];
    const fl = window.foods || [];
    for (let i = 0; i < fl.length; i++) {
      const f = fl[i];
      if (!f || f.eaten) continue;
      const dx = f.xx - mx, dy = f.yy - my;
      const sz = f.sz || 1;
      const d = Math.sqrt(dx * dx + dy * dy);
      foods.push({ x: f.xx, y: f.yy, v: (sz * sz) / 6, d, b: Math.atan2(dy, dx) });
    }
    for (const f of dyingFood) {
      const dx = f.x - mx, dy = f.y - my;
      foods.push({ x: f.x, y: f.y, v: f.v, d: Math.hypot(dx, dy), b: Math.atan2(dy, dx) });
    }
    const pl = window.preys || [];
    for (let i = 0; i < pl.length; i++) {
      const p = pl[i];
      if (!p) continue;
      const dx = p.xx - mx, dy = p.yy - my;
      const lead = 0.4 * (p.sp || 0) * CFG.unitsPerSp;
      const tx = p.xx + Math.cos(p.ang || 0) * lead, ty = p.yy + Math.sin(p.ang || 0) * lead;
      foods.push({ x: tx, y: ty, v: 40, d: Math.sqrt(dx * dx + dy * dy), b: Math.atan2(ty - my, tx - mx) });
    }

    return {
      grid, cell, heads, enemies, foods, nearFoods: foods.filter((f) => f.d <= 700),
      cx: window.grd, cy: window.grd,
      edgeR: window.flux_grd || window.real_flux_grd || window.grd * 0.98,
    };
  }

  // Predict enemy heads: main arc + worst-case left/right + boosted lunge.
  // Arcs start lagK steps early because what we see of enemies is ~half a round trip old;
  // simulation step k compares against arc index k + lagK.
  // The main arc is also laid into world.trail: the body an enemy leaves behind its head.
  function predictHeads(me, world, steps) {
    const dt = CFG.simDt;
    const lagK = world.lagK;
    const n = steps + lagK;
    const mySpeed = (me.sp || 5.8) * CFG.unitsPerSp;
    const aimX = me.xx + Math.cos(me.ang) * mySpeed * 0.5;
    const aimY = me.yy + Math.sin(me.ang) * mySpeed * 0.5;
    for (const e of world.heads) {
      const arc = (mode, v) => {
        const out = new Float64Array((n + 1) * 2);
        let x = e.x, y = e.y, a = e.ang;
        const maxT = e.om * dt;
        out[0] = x; out[1] = y;
        for (let k = 1; k <= n; k++) {
          if (mode === 0) { const da = angDiff(e.wang, a); a += clamp(da, -maxT, maxT); }
          else if (mode === 1) a -= maxT;
          else if (mode === 2) a += maxT;
          else { const da = angDiff(Math.atan2(aimY - y, aimX - x), a); a += clamp(da, -maxT, maxT); }
          x += Math.cos(a) * v * dt;
          y += Math.sin(a) * v * dt;
          out[k * 2] = x; out[k * 2 + 1] = y;
        }
        return out;
      };
      e.main = arc(0, e.v);
      e.left = e.dist < 1600 ? arc(1, e.v) : null;
      e.right = e.dist < 1600 ? arc(2, e.v) : null;
      e.lunge = e.dist < 900 ? arc(3, Math.max(e.v, CFG.boostSp * CFG.unitsPerSp)) : null;
      if (e.dist < CFG.trailRange) {
        const m = e.main;
        for (let j = 1; j <= n; j++) {
          world.trail.add({ ax: m[j * 2 - 2], ay: m[j * 2 - 1], bx: m[j * 2], by: m[j * 2 + 1], r: e.r, sid: e.id, k: j - lagK });
        }
      }
    }
  }

  // Simulate a manoeuvre.
  function simulate(me, world, cand, speed, omega, wantPath, from, stopK) {
    const dt = CFG.simDt;
    const steps = Math.round(curHorizon / dt);
    const end = stopK || steps;
    const myR = bodyRadius(me);
    let x = me.xx, y = me.yy, a = me.ang, k0 = 0;
    // soft: path enters a place an enemy could reach by turning hard or lunging (not just its likely path)
    let minGap = Infinity, risk = 0, soft = false;
    let path = wantPath ? [[x, y]] : null;
    if (from) {
      x = from.x; y = from.y; a = from.a; k0 = from.k; minGap = from.minGap; risk = from.risk; soft = from.soft;
      if (wantPath && from.path) path = from.path.slice();
    }
    const edgeLimit = world.edgeR - myR - CFG.edgeMargin - world.edgeShrink;
    const maxTurn = omega * dt;
    const serverTarget = typeof me.wang === 'number' ? me.wang : me.ang;
    const hs = world.heads;
    const ignoreId = world.ignoreRiskId;
    const lagK = world.lagK;
    const vBoost = CFG.boostSp * CFG.unitsPerSp;
    // an enemy's worst-case move only vetoes a path if it lands before we could react to it;
    // later ones are a risk cost (we re-plan every tick and will see them coming)
    const softT = CFG.reactTime + state.lat;

    for (let k = k0 + 1; k <= end; k++) {
      const t = k * dt;
      if (t <= state.lat) {
        const da = angDiff(serverTarget, a);
        a += clamp(da, -maxTurn, maxTurn);
      } else if (cand.spin) {
        a += cand.spin * maxTurn;
      } else {
        const da = angDiff(cand.target, a);
        a += clamp(da, -maxTurn, maxTurn);
      }
      x += Math.cos(a) * speed * dt;
      y += Math.sin(a) * speed * dt;
      if (path) path.push([x, y]);

      const ex = x - world.cx, ey = y - world.cy;
      const ed = edgeLimit - Math.sqrt(ex * ex + ey * ey);
      if (ed < 0) return { tHit: t, minGap: ed, risk, soft, path };
      let g = ed + CFG.edgeMargin;

      const bg = world.grid.gap(x, y, myR, CFG.margin);
      if (bg < 0) return { tHit: t, minGap: bg, risk, soft, path };
      if (bg < g) g = bg;

      const tg = world.trail.gap(x, y, myR, CFG.margin, k);
      if (tg < 0) return { tHit: t, minGap: tg, risk, soft, path };
      if (tg < g) g = tg;

      const late = 1.3 - t / curHorizon;
      const ix = (k + lagK) * 2, iy = ix + 1;
      const tt = t + lagK * dt;
      for (let i = 0; i < hs.length; i++) {
        const h = hs[i];
        const rr = h.r + myR + CFG.headMargin + Math.min(160, h.v * tt * CFG.headUncertainty);
        const mx = x - h.main[ix], my = y - h.main[iy];
        const d2 = mx * mx + my * my;
        const lim = g + rr;
        if (d2 < lim * lim) {
          const d = Math.sqrt(d2) - rr;
          if (d < 0) return { tHit: t, minGap: d, risk, soft, path };
          g = d;
        }
        if (h.id === ignoreId) continue;
        // the turn/lunge arcs can't be farther from the main arc than both heads could travel
        const rs = h.r + myR + CFG.margin;
        const reach = rs + (h.v + vBoost) * tt;
        if (d2 > reach * reach) continue;
        const rs2 = rs * rs;
        if (h.left) {
          let ax = x - h.left[ix], ay = y - h.left[iy];
          if (ax * ax + ay * ay < rs2) { risk += 0.6 * late * dt * 4; if (t <= softT) soft = true; }
          ax = x - h.right[ix]; ay = y - h.right[iy];
          if (ax * ax + ay * ay < rs2) { risk += 0.6 * late * dt * 4; if (t <= softT) soft = true; }
        }
        if (h.lunge) {
          const ax = x - h.lunge[ix], ay = y - h.lunge[iy];
          if (ax * ax + ay * ay < rs2) { risk += late * dt * 4; if (t <= softT) soft = true; }
        }
      }
      if (g < minGap) minGap = g;
    }
    return { tHit: end >= steps ? curHorizon : Infinity, minGap, risk, soft, path, x, y, a, k: end };
  }

  // ---------------------------------------------------------------- encirclement check
  function trapCheck(me, world, prevEscape, vEsc) {
    const N = 48, step = 40;
    const myR = bodyRadius(me);
    // two views per ray. hitAll: every predicted head path counts as body already laid: a ring that is
    // closing reads as closed (wrapped / trapped / how urgent). hit: a predicted path counts only where
    // the head gets there before we could pass at escape speed: which ways are still open (live: a
    // same-size snake circling close swept its predicted path over every exit; it died with exits open)
    const hit = new Array(N), hitAll = new Array(N);
    const byId = new Map();
    let blocked = 0, px = 0, py = 0, pw = 0;
    for (let i = 0; i < N; i++) {
      const a = (i / N) * TAU;
      const ca = Math.cos(a), sa = Math.sin(a);
      let d = CFG.trapRange, dAll = CFG.trapRange, all = false;
      for (let r = 60; r <= CFG.trapRange; r += step) {
        const x = me.xx + ca * r, y = me.yy + sa * r;
        // map edge (-1) and bodies end both views
        const solid = Math.hypot(x - world.cx, y - world.cy) > world.edgeR - myR ? -1 : world.grid.hitId(x, y, myR);
        const id = solid ?? world.trail.hitId(x, y, myR);
        if (id === null) continue;
        if (!all) { all = true; dAll = r; if (id !== -1) byId.set(id, (byId.get(id) || 0) + 1); }
        if (solid !== null || world.trail.hitId(x, y, myR, (r / vEsc + 0.3) / CFG.simDt) !== null) { d = r; break; }
      }
      hit[i] = d; hitAll[i] = dAll;
      if (dAll < CFG.trapRange) blocked++;
      // area centroid of the free space around us (each ray is a thin triangle)
      const dn = Math.min(dAll, CFG.trapNear), w = dn * dn;
      px += ca * dn * w; py += sa * dn * w; pw += w;
    }
    const pocket = { dx: (px / pw) * 2 / 3, dy: (py / pw) * 2 / 3 };
    const coverage = blocked / N;
    let wrapId = null, wrapFrac = 0;
    for (const [id, n] of byId) if (n / N > wrapFrac) { wrapFrac = n / N; wrapId = id; }
    // largest run of rays clear to R: a wall on one side still leaves ~half the circle, a ring leaves a sliver
    // also returns the run nearest the previous escape heading (keep, within 4 rays), so we can stay with
    // it as it narrows or drifts
    const pref = prevEscape === null ? -1 : Math.round(((prevEscape + TAU) % TAU) / TAU * N) % N;
    const arc = (R, hit) => {
      let len = 0, start = 0, n = 0, keep = null, keepD = 5;
      for (let i = 0; i < N; i++) if (hit[i] < R) n++;
      if (!n || n === N) return { len: n ? 0 : N, start: 0, keep };
      for (let i = 0; i < N; i++) {
        if (hit[i] < R || hit[(i - 1 + N) % N] >= R) continue;
        let l = 0;
        while (hit[(i + l) % N] >= R) l++;
        if (l > len) { len = l; start = i; }
        if (pref < 0) continue;
        const into = (pref - i + N) % N, dist = into < l ? 0 : Math.min(into - l + 1, N - into);
        if (dist < keepD) { keepD = dist; keep = { len: l, start: i }; }
      }
      return { len, start, keep };
    };
    // trapped is judged on close bodies only (a busy server 1000+ away is not a trap);
    // the far arc is the early warning while a ring is still forming
    const nearArc = arc(CFG.trapNear, hitAll), farArc = arc(CFG.trapRange, hitAll);
    const nearOpen = arc(CFG.trapNear, hit), farOpen = arc(CFG.trapRange, hit);
    // the way out is where rays clear the whole range: the middle of a wide near arc can be the inside of
    // a ring that closes further out (live: it turned back into the pocket with the exit right ahead)
    const farOut = farOpen.len >= 2 && farOpen.len < N;
    const best = farOut ? farOpen : nearOpen.len < N ? nearOpen : farOpen;
    // stay with the opening we were heading for unless another is much wider: live, it swung between
    // two exits on opposite sides, U-turning each time, until both closed
    const pick = best.keep && best.keep.len >= Math.max(2, best.len * 0.5) ? best.keep : best;
    let escape;
    if (pick.len > 0) escape = angNorm(((pick.start + (pick.len - 1) / 2) / N) * TAU);
    else {
      let far = 0;
      for (let i = 1; i < N; i++) if (hit[i] > hit[far]) far = i;
      escape = angNorm((far / N) * TAU);
    }
    const gapWidth = (nearArc.len / N) * TAU, farGap = (farArc.len / N) * TAU, openGap = (nearOpen.len / N) * TAU;
    const wrapping = wrapFrac >= CFG.encircleAlarm && gapWidth < CFG.warnArc;
    const blockedD = hitAll.filter((d) => d < CFG.trapNear);
    const ring = (blockedD.length ? blockedD : hitAll.filter((d) => d < CFG.trapRange)).sort((a, b) => a - b);
    const ringR = ring.length ? ring[ring.length >> 1] : 600;
    return { coverage, escape, gapWidth, farGap, openGap, farOut, hit, wrapId, wrapFrac, wrapping, ringR, pocket };
  }
  // free distance along a heading, from the last trapCheck rays
  const rayAt = (trap, a) => trap.hit[Math.round(((a + TAU) % TAU) / TAU * trap.hit.length) % trap.hit.length];

  // ---------------------------------------------------------------- goals
  function foodScore(me, world, target, turnR) {
    let total = 0;
    const lx = Math.cos(me.ang - Math.PI / 2), ly = Math.sin(me.ang - Math.PI / 2);
    for (const f of world.nearFoods) {
      const off = angDiff(f.b, target);
      if (off > 1.2 || off < -1.2) continue;
      let w = f.v * gauss(off, 0.3) / (1 + f.d / 180);
      if (Math.hypot(f.x - (me.xx + lx * turnR), f.y - (me.yy + ly * turnR)) < turnR * 0.85 ||
          Math.hypot(f.x - (me.xx - lx * turnR), f.y - (me.yy - ly * turnR)) < turnR * 0.85) w *= 0.1;
      total += w;
    }
    return total;
  }

  // Food goal: cluster every visible food, rank piles by value per second of travel (distance + turning),
  // drop piles a rival reaches first even if we boost, flag piles we only win by boosting (race).
  function findFoodGoal(me, world, trap, turnR, speed, omega, boostSpeed) {
    const C = 160;
    const cells = new Map();
    for (const f of world.foods) {
      const k = Math.floor(f.x / C) + ',' + Math.floor(f.y / C);
      let c = cells.get(k);
      if (!c) { c = { sum: 0, sx: 0, sy: 0 }; cells.set(k, c); }
      c.sum += f.v; c.sx += f.x * f.v; c.sy += f.y * f.v;
    }
    const lx = Math.cos(me.ang - Math.PI / 2), ly = Math.sin(me.ang - Math.PI / 2);
    // food this close is already being eaten (local scoring handles it); aiming at it makes the heading noise
    const minD = 2 * bodyRadius(me) + 80;
    let best = null;
    for (const [key, c0] of cells) {
      const [kx, ky] = key.split(',').map(Number);
      const c = { sum: 0, sx: 0, sy: 0 };
      for (let i = -1; i <= 1; i++) for (let j = -1; j <= 1; j++) {
        const n = cells.get((kx + i) + ',' + (ky + j));
        if (n) { c.sum += n.sum; c.sx += n.sx; c.sy += n.sy; }
      }
      // value = the whole neighborhood, aim = this cell's own food (a curved trail's centroid is empty space);
      // the nearest dense cell of a big pile wins, so it eats piles from the near edge in
      if (c0.sum < c.sum * 0.15) continue;
      const x = c0.sx / c0.sum, y = c0.sy / c0.sum;
      const d = Math.hypot(x - me.xx, y - me.yy);
      if (d < minD) continue;
      if (Math.hypot(x - world.cx, y - world.cy) > world.edgeR - 150) continue;
      if (d < turnR * 2.2 &&
          (Math.hypot(x - (me.xx + lx * turnR), y - (me.yy + ly * turnR)) < turnR * 0.9 ||
           Math.hypot(x - (me.xx - lx * turnR), y - (me.yy - ly * turnR)) < turnR * 0.9)) continue;
      const b = Math.atan2(y - me.yy, x - me.xx);
      const turnT = Math.abs(angDiff(b, me.ang)) / omega;
      const tUs = d / speed + turnT + state.lat;
      const tBoost = d / boostSpeed + turnT + state.lat;
      let mult = 1, race = false;
      // a body across the straight line: the bot would have to go around, usually through danger
      if (rayAt(trap, b) < Math.min(d, CFG.trapRange) - 60) mult *= 0.15;
      for (const h of world.heads) {
        if (h.dist > 2500) continue;
        const aimOff = Math.abs(angDiff(h.wang, Math.atan2(y - h.y, x - h.x)));
        if (aimOff > 0.9) continue;
        const tR = Math.hypot(x - h.x, y - h.y) / h.v + aimOff / h.om;
        if (tR < tBoost) mult *= 0.3;           // they get there first no matter what
        else if (tR < tUs) { race = true; mult *= 0.85; } // ours only if we boost
      }
      const lg = state.lastGoal;
      const stick = lg && Math.abs(x - lg.x) < 250 && Math.abs(y - lg.y) < 250 ? CFG.goalStick : 1;
      const value = c.sum * mult * stick / (tUs + 0.5);
      if (!best || value > best.value) best = { x, y, b, d, sum: c.sum, value, race };
    }
    return best;
  }

  // Intercept point: a spot in front of an enemy we can reach first.
  function findIntercept(me, world, sp, range, maxTurn = CFG.cutoffMaxTurn, onlyId = null) {
    const omega = turnRate(me) * CFG.turnSafety;
    let best = null;
    for (const e of world.enemies) {
      if (onlyId !== null && e.id !== onlyId) continue;
      if (e.dist > range || e.dist < 60) continue;
      if (onlyId === null && Math.abs(angDiff(e.ang, Math.atan2(me.yy - e.y, me.xx - e.x))) < 0.35) continue;
      // where the enemy will be at time t: along its predicted (turning) path when we have one
      const m = e.main;
      const at = (t) => {
        if (!m) return [e.x + Math.cos(e.ang) * e.v * t, e.y + Math.sin(e.ang) * e.v * t];
        const k = Math.round(t / CFG.simDt) + world.lagK;
        const last = m.length / 2 - 1;
        if (k <= last) return [m[k * 2], m[k * 2 + 1]];
        // past the end of the predicted arc: keep going straight from where it ends
        const lx = m[last * 2], ly = m[last * 2 + 1];
        const dx = lx - m[last * 2 - 2], dy = ly - m[last * 2 - 1], dl = Math.hypot(dx, dy) || 1;
        const extra = (k - last) * CFG.simDt * e.v;
        return [lx + dx / dl * extra, ly + dy / dl * extra];
      };
      for (let t = 0.3; t <= CFG.cutT; t += 0.1) {
        const [px, py] = at(t);
        if (Math.hypot(px - world.cx, py - world.cy) > world.edgeR - 200) break;
        const turn = Math.abs(angDiff(Math.atan2(py - me.yy, px - me.xx), me.ang));
        const our = Math.hypot(px - me.xx, py - me.yy) / sp + turn / omega + state.lat;
        if (our + (e.boosting ? 0.6 : 0.35) < t && turn < maxTurn) {
          const [ax, ay] = at(t + 0.25);
          const value = (10 + e.len * 1.5) / (1 + e.dist / 400) / (1 + turn);
          if (!best || value > best.value) best = { e, x: ax, y: ay, b: Math.atan2(ay - me.yy, ax - me.xx), value };
          break;
        }
      }
    }
    return best;
  }

  function encircleTarget(me, world) {
    const myLen = me.sct || me.pts.length;
    if (myLen < CFG.encircleLen) { state.encircle = null; return null; }
    let cur = state.encircle && world.enemies.find((e) => e.id === state.encircle.id);
    if (!cur) {
      state.encircle = null;
      let pick = null;
      for (const e of world.enemies) {
        if (e.dist > 700 || e.len > myLen * CFG.encircleRatio || e.len < CFG.encircleMinLen) continue;
        if (!pick || e.dist < pick.dist) pick = e;
      }
      if (!pick) return null;
      let bodyLen = 0;
      const p = me.pts;
      for (let i = 1; i < p.length; i++) bodyLen += Math.hypot(p[i].xx - p[i - 1].xx, p[i].yy - p[i - 1].yy);
      state.encircle = { id: pick.id, R: clamp(bodyLen / TAU * 0.85, 140, 700), since: performance.now() };
      cur = pick;
    }
    if (cur.dist > 1100 || performance.now() - state.encircle.since > 20000) { state.encircle = null; return null; }
    state.encircle.R = Math.max(90 + cur.r * 2, state.encircle.R * 0.997);
    const R = state.encircle.R;
    const cx = cur.x + Math.cos(cur.ang) * cur.v * 0.3, cy = cur.y + Math.sin(cur.ang) * cur.v * 0.3;
    const d = Math.hypot(cx - me.xx, cy - me.yy);
    const phi = Math.atan2(cy - me.yy, cx - me.xx);
    const off = d > R ? (Math.PI / 2) * clamp(1 - (d - R) / R, 0, 1) : Math.PI / 2 + clamp((R - d) / R, 0, 0.6);
    const t1 = angNorm(phi - off), t2 = angNorm(phi + off);
    return { b: Math.abs(angDiff(t1, me.ang)) < Math.abs(angDiff(t2, me.ang)) ? t1 : t2, x: cx, y: cy, R, id: cur.id, len: cur.len };
  }

  // ---------------------------------------------------------------- decision
  function decide(me) {
    const world = buildWorld(me);
    const myLen = me.sct || me.pts.length;
    curHorizon = clamp(CFG.horizon + myLen / 400, CFG.horizon, CFG.maxHorizon);
    world.lagK = clamp(Math.round(state.lat * 0.5 / CFG.simDt), 0, 4);
    world.trail = new Grid(world.cell);
    predictHeads(me, world, Math.round(curHorizon / CFG.simDt));
    const now = performance.now();

    if (state.edgePrev && now > state.edgeT) {
      const rate = (state.edgePrev - world.edgeR) / ((now - state.edgeT) / 1000);
      if (Math.abs(rate) < 2000) state.edgeRate = state.edgeRate * 0.95 + rate * 0.05;
    }
    state.edgePrev = world.edgeR; state.edgeT = now;
    world.edgeShrink = Math.max(0, state.edgeRate) * curHorizon * 1.5;
    world.ignoreRiskId = null;

    const speed = (me.sp || 5.8) * CFG.unitsPerSp;
    const boostSpeed = Math.max(speed, CFG.boostSp * CFG.unitsPerSp);
    const omega = turnRate(me) * CFG.turnSafety;
    const turnR = speed / Math.max(omega, 0.2);
    const canBoost = state.boost && myLen > CFG.minBoostLen;

    let crowd = 0, threat = 0;
    for (const h of world.heads) {
      if (h.dist < CFG.crowdRadius) crowd++;
      if (h.dist < 600 && Math.abs(angDiff(h.ang, Math.atan2(me.yy - h.y, me.xx - h.x))) < 0.9) threat++;
    }
    const crowded = crowd > CFG.crowdLimit;
    if (++state.trapFrame % 2 === 0 || !state.trap || state.trap.wrapping) state.trap = trapCheck(me, world, state.trap ? state.trap.escape : null, canBoost ? boostSpeed : speed);
    const trap = state.trap;
    // one snake covering over half the rays is curving around us (a straight wall tops out near 0.5),
    // however wide the gap still is: leave now, not when the gap is narrow
    const wrapE = trap.wrapId !== null ? world.enemies.find((e) => e.id === trap.wrapId) : null;
    const bigWrap = !!wrapE && wrapE.len >= myLen * 0.8;
    const curving = !!wrapE && Math.abs(wrapE.bend) >= 1.2;
    const wrapped = trap.wrapping ||
      (trap.wrapFrac >= 0.5 && !!wrapE && wrapE.len >= myLen * 0.5 && (curving || trap.wrapFrac >= 0.6)) ||
      // any size: a snake curled over half a turn round a third of us while the ring is half shut
      // (live: a len-64 snake boosted round us at a kill pile; we fed until the gap was gone)
      (!!wrapE && Math.abs(wrapE.bend) >= 2 && trap.wrapFrac >= 0.33 && trap.gapWidth < CFG.warnArc);
    const trapped = trap.gapWidth < CFG.trapArc || wrapped;
    const closed = trapped && trap.openGap === 0;   // no ray gets out even before heads close it: nothing to break out through
    // ring forming: leave while the opening is wide (far arc narrow only counts when one snake curls around us)
    const pressed = !trapped && (trap.gapWidth < CFG.warnArc || (curving && trap.farGap < CFG.trapArc && trap.wrapFrac >= 0.25) ||
      (curving && bigWrap && trap.wrapFrac >= 0.33));
    // a bigger snake that has been closing on us keeps hunting: keep moving away from it for a while
    // instead of drifting straight back to feed beside it
    if ((wrapped || pressed) && bigWrap) state.flee = { id: wrapE.id, until: now + CFG.fleeMs };
    else if (!state.flee) {
      // every recorded wrap began with a much bigger head coming our way while we fed: leave before it curls
      for (const h of world.heads) {
        if (h.len < Math.max(myLen * 1.5, myLen + 30) || h.dist > CFG.predatorRange) continue;
        if (Math.cos(angDiff(h.ang, Math.atan2(me.yy - h.y, me.xx - h.x))) > 0.6) { state.flee = { id: h.id, until: now + CFG.fleeMs }; break; }
      }
    }
    const fleeE = state.flee && now < state.flee.until ? world.enemies.find((e) => e.id === state.flee.id && e.dist < 2000) : null;
    if (!fleeE) state.flee = null;
    else if (fleeE.dist < CFG.fleeHoldRange) state.flee.until = Math.max(state.flee.until, now + 3000);
    // inside the hunter's curl "away from its body" points into the ring (live: fled into the far wall
    // while the way out was behind us): flee through the opening instead
    const fleeAng = !fleeE ? null : fleeE.id === trap.wrapId && trap.wrapFrac >= 0.25 ? trap.escape
      : Math.atan2(me.yy - fleeE.bcy, me.xx - fleeE.bcx);
    // every wrap so far started with a much bigger snake's head getting close: keep those heads at a distance
    let bx = 0, by = 0;
    for (const h of world.heads) {
      if (h.len < myLen * 2 || h.len < myLen + 30 || h.dist > 800) continue;
      const away = Math.abs(angDiff(h.ang, Math.atan2(me.yy - h.y, me.xx - h.x))) > 2;
      const w = clamp(1 - (h.dist - 150) / 650, 0, 1) * (away ? 0.5 : 1);
      bx += (me.xx - h.x) / h.dist * w; by += (me.yy - h.y) / h.dist * w;
    }
    const bullyW = Math.min(1, Math.hypot(bx, by)) * CFG.bullyW;
    const bullyAng = bullyW > 3 ? Math.atan2(by, bx) : null;
    const defensive = crowded || trapped || (pressed && bigWrap) || !!fleeE;

    let chaser = null;
    if (state.attack && !trapped && crowd <= 2) {
      for (const h of world.heads) {
        if (h.dist > CFG.counterRange || h.dist < 40) continue;
        const aimOff = Math.abs(angDiff(h.wang, Math.atan2(me.yy - h.y, me.xx - h.x)));
        const rel = angDiff(Math.atan2(h.y - me.yy, h.x - me.xx), me.ang);
        if (aimOff < 0.6 && Math.abs(rel) > 0.6 && (!chaser || h.dist < chaser.h.dist)) chaser = { h, rel };
      }
    }

    // short intercepts only; boost only when normal speed can't make it (boosting burns length)
    const findCut = (range, maxTurn, onlyId) => {
      let icp = findIntercept(me, world, speed, range, maxTurn, onlyId);
      if (!icp && canBoost) { icp = findIntercept(me, world, boostSpeed, range, maxTurn, onlyId); if (icp) icp.boost = true; }
      return icp;
    };
    const hunting = myLen >= CFG.huntLen;
    // attacking (circling a small snake, chasing a cut) keeps us busy in one spot: exactly when a bigger
    // snake coils around both of us (live death). only hunt with no bigger snake around
    const bigNear = world.heads.some((h) => h.len > myLen * 1.2 && h.dist < 1500);
    const calm = !trapped && !pressed && !bigNear && !fleeE && threat <= 1 && now - state.lastDangerT > CFG.attackCooldown * 1000;
    let attack = null;
    if (chaser) {
      state.encircle = null;
      const icp = findCut(CFG.counterRange, Math.PI, chaser.h.id);
      attack = {
        kind: 'counter', id: chaser.h.id, w: CFG.counterW, spin: chaser.rel > 0 ? 1 : -1, boost: !!(icp && icp.boost),
        b: icp ? icp.b : null, x: icp ? icp.x : chaser.h.x, y: icp ? icp.y : chaser.h.y,
      };
      world.ignoreRiskId = chaser.h.id;
    } else if (!calm || !state.attack) state.encircle = null;
    else {
      const enc = encircleTarget(me, world);
      // weight by what the kill drops (live: 136s of circling small snakes for 1 kill lost to plain feeding)
      if (enc) attack = { kind: 'encircle', b: enc.b, x: enc.x, y: enc.y, w: Math.min(CFG.encircleW, 1.5 * enc.len), R: enc.R, id: enc.id };
      else if (hunting) {
        const icp = findCut(900);
        if (icp) attack = { kind: 'cutoff', b: icp.b, x: icp.x, y: icp.y, w: CFG.attackW, id: icp.e.id, boost: !!icp.boost };
      }
      if (attack && crowd <= 1) world.ignoreRiskId = attack.id;
    }

    const goal = findFoodGoal(me, world, trap, turnR, speed, omega, boostSpeed);
    state.lastGoal = goal;
    const jackpot = !!goal && goal.sum >= CFG.jackpot;
    const goalW = goal ? clamp(goal.sum / CFG.goalDiv, 4, CFG.goalMaxW) * (closed ? 0.05 : fleeE || trapped ? 0.15 : defensive ? (jackpot ? 0.7 : 0.3) : 1) : 0;

    // fully enclosed, no way out: live, it wandered after food and the farthest wall until the tightening
    // ring touched it. Spinning tight round the middle of the pocket holds the smallest space, and the
    // encircler can't cut into it without running into our body. Out again as soon as a gap opens.
    const pOff = Math.hypot(trap.pocket.dx, trap.pocket.dy), pAng = Math.atan2(trap.pocket.dy, trap.pocket.dx);
    // each spin direction scores by how near the pocket centre its turning circle sits; the direction we
    // already spin in gets a little extra so we don't flip back and forth
    const holdB = (s) => {
      const n = me.ang + Math.PI / 2;
      const off = Math.hypot(trap.pocket.dx - s * Math.cos(n) * turnR, trap.pocket.dy - s * Math.sin(n) * turnR);
      return CFG.holdW * clamp(1 - off / (3 * turnR), 0.3, 1) + (s === state.coilSide ? 10 : 0);
    };
    let coil = null;
    if (crowded && !trapped && myLen >= CFG.coilLen) {
      if (!state.coilSide) state.coilSide = Math.random() < 0.5 ? 1 : -1;
      coil = state.coilSide;
    } else if (!closed) state.coilSide = 0;   // enclosed: keeps the spin direction picked last tick

    const cands = [];
    for (let i = 0; i < CFG.candidates; i++) cands.push({ target: angNorm(me.ang + (i / CFG.candidates) * TAU - Math.PI) });
    cands.push({ spin: 1 }, { spin: -1 });
    if (attack && attack.b !== null) cands.push({ target: attack.b });
    if (goal) cands.push({ target: goal.b });
    if (trapped) cands.push({ target: trap.escape });
    if (state.lastTarget !== null) cands.push({ target: state.lastTarget });

    const foodMul = trapped ? 0.1 : coil ? 0.2 : fleeE ? 0.3 : 1;
    const openW = threat || defensive ? 12 : 4;
    const spaceW = CFG.spaceW * (pressed || trapped || threat || fleeE ? 3 : 1);

    // noHold: a plan that only starts spinning after its first leg (we only ever run the first leg)
    function evaluate(sim, dir, spin, noHold) {
      const safe = sim.tHit >= curHorizon;
      if (!safe) return { safe, score: -1000 + sim.tHit * 100 + sim.minGap * 0.01 - sim.risk * 10 };
      const food = foodScore(me, world, dir, turnR) * foodMul * CFG.foodLocalW;
      const open = clamp(sim.minGap / 250, 0, 1);
      const keep = state.lastTarget === null || spin ? 0 : Math.cos(angDiff(dir, state.lastTarget));
      let att = 0;
      if (attack && sim.minGap > CFG.attackGap) {
        if (!spin && attack.b !== null) att = attack.w * gauss(angDiff(dir, attack.b), 0.22);
        else if (spin && attack.kind === 'counter' && spin === attack.spin) att = attack.w * 0.7;
      }
      const gb = goal && !spin ? goalW * gauss(angDiff(dir, goal.b), 0.25) : 0;
      // enclosed: no escape heading exists and "away from the hunter" points into its ring
      const esc = (trapped || pressed) && !spin && !closed ? (trapped ? 150 : bigWrap ? 100 : 60) * gauss(angDiff(dir, trap.escape), 0.25) : 0;
      const space = spaceW * rayAt(trap, dir) / CFG.trapRange;
      const flee = closed || spin ? 0 : (fleeAng !== null ? CFG.fleeW * Math.cos(angDiff(dir, fleeAng)) : 0) +
        (bullyAng !== null ? bullyW * Math.cos(angDiff(dir, bullyAng)) : 0);
      // enclosed and off-centre: head for the middle first (the spin bonus shrinks while we're far out)
      const toMid = closed && !spin ? CFG.holdW * 0.7 * clamp(pOff / (2 * turnR), 0, 1) * Math.cos(angDiff(dir, pAng)) : 0;
      const cb = closed && spin ? (noHold ? 0 : holdB(spin)) : coil && spin === coil ? 40 : 0;
      const spinCost = spin && !coil && !closed ? 6 : 0;
      const riskW = jackpot && gb > goalW * 0.5 ? CFG.riskWeight * 0.6 : CFG.riskWeight;
      return { safe, score: food + gb + att + esc + space + flee + toMid + cb + openW * open + CFG.keepW * keep - spinCost - sim.risk * riskW };
    }

    // tiers: strict (survives the enemy's worst-case moves) > safe (survives its likely moves) > any
    let bestStrict = null, bestSafe = null, bestAny = null;
    const results = [];
    const consider = (r) => {
      results.push(r);
      if (r.safe && !r.sim.soft && (!bestStrict || r.score > bestStrict.score)) bestStrict = r;
      if (r.safe && (!bestSafe || r.score > bestSafe.score)) bestSafe = r;
      if (!bestAny || r.score > bestAny.score) bestAny = r;
    };
    for (const cand of cands) {
      const sim = simulate(me, world, cand, speed, omega, state.overlay);
      const dir = cand.spin ? angNorm(me.ang + cand.spin * 1.2) : cand.target;
      const ev = evaluate(sim, dir, cand.spin);
      consider({ cand, dir, sim, safe: ev.safe, score: ev.score });
    }

    // Trapped: bodies are modelled as standing still and we only look ~2 s ahead, so a closing ring
    // looks safe to stay inside forever. Getting out is the goal: score every route by how far it gets
    // through the open side of the ring, at normal and at boost speed, and take the best one.
    let breakout = null;
    if (trapped && !closed) {
      const N = trap.hit.length;
      const progress = (sim) => {
        if (sim.tHit < curHorizon) return 0;
        const dx = sim.x - me.xx, dy = sim.y - me.yy;
        const ray = rayAt(trap, Math.atan2(dy, dx));
        if (ray < CFG.trapNear) return 0;
        // with a way out that clears the whole range, ending up anywhere else is still inside the ring
        return Math.min(1, Math.hypot(dx, dy) / (trap.ringR * 1.3)) * (trap.farOut && ray < CFG.trapRange ? 0.3 : 1);
      };
      // a narrow gap is closing: arriving sooner matters more than the length boosting costs
      const hurry = clamp(1 - trap.gapWidth / 1.6, 0, 1);
      let bestN = null, bestB = null;
      const tryOut = (cand, sp, boosted) => {
        const sim = simulate(me, world, cand, sp, omega, state.overlay);
        const p = progress(sim);
        if (p <= 0) return;
        const ev = evaluate(sim, cand.target, 0);
        const stick = state.breakDir === null ? 0 : CFG.breakStick * gauss(angDiff(cand.target, state.breakDir), 0.5);
        const score = ev.score + CFG.breakoutW * p + stick + (boosted ? 40 * hurry - 10 : 0) - (sim.soft ? 60 : 0);
        const r = { cand, dir: cand.target, sim, safe: true, score, boosted, progress: p };
        results.push(r);
        if (boosted) { if (!bestB || score > bestB.score) bestB = r; } else if (!bestN || score > bestN.score) bestN = r;
      };
      // only aim at or beside open rays: aiming into the ring wall can't get out
      const open = (i) => trap.hit[(i + N) % N] >= CFG.trapNear;
      for (let i = 0; i < N; i++) {
        if (!open(i) && !open(i - 2) && !open(i + 2)) continue;
        const cand = { target: angNorm((i / N) * TAU) };
        tryOut(cand, speed, false);
        if (canBoost) tryOut(cand, boostSpeed, true);
      }
      // boost only when the gap is closing or normal speed can't make it: boosted runs always
      // "progress" further, so comparing scores alone would burn length on every breakout
      const nOk = bestN && bestN.progress >= 0.25;
      if (nOk) breakout = bestN;
      // a snake wrapping us is actively closing the gap: speed wins there even when the gap still looks wide
      if (bestB && bestB.progress >= 0.25 && (!nOk || ((hurry > 0 || wrapped) && bestB.score > bestN.score))) breakout = bestB;
    }
    state.breakDir = breakout ? breakout.dir : null;

    // Two-stage search: swerve A then B for tight situations
    const tight = !breakout && (!bestStrict || threat > 0 || defensive || bestStrict.sim.minGap < 60);
    state.deep = false;
    if (tight) {
      state.deep = true;
      const switchK = Math.round(CFG.switchTime / CFG.simDt);
      const firsts = [{ spin: 1 }, { spin: -1 }];
      for (let i = 0; i < 16; i++) firsts.push({ target: angNorm(me.ang + (i / 16) * TAU - Math.PI) });
      const focus = trapped ? trap.escape : (bestStrict || bestSafe || bestAny).dir;
      firsts.sort((p, q) => (p.spin ? 0.5 : Math.abs(angDiff(p.target, focus))) - (q.spin ? 0.5 : Math.abs(angDiff(q.target, focus))));
      for (const f of firsts) {
        if (performance.now() - now > CFG.thinkBudgetMs) break;
        const pre = simulate(me, world, f, speed, omega, false, null, switchK);
        if (pre.tHit !== Infinity) continue;
        const seconds = [{ spin: 1 }, { spin: -1 }];
        for (let j = 0; j < 10; j++) seconds.push({ target: angNorm(pre.a + (j / 10) * TAU - Math.PI) });
        if (trapped) seconds.push({ target: trap.escape });
        if (goal) seconds.push({ target: goal.b });
        for (const s of seconds) {
          const sim = simulate(me, world, s, speed, omega, false, pre);
          const dir = s.spin ? angNorm(pre.a + s.spin * 1.2) : s.target;
          const ev = evaluate(sim, dir, s.spin, f.spin !== s.spin);
          consider({ cand: f, then: s, pre, dir, sim, safe: ev.safe, score: ev.score - 2 });
        }
      }
    }

    let choice = breakout || bestStrict || bestSafe || bestAny;
    if (choice.then && state.overlay) {
      const pre = simulate(me, world, choice.cand, speed, omega, true, null, Math.round(CFG.switchTime / CFG.simDt));
      choice.sim = Object.assign({}, choice.sim, { path: simulate(me, world, choice.then, speed, omega, true, pre).path });
    }
    if (closed && choice.cand.spin) state.coilSide = choice.cand.spin;
    let mode = 'evade';
    const near = (a, b, tol) => b !== null && b !== undefined && Math.abs(angDiff(a, b)) < tol;
    if (breakout) mode = 'breakout';
    else if (bestSafe) {
      if (attack && attack.kind === 'counter' && (choice.cand.spin === attack.spin || near(choice.dir, attack.b, 0.4))) mode = 'counter';
      else if (choice.cand.spin && !choice.then) mode = closed ? 'hold' : coil ? 'coil' : 'spin';
      else if (trapped && near(choice.dir, trap.escape, 0.45)) mode = 'breakout';
      else if (attack && near(choice.dir, attack.b, 0.35)) mode = attack.kind;
      else if (choice.sim.risk > 0.05 || threat) mode = 'dodge';
      else if (goal && goal.sum > 30 && near(choice.dir, goal.b, 0.35)) mode = 'feast';
      else mode = 'feed';
    }

    const simBoost = (r) => {
      if (!r.then) return simulate(me, world, r.cand, boostSpeed, omega, false);
      const pre = simulate(me, world, r.cand, boostSpeed, omega, false, null, Math.round(CFG.switchTime / CFG.simDt));
      return pre.tHit !== Infinity ? pre : simulate(me, world, r.then, boostSpeed, omega, false, pre);
    };

    // ---- boost logic: escape, attack, and food racing ----
    let boost = false;
    if (canBoost) {
      if (breakout) boost = breakout.boosted;
      else if (!bestSafe) {
        let bestB = null;
        for (const r of results) {
          if (r.sim.tHit < curHorizon * 0.15) continue;
          const sb = simBoost(r);
          const val = sb.tHit - sb.risk * 0.2;
          if (sb.tHit > r.sim.tHit + 0.05 && (!bestB || val > bestB.val)) bestB = { r, sb, val };
        }
        if (bestB) { choice = bestB.r; boost = true; mode = 'escape'; }
      } else {
        const aligned = (b) => near(me.ang, b, 0.6);
        // boosting burns length for the whole trip: only worth it when the pile pays for that,
        // or when a rival takes it unless we boost
        const boostCost = goal ? (goal.d / boostSpeed) * CFG.boostCostPerSec : Infinity;
        // uncontested food will still be there: boosting only trades length for time (measured ~break-even).
        // boost only to win a race, assuming we only get half the pile
        const foodWorthBoost = goal && goal.race && goal.d > 80 && goal.sum * 0.5 > CFG.boostFoodMin + boostCost;

        if ((mode === 'cutoff' || mode === 'counter') && attack.boost && aligned(attack.b)) boost = true;
        else if (mode === 'feast' && foodWorthBoost && near(me.ang, goal.b, jackpot ? 0.9 : 0.6)) boost = true;
        else if ((choice.sim.soft || choice.sim.minGap < 40) && !choice.cand.spin) {
          // in reach of an enemy's possible moves: boost if that gets us clear
          const sb = simBoost(choice);
          if (sb.tHit >= curHorizon && ((!sb.soft && choice.sim.soft) || sb.risk < choice.sim.risk * 0.7 || sb.minGap > choice.sim.minGap + 15)) {
            boost = true; mode = 'dodge';
          }
        }
        if (boost && mode !== 'dodge') {
          // never let boosting turn a safe plan into a riskier one
          const sb = simBoost(choice);
          if (sb.tHit < curHorizon || (sb.soft && !choice.sim.soft) || sb.risk > choice.sim.risk + 0.05) boost = false;
        }
      }
    }

    if (mode === 'evade' || mode === 'escape' || mode === 'breakout' || (mode === 'dodge' && choice.sim.risk > 0.05)) state.lastDangerT = now;
    let nearest = Infinity;
    for (const h of world.heads) if (h.dist < nearest) nearest = h.dist;
    state.snap = { t: now, len: scoreOf(me), mode, boost, crowd, threat, trap: +trap.coverage.toFixed(2), wrap: +trap.wrapFrac.toFixed(2),
      bend: wrapE ? +wrapE.bend.toFixed(1) : 0, trapped, pressed, flee: !!fleeE,
      safe: !!bestSafe, deep: state.deep, nearest: Math.round(nearest),
      bodyGap: Math.round(world.grid.gap(me.xx, me.yy, bodyRadius(me), 0)),
      edge: Math.round(world.edgeR - Math.hypot(me.xx - world.cx, me.yy - world.cy)) };
    state.snaps.push(state.snap);
    while (state.snaps.length && now - state.snaps[0].t > 2000) state.snaps.shift();
    state.debug = { world, results, choice, attack, goal, trap: trapped ? trap : null };
    state.mode = mode;
    state.tier = !choice.sim || choice.sim.tHit < curHorizon ? 'NONE' : choice.sim.soft ? 'basic' : 'strict';
    state.snap.tier = state.tier;
    const steerAng = choice.cand.spin ? angNorm(me.ang + choice.cand.spin * 2.6) : choice.cand.target;
    return { target: steerAng, keepTarget: choice.cand.spin ? null : choice.cand.target, boost };
  }

  // ---------------------------------------------------------------- control
  function steer(angle, boost) {
    window.xm = Math.cos(angle) * 250;
    window.ym = Math.sin(angle) * 250;
    if (state.cmdAng === null || Math.abs(angDiff(angle, state.cmdAng)) > 0.15) {
      state.cmdAng = angle; state.cmdT = performance.now(); state.cmdPending = true;
    }
    if (boost !== state.boosting) {
      try { window.setAcceleration(boost ? 1 : 0); } catch (e) {}
      state.boosting = boost;
    }
    if (performance.now() - lastRafT > 60) sendDirect(angle, boost);
  }

  let lastDirectT = 0, lastDirectBoostT = 0, directBoost = null;
  function sendDirect(angle, boost) {
    const sock = window.ws;
    if (!sock || sock.readyState !== 1 || !(window.protocol_version >= 5)) return;
    const now = performance.now();
    try {
      if (now - lastDirectT >= 33) {
        let a = angle % TAU; if (a < 0) a += TAU;
        const sang = Math.floor((250 + 1) * a / TAU) & 255;
        if (sang !== window.lsang) {
          sock.send(new Uint8Array([sang]).buffer);
          // must use the game's own clock: a Date.now() value here makes the game's
          // "ctm - last_e_mtm > 33" check fail forever and freezes steering
          window.lsang = sang; window.lsxm = window.xm; window.lsym = window.ym;
          window.last_e_mtm = window.timeObj ? window.timeObj.now() : performance.now();
          lastDirectT = now;
        }
      }
      if (directBoost !== boost && now - lastDirectBoostT >= 50) {
        sock.send(new Uint8Array([boost ? 253 : 254]));
        if (window.slither) window.slither.md = boost;
        directBoost = boost; lastDirectBoostT = now;
      }
    } catch (e) {}
  }

  function measureLag(me) {
    if (!state.cmdPending || typeof me.wang !== 'number') return;
    const el = (performance.now() - state.cmdT) / 1000;
    if (el > 1) { state.cmdPending = false; return; }
    if (Math.abs(angDiff(me.wang, state.cmdAng)) < 0.06) {
      state.cmdPending = false;
      if (el > 0.005) state.lat = clamp(state.lat * 0.85 + el * 0.15, 0.02, 0.4);
    }
  }

  let origMouse = null;
  function guardedMouse(e) {
    if (state.enabled && window.playing) return;
    if (origMouse) return origMouse.call(this, e);
  }
  function guardMouse() {
    if (window.onmousemove !== guardedMouse) { origMouse = window.onmousemove; window.onmousemove = guardedMouse; }
  }
  function blockMouseDown(e) {
    if (state.enabled && window.playing && e.target && e.target.tagName === 'CANVAS') e.stopImmediatePropagation();
  }
  window.addEventListener('mousedown', blockMouseDown, true);
  window.addEventListener('mouseup', blockMouseDown, true);

  function tryRespawn() {
    if (!state.respawn || window.playing || window.connecting || window.want_play) return;
    const now = performance.now();
    if (now - state.diedAt < 2500 || now - state.lastRespawnTry < 3000) return;
    state.lastRespawnTry = now;
    try {
      const btn = window.play_btn;
      if (btn && btn.elem && typeof btn.elem.onclick === 'function') btn.elem.onclick();
    } catch (e) {}
  }

  // ---------------------------------------------------------------- overlay + HUD
  const canvas = document.createElement('canvas');
  canvas.style.cssText = 'position:fixed;left:0;top:0;width:100vw;height:100vh;pointer-events:none;z-index:9999;';
  document.body.appendChild(canvas);
  const ctx = canvas.getContext('2d');
  const hud = document.createElement('div');
  hud.style.cssText = 'position:fixed;left:8px;top:8px;z-index:10000;font:12px/1.45 monospace;color:#cfe;background:rgba(0,0,0,.6);padding:6px 9px;border-radius:6px;user-select:none;';
  const hudText = document.createElement('div');
  hudText.style.whiteSpace = 'pre';
  hud.appendChild(hudText);
  const hudBtns = document.createElement('div');
  hudBtns.style.cssText = 'display:flex;flex-wrap:wrap;gap:4px;margin-top:5px;max-width:240px;';
  hud.appendChild(hudBtns);
  const TOGGLES = [['enabled', 'Bot', 't'], ['attack', 'Attack', 'a'], ['boost', 'Boost', 'b'], ['respawn', 'Respawn', 'r'], ['overlay', 'Overlay', 'o']];
  const btnEls = {};
  for (const [key, label, hot] of TOGGLES) {
    const b = document.createElement('button');
    b.type = 'button';
    b.style.cssText = 'font:11px monospace;padding:2px 6px;border-radius:4px;border:1px solid #567;cursor:pointer;';
    b.addEventListener('mousedown', (e) => e.stopPropagation(), true);
    b.addEventListener('click', (e) => { e.stopPropagation(); toggle(hot); b.blur(); });
    btnEls[key] = { b, label, hot };
    hudBtns.appendChild(b);
  }
  document.body.appendChild(hud);

  function w2s(x, y) {
    const g = window.gsc || 1;
    return [(window.ww || innerWidth) / 2 + (x - window.view_xx) * g, (window.hh || innerHeight) / 2 + (y - window.view_yy) * g];
  }
  function strokePath(pts, color, width) {
    ctx.beginPath();
    pts.forEach(([x, y], i) => { const [sx, sy] = w2s(x, y); i ? ctx.lineTo(sx, sy) : ctx.moveTo(sx, sy); });
    ctx.strokeStyle = color; ctx.lineWidth = width; ctx.stroke();
  }
  function strokeArr(arr, color, width) {
    ctx.beginPath();
    for (let k = 0; k < arr.length; k += 2) { const [sx, sy] = w2s(arr[k], arr[k + 1]); k ? ctx.lineTo(sx, sy) : ctx.moveTo(sx, sy); }
    ctx.strokeStyle = color; ctx.lineWidth = width; ctx.stroke();
  }

  function drawOverlay() {
    const dpr = window.devicePixelRatio || 1;
    const W = innerWidth, H = innerHeight;
    if (canvas.width !== Math.round(W * dpr) || canvas.height !== Math.round(H * dpr)) {
      canvas.width = Math.round(W * dpr); canvas.height = Math.round(H * dpr);
    }
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    ctx.clearRect(0, 0, W, H);
    const d = state.debug;
    if (!state.overlay || !state.enabled || !d || !window.playing || !window.slither) return;
    const g = window.gsc || 1;

    for (const r of d.results) {
      if (r.sim.path) strokePath(r.sim.path, r.safe ? (r.sim.risk > 0.05 ? 'rgba(255,200,60,0.22)' : 'rgba(80,255,140,0.16)') : 'rgba(255,70,70,0.3)', 1);
    }
    if (d.choice && d.choice.sim.path) strokePath(d.choice.sim.path, state.boosting ? '#ffd23f' : '#ffffff', 3);

    for (const h of d.world.heads) {
      if (h.dist > 2400) continue;
      strokeArr(h.main, 'rgba(255,80,80,0.9)', 2);
      if (h.left) { strokeArr(h.left, 'rgba(255,80,80,0.25)', 1); strokeArr(h.right, 'rgba(255,80,80,0.25)', 1); }
      if (h.lunge) strokeArr(h.lunge, 'rgba(255,150,0,0.35)', 1);
      const [sx, sy] = w2s(h.x, h.y);
      ctx.beginPath(); ctx.arc(sx, sy, (h.r + CFG.headMargin) * g, 0, TAU);
      ctx.strokeStyle = 'rgba(255,90,90,0.5)'; ctx.lineWidth = 1; ctx.stroke();
    }
    if (d.attack) {
      const [ax, ay] = w2s(d.attack.x, d.attack.y);
      ctx.strokeStyle = d.attack.kind === 'encircle' ? '#c77dff' : '#ff9f1c'; ctx.lineWidth = 2; ctx.beginPath();
      if (d.attack.kind === 'encircle') ctx.arc(ax, ay, d.attack.R * g, 0, TAU);
      else { ctx.moveTo(ax - 10, ay - 10); ctx.lineTo(ax + 10, ay + 10); ctx.moveTo(ax + 10, ay - 10); ctx.lineTo(ax - 10, ay + 10); }
      ctx.stroke();
    }
    if (d.goal) {
      const [gx, gy] = w2s(d.goal.x, d.goal.y);
      ctx.beginPath(); ctx.arc(gx, gy, 14, 0, TAU); ctx.strokeStyle = '#4cc9f0'; ctx.lineWidth = 2; ctx.stroke();
      // draw line from head to goal
      const me = window.slither;
      if (me) {
        const [hx, hy] = w2s(me.xx, me.yy);
        ctx.beginPath(); ctx.moveTo(hx, hy); ctx.lineTo(gx, gy);
        ctx.strokeStyle = 'rgba(76,201,240,0.3)'; ctx.lineWidth = 1; ctx.stroke();
      }
    }
    if (d.trap) {
      const me = window.slither;
      const [hx, hy] = w2s(me.xx, me.yy);
      const [ex, ey] = w2s(me.xx + Math.cos(d.trap.escape) * 400, me.yy + Math.sin(d.trap.escape) * 400);
      ctx.beginPath(); ctx.moveTo(hx, hy); ctx.lineTo(ex, ey); ctx.strokeStyle = '#ff2bd6'; ctx.lineWidth = 4; ctx.stroke();
    }
    const [cx, cy] = w2s(d.world.cx, d.world.cy);
    ctx.beginPath(); ctx.arc(cx, cy, d.world.edgeR * g, 0, TAU);
    ctx.strokeStyle = 'rgba(255,60,60,0.6)'; ctx.lineWidth = 2; ctx.stroke();
  }

  function drawHud() {
    const s = window.slither;
    hudText.textContent = [
      `SLITHER BOT v5  ${state.enabled ? 'RUNNING' : 'PAUSED'}`,
      `mode    ${window.playing ? state.mode : 'waiting'}${state.boosting ? ' +boost' : ''}${state.deep ? ' (deep)' : ''}`,
      `safety  ${window.playing ? state.tier : '-'}`,
      `score   ${s && window.playing ? scoreOf(s) : '-'}   kills ${s ? s.kill_count || 0 : '-'}`,
      `best    ${state.best}   total kills ${state.killsTotal}`,
      `deaths  ${state.deaths}   avg life ${state.lives ? Math.round(state.lifeSum / state.lives) + 's' : '-'}`,
      `think   ${state.decideMs.toFixed(1)}ms  lag ${Math.round(state.lat * 1000)}ms  fps ${state.fps}`,
    ].join('\n');
    for (const key in btnEls) {
      const { b, label, hot } = btnEls[key];
      const on = !!state[key];
      b.textContent = `${label} ${on ? 'ON' : 'OFF'} [${hot.toUpperCase()}]`;
      b.style.background = on ? '#1f6f43' : '#5a2330';
      b.style.color = '#fff';
    }
  }

  function toggle(k) {
    if (k === 't') { state.enabled = !state.enabled; if (!state.enabled) steer(state.lastTarget || 0, false); }
    else if (k === 'o') state.overlay = !state.overlay;
    else if (k === 'a') state.attack = !state.attack;
    else if (k === 'b') state.boost = !state.boost;
    else if (k === 'r') state.respawn = !state.respawn;
    else return false;
    drawHud();
    return true;
  }

  function onKey(e) {
    const tag = e.target && e.target.tagName;
    if ((tag === 'INPUT' || tag === 'TEXTAREA') && !window.playing) return;
    if (e.ctrlKey || e.metaKey || e.altKey) return;
    toggle((e.key || '').toLowerCase());
  }
  window.addEventListener('keydown', onKey, true);

  // ---------------------------------------------------------------- main loop
  let raf = 0, alive = true, lastRafT = performance.now(), lastTickT = 0;
  function loop() {
    if (!alive) return;
    raf = requestAnimationFrame(loop);
    lastRafT = performance.now();
    tick(true);
  }
  let ticker = null;
  try {
    const url = URL.createObjectURL(new Blob(['setInterval(function(){postMessage(0)},16)'], { type: 'text/javascript' }));
    ticker = new Worker(url);
    ticker.onmessage = () => { if (alive && performance.now() - lastRafT > 30) tick(false); };
  } catch (e) { ticker = null; }

  function tick(fromRaf) {
    const now = performance.now();
    if (now - lastTickT < 10) { if (fromRaf) drawOverlay(); return; }
    lastTickT = now;
    state.frames++;
    if (now - state.fpsT > 1000) { state.fps = state.frames; state.frames = 0; state.fpsT = now; }
    try {
      guardMouse();
      const me = window.slither;
      if (window.playing && me && me.pts && !(me.dead_amt > 0)) {
        if (!state.wasPlaying) { state.spawnT = now; state.lastKills = 0; }
        // self-heal: a send timestamp from the future would block the game's steering sends
        if (window.timeObj && window.last_e_mtm > window.timeObj.now() + 1000) window.last_e_mtm = 0;
        state.wasPlaying = true;
        const kc = me.kill_count || 0;
        if (kc > state.lastKills) { state.killsTotal += kc - state.lastKills; state.lastKills = kc; }
        measureLag(me);
        state.lastScore = scoreOf(me);
        if (state.lastScore > state.best) {
          state.best = state.lastScore;
          try { localStorage.setItem('slitherBot.best', String(state.best)); } catch (e) {}
        }
        if (state.enabled) {
          const t0 = performance.now();
          const { target, keepTarget, boost } = decide(me);
          state.decideMs = state.decideMs * 0.9 + (performance.now() - t0) * 0.1;
          state.lastTarget = keepTarget;
          steer(target, boost);
        }
      } else {
        if (state.wasPlaying) {
          const life = (now - state.spawnT) / 1000;
          state.lives++; state.lifeSum += life;
          if (state.snaps.length) {
            const last = state.snaps[state.snaps.length - 1];
            const before = state.snaps.find((s) => last.t - s.t < 400) || last;
            state.deathLog.push({ lifeSec: Math.round(life), before, last });
            if (state.deathLog.length > 30) state.deathLog.shift();
          }
          state.snaps = [];
          state.wasPlaying = false; state.deaths++; state.diedAt = now;
          state.boosting = false; state.lastTarget = null; state.encircle = null; state.lastGoal = null;
          state.debug = null; state.trap = null; state.coilSide = 0; state.flee = null; state.breakDir = null;
        }
        if (state.enabled) tryRespawn();
      }
      if (fromRaf) drawOverlay();
      if (state.frames % 10 === 0) drawHud();
    } catch (err) {
      console.error('[slither-bot]', err);
    }
  }
  loop();

  window.__slitherBot = {
    state, CFG,
    destroy() {
      alive = false;
      cancelAnimationFrame(raf);
      if (ticker) ticker.terminate();
      window.removeEventListener('keydown', onKey, true);
      window.removeEventListener('mousedown', blockMouseDown, true);
      window.removeEventListener('mouseup', blockMouseDown, true);
      if (window.onmousemove === guardedMouse) window.onmousemove = origMouse;
      try { window.setAcceleration(0); } catch (e) {}
      canvas.remove(); hud.remove();
    },
  };
  console.log('[slither-bot] v5 loaded. Keys: T bot, O overlay, A attack, B boost, R respawn');
})();
