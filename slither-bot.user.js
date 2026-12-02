// ==UserScript==
// @name         Slither Bot
// @namespace    slither-bot
// @version      4.0.0
// @description  Autonomous slither.io bot that runs inside the game page. Feeds, dodges, escapes traps, cuts off and encircles enemies.
// @match        *://slither.io/*
// @match        *://www.slither.io/*
// @run-at       document-idle
// @grant        none
// ==/UserScript==

/*
 * Runs inside the game page only: reads the game's own state (window.slither, window.slithers,
 * window.foods, window.preys, map edge flux_grd around (grd, grd)) and steers by writing the
 * game's steering variables (xm, ym) and boost flag (setAcceleration). It never controls your
 * mouse or keyboard.
 *
 * Each frame:
 *  1. Spatial grid of enemy body segments. Enemy heads predicted along their real target
 *     direction (wang) plus worst-case left/right turns and a boosted lunge at us.
 *  2. ~70 manoeuvres simulated with our real turn rate and measured network lag:
 *     steer-to-angle for 64 angles, hard spins left/right, and special targets.
 *  3. Encirclement check: rays out to ~1400 units; if we are being surrounded, break out
 *     through the biggest gap, boosting.
 *  4. Safe manoeuvres scored by food clusters, kill opportunities, open space and risk.
 *  5. Boost to dodge attacks, break out of traps, finish cut-offs and race to food piles.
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
    candidates: 64,        // steer-to-angle manoeuvres per frame
    simDt: 0.05,           // seconds per simulation step
    horizon: 1.6,          // base look-ahead (s); grows with size
    maxHorizon: 2.4,
    viewRadius: 2600,      // enemy bodies considered
    foodRadius: 1600,      // food considered
    margin: 16,            // gap kept from bodies
    headMargin: 36,        // extra gap around predicted enemy heads
    headUncertainty: 0.25, // predicted head danger radius growth (fraction of travel)
    edgeMargin: 100,       // gap kept from the map edge
    unitsPerSp: 31.25,     // world units / s per unit of snake.sp
    turnPerSec: 4.125,     // rad / s at scang = spang = 1 (measured: matches game exactly)
    turnSafety: 0.97,
    latency: 0.08,         // starting guess for command lag (s); measured live
    boostSp: 13.5,         // snake.sp while boosting
    minBoostLen: 10,       // never boost when shorter than this
    huntLen: 20,           // start hunting kills at this many segments (aggressive)
    cutoffMaxTurn: 2.4,    // how sharp a turn it will make to cut someone off (rad)
    attackCooldown: 0.6,   // no attacks for this long (s) after being in danger
    attackGap: 30,         // attack paths must keep at least this much clearance
    switchTime: 0.45,      // two-stage plans switch manoeuvre after this long (s)
    thinkBudgetMs: 8,      // max time per frame spent on two-stage search
    counterRange: 900,     // snakes chasing us within this range get counter-attacked
    encircleLen: 55,       // try trapping smaller snakes at this many segments
    encircleRatio: 0.6,    // ...if they are smaller than this fraction of us
    crowdRadius: 700,      // enemy heads this close count as crowding
    crowdLimit: 3,         // more heads than this nearby: defend instead of attack
    coilLen: 80,           // in a crowd and at least this long: coil up as a shield
    trapRange: 2000,       // encirclement ray length
    trapCoverage: 0.5,     // fraction of blocked rays that counts as being surrounded
    encircleAlarm: 0.55,   // one snake curving around more than half of us = it's wrapping us: leave now
    riskWeight: 35,        // how much possible enemy moves (soft danger) are avoided
    attackW: 160,          // pull toward a cut-off when hunting
    counterW: 170,         // pull toward countering a chaser
    encircleW: 130,        // pull toward trapping a smaller snake
    foodLocalW: 0.5,       // weight of nearby small pellets
    goalDiv: 4,            // food pile pull = pile value / goalDiv ...
    goalMaxW: 250,         // ... capped at this
    jackpot: 300,          // pile value that counts as a jackpot (dead big snake): take more risk, boost
    dyingRadius: 2600,     // how far away a dying snake is noticed
    cellSize: 256,
  };

  const state = {
    enabled: true, overlay: true, attack: true, boost: true, respawn: true,
    lastTarget: null, boosting: false, mode: 'idle',
    encircle: null, coilSide: 0, trap: null, trapFrame: 0,
    lat: CFG.latency, cmdAng: null, cmdT: 0, cmdPending: false,
    lastDangerT: 0, edgeRate: 0, edgePrev: 0, edgeT: 0, deep: false, decideMs: 0,
    snap: null, snaps: [], deathLog: [], spawnT: 0, lifeSum: 0, lives: 0, killsTotal: 0, lastKills: 0,
    debug: null, deaths: 0, best: 0, lastScore: 0, wasPlaying: false,
    diedAt: 0, lastRespawnTry: 0, fps: 0, frames: 0, fpsT: performance.now(),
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
    // smallest (distance - required gap) to any body segment near (x, y)
    gap(x, y, myR, margin) {
      const c = this.cell;
      const cx = Math.floor(x / c), cy = Math.floor(y / c);
      let best = Infinity;
      for (let i = -1; i <= 1; i++) {
        for (let j = -1; j <= 1; j++) {
          const b = this.map.get(this.key(cx + i, cy + j));
          if (!b) continue;
          for (let n = 0; n < b.length; n++) {
            const s = b[n];
            const d = Math.sqrt(segDist2(x, y, s.ax, s.ay, s.bx, s.by)) - (s.r + myR + margin);
            if (d < best) best = d;
          }
        }
      }
      return best;
    }
    // id of a snake whose body overlaps a circle of radius myR at (x, y), or null
    hitId(x, y, myR) {
      const c = this.cell;
      const cx = Math.floor(x / c), cy = Math.floor(y / c);
      for (let i = -1; i <= 1; i++) {
        for (let j = -1; j <= 1; j++) {
          const b = this.map.get(this.key(cx + i, cy + j));
          if (!b) continue;
          for (let n = 0; n < b.length; n++) {
            const s = b[n];
            const rr = s.r + myR;
            if (segDist2(x, y, s.ax, s.ay, s.bx, s.by) < rr * rr) return s.sid;
          }
        }
      }
      return null;
    }
  }

  function buildWorld(me) {
    const grid = new Grid(CFG.cellSize);
    const heads = [], enemies = [], dyingFood = [];
    const mx = me.xx, my = me.yy;
    const R2 = CFG.viewRadius * CFG.viewRadius;
    const F2 = CFG.foodRadius * CFG.foodRadius;
    const list = window.slithers || [];

    for (let i = 0; i < list.length; i++) {
      const s = list[i];
      if (!s || s === me || s.id === me.id || !s.pts || !s.pts.length) continue;
      if (s.dead_amt > 0) {
        // dying snake: its body is about to become a pile of big food
        for (let k = 0; k < s.pts.length; k += 2) {
          const p = s.pts[k];
          const dx = p.xx - mx, dy = p.yy - my;
          if (dx * dx + dy * dy < CFG.dyingRadius * CFG.dyingRadius) dyingFood.push({ x: p.xx, y: p.yy, v: 20 * (s.sc || 1) });
        }
        continue;
      }
      const hdx = s.xx - mx, hdy = s.yy - my;
      const r = bodyRadius(s);
      const pts = s.pts;
      let any = hdx * hdx + hdy * hdy < R2 * 1.5;
      let px = null, py = null;
      for (let k = 0; k < pts.length; k++) {
        const p = pts[k];
        if (p.dying) { px = null; continue; }
        const dx = p.xx - mx, dy = p.yy - my;
        if (dx * dx + dy * dy < R2) {
          any = true;
          if (px !== null) grid.add({ ax: px, ay: py, bx: p.xx, by: p.yy, r, sid: s.id });
          else grid.add({ ax: p.xx, ay: p.yy, bx: p.xx, by: p.yy, r, sid: s.id });
        }
        px = p.xx; py = p.yy;
      }
      if (px !== null) grid.add({ ax: px, ay: py, bx: s.xx, by: s.yy, r: r + 2, sid: s.id });
      if (!any) continue;
      const e = {
        s, id: s.id, x: s.xx, y: s.yy, ang: s.ang,
        wang: typeof s.wang === 'number' ? s.wang : s.ang,
        v: (s.sp || 5.8) * CFG.unitsPerSp, om: turnRate(s), r,
        dist: Math.hypot(hdx, hdy), len: s.sct || pts.length, boosting: (s.sp || 0) > 7.5,
      };
      enemies.push(e);
      if (e.dist < 1800) heads.push(e);
    }

    const foods = [];
    const fl = window.foods || [];
    for (let i = 0; i < fl.length; i++) {
      const f = fl[i];
      if (!f || f.eaten) continue;
      const dx = f.xx - mx, dy = f.yy - my;
      const d2 = dx * dx + dy * dy;
      if (d2 > F2) continue;
      const sz = f.sz || 1;
      foods.push({ x: f.xx, y: f.yy, v: (sz * sz) / 6, d: Math.sqrt(d2), b: Math.atan2(dy, dx) });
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
      const d2 = dx * dx + dy * dy;
      if (d2 > F2) continue;
      const lead = 0.4 * (p.sp || 0) * CFG.unitsPerSp;
      const tx = p.xx + Math.cos(p.ang || 0) * lead, ty = p.yy + Math.sin(p.ang || 0) * lead;
      foods.push({ x: tx, y: ty, v: 40, d: Math.sqrt(d2), b: Math.atan2(ty - my, tx - mx) });
    }

    return {
      grid, heads, enemies, foods,
      cx: window.grd, cy: window.grd,
      edgeR: window.flux_grd || window.real_flux_grd || window.grd * 0.98,
    };
  }

  // Predict where each nearby enemy head can be at every simulation step.
  //   main : turning toward its actual target direction (hard danger)
  //   left/right : worst-case hard turns (soft danger)
  //   lunge : boosting straight at where we are going (soft danger, close enemies only)
  function predictHeads(me, world, steps) {
    const dt = CFG.simDt;
    const mySpeed = (me.sp || 5.8) * CFG.unitsPerSp;
    const aimX = me.xx + Math.cos(me.ang) * mySpeed * 0.5;
    const aimY = me.yy + Math.sin(me.ang) * mySpeed * 0.5;
    for (const e of world.heads) {
      const arc = (mode, v) => {
        const out = new Float64Array((steps + 1) * 2);
        let x = e.x, y = e.y, a = e.ang;
        const maxT = e.om * dt;
        out[0] = x; out[1] = y;
        for (let k = 1; k <= steps; k++) {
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
      e.left = e.dist < 1200 ? arc(1, e.v) : null;
      e.right = e.dist < 1200 ? arc(2, e.v) : null;
      e.lunge = e.dist < 700 ? arc(3, Math.max(e.v, CFG.boostSp * CFG.unitsPerSp)) : null;
    }
  }

  // Simulate a manoeuvre. cand = { target } steers to an absolute angle, { spin: ±1 } turns flat out.
  // Simulate a manoeuvre. cand = { target } steers to an absolute angle, { spin: ±1 } turns flat out.
  // `from` resumes a previous simulation's end state; `stopK` stops early (used for two-stage plans).
  function simulate(me, world, cand, speed, omega, wantPath, from, stopK) {
    const dt = CFG.simDt;
    const steps = Math.round(curHorizon / dt);
    const end = stopK || steps;
    const myR = bodyRadius(me);
    let x = me.xx, y = me.yy, a = me.ang, k0 = 0;
    let minGap = Infinity, risk = 0;
    let path = wantPath ? [[x, y]] : null;
    if (from) {
      x = from.x; y = from.y; a = from.a; k0 = from.k; minGap = from.minGap; risk = from.risk;
      if (wantPath && from.path) path = from.path.slice();
    }
    const edgeLimit = world.edgeR - myR - CFG.edgeMargin - world.edgeShrink;
    const maxTurn = omega * dt;
    const serverTarget = typeof me.wang === 'number' ? me.wang : me.ang;
    const hs = world.heads;
    const ignoreId = world.ignoreRiskId;

    for (let k = k0 + 1; k <= end; k++) {
      const t = k * dt;
      // until our new command reaches the server, the snake keeps steering toward its old target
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

      const ed = edgeLimit - Math.hypot(x - world.cx, y - world.cy);
      if (ed < 0) return { tHit: t, minGap: ed, risk, path };
      let g = ed + CFG.edgeMargin;

      const bg = world.grid.gap(x, y, myR, CFG.margin);
      if (bg < 0) return { tHit: t, minGap: bg, risk, path };
      if (bg < g) g = bg;

      const late = 1.3 - t / curHorizon;
      for (let i = 0; i < hs.length; i++) {
        const h = hs[i];
        const ix = k * 2, iy = ix + 1;
        const travel = h.v * t;
        const rr = h.r + myR + CFG.headMargin + Math.min(140, travel * CFG.headUncertainty);
        const d = Math.hypot(x - h.main[ix], y - h.main[iy]) - rr;
        if (d < 0) return { tHit: t, minGap: d, risk, path };
        if (d < g) g = d;
        if (h.id === ignoreId) continue; // our attack target: only its real path matters
        const rs = h.r + myR + CFG.margin;
        if (h.left) {
          if (Math.hypot(x - h.left[ix], y - h.left[iy]) < rs) risk += 0.6 * late * dt * 4;
          if (Math.hypot(x - h.right[ix], y - h.right[iy]) < rs) risk += 0.6 * late * dt * 4;
        }
        if (h.lunge && Math.hypot(x - h.lunge[ix], y - h.lunge[iy]) < rs) risk += late * dt * 4;
      }
      if (g < minGap) minGap = g;
    }
    return { tHit: end >= steps ? curHorizon : Infinity, minGap, risk, path, x, y, a, k: end };
  }

  // ---------------------------------------------------------------- perception: encirclement
  // Cast rays; if most directions are blocked by bodies/edge nearby, we are being trapped.
  function trapCheck(me, world) {
    const N = 48, step = 40;
    const myR = bodyRadius(me);
    const hit = new Array(N);
    const byId = new Map();
    let blocked = 0;
    for (let i = 0; i < N; i++) {
      const a = (i / N) * TAU;
      const ca = Math.cos(a), sa = Math.sin(a);
      let d = CFG.trapRange;
      for (let r = 60; r <= CFG.trapRange; r += step) {
        const x = me.xx + ca * r, y = me.yy + sa * r;
        if (Math.hypot(x - world.cx, y - world.cy) > world.edgeR - myR) { d = r; break; }
        const id = world.grid.hitId(x, y, myR);
        if (id !== null) { d = r; byId.set(id, (byId.get(id) || 0) + 1); break; }
      }
      hit[i] = d;
      if (d < CFG.trapRange) blocked++;
    }
    const coverage = blocked / N;
    // is one snake wrapping around us?
    let wrapId = null, wrapFrac = 0;
    for (const [id, n] of byId) if (n / N > wrapFrac) { wrapFrac = n / N; wrapId = id; }
    // biggest run of open rays (circular)
    let bestLen = 0, bestStart = -1;
    for (let i = 0; i < N; i++) {
      if (hit[i] < CFG.trapRange) continue;
      if (hit[(i - 1 + N) % N] >= CFG.trapRange && blocked < N) continue; // not a run start
      let len = 0;
      while (len < N && hit[(i + len) % N] >= CFG.trapRange) len++;
      if (len > bestLen) { bestLen = len; bestStart = i; }
    }
    let escape;
    if (bestLen > 0) escape = angNorm(((bestStart + (bestLen - 1) / 2) / N) * TAU);
    else {
      let far = 0;
      for (let i = 1; i < N; i++) if (hit[i] > hit[far]) far = i;
      escape = angNorm((far / N) * TAU);
    }
    const wrapping = wrapFrac >= CFG.encircleAlarm;
    return { coverage, escape, gapWidth: (bestLen / N) * TAU, hit, wrapId, wrapFrac, wrapping };
  }

  // ---------------------------------------------------------------- goals
  function foodScore(me, world, target, turnR) {
    let total = 0;
    const lx = Math.cos(me.ang - Math.PI / 2), ly = Math.sin(me.ang - Math.PI / 2);
    for (const f of world.foods) {
      if (f.d > 600) continue;
      const off = angDiff(f.b, target);
      if (off > 1.2 || off < -1.2) continue;
      let w = f.v * gauss(off, 0.3) / (1 + f.d / 180);
      if (Math.hypot(f.x - (me.xx + lx * turnR), f.y - (me.yy + ly * turnR)) < turnR * 0.85 ||
          Math.hypot(f.x - (me.xx - lx * turnR), f.y - (me.yy - ly * turnR)) < turnR * 0.85) w *= 0.1;
      total += w;
    }
    return total;
  }

  function findFoodGoal(me, world, turnR) {
    const C = 160;
    const cells = new Map();
    for (const f of world.foods) {
      const k = Math.floor(f.x / C) + ',' + Math.floor(f.y / C);
      let c = cells.get(k);
      if (!c) { c = { sum: 0, sx: 0, sy: 0 }; cells.set(k, c); }
      c.sum += f.v; c.sx += f.x * f.v; c.sy += f.y * f.v;
    }
    const lx = Math.cos(me.ang - Math.PI / 2), ly = Math.sin(me.ang - Math.PI / 2);
    let best = null;
    for (const [key, c0] of cells) {
      // value of a spot = everything in its 3x3 neighbourhood, so a long dead-snake trail counts as one pile
      const [kx, ky] = key.split(',').map(Number);
      const c = { sum: 0, sx: 0, sy: 0 };
      for (let i = -1; i <= 1; i++) for (let j = -1; j <= 1; j++) {
        const n = cells.get((kx + i) + ',' + (ky + j));
        if (n) { c.sum += n.sum; c.sx += n.sx; c.sy += n.sy; }
      }
      if (c0.sum * 4 < c.sum && c0.sum < 3) continue; // skip near-empty cells on a pile's fringe
      const x = c.sx / c.sum, y = c.sy / c.sum;
      const d = Math.hypot(x - me.xx, y - me.yy);
      if (Math.hypot(x - world.cx, y - world.cy) > world.edgeR - 150) continue;
      if (d < turnR * 2.2 &&
          (Math.hypot(x - (me.xx + lx * turnR), y - (me.yy + ly * turnR)) < turnR * 0.9 ||
           Math.hypot(x - (me.xx - lx * turnR), y - (me.yy - ly * turnR)) < turnR * 0.9)) continue;
      const b = Math.atan2(y - me.yy, x - me.xx);
      const value = c.sum / (1 + d / 600) / (1 + Math.abs(angDiff(b, me.ang)) * 0.25);
      if (!best || value > best.value) best = { x, y, b, d, sum: c.sum, value };
    }
    return best;
  }

  // A point in front of an enemy head we can reach first: crossing there makes it hit our body.
  function findIntercept(me, world, sp, range, maxTurn = CFG.cutoffMaxTurn, onlyId = null) {
    let best = null;
    for (const e of world.enemies) {
      if (onlyId !== null && e.id !== onlyId) continue;
      if (e.dist > range || e.dist < 60) continue;
      // no head-ons (except when countering a chaser, which by definition points at us)
      if (onlyId === null && Math.abs(angDiff(e.ang, Math.atan2(me.yy - e.y, me.xx - e.x))) < 0.35) continue;
      for (let t = 0.3; t <= 2.4; t += 0.15) {
        const px = e.x + Math.cos(e.ang) * e.v * t;
        const py = e.y + Math.sin(e.ang) * e.v * t;
        if (Math.hypot(px - world.cx, py - world.cy) > world.edgeR - 200) break;
        const our = Math.hypot(px - me.xx, py - me.yy) / sp + state.lat;
        const turn = Math.abs(angDiff(Math.atan2(py - me.yy, px - me.xx), me.ang));
        if (our + (e.boosting ? 0.6 : 0.35) < t && turn < maxTurn) {
          const ax = px + Math.cos(e.ang) * e.v * 0.25;
          const ay = py + Math.sin(e.ang) * e.v * 0.25;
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
        if (e.dist > 700 || e.len > myLen * CFG.encircleRatio) continue;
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
    return { b: Math.abs(angDiff(t1, me.ang)) < Math.abs(angDiff(t2, me.ang)) ? t1 : t2, x: cx, y: cy, R, id: cur.id };
  }

  // ---------------------------------------------------------------- decision
  function decide(me) {
    const world = buildWorld(me);
    const myLen = me.sct || me.pts.length;
    curHorizon = clamp(CFG.horizon + myLen / 400, CFG.horizon, CFG.maxHorizon);
    predictHeads(me, world, Math.round(curHorizon / CFG.simDt));
    const now = performance.now();

    // shrinking map edge: keep extra distance proportional to how fast it is closing in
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

    // threats
    let crowd = 0, threat = 0;
    for (const h of world.heads) {
      if (h.dist < CFG.crowdRadius) crowd++;
      if (h.dist < 600 && Math.abs(angDiff(h.ang, Math.atan2(me.yy - h.y, me.xx - h.x))) < 0.9) threat++;
    }
    const crowded = crowd > CFG.crowdLimit;
    // encirclement check every other frame (every frame once something is wrapping us)
    if (++state.trapFrame % 2 === 0 || !state.trap || state.trap.wrapping) state.trap = trapCheck(me, world);
    const trap = state.trap;
    const trapped = trap.coverage >= CFG.trapCoverage || trap.wrapping;
    const defensive = crowded || trapped;

    // a snake coming after us from behind / the side: counter-attack it
    // (wrap toward it or cut across its path so it runs into our body)
    let chaser = null;
    if (state.attack && !trapped && crowd <= 2) {
      for (const h of world.heads) {
        if (h.dist > CFG.counterRange || h.dist < 40) continue;
        const aimOff = Math.abs(angDiff(h.wang, Math.atan2(me.yy - h.y, me.xx - h.x)));
        const rel = angDiff(Math.atan2(h.y - me.yy, h.x - me.xx), me.ang);
        if (aimOff < 0.8 && Math.abs(rel) > 0.6 && (!chaser || h.dist < chaser.h.dist)) chaser = { h, rel };
      }
    }

    // attacks: counter chasers any time; other attacks only when calm
    const hunting = myLen >= CFG.huntLen;
    const calm = !defensive && threat === 0 && now - state.lastDangerT > CFG.attackCooldown * 1000;
    let attack = null;
    if (chaser) {
      state.encircle = null;
      const icp = findIntercept(me, world, canBoost ? boostSpeed : speed, CFG.counterRange, Math.PI, chaser.h.id);
      attack = {
        kind: 'counter', id: chaser.h.id, w: CFG.counterW, spin: chaser.rel > 0 ? 1 : -1,
        b: icp ? icp.b : null, x: icp ? icp.x : chaser.h.x, y: icp ? icp.y : chaser.h.y,
      };
      world.ignoreRiskId = chaser.h.id; // only its real steering can hurt us here
    } else if (!calm || !state.attack) state.encircle = null;
    else {
      const enc = encircleTarget(me, world);
      if (enc) attack = { kind: 'encircle', b: enc.b, x: enc.x, y: enc.y, w: CFG.encircleW, R: enc.R, id: enc.id };
      else {
        const icp = findIntercept(me, world, canBoost ? boostSpeed : speed, hunting ? 1500 : 800);
        if (icp) attack = { kind: 'cutoff', b: icp.b, x: icp.x, y: icp.y, w: hunting ? CFG.attackW : 40, id: icp.e.id };
      }
      // being in front of the target is the point of the attack: ignore its "could turn" risk,
      // but only when it is the only snake close by
      if (attack && crowd <= 1) world.ignoreRiskId = attack.id;
    }

    const goal = findFoodGoal(me, world, turnR);
    const jackpot = !!goal && goal.sum >= CFG.jackpot;
    const goalW = goal ? clamp(goal.sum / CFG.goalDiv, 4, CFG.goalMaxW) * (defensive ? (jackpot ? 0.7 : 0.3) : 1) : 0;

    let coil = null;
    if (crowded && !trapped && myLen >= CFG.coilLen) {
      if (!state.coilSide) state.coilSide = Math.random() < 0.5 ? 1 : -1;
      coil = state.coilSide;
    } else state.coilSide = 0;

    // manoeuvres
    const cands = [];
    for (let i = 0; i < CFG.candidates; i++) cands.push({ target: angNorm(me.ang + (i / CFG.candidates) * TAU - Math.PI) });
    cands.push({ spin: 1 }, { spin: -1 });
    if (attack && attack.b !== null) cands.push({ target: attack.b });
    if (goal) cands.push({ target: goal.b });
    if (trapped) cands.push({ target: trap.escape });
    if (state.lastTarget !== null) cands.push({ target: state.lastTarget });

    const foodMul = coil ? 0.2 : trapped ? 0.1 : 1;
    const openW = threat || defensive ? 12 : 4;

    // score one simulated manoeuvre; `dir` is the heading it settles on, `spin` whether it ends spinning
    function evaluate(sim, dir, spin) {
      const safe = sim.tHit >= curHorizon;
      if (!safe) return { safe, score: -1000 + sim.tHit * 100 + sim.minGap * 0.01 - sim.risk * 10 };
      const food = foodScore(me, world, dir, turnR) * foodMul * CFG.foodLocalW;
      const open = clamp(sim.minGap / 250, 0, 1);
      const keep = state.lastTarget === null || spin ? 0 : Math.cos(angDiff(dir, state.lastTarget));
      // attacks only pay off along paths that keep a real safety gap
      let att = 0;
      if (attack && sim.minGap > CFG.attackGap) {
        if (!spin && attack.b !== null) att = attack.w * gauss(angDiff(dir, attack.b), 0.22);
        else if (spin && attack.kind === 'counter' && spin === attack.spin) att = attack.w * 0.7; // wrap toward the chaser
      }
      const gb = goal && !spin ? goalW * gauss(angDiff(dir, goal.b), 0.25) : 0;
      const esc = trapped && !spin ? 150 * gauss(angDiff(dir, trap.escape), 0.25) : 0;
      const cb = coil && spin === coil ? 40 : 0;
      const spinCost = spin && !coil ? 6 : 0; // don't spin for no reason
      // going for a jackpot pile: accept more risk on the way
      const riskW = jackpot && gb > goalW * 0.5 ? CFG.riskWeight * 0.6 : CFG.riskWeight;
      return { safe, score: food + gb + att + esc + cb + openW * open + 1.5 * keep - spinCost - sim.risk * riskW };
    }

    let bestSafe = null, bestAny = null;
    const results = [];
    const consider = (r) => {
      results.push(r);
      if (r.safe && (!bestSafe || r.score > bestSafe.score)) bestSafe = r;
      if (!bestAny || r.score > bestAny.score) bestAny = r;
    };
    for (const cand of cands) {
      const sim = simulate(me, world, cand, speed, omega, state.overlay);
      // heading this manoeuvre ends up pointing at (spins: roughly where we are going after a beat)
      const dir = cand.spin ? angNorm(me.ang + cand.spin * 1.2) : cand.target;
      const ev = evaluate(sim, dir, cand.spin);
      consider({ cand, dir, sim, safe: ev.safe, score: ev.score });
    }

    // ---- two-stage search: when in any danger, also try "do A for a moment, then B"
    // (S-turns and swerve-then-cut escapes that a single manoeuvre can't express)
    const tight = !bestSafe || threat > 0 || defensive || bestSafe.sim.minGap < 60 || bestSafe.sim.risk > 0.05;
    state.deep = false;
    if (tight) {
      state.deep = true;
      const switchK = Math.round(CFG.switchTime / CFG.simDt);
      const firsts = [{ spin: 1 }, { spin: -1 }];
      for (let i = 0; i < 16; i++) firsts.push({ target: angNorm(me.ang + (i / 16) * TAU - Math.PI) });
      // most promising first (toward the best single manoeuvre / the escape gap), within a time budget
      const focus = trapped ? trap.escape : (bestSafe || bestAny).dir;
      firsts.sort((p, q) => (p.spin ? 0.5 : Math.abs(angDiff(p.target, focus))) - (q.spin ? 0.5 : Math.abs(angDiff(q.target, focus))));
      for (const f of firsts) {
        if (performance.now() - now > CFG.thinkBudgetMs) break;
        const pre = simulate(me, world, f, speed, omega, false, null, switchK);
        if (pre.tHit !== Infinity) continue; // crashes during the first part
        const seconds = [{ spin: 1 }, { spin: -1 }];
        for (let j = 0; j < 10; j++) seconds.push({ target: angNorm(pre.a + (j / 10) * TAU - Math.PI) });
        if (trapped) seconds.push({ target: trap.escape });
        if (goal) seconds.push({ target: goal.b });
        for (const s of seconds) {
          const sim = simulate(me, world, s, speed, omega, false, pre);
          const dir = s.spin ? angNorm(pre.a + s.spin * 1.2) : s.target;
          const ev = evaluate(sim, dir, s.spin);
          // small preference for single manoeuvres (more predictable), deep plans win when they're safer
          consider({ cand: f, then: s, pre, dir, sim, safe: ev.safe, score: ev.score - 2 });
        }
      }
    }

    let choice = bestSafe || bestAny;
    if (choice.then && state.overlay) {
      // rebuild the drawn path for the chosen two-stage plan
      const pre = simulate(me, world, choice.cand, speed, omega, true, null, Math.round(CFG.switchTime / CFG.simDt));
      choice.sim = Object.assign({}, choice.sim, { path: simulate(me, world, choice.then, speed, omega, true, pre).path });
    }
    let mode = 'evade';
    const near = (a, b, tol) => b !== null && b !== undefined && Math.abs(angDiff(a, b)) < tol;
    if (bestSafe) {
      if (attack && attack.kind === 'counter' && (choice.cand.spin === attack.spin || near(choice.dir, attack.b, 0.4))) mode = 'counter';
      else if (choice.cand.spin && !choice.then) mode = coil ? 'coil' : 'spin';
      else if (trapped && near(choice.dir, trap.escape, 0.45)) mode = 'breakout';
      else if (attack && near(choice.dir, attack.b, 0.35)) mode = attack.kind;
      else if (choice.sim.risk > 0.05 || threat) mode = 'dodge';
      else if (goal && goal.sum > 30 && near(choice.dir, goal.b, 0.35)) mode = 'feast';
      else mode = 'feed';
    }

    // boosted version of a (possibly two-stage) plan
    const simBoost = (r) => {
      if (!r.then) return simulate(me, world, r.cand, boostSpeed, omega, false);
      const pre = simulate(me, world, r.cand, boostSpeed, omega, false, null, Math.round(CFG.switchTime / CFG.simDt));
      return pre.tHit !== Infinity ? pre : simulate(me, world, r.then, boostSpeed, omega, false, pre);
    };

    // ---- boost: use it to get what we want, as long as the boosted path is still safe
    let boost = false;
    if (canBoost) {
      if (!bestSafe) {
        // no safe manoeuvre at normal speed: does boosting get us out?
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
        // is another snake heading for the same food? then race for it
        const rival = goal && world.heads.some((h) => Math.hypot(h.x - goal.x, h.y - goal.y) < 600 &&
          Math.abs(angDiff(h.ang, Math.atan2(goal.y - h.y, goal.x - h.x))) < 0.8);
        if (mode === 'breakout' && aligned(trap.escape)) boost = true;
        else if ((mode === 'cutoff' || mode === 'counter') && aligned(attack.b)) boost = true;
        else if (mode === 'feast' && goal.d > 80 && (jackpot ? near(me.ang, goal.b, 0.9) : goal.d < 1400 && aligned(goal.b)) &&
                 (goal.sum > 35 || (rival && goal.sum > 15))) boost = true;
        else if ((choice.sim.risk > 0.05 || choice.sim.minGap < 40) && !choice.cand.spin) {
          // being attacked: boost if it improves our margin
          const sb = simBoost(choice);
          if (sb.tHit >= curHorizon && (sb.risk < choice.sim.risk * 0.7 || sb.minGap > choice.sim.minGap + 15)) {
            boost = true; mode = 'dodge';
          }
        }
        if (boost && mode !== 'dodge') {
          const sb = simBoost(choice);
          if (sb.tHit < curHorizon || sb.risk > choice.sim.risk + 0.05) boost = false;
        }
      }
    }

    if (mode === 'evade' || mode === 'escape' || mode === 'breakout' || (mode === 'dodge' && choice.sim.risk > 0.05)) state.lastDangerT = now;
    let nearest = Infinity;
    for (const h of world.heads) if (h.dist < nearest) nearest = h.dist;
    state.snap = { t: now, len: scoreOf(me), mode, boost, crowd, threat, trap: +trap.coverage.toFixed(2), wrap: +trap.wrapFrac.toFixed(2),
      safe: !!bestSafe, deep: state.deep, nearest: Math.round(nearest),
      bodyGap: Math.round(world.grid.gap(me.xx, me.yy, bodyRadius(me), 0)),
      edge: Math.round(world.edgeR - Math.hypot(me.xx - world.cx, me.yy - world.cy)) };
    state.snaps.push(state.snap);
    while (state.snaps.length && now - state.snaps[0].t > 2000) state.snaps.shift();
    state.debug = { world, results, choice, attack, goal, trap: trapped ? trap : null };
    state.mode = mode;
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
    // The game only sends steering/boost from its animation-frame loop. If the browser is
    // throttling that loop (hidden/covered/unfocused window), send the same bytes ourselves.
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
          window.lsang = sang; window.lsxm = window.xm; window.lsym = window.ym; window.last_e_mtm = Date.now();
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

  // measure command lag: time until the server echoes our new direction (snake.wang)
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
  // HUD with clickable toggles (keys can be swallowed when an iframe/ad has focus)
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
      if (h.dist > 1200) continue;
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
      `SLITHER BOT v4  ${state.enabled ? 'RUNNING' : 'PAUSED'}`,
      `mode    ${window.playing ? state.mode : 'waiting'}${state.boosting ? ' +boost' : ''}${state.deep ? ' (deep)' : ''}`,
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
    // only ignore keys while actually typing a nickname on the menu
    if ((tag === 'INPUT' || tag === 'TEXTAREA') && !window.playing) return;
    if (e.ctrlKey || e.metaKey || e.altKey) return;
    toggle((e.key || '').toLowerCase());
  }
  window.addEventListener('keydown', onKey, true);

  // ---------------------------------------------------------------- main loop
  let raf = 0, alive = true, lastRafT = performance.now(), lastTickT = 0;
  // animation frames: draw + tick
  function loop() {
    if (!alive) return;
    raf = requestAnimationFrame(loop);
    lastRafT = performance.now();
    tick(true);
  }
  // background worker timer: keeps the bot thinking at ~60 Hz even when animation frames are throttled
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
          // remember what was going on when we died (see __slitherBot.state.deathLog)
          const life = (now - state.spawnT) / 1000;
          state.lives++; state.lifeSum += life;
          if (state.snaps.length) {
            // the game reports death a little after the crash: log the situation ~0.4 s earlier too
            const last = state.snaps[state.snaps.length - 1];
            const before = state.snaps.find((s) => last.t - s.t < 400) || last;
            state.deathLog.push({ lifeSec: Math.round(life), before, last });
            if (state.deathLog.length > 30) state.deathLog.shift();
          }
          state.snaps = [];
          state.wasPlaying = false; state.deaths++; state.diedAt = now;
          state.boosting = false; state.lastTarget = null; state.encircle = null;
          state.debug = null; state.trap = null; state.coilSide = 0;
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
  console.log('[slither-bot] v4 loaded. Keys: T bot, O overlay, A attack, B boost, R respawn');
})();
