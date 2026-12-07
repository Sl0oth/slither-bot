// ==UserScript==
// @name         Slither Bot
// @namespace    slither-bot
// @version      5.12.0
// @description  Hunts for close cutoffs, counters challengers and collects uncontested kill drops.
// @match        *://slither.io/*
// @match        *://www.slither.io/*
// @match        *://slither.com/io*
// @match        *://www.slither.com/io*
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
 *  5. Choose a safe cutoff or flank. Chase at boost speed only when there is fuel to spare.
 *  6. Counter pursuers, refuel near the boost threshold and collect uncontested kill drops.
 *
 * Keys: T bot on/off, O overlay, A attacks, B boost, R auto-respawn
 */

(function () {
  'use strict';

  let previous = window.__slitherBot;

  // ---------------------------------------------------------------- settings
  const settings = {
    candidates: 128,       // steer-to-angle manoeuvres per frame
    simDt: 0.05,
    horizon: 1.8,          // base look-ahead (s); grows with size
    maxHorizon: 2.8,
    // Normal safety margins. Only a selected duel target gets closer head passes.
    margin: 16,
    headMargin: 36,
    headUncertainty: 0.25,
    wrapBoost: 0,          // 1: a 0.8x+ snake wrapping us is boosting: breakout boosts too, however wide the gap
    pacerBoost: 0,         // a smaller booster behind-beside us within 450: keep boosting unless clearly worse. 1: in breakout/evade, 2: also on safe plans
    edgeMargin: 100,
    edgeRayBuf: 0,         // >0: trapCheck treats this band inside the edge as wall for outward rays
    unitsPerSp: 31.25,
    turnPerSec: 4.125,
    turnSafety: 0.97,
    latency: 0.08,
    boostSp: 13.5,
    minBoostLen: 10,
    hunter: true,
    // Recorded Slither.io pellets cluster at sizes 3–9.4 and 13.6–17.
    dropSize: 12,
    dropCount: 3,
    nearDropCount: 10,     // minimum for a nearby trail while a rival is still visible
    maxCutLead: 0.32,     // max seconds from crossing to predicted contact with our trail
    ramShieldRatio: 0.18, // turn away into a tight coil against tiny boosting attackers
    boostReserve: 6,       // stop gathering as soon as we can sustain a short sprint
    refuelAt: 4,
    escapeReserve: 3,      // below the hunting threshold, keep boost available for escapes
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
    encircleMaxMs: 20000,  // give up circling one target after this long
    encircleCooldownMs: 0, // then leave that target alone this long (0: re-picked next frame, the old behaviour)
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
    predatorK: 1.5,        //   (how much bigger. live: 7038 and 5177 died wrapped by x1.47 / x1.44 snakes that fed beside us first)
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
    tieKeepW: 0,           // the same for plans that all hit (evade, evadeSoft): breaks near-ties toward last tick's command
    edgeTieD: 400,         // ...but a hit at the first step within this of the edge breaks ties toward the map centre
    goalStick: 1.35,       // hysteresis: value bonus for the food pile we were already going for
    boostFoodMin: 40,      // boosting burns length: only for piles worth more than that
    // aggression + food paths. defaults = the old bot; the nightly A/B arm B turns them on
    pathFoodW: 0,          // >0: score the food the simulated head actually passes over (replaces the heading-angle foodScore)
    eatR: 2.2,             // x body radius: live boxes, pellets 2-2.5 radii off the head path get eaten, 4+ never
    bigNearR: 1500,        // a 1.2x bigger head this close blocks all hunting (encircle, cutoff)
    encircleLenW: 1.5,     // encircle pull per target length (capped at encircleW)
    tailGone: false,       // sims: an enemy's tail end pulls back along its body at (at least) base speed, so a ring
                           // that looks closed opens at its tail. false = bodies are static over the whole horizon
    tailSp: 4.5,           // assumed tail speed (sp units, base is ~5.8: slower = safe if it eats while circling)
    evadeSoft: false,      // no safe route: rank routes by contact-free time and margin depth instead of the first margin hit
    softBoostHead: false,  // ...but a boosting head's margin stays a hit there (unless we're already in it): ranked by contact
                           // alone, the pick ran straight while a tiny snake boosted at our head (sim 'ram', live B 4302/5023:
                           // evadeSoft on A 46 -> 29/64 alive; plain A keeps turning hard and they miss or hit our body)
    coilSmall: 0,          // >0: only snakes under this x our length near and one pressing us: spin at normal speed
    coilRange: 500,        //   (a pressing head this close)
    coilMinK: 0.15,        //   (and at least this x our length: tinier ones never start or hold it)
    coilSafeT: 1.0,        //   (the spin must stay clear of contact this long, s)
    smallWrapK: 0,         // >0: wrapper under this x our length (and no 0.8x+ snake in the ring): breakout boosts
                           // only when normal speed can't get out. 0 = boost as for any ring
    hiddenLite: true,      // keep the scoreboard fresh without queuing frames in the background
    driveHidden: true,     // hidden page (no animation frames): step the game's own frame function from our worker
                           // ticker. live: without it snakes only moved when a packet landed (frozen, then jumps)
                           // and the bot steered on stale positions all night
    stuckReloadMs: 30000,  // respawn clicked but the client never connects (live: wedged 48 min): reload the page
    startSoft: false,      // sims: a safety margin we're already inside (or will be before a new command lands) is
                           // hit by every candidate in the first steps, so it can't tell them apart (live: all
                           // "die" at 0.05-0.15 s, evade picks at random). for those only contact is a hit, the
                           // margin is risk. false = margin is a wall
  };

  // Attack controls the strategy. A saved milestone never changes it.
  const endurance = Object.assign(Object.create(settings), {
    tailGone: true, startSoft: true, evadeSoft: true, softBoostHead: true,
    edgeRayBuf: 700, tieKeepW: 2, wrapBoost: 1, pacerBoost: 1,
  });
  // In long runs, leave a little more space behind moving tails. At 19
  // kills we got past the head but clipped the body it left behind.
  const streak = Object.assign(Object.create(endurance), {
    tailSp: 3.6, margin: 19, reactTime: 0.68,
  });
  const growth = Object.assign(Object.create(streak), {
    hunter: false, pathFoodW: 1, predatorK: 1.3, bigNearR: 900,
    edgeRayBuf: 950,
  });
  let CFG = settings;
  const state = {
    enabled: true, overlay: true, attack: true, boost: true, respawn: true,
    record: { kills: 0, length: 0, lives: 0 }, lifePeak: 0, lifeId: 0,
    swaps: previous?.running ? (previous.state.swaps || 0) + 1 : 0,
    lastTarget: null, boosting: false, mode: 'idle',
    encircle: null, coilSide: 0, shieldSide: 0, trap: null, trapFrame: 0, breakDir: null,
    lat: CFG.latency, cmdAng: null, cmdT: 0, cmdPending: false,
    lastDangerT: 0, edgeRate: 0, edgePrev: 0, edgeT: 0, deep: false, decideMs: 0,
    snap: null, snaps: [], deathLog: [], spawnT: 0, lifeSum: 0, lives: 0, killsTotal: 0, lastKills: 0,
    debug: null, deaths: 0, best: 0, lastScore: 0, wasPlaying: false,
    diedAt: 0, lastRespawnTry: 0, fps: 0, frames: 0, fpsT: performance.now(), tier: '-', lastGoal: null, flee: null,
  };
  try { state.best = +localStorage.getItem('slitherBot.best') || 0; } catch (e) {}
  try {
    const saved = JSON.parse(localStorage.getItem('slitherBot.challenge.v1'));
    if (saved && Number.isInteger(saved.kills) && Number.isInteger(saved.length)) state.record = saved;
  } catch (e) {}
  // Carry the player's session across a hot swap, but recompute all geometry
  // and attack plans from the current game frame with the new code.
  if (previous?.state) {
    for (const key of ['enabled', 'overlay', 'attack', 'boost', 'respawn', 'wasPlaying',
      'best', 'lastScore', 'lastKills', 'killsTotal', 'deaths', 'lives', 'lifeSum',
      'spawnT', 'diedAt', 'lastRespawnTry', 'deathLog', 'snaps', 'lat', 'fueled', 'record', 'lifePeak', 'lifeId', 'player', 'corner', 'actions']) {
      if (key in previous.state) state[key] = previous.state[key];
    }
    if (previous.state.drop?.cells instanceof Map) state.drop = previous.state.drop;
  }

  function saveRecord() {
    try { localStorage.setItem('slitherBot.challenge.v1', JSON.stringify(state.record)); } catch (e) {}
  }

  function updateRecord(kills, length, now) {
    const r = state.record;
    if (!state.lifeId) state.lifeId = Date.now() - Math.round(now - state.spawnT);
    if (Number.isFinite(length)) state.lifePeak = Math.max(state.lifePeak, length);
    // Always compare the live server counter directly. Session totals never
    // qualify, including when a hot swap happens in the middle of a life.
    let changed = false;
    if (kills > r.kills) {
      r.kills = kills;
      r.killLife = state.lifeId;
      r.atKills = length;
      if (!r.twenty && kills >= 20) r.twenty = { life: state.lifeId, run: r.lives + 1, at: Date.now(), length, kills };
      changed = true;
    }
    if (r.twenty && length > r.length) {
      const old = r.length;
      r.length = length;
      r.lengthLife = state.lifeId;
      r.lengthRun = r.lives + 1;
      r.atLength = kills;
      if (!r.twentyK && length >= 20000) r.twentyK = { life: state.lifeId, run: r.lives + 1, at: Date.now(), length, kills };
      changed ||= Math.floor(old / 50) !== Math.floor(length / 50);
    }
    if (changed) saveRecord();
  }

  function finishRecord(now) {
    const r = state.record, last = state.snaps.at(-1);
    r.lives++;
    r.last = { id: state.lifeId, kills: state.lastKills, peak: state.lifePeak,
      sec: Math.round((now - state.spawnT) / 1000), mode: last?.mode, gap: last?.bodyGap,
      near: last?.nearest, crowd: last?.crowd, trap: last?.trap, edge: last?.edge };
    // The last frame often reads "evade" even if a bad approach sealed
    // the exit a second earlier. Keep just enough to diagnose the approach.
    const before = ms => state.snaps.find(s => last.t - s.t <= ms);
    r.last.approach = [before(4500), before(1200), before(400)].filter(Boolean).map(s => ({
      mode: s.mode, boost: s.boost, head: s.nearest, ratio: s.ratio, ring: s.trap, wrap: s.wrap,
    }));
    if (state.corner) r.last.corner = state.corner;
    r.last.actions = state.actions;
    state.drop = state.killAt = state.lostVictim = null;
    state.actions = null;
    state.corner = null;
    r.history = [...(r.history || []), r.last].slice(-30);
    state.lifeId = 0; state.lifePeak = 0; state.player = null;
    saveRecord();
  }

  let curHorizon = CFG.horizon;

  // ---------------------------------------------------------------- helpers
  const TAU = Math.PI * 2;
  const SPINS = [{ spin: 1 }, { spin: -1 }];   // shared spin candidates (no per-tick allocation)
  const NO_HEADS = [];
  const angNorm = (a) => { a %= TAU; if (a > Math.PI) a -= TAU; else if (a < -Math.PI) a += TAU; return a; };
  const angDiff = (a, b) => angNorm(a - b);
  const clamp = (v, lo, hi) => (v < lo ? lo : v > hi ? hi : v);
  const gauss = (off, sd) => Math.exp(-(off * off) / (2 * sd * sd));
  const bodyRadius = (s) => 14.5 * (s.sc || 1) + 1;
  const turnRate = (s) => CFG.turnPerSec * (s.scang || 0.9) * (s.spang || 1);

  function trailLength(me) {
    let length = 0, prev = me;
    for (let i = me.pts.length - 1; i >= 0; i--) {
      const p = me.pts[i];
      if (p.dying) continue;
      length += Math.hypot(p.xx - prev.xx, p.yy - prev.yy);
      prev = p;
    }
    return length;
  }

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
    // rSkip: segments thinner than this are left out of gap() (the shield ignores pest bodies once spinning)
    constructor(cell) { this.cell = cell; this.map = new Map(); this.rSkip = 0; }
    key(cx, cy) { return cx * 73856093 ^ cy * 19349663; }
    add(seg) {
      const c = this.cell;
      const k = this.key(Math.floor((seg.ax + seg.bx) / 2 / c), Math.floor((seg.ay + seg.by) / 2 / c));
      let b = this.map.get(k);
      if (!b) { b = []; this.map.set(k, b); }
      b.push(seg);
    }
    // kMax: trail segments laid after step kMax don't exist yet; kNow: body segments gone by step kNow (tail) are skipped
    gap(x, y, myR, margin, kMax = Infinity, kNow = 0, duelId = null) {
      const c = this.cell;
      const cx = Math.floor(x / c), cy = Math.floor(y / c);
      let best = Infinity;
      for (let i = -1; i <= 1; i++) {
        for (let j = -1; j <= 1; j++) {
          const b = this.map.get(this.key(cx + i, cy + j));
          if (!b) continue;
          for (let n = 0; n < b.length; n++) {
            const s = b[n];
            if (s.k > kMax || s.g < kNow || s.r < this.rSkip) continue;
            const pad = duelId !== null && s.sid === duelId ? 6 : margin;
            const d = Math.sqrt(segDist2(x, y, s.ax, s.ay, s.bx, s.by)) - (s.r + myR + pad);
            if (d < best) best = d;
          }
        }
      }
      return best;
    }
    hitId(x, y, myR, kMax = Infinity, kNow = 0) {
      const c = this.cell;
      const cx = Math.floor(x / c), cy = Math.floor(y / c);
      for (let i = -1; i <= 1; i++) {
        for (let j = -1; j <= 1; j++) {
          const b = this.map.get(this.key(cx + i, cy + j));
          if (!b) continue;
          for (let n = 0; n < b.length; n++) {
            const s = b[n];
            if (s.k > kMax || s.g < kNow) continue;
            const rr = s.r + myR;
            if (segDist2(x, y, s.ax, s.ay, s.bx, s.by) < rr * rr) return s.sid;
          }
        }
      }
      return null;
    }
  }

  // A kill notification and the victim leaving the live list may arrive on adjacent ticks.
  // Match the vanished head to our body, then mark the cells along that victim's last trail.
  function trackKillDrop(me, world, now) {
    // A second kill can arrive while we're still lining up on the
    // first trail. Keep expiry per cell so new kills never renew old ones.
    if (state.drop && now >= state.drop.nextExpiry) {
      let next = Infinity;
      for (const [key, until] of state.drop.cells) {
        if (until <= now) state.drop.cells.delete(key);
        else next = Math.min(next, until);
      }
      if (state.drop.cells.size) state.drop.nextExpiry = next;
      else state.drop = null;
    }
    const previous = state.debug;
    if (previous) {
      let victim = null, nearest = Infinity;
      for (const h of previous.world.heads) {
        if (world.enemies.some(e => e.id === h.id)) continue;
        const reach = h.r + bodyRadius(me) + 110;
        let gap = Math.hypot(me.xx - h.x, me.yy - h.y);
        for (const p of me.pts) gap = Math.min(gap, Math.hypot(p.xx - h.x, p.yy - h.y));
        if (gap < reach && gap < nearest) { nearest = gap; victim = h; }
      }
      if (victim) state.lostVictim = { victim, at: now };
    }
    const lost = state.lostVictim;
    if (lost && state.killAt != null && Math.abs(lost.at - state.killAt) < 1200) {
      const drop = state.drop ||= { cells: new Map(), nextExpiry: Infinity };
      const until = now + 9000;
      drop.nextExpiry = Math.min(drop.nextExpiry, until);
      const mark = (x, y) => drop.cells.set(Math.floor(x / 80) + ',' + Math.floor(y / 80), until);
      mark(lost.victim.x, lost.victim.y);
      for (const p of lost.victim.s.pts) mark(p.xx, p.yy);
      const actions = state.actions;
      if (actions) {
        actions.tracked = (actions.tracked || 0) + 1;
        actions.biggest = Math.max(actions.biggest || 0, lost.victim.len);
      }
      state.killAt = null;
      state.lostVictim = null;
    }
    if (state.killAt != null && now - state.killAt > 1200) state.killAt = null;
    if (lost && now - lost.at > 1200) state.lostVictim = null;
  }

  function onDrop(f) {
    if (!state.drop) return false;
    const x = Math.floor(f.x / 80), y = Math.floor(f.y / 80);
    for (let i = -1; i <= 1; i++) for (let j = -1; j <= 1; j++) {
      if (state.drop.cells.has((x + i) + ',' + (y + j))) return true;
    }
    return false;
  }

  function buildWorld(me, senseFood = true) {
    const list = window.slithers || [];
    // a 3x3 cell lookup must cover the widest collision distance: two body radii + margin + half a segment
    let maxSc = me.sc || 1;
    for (let i = 0; i < list.length; i++) if (list[i] && list[i].sc > maxSc) maxSc = list[i].sc;
    const cell = clamp(Math.ceil(2 * (14.5 * maxSc + 3) + CFG.margin + 60), 128, 512);
    const grid = new Grid(cell);
    const heads = [], enemies = [], dyingFood = [];
    const mx = me.xx, my = me.yy;
    // tailGone: each body segment gets g = the sim step by which the tail has pulled back past it
    const gStep = CFG.tailGone ? CFG.tailSp * CFG.unitsPerSp * CFG.simDt : 0;

    for (let i = 0; i < list.length; i++) {
      const s = list[i];
      if (!s || s === me || s.id === me.id || !s.pts || !s.pts.length) continue;
      if (s.dead_amt > 0) {
        for (let k = 0; senseFood && k < s.pts.length; k += 2) {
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
      let px = null, py = null, pa = null, bend = 0, bcx = 0, bcy = 0, bn = 0, L = r;
      for (let k = 0; k < pts.length; k++) {
        const p = pts[k];
        if (p.dying) { px = null; pa = null; continue; }
        if (px !== null) {
          if (gStep) L += Math.hypot(p.xx - px, p.yy - py);
          grid.add({ ax: px, ay: py, bx: p.xx, by: p.yy, r, sid: s.id, g: gStep ? L / gStep : undefined });
          const ddx = p.xx - mx, ddy = p.yy - my;
          if (ddx * ddx + ddy * ddy < CFG.trapRange * CFG.trapRange) {
            const a = Math.atan2(p.yy - py, p.xx - px);
            if (pa !== null) bend += angDiff(a, pa);
            pa = a; bcx += p.xx; bcy += p.yy; bn++;
          } else pa = null;
        } else grid.add({ ax: p.xx, ay: p.yy, bx: p.xx, by: p.yy, r, sid: s.id, g: gStep ? L / gStep : undefined });
        px = p.xx; py = p.yy;
      }
      if (px !== null) {
        if (gStep) L += Math.hypot(s.xx - px, s.yy - py);
        grid.add({ ax: px, ay: py, bx: s.xx, by: s.yy, r: r + 2, sid: s.id, g: gStep ? L / gStep : undefined });
      }
      const dist = Math.hypot(hdx, hdy);
      const e = {
        s, id: s.id, x: s.xx, y: s.yy, ang: s.ang,
        wang: typeof s.wang === 'number' ? s.wang : s.ang,
        v: (s.sp || 5.8) * CFG.unitsPerSp, om: turnRate(s), r,
        dist, len: s.sct || pts.length, boosting: (s.sp || 0) > 7.5,
        bend, bcx: bn ? bcx / bn : s.xx, bcy: bn ? bcy / bn : s.yy, bodyL: L,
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
      const sz = f.sz || 1;
      const rich = sz >= CFG.dropSize;
      if (!senseFood && !rich) continue;
      const dx = f.xx - mx, dy = f.yy - my;
      const d = Math.sqrt(dx * dx + dy * dy);
      foods.push({ x: f.xx, y: f.yy, v: (sz * sz) / 6, d, b: Math.atan2(dy, dx), rich });
    }
    for (const f of dyingFood) {
      const dx = f.x - mx, dy = f.y - my;
      foods.push({ x: f.x, y: f.y, v: f.v, d: Math.hypot(dx, dy), b: Math.atan2(dy, dx) });
    }
    const pl = senseFood && window.preys || [];
    for (let i = 0; i < pl.length; i++) {
      const p = pl[i];
      if (!p) continue;
      const dx = p.xx - mx, dy = p.yy - my;
      const lead = 0.4 * (p.sp || 0) * CFG.unitsPerSp;
      const tx = p.xx + Math.cos(p.ang || 0) * lead, ty = p.yy + Math.sin(p.ang || 0) * lead;
      foods.push({ x: tx, y: ty, v: 40, d: Math.sqrt(dx * dx + dy * dy), b: Math.atan2(ty - my, tx - mx) });
    }

    return {
      grid, cell, heads, enemies, foods, nearFoods: foods.filter((f) => f.d <= 700), gStep,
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
    world.trailEnd = steps;
    const mySpeed = (me.sp || 5.8) * CFG.unitsPerSp;
    const aimX = me.xx + Math.cos(me.ang) * mySpeed * 0.5;
    const aimY = me.yy + Math.sin(me.ang) * mySpeed * 0.5;
    const myLen = me.sct || me.pts.length;
    const traffic = world.heads.filter(h => h.dist < CFG.crowdRadius).length;
    for (const e of world.heads) {
      // A tiny snake can reverse inside our turn. Give its alternate arcs
      // time to reach the exit of a cut, especially beside a second head.
      // The standard close-pass margin still applies to its nominal path.
      const nimble = e.len < myLen * CFG.ramShieldRatio;
      e.duelWindow = state.lat + (nimble ? (traffic > 1 ? 0.44 : 0.26) : 0.1);
      const arc = (mode, v, accelerating = false) => {
        const out = new Float64Array((n + 1) * 2);
        let x = e.x, y = e.y, a = e.ang;
        const maxT = e.om * dt;
        out[0] = x; out[1] = y;
        for (let k = 1; k <= n; k++) {
          if (mode === 0) { const da = angDiff(e.wang, a); a += clamp(da, -maxT, maxT); }
          else if (mode === 1) a -= maxT;
          else if (mode === 2) a += maxT;
          else { const da = angDiff(Math.atan2(aimY - y, aimX - x), a); a += clamp(da, -maxT, maxT); }
          if (accelerating) v = Math.min(14 * CFG.unitsPerSp, v + 12 * CFG.unitsPerSp * dt);
          x += Math.cos(a) * v * dt;
          y += Math.sin(a) * v * dt;
          out[k * 2] = x; out[k * 2 + 1] = y;
        }
        return out;
      };
      e.main = arc(0, e.v);
      // A small rival can hit the accelerator without turning toward
      // us. An instant full-speed lunge misses that intermediate path.
      e.sprint = CFG.hunter && nimble && e.dist < 650 && e.v < 13 * CFG.unitsPerSp ?
        arc(0, e.v, true) : null;
      e.left = e.dist < 1600 ? arc(1, e.v) : null;
      e.right = e.dist < 1600 ? arc(2, e.v) : null;
      // For a shoulder pass, accelerate both heads. Assuming the
      // other snake instantly sprints at us vetoes the inside lane.
      e.dash = CFG.hunter && e.dist < 480 && !e.boosting ? arc(3, e.v, true) : null;
      e.lunge = e.dist < 900 ? arc(3, Math.max(e.v, CFG.boostSp * CFG.unitsPerSp)) : null;
      if (e.dist < CFG.trailRange) {
        const m = e.main, gs = world.gStep, gj = e.v * dt / gs;
        // tailGone: a piece of trail lasts only until the tail (bodyL behind the head) has caught up with it:
        // a long snake's trail stays all horizon, a small snake's is just its short body sliding along
        for (let j = 1; j <= n; j++) {
          world.trail.add({ ax: m[j * 2 - 2], ay: m[j * 2 - 1], bx: m[j * 2], by: m[j * 2 + 1], r: e.r, sid: e.id, k: j - lagK,
            g: gs ? e.bodyL / gs + j * gj : undefined });
        }
      }
    }
    // startSoft: which margins we're already in, or will be before a new command lands (reach0)
    world.bodySlack = world.trailSlack = 0;
    for (const e of world.heads) e.in0 = false;
    if (!CFG.startSoft) return;
    const myR = bodyRadius(me), reach0 = mySpeed * state.lat;
    if (world.grid.gap(me.xx, me.yy, myR, CFG.margin) < reach0) world.bodySlack = CFG.margin;
    if (world.trail.gap(me.xx, me.yy, myR, CFG.margin, Math.round(state.lat / dt)) < reach0) world.trailSlack = CFG.margin;
    for (const e of world.heads) {
      const rr = e.r + myR + CFG.headMargin + Math.min(160, e.v * lagK * dt * CFG.headUncertainty);
      e.in0 = Math.hypot(me.xx - e.main[lagK * 2], me.yy - e.main[lagK * 2 + 1]) - rr < reach0;
    }
  }

  // Recorded starts covered ~68 units in 300 ms, versus 127 at
  // full boost. Integrate from the current speed, including the delay
  // before the server can receive a change to the accelerator.
  function throttle(me, target, boost) {
    const start = (me.sp || 5.8) * CFG.unitsPerSp;
    const delay = state.boosting === boost ? 0 : state.lat * 0.75;
    const accel = (boost ? 7.5 : -10) * CFG.unitsPerSp;
    const duration = Math.max(0, (target - start) / accel);
    return { start, target, delay, accel, duration };
  }
  function travel(ramp, t) {
    const after = Math.max(0, t - ramp.delay);
    const dt = Math.min(after, ramp.duration);
    return ramp.start * (t - after + dt) + 0.5 * ramp.accel * dt * dt + ramp.target * (after - dt);
  }

  // Simulate a manoeuvre.
  function simulate(me, world, cand, speed, omega, wantPath, from, stopK, trace) {
    const dt = CFG.simDt;
    const steps = Math.round(curHorizon / dt);
    const end = stopK || steps;
    const myR = bodyRadius(me);
    let x = me.xx, y = me.yy, a = me.ang, k0 = 0;
    // soft: path enters a place an enemy could reach by turning hard or lunging (not just its likely path)
    let minGap = Infinity, risk = 0, soft = false, food = 0, gd2 = Infinity;
    let path = wantPath ? [[x, y]] : null;
    if (from) {
      x = from.x; y = from.y; a = from.a; k0 = from.k; minGap = from.minGap; risk = from.risk; soft = from.soft; food = from.food; gd2 = from.gd2;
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
    // path food: pellets the head passes over, sooner ones worth more (later ones may be gone)
    const stamp = FG.m ? ++FG.stamp : 0;
    // A two-stage turn can pass the same pellet twice. Each second
    // leg needs its own marks, seeded with what the first leg ate.
    const eaten = stamp && stopK && CFG.hunter ? [] : null;
    if (stamp && from?.eaten) for (const q of from.eaten) FG.seen[q] = stamp;
    // and how close the path gets to the long-range food goal (a detour that eats on the way still counts)
    const gx = world.goalX, gy = world.goalY;
    const ramp = cand.ramp;
    let travelled = ramp ? travel(ramp, k0 * dt) : 0;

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
      let stride = speed * dt;
      if (ramp) {
        const next = travel(ramp, t);
        stride = next - travelled;
        travelled = next;
      }
      x += Math.cos(a) * stride;
      y += Math.sin(a) * stride;
      if (path) path.push([x, y]);
      if (trace) { trace[k * 2] = x; trace[k * 2 + 1] = y; }

      const ex = x - world.cx, ey = y - world.cy;
      const ed = edgeLimit - Math.sqrt(ex * ex + ey * ey);
      if (ed < 0) return { tHit: t, minGap: ed, risk, soft, path, food, gd2 };
      let g = ed + CFG.edgeMargin;
      // startSoft: inside a margin we started in, only contact is a hit; the depth into the margin is risk
      const bg = world.grid.gap(x, y, myR, CFG.margin, Infinity, k);
      if (bg < 0) { if (bg < -world.bodySlack) return { tHit: t, minGap: bg, risk, soft, path, food, gd2 }; risk -= bg / CFG.margin * dt * 2; }
      if (bg < g) g = bg;

      const tg = world.trail.gap(x, y, myR, CFG.margin, k, k, cand.duelId);
      if (tg < 0) { if (tg < -world.trailSlack) return { tHit: t, minGap: tg, risk, soft, path, food, gd2 }; risk -= tg / CFG.margin * dt * 2; }
      if (tg < g) g = tg;

      const late = 1.3 - t / curHorizon;
      const ix = (k + lagK) * 2, iy = ix + 1;
      const tt = t + lagK * dt;
      for (let i = 0; i < hs.length; i++) {
        const h = hs[i];
        // A duel accepts a close pass against this one head. Keep body, wall
        // and bystander margins, and still veto an immediate turn or lunge.
        const duel = cand.duelId != null && cand.duelId === h.id;
        const pad = duel ? 5 + Math.min(11, h.v * tt * 0.045)
          : CFG.headMargin + Math.min(160, h.v * tt * CFG.headUncertainty);
        const rr = h.r + myR + pad;
        const mx = x - h.main[ix], my = y - h.main[iy];
        const d2 = mx * mx + my * my;
        const lim = g + rr;
        if (d2 < lim * lim) {
          const d = Math.sqrt(d2) - rr;
          // startSoft (in0): the head's margin + uncertainty is risk, its core is a hit
          if (d < (h.in0 ? h.r + myR - rr : 0)) return { tHit: t, minGap: d, risk, soft, path, food, gd2 };
          if (d < 0) risk -= d / (rr - h.r - myR) * dt * 4;
          g = d;
        }
        if (duel && ramp && h.sprint && t <= 0.8) {
          const dx = x - h.sprint[ix], dy = y - h.sprint[iy];
          const touch = h.r + myR + 4;
          if (dx * dx + dy * dy < touch * touch) {
            return { tHit: t, minGap: Math.hypot(dx, dy) - touch, risk, soft, path, food, gd2 };
          }
        }
        if (h.id === ignoreId || (duel && t > h.duelWindow)) continue;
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
          const lunge = duel && cand.shoulder && h.dash ? h.dash : h.lunge;
          const ax = x - lunge[ix], ay = y - lunge[iy];
          if (ax * ax + ay * ay < rs2) { risk += late * dt * 4; if (t <= softT) soft = true; }
        }
      }
      if (g < minGap) minGap = g;
      if (stamp) {
        food += eatAt(x, y, stamp, eaten) * (1 - 0.5 * t / curHorizon);
        const qx = x - gx, qy = y - gy, q2 = qx * qx + qy * qy;
        if (q2 < gd2) gd2 = q2;
      }
    }
    return { tHit: end >= steps ? curHorizon : Infinity, minGap, risk, soft, path, food, gd2, x, y, a, k: end, eaten };
  }

  // ---------------------------------------------------------------- encirclement check
  function trapCheck(me, world, prevEscape, vEsc) {
    const N = 48, step = 40;
    const myR = bodyRadius(me);
    // edgeRayBuf: the band this wide inside the map edge is wall too, for rays heading outward. The rays only reach
    // trapRange, so an edge 2000 out looked like open space: breakout ran for it and we were pinned there (d7059: the
    // exit pointed 0.03 rad off the edge from 2025 out; also 4279, 3590). Outward only: alongside a wall the rays
    // still see the open half (~3.1 rad), so a nearby edge alone never reads as trapped
    const edgeLim = world.edgeR - myR, bufLim = edgeLim - CFG.edgeRayBuf;
    const myRc = Math.hypot(me.xx - world.cx, me.yy - world.cy);
    // two views per ray. hitAll: every predicted head path counts as body already laid: a ring that is
    // closing reads as closed (wrapped / trapped / how urgent); tailGone: only the part still there at the end
    // of the prediction, so a small snake's sweep is not a ring. hit: a predicted path counts only where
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
        const rc = Math.hypot(x - world.cx, y - world.cy);
        const solid = rc > edgeLim || (rc > bufLim && rc > myRc + 60) ? -1 : world.grid.hitId(x, y, myR);
        const id = solid ?? world.trail.hitId(x, y, myR, Infinity, world.trailEnd);
        if (id === null) continue;
        if (!all) { all = true; dAll = r; if (id !== -1) byId.set(id, (byId.get(id) || 0) + 1); }
        // open view: a body the tail has pulled back from by the time we get there (tailGone) is no wall
        const kr = (r / vEsc + 0.3) / CFG.simDt;
        if ((solid !== null && (solid === -1 || !CFG.tailGone || world.grid.hitId(x, y, myR, Infinity, kr) !== null))
          || world.trail.hitId(x, y, myR, kr, kr) !== null) { d = r; break; }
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
    return { coverage, escape, gapWidth, farGap, openGap, farOut, hit, wrapId, wrapFrac, wrapping, ringR, pocket, byId };
  }
  // free distance along a heading, from the last trapCheck rays
  const rayAt = (trap, a) => trap.hit[Math.round(((a + TAU) % TAU) / TAU * trap.hit.length) % trap.hit.length];

  // ---------------------------------------------------------------- goals
  // ---------------------------------------------------------------- food grid (path food)
  // flat grid of the pellets we could reach this frame, rebuilt once per frame (counting sort into typed arrays,
  // reused across frames). simulate() asks it which pellets the head passes over: nothing allocated per candidate
  const FG = { m: 0, n: 0, cs: 64, ox: 0, oy: 0, eatR2: 0, stamp: 0,
    start: new Int32Array(1), fill: new Int32Array(1), idx: new Int32Array(64), cellOf: new Int32Array(64),
    fx: new Float64Array(64), fy: new Float64Array(64), fv: new Float64Array(64), seen: new Int32Array(64) };
  function buildFoodGrid(me, foods, reach) {
    const eatR = CFG.eatR * bodyRadius(me), cs = Math.max(48, Math.ceil(eatR));
    const n = Math.ceil(2 * reach / cs) + 1, nc = n * n;
    FG.cs = cs; FG.n = n; FG.ox = me.xx - reach; FG.oy = me.yy - reach; FG.eatR2 = eatR * eatR; FG.stamp = 0;
    if (FG.start.length < nc + 1) { FG.start = new Int32Array(nc + 1); FG.fill = new Int32Array(nc); }
    if (FG.fx.length < foods.length) {
      const L = foods.length * 2;
      for (const k of ['idx', 'cellOf', 'seen']) FG[k] = new Int32Array(L);
      for (const k of ['fx', 'fy', 'fv']) FG[k] = new Float64Array(L);
    }
    FG.start.fill(0, 0, nc + 1);
    let m = 0;
    for (const f of foods) {
      const i = Math.floor((f.x - FG.ox) / cs), j = Math.floor((f.y - FG.oy) / cs);
      if (i < 0 || j < 0 || i >= n || j >= n) continue;
      const c = j * n + i;
      FG.fx[m] = f.x; FG.fy[m] = f.y; FG.fv[m] = f.v; FG.cellOf[m] = c; FG.seen[m] = 0; m++;
      FG.start[c + 1]++;
    }
    for (let c = 0; c < nc; c++) { FG.start[c + 1] += FG.start[c]; FG.fill[c] = FG.start[c]; }
    for (let q = 0; q < m; q++) FG.idx[FG.fill[FG.cellOf[q]]++] = q;
    FG.m = m;
  }
  // value of the not-yet-eaten pellets within eat range of (x, y); marks them eaten for this sim (stamp)
  function eatAt(x, y, stamp, eaten) {
    const cs = FG.cs, n = FG.n, cx = Math.floor((x - FG.ox) / cs), cy = Math.floor((y - FG.oy) / cs);
    let sum = 0;
    for (let j = cy - 1; j <= cy + 1; j++) {
      if (j < 0 || j >= n) continue;
      for (let i = cx - 1; i <= cx + 1; i++) {
        if (i < 0 || i >= n) continue;
        const c = j * n + i;
        for (let p = FG.start[c], e = FG.start[c + 1]; p < e; p++) {
          const q = FG.idx[p];
          if (FG.seen[q] === stamp) continue;
          const dx = FG.fx[q] - x, dy = FG.fy[q] - y;
          if (dx * dx + dy * dy < FG.eatR2) { FG.seen[q] = stamp; sum += FG.fv[q]; if (eaten) eaten.push(q); }
        }
      }
    }
    return sum;
  }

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
  function findFoodGoal(me, world, trap, turnR, speed, omega, boostSpeed, mode = 'feed', limitDetours = false) {
    const cautious = mode !== 'feed', loot = mode === 'loot';
    const C = 160;
    const cells = new Map();
    for (const f of world.foods) {
      // Only real, uneaten large pellets count. A fading body or flying prey
      // must not keep a looted trail alive.
      if (loot && !f.rich) continue;
      const k = Math.floor(f.x / C) + ',' + Math.floor(f.y / C);
      let c = cells.get(k);
      if (!c) { c = { sum: 0, sx: 0, sy: 0, count: 0 }; cells.set(k, c); }
      c.count++;
      c.sum += f.v; c.sx += f.x * f.v; c.sy += f.y * f.v;
    }
    const lx = Math.cos(me.ang - Math.PI / 2), ly = Math.sin(me.ang - Math.PI / 2);
    // food this close is already being eaten (local scoring handles it); aiming at it makes the heading noise
    const minD = 2 * bodyRadius(me) + 80;
    const foodBuffer = CFG === growth ? Math.min(900, world.edgeR - Math.hypot(me.xx - world.cx, me.yy - world.cy)) : 0;
    let best = null;
    for (const [key, c0] of cells) {
      const [kx, ky] = key.split(',').map(Number);
      const c = { sum: 0, count: 0 };
      for (let i = -1; i <= 1; i++) for (let j = -1; j <= 1; j++) {
        const n = cells.get((kx + i) + ',' + (ky + j));
        if (n) { c.sum += n.sum; c.count += n.count; }
      }
      // value = the whole neighborhood, aim = this cell's own food (a curved trail's centroid is empty space);
      // the nearest dense cell of a big pile wins, so it eats piles from the near edge in
      if (c0.sum < c.sum * 0.15) continue;
      const x = c0.sx / c0.sum, y = c0.sy / c0.sum;
      const d = Math.hypot(x - me.xx, y - me.yy);
      const b = Math.atan2(y - me.yy, x - me.xx);
      // Between fights, take the near end of a large trail in front
      // of us. Leave a distant pile alone unless we made the kill.
      const own = loot && onDrop({ x, y });
      if (limitDetours && !own && (c.count < CFG.nearDropCount || d > 360 || Math.cos(b - me.ang) < 0.25)) continue;
      // Finish leftovers from our own kill or a trail already selected.
      if (loot && c.count < CFG.dropCount && !own &&
          !(state.lastGoal?.killDrop && Math.hypot(x - state.lastGoal.x, y - state.lastGoal.y) < C)) continue;
      if (d < (cautious ? bodyRadius(me) : minD)) continue;
      const foodEdge = world.edgeR - Math.hypot(x - world.cx, y - world.cy);
      if (foodEdge < 150 || foodEdge < foodBuffer) continue;
      if (d < turnR * 2.2 &&
          (Math.hypot(x - (me.xx + lx * turnR), y - (me.yy + ly * turnR)) < turnR * 0.9 ||
           Math.hypot(x - (me.xx - lx * turnR), y - (me.yy - ly * turnR)) < turnR * 0.9)) continue;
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
      if (cautious && (mult < 1 || world.heads.some(h =>
        Math.hypot(x - h.x, y - h.y) < Math.min(450, d + 150)))) continue;
      const lg = state.lastGoal;
      const stick = lg && Math.abs(x - lg.x) < 250 && Math.abs(y - lg.y) < 250 ? CFG.goalStick : 1;
      const value = c.sum * mult * stick / (tUs + 0.5);
      if (!best || value > best.value) best = { x, y, b, d, sum: c.sum, value, race };
    }
    return best;
  }

  // Intercept point: a spot in front of an enemy we can reach first.
  function findIntercept(me, world, sp, range, maxTurn = CFG.cutoffMaxTurn, onlyId = null, maxTime = CFG.cutT) {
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
      for (let t = 0.3; t <= maxTime; t += 0.1) {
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

  // A collision on the last rounded step can have tHit >= curHorizon.
  // Only a completed path has an endpoint to steer toward.
  const finished = sim => sim.x !== undefined && sim.tHit === curHorizon;

  function safeCrossing(sim) {
    return finished(sim) && !sim.soft && sim.minGap > 3 && sim.risk <= 0.15;
  }

  // Compare our actual turning path with the target's moving head. A point
  // counts only if we cross its lane and our tail will still be there on impact.
  let cutTrace = new Float64Array(0);
  const shieldTrace = new Float64Array(96);
  function hunterCut(me, world, speed, boostSpeed, omega, mayBoost, challenger) {
    let best = null;
    const cruise = (me.ssp || 5.39 + 0.4 * (me.sc || 1)) * CFG.unitsPerSp;
    const dt = CFG.simDt, steps = Math.round(curHorizon / dt);
    if (cutTrace.length < 2 * (steps + 1)) cutTrace = new Float64Array(2 * (steps + 1));
    cutTrace[0] = me.xx; cutTrace[1] = me.yy;
    const bodyLength = trailLength(me);
    const coasting = throttle(me, Math.min(speed, cruise), false);
    const sprint = mayBoost && throttle(me, boostSpeed, true);
    for (const h of world.heads) {
      if (h.dist > 1000 || (challenger && h !== challenger)) continue;
      const contact = h.r + bodyRadius(me);
      // Favor a larger kill only when two viable crossings are close.
      // At most 40 ms of reaction time can separate the two on size alone.
      const reward = Math.min(1, h.len / 150) * 0.12;
      const m = h.main;
      const minLead = Math.max(0.065, state.lat * 0.55);
      // Don't launch a long crossing based on a tiny rival's unfinished
      // turn at our shoulder. Keep pressing or take a short hook now.
      const turning = h.sprint && h.dist < 300 && Math.abs(angDiff(h.ang, h.wang)) > 0.25;
      // Aim along the actual predicted arc, including when the other snake is
      // turning into us. Sample both sides of the earliest reachable point.
      for (const boosted of (mayBoost ? [false, true] : [false])) {
        const v = boosted ? boostSpeed : Math.min(speed, cruise);
        const ramp = boosted ? sprint : coasting;
        const maxLead = CFG.maxCutLead;
        if (maxLead < minLead || h.dist > (v + h.v) * curHorizon + contact) continue;
        let prev = null;
        // A parallel run needs a hard turn across the lane. Aiming at a
        // sequence of future head positions alone misses those tight hooks.
        const laneSide = (me.yy - h.y) * Math.cos(h.wang) - (me.xx - h.x) * Math.sin(h.wang);
        // A broad turn across a cruising rival sometimes fits between
        // the usual angles. Check that opening before giving up the cut.
        const fine = !h.boosting && h.len >= 20 && h.dist < 550 && world.traffic <= 2 &&
          Math.abs(angDiff(h.ang, h.wang)) < 0.25;
        const hooks = Math.abs(laneSide) > 10 ? (fine ? 39 : h.dist < 440 ? 9 : 0) : 0;
        for (let j = 4 - hooks; j <= steps; j++) {
          let b, turn;
          if (j < 4) {
            const angle = fine ? 0.48 + (3 - j) * 0.06 : 0.6 + (3 - j) * 0.24;
            b = angNorm(h.wang - Math.sign(laneSide) * angle);
            turn = Math.abs(angDiff(me.ang, b));
          } else {
            const ix = 2 * (j + world.lagK);
            const dx = m[ix] - me.xx, dy = m[ix + 1] - me.yy;
            // During input lag and the first half of the turn we are still
            // travelling along our old heading. Aim from that projected position.
            const bend = Math.abs(angDiff(Math.atan2(dy, dx), me.ang));
            const run = travel(ramp, Math.min(j * dt * 0.65, state.lat + bend / (2 * omega)));
            const ax = dx - run * Math.cos(me.ang), ay = dy - run * Math.sin(me.ang);
            b = Math.atan2(ay, ax);
            turn = Math.abs(angDiff(me.ang, b));
            const distance = run + Math.hypot(ax, ay);
            const arrive = j * dt - contact / h.v;
            if (distance > travel(ramp, Math.max(0, arrive - minLead + 0.15)) ||
                distance < travel(ramp, Math.max(0, arrive - maxLead - turn / omega - state.lat))) continue;
          }
          if (turn > (boosted && !hooks ? 1.25 : CFG.cutoffMaxTurn)) continue;
          if (prev !== null && Math.abs(angDiff(b, prev)) < 0.014) continue;
          prev = b;
          const cand = { target: b, duelId: h.id, ramp };
          const sim = simulate(me, world, cand, v, omega, false, null, null, cutTrace);
          if (!safeCrossing(sim)) continue;
          if (state.trap.coverage >= 0.625 && (me.sct >= CFG.coilLen || (boosted && world.traffic >= 3))) {
            const out = Math.atan2(sim.y - me.yy, sim.x - me.xx);
            const width = Math.atan2(2 * bodyRadius(me) + v / omega, CFG.trapNear);
            if ([out, out - width, out + width].some(a => rayAt(state.trap, a) < CFG.trapNear)) continue;
          }
          // At each point along our turn, find the opponent's expected
          // course just after us and interpolate the actual lane crossing.
          const lag = Math.round((contact / h.v + 0.16) / dt);
          for (let k = 1; k <= steps; k++) {
            const arrival = Math.min(steps, k + lag);
            const ix = 2 * (arrival + world.lagK);
            const ux = (m[ix] - m[ix - 2]) / (h.v * dt), uy = (m[ix + 1] - m[ix - 1]) / (h.v * dt);
            const x = cutTrace[2 * k], y = cutTrace[2 * k + 1];
            const rx = x - m[ix], ry = y - m[ix + 1];
            const side = ry * ux - rx * uy;
            const across = (y - cutTrace[2 * k - 1]) * ux - (x - cutTrace[2 * k - 2]) * uy;
            if (Math.abs(across) < (travel(ramp, k * dt) - travel(ramp, (k - 1) * dt)) * 0.42 || side * (side - across) > 0) continue;
            const frac = side / across;
            const along = rx * ux + ry * uy - frac * ((x - cutTrace[2 * k - 2]) * ux + (y - cutTrace[2 * k - 1]) * uy);
            if (Math.abs(along) > h.v * 0.18) continue;
            const crossTime = (k - frac) * dt;
            if (turning && crossTime > 0.7) continue;
            const lead = arrival * dt + (along - contact) / h.v - crossTime;
            if (lead < minLead || lead > maxLead) continue;
            // The tail must still cover the lane when their head gets
            // there, including during acceleration and braking.
            if (travel(ramp, crossTime + lead) - travel(ramp, crossTime) > bodyLength + contact) continue;
            const cost = lead * 3 + crossTime * 0.5 + sim.risk * 3 + turn * 0.035 - reward;
            if (!best || cost < best.cost) best = {
              cost, boosted, cand, sim, dir: b, safe: true,
              attack: { kind: challenger ? 'counter' : 'cutoff', b, x, y, id: h.id, w: CFG.attackW, boost: boosted, lead, crossTime },
            };
            break;
          }
        }
      }
    }
    if (best && state.overlay) best.sim = simulate(me, world, best.cand, best.boosted ? boostSpeed : Math.min(speed, cruise), omega, true);
    return best;
  }

  // When we move across a target's nose, even a straight-running snake ends up
  // pointed at us. Keep the original heading through the crossing, but recheck
  // every tick for a turn, acceleration, another snake, or a blocked exit.
  function continueCut(me, world, boostSpeed, omega, mayBoost, now) {
    const cut = state.crossing;
    if (!cut || now > cut.until || !mayBoost) return null;
    const h = world.heads.find(e => e.id === cut.attack.id);
    // While still closing, keep updating the angle as both snakes
    // accelerate. Hold the line only for the last part of the pass.
    if (!h || h.dist > 360 || (h.boosting && !cut.wasBoosting) || Math.abs(angDiff(h.wang, cut.course)) > 0.13 ||
        Math.abs(angDiff(h.ang, cut.course)) > 0.35) return null;
    const side = (me.yy - h.y) * Math.cos(cut.course) - (me.xx - h.x) * Math.sin(cut.course);
    if (side * cut.side < -(h.r + bodyRadius(me) + 35)) return null;
    const cand = { ...cut.cand, ramp: throttle(me, boostSpeed, true) };
    const sim = simulate(me, world, cand, boostSpeed, omega, state.overlay);
    if (!safeCrossing(sim)) return null;
    return { ...cut, cand, sim, safe: true, dir: cand.target };
  }

  // Alongside another snake, a cruise-speed turn can run into its neck.
  // Check a short sprint into the inside lane, then straighten out next to
  // the head. Recheck for a tighter crossing every tick during the sprint.
  function shoulderRun(me, world, attack, boostSpeed, omega) {
    const h = world.heads.find(e => e.id === attack.id);
    if (!h || h.dist > 480 || Math.abs(angDiff(me.ang, h.wang)) > 0.95) return null;
    const ux = Math.cos(h.wang), uy = Math.sin(h.wang);
    const dx = me.xx - h.x, dy = me.yy - h.y;
    const side = dy * ux - dx * uy, ahead = dx * ux + dy * uy;
    if (ahead > 120 || Math.abs(side) < 12) return null;
    // Allow time to gain the lead. Starting a sprint from cruise takes
    // several more ticks than holding one that is already at full speed.
    const ramp = throttle(me, boostSpeed, true);
    let steps = Math.ceil(0.25 / CFG.simDt);
    while (steps * CFG.simDt < 0.8 &&
        ahead + travel(ramp, steps * CFG.simDt) - h.v * steps * CFG.simDt < 100) steps++;
    const run = steps * CFG.simDt;
    const then = { target: h.wang, duelId: h.id, ramp, shoulder: true };
    for (const gap of [18, 32, 52, 78]) {
      const offset = Math.sign(side) * (bodyRadius(me) + h.r + gap);
      const b = angNorm(h.wang + Math.atan2(offset - side, travel(ramp, run)));
      const cand = { target: b, duelId: h.id, ramp, shoulder: true };
      const pre = simulate(me, world, cand, boostSpeed, omega, state.overlay, null, steps);
      if (pre.tHit !== Infinity) continue;
      const sim = simulate(me, world, then, boostSpeed, omega, state.overlay, pre);
      if (!safeCrossing(sim)) continue;
      return { cand, dir: b, sim, safe: true, boosted: true,
        attack: { ...attack, b, x: pre.x, y: pre.y, boost: true } };
    }
    return null;
  }

  // Opponents following a kill trail have a predictable line. Prefer
  // intercepting one of them when choosing between open approaches.
  // This never supplies a steering point or overrides a close fight.
  function feedingLane(world, h, ux, uy) {
    let count = 0;
    for (const f of world.foods) {
      if (!f.rich) continue;
      const dx = f.x - h.x, dy = f.y - h.y;
      const along = dx * ux + dy * uy;
      if (along < 0 || along > 420 || Math.abs(dx * uy - dy * ux) > h.r + 85) continue;
      if (++count >= CFG.dropCount) return true;
    }
    return false;
  }

  // Approach alongside the projected path. Aiming straight at the head leaves no
  // room to cross in front when the intercept window opens.
  function flankTarget(me, world, trap, inDuel) {
    // A small snake sliding by can briefly enter the edge of our
    // approach. Keep closing on the bigger head unless the passer
    // actually turns in, the lane closes, or a close attack is ready.
    const openField = !inDuel && trap.openGap > CFG.warnArc && trap.coverage < 0.55 &&
      !world.heads.some(h => h.dist < 650 && (h.boosting ||
        Math.cos(Math.atan2(me.yy - h.y, me.xx - h.x) - h.wang) > 0.4));
    const last = state.mode === 'pursue' && state.debug?.attack?.id;
    let best = null;
    for (const h of world.enemies) {
      const ux = Math.cos(h.wang), uy = Math.sin(h.wang);
      const side = (me.yy - h.y) * ux - (me.xx - h.x) * uy >= 0 ? 1 : -1;
      // Stay close to the shoulder until we have enough lead to turn in.
      // A distant waypoint made us peel away as the two heads drew level.
      const offset = h.r + bodyRadius(me) + 24 + Math.min(24, h.v * state.lat * 0.4);
      const lead = clamp(0.55 * h.dist, 65, 400);
      const x = h.x + ux * lead - side * uy * offset, y = h.y + uy * lead + side * ux * offset;
      const b = Math.atan2(y - me.yy, x - me.xx);
      if (Math.hypot(x - world.cx, y - world.cy) > world.edgeR - 250) continue;
      const distance = Math.hypot(x - me.xx, y - me.yy);
      const leadOnRival = (me.xx - h.x) * ux + (me.yy - h.y) * uy;
      // No sprint can win a straight race when we are a full turn behind
      // a boosting head. Keep tracking it in case it turns across us.
      const openingSpeed = -leadOnRival * h.v / Math.max(h.dist, 1);
      const outOfReach = leadOnRival < -180 && openingSpeed > CFG.boostSp * CFG.unitsPerSp * 0.85;
      // Stay with a large, reachable rival for up to one extra second
      // when another head briefly edges ahead in the ranking.
      const blocked = rayAt(trap, b) < Math.min(distance, 700) - 60;
      const chase = openField && !blocked && !outOfReach && h.dist < 2050 && h.len >= 45 &&
        Math.hypot(x - world.cx, y - world.cy) < world.edgeR - 950;
      const value = chase ? Math.min(1450, 13 * h.len) + (last === h.id ? 420 : 0) :
        !inDuel && h.dist < 950 && !outOfReach ? Math.min(420, 4.2 * h.len) : Math.min(200, h.len * 1.6);
      const feeding = !inDuel && !blocked && !outOfReach && h.dist < 1450 &&
        world.foods.length >= CFG.dropCount && feedingLane(world, h, ux, uy);
      const cost = distance + 120 * Math.abs(angDiff(b, me.ang)) +
        (blocked ? 600 : 0) - (feeding ? 310 : 0) +
        (outOfReach ? 900 : 0.45 * openingSpeed) - value;
      if (!best || cost < best.cost) best = {
        kind: 'pursue', id: h.id, b, x, y, cost, w: CFG.attackW,
        boost: chase || (!outOfReach && h.dist < 950 && (h.dist > 300 || leadOnRival < 100)),
      };
    }
    return best;
  }

  function encircleTarget(me, world) {
    const myLen = me.sct || me.pts.length;
    if (myLen < CFG.encircleLen) { state.encircle = null; return null; }
    const now = performance.now(), skip = state.encircleSkip;
    let cur = state.encircle && world.enemies.find((e) => e.id === state.encircle.id);
    if (!cur) {
      state.encircle = null;
      let pick = null;
      for (const e of world.enemies) {
        if (e.dist > 700 || e.len > myLen * CFG.encircleRatio || e.len < CFG.encircleMinLen) continue;
        if (skip && e.id === skip.id && now < skip.until) continue;
        if (!pick || e.dist < pick.dist) pick = e;
      }
      if (!pick) return null;
      let bodyLen = 0;
      const p = me.pts;
      for (let i = 1; i < p.length; i++) bodyLen += Math.hypot(p[i].xx - p[i - 1].xx, p[i].yy - p[i - 1].yy);
      state.encircle = { id: pick.id, R: clamp(bodyLen / TAU * 0.85, 140, 700), since: now };
      cur = pick;
    }
    if (cur.dist > 1100) { state.encircle = null; return null; }
    if (now - state.encircle.since > CFG.encircleMaxMs) {
      state.encircleSkip = { id: cur.id, until: now + CFG.encircleCooldownMs };
      state.encircle = null; return null;
    }
    state.encircle.R = Math.max(90 + cur.r * 2, state.encircle.R * 0.997);
    const R = state.encircle.R;
    const cx = cur.x + Math.cos(cur.ang) * cur.v * 0.3, cy = cur.y + Math.sin(cur.ang) * cur.v * 0.3;
    const d = Math.hypot(cx - me.xx, cy - me.yy);
    const phi = Math.atan2(cy - me.yy, cx - me.xx);
    const off = d > R ? (Math.PI / 2) * clamp(1 - (d - R) / R, 0, 1) : Math.PI / 2 + clamp((R - d) / R, 0, 0.6);
    const t1 = angNorm(phi - off), t2 = angNorm(phi + off);
    return { b: Math.abs(angDiff(t1, me.ang)) < Math.abs(angDiff(t2, me.ang)) ? t1 : t2, x: cx, y: cy, R, id: cur.id, len: cur.len };
  }

  // Estimate crowding near the end of each route before nearby heads
  // reach the emergency radius. A single long snake approaching a
  // feeding route can close it off before our normal crowd check trips.
  function growthTraffic(me, world) {
    const nearby = [];
    const wrapLen = Math.max(60, (me.sct || me.pts.length) * 0.7);
    let hasWrapper = false;
    for (const h of world.heads) {
      if (h.dist > 1900) continue;
      const k = 2 * (world.lagK + Math.round(0.8 / CFG.simDt));
      const approaching = (me.xx - h.x) * Math.cos(h.wang) + (me.yy - h.y) * Math.sin(h.wang);
      const canWrap = h.len >= wrapLen && approaching > -h.dist * 0.35;
      hasWrapper ||= canWrap;
      nearby.push({ x: h.main[k], y: h.main[k + 1], canWrap });
    }
    if (nearby.length < 2 && !hasWrapper) return null;
    return (sim) => {
      let pressure = 0, closest = 0, wrap = 0;
      for (const h of nearby) {
        const x = sim.x - h.x, y = sim.y - h.y;
        const w = Math.max(0, 1 - (x * x + y * y) / 1210000);
        pressure += w; closest = Math.max(closest, w);
        if (h.canWrap) wrap = Math.max(wrap, 1 - (x * x + y * y) / 2250000);
      }
      return 95 * (pressure - closest) + 175 * wrap;
    };
  }

  // ---------------------------------------------------------------- decision
  function decide(me) {
    const myLen = me.sct || me.pts.length;
    CFG = settings;
    if (settings.hunter) {
      CFG = !state.attack ? growth : state.lastKills >= 15 ? streak : endurance;
    }
    const hunter = CFG.hunter && state.attack;
    // Using the same threshold for both transitions aborted a chase as soon
    // as the first segment burned off on the live server.
    if (!hunter || myLen <= CFG.refuelAt) state.fueled = false;
    else if (myLen >= CFG.boostReserve) state.fueled = true;
    const refuel = hunter && !state.fueled && state.boost;
    const world = buildWorld(me, !hunter || refuel);
    curHorizon = clamp(CFG.horizon + myLen / 400, CFG.horizon, CFG.maxHorizon);
    world.lagK = clamp(Math.round(state.lat * 0.5 / CFG.simDt), 0, 4);
    world.trail = new Grid(world.cell);
    predictHeads(me, world, Math.round(curHorizon / CFG.simDt));
    FG.m = 0;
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
    const canBoost = state.boost && myLen > (hunter ? CFG.escapeReserve : CFG.minBoostLen);

    if (hunter) trackKillDrop(me, world, now);
    let crossing = hunter && continueCut(me, world, boostSpeed, omega, canBoost, now);
    let pursuer = null, pursuitTime = Infinity;
    let crowd = 0, threat = 0;
    for (const h of world.heads) {
      if (hunter && (!crossing || crossing.attack.id !== h.id) && h.dist < (h.boosting ? 850 : 525)) {
        const toward = Math.atan2(me.yy - h.y, me.xx - h.x);
        const t = h.dist / h.v, aim = Math.abs(angDiff(h.wang, toward));
        // A passing snake can be facing roughly our way yet miss by several
        // body widths. Leave extra room for boosters and snakes turning in.
        const course = Math.abs(angDiff(h.ang, toward));
        const closing = h.boosting || aim + 0.12 < course ||
          Math.sin(aim) * h.dist < h.r + bodyRadius(me) + 65;
        if (closing && aim < 0.55 && course < 0.85 && t < pursuitTime) {
          pursuer = h; pursuitTime = t;
        }
      }
      if (h.dist < CFG.crowdRadius) crowd++;
      if (h.dist < 600 && Math.abs(angDiff(h.ang, Math.atan2(me.yy - h.y, me.xx - h.x))) < 0.9) threat++;
    }
    world.traffic = crowd;
    const crowded = crowd > CFG.crowdLimit;
    if (++state.trapFrame % 2 === 0 || !state.trap || state.trap.wrapping) state.trap = trapCheck(me, world, state.trap ? state.trap.escape : null, canBoost ? boostSpeed : speed);
    const trap = state.trap;
    // one snake covering over half the rays is curving around us (a straight wall tops out near 0.5),
    // however wide the gap still is: leave now, not when the gap is narrow
    const wrapE = trap.wrapId !== null ? world.enemies.find((e) => e.id === trap.wrapId) : null;
    const bigWrap = !!wrapE && wrapE.len >= myLen * 0.8;
    const curving = !!wrapE && Math.abs(wrapE.bend) >= 1.2;
    // A lone straight charger can sweep across most predicted rays. It
    // hasn't encircled us if the open-time rays still show a wide exit.
    const closeRival = hunter && world.heads.some(h => h.dist < 460);
    // A curved body can be turning away from us. If its head and neck
    // both put us outside the bend, meet the head on the open flank.
    const outsideBend = hunter && curving && wrapE.dist < 750 && trap.openGap > Math.PI &&
      trap.wrapFrac < 0.45 && [wrapE.ang, wrapE.wang].every(a =>
        Math.sign(wrapE.bend) * ((me.yy - wrapE.y) * Math.cos(a) - (me.xx - wrapE.x) * Math.sin(a)) <
          -bodyRadius(me) - wrapE.r);
    // A long rival sweeping sideways can already wall off most of the
    // circle while its neck is still straight. Don't chase it around the
    // inside of the arc. A genuine crossing still gets first choice early.
    const sweeping = !outsideBend && (hunter || CFG === growth) && bigWrap && wrapE.len >= 65 && trap.wrapFrac >= 0.35 &&
      Math.abs(Math.sin(Math.atan2(me.yy - wrapE.y, me.xx - wrapE.x) - wrapE.wang)) > 0.78;
    const closingRing = sweeping && trap.wrapFrac >= 0.5;
    // At length 10,830 a straight-looking duel overrode 79% blocked
    // rays. Large snakes need an exit wide enough for the next turn.
    const boxed = hunter && myLen >= CFG.coilLen && trap.coverage >= 0.625 && !crossing;
    // A long trail behind a charging head can look like a ring long
    // before it closes. Fight across the open side while it stays wide.
    const openCharge = pursuer && trap.openGap > Math.PI && trap.coverage < 0.625 &&
      trap.wrapFrac < 0.42 && !sweeping && crowd <= 2;
    // A distant curl can fill the far rays, even while we can reach
    // most of the nearby field before the head gets there. Keep closing
    // on the rival as long as the near exit spans more than half a turn.
    const openApproach = hunter && !sweeping && crowd <= 2 && trap.openGap >= 3.6 &&
      trap.coverage < 0.625 && trap.wrapFrac < 0.48 && world.heads.some(h => h.dist < 950);
    // A short snake racing at us can block most of the trap
    // rays with its future path. Counter before it arrives if that
    // trail will clear in time, keeping close shield turns intact.
    const oncoming = wrapE && (wrapE === pursuer || (crossing && crossing.attack.kind === 'counter' && crossing.attack.id === wrapE.id));
    const shortRush = hunter && oncoming && !state.shieldSide &&
      !sweeping && !curving && crowd === 1 && wrapE.bodyL < CFG.trapNear &&
      (wrapE.dist > 350 || Math.abs((me.xx - wrapE.x) * Math.sin(wrapE.wang) -
        (me.yy - wrapE.y) * Math.cos(wrapE.wang)) < bodyRadius(me) + wrapE.r + 25) &&
      trap.openGap > 4.1;
    const ordinaryDuel = !boxed && !closingRing && (pursuer || crossing || closeRival || outsideBend || openApproach) &&
      threat <= 1 && !crowded && (!curving || outsideBend || openCharge || openApproach) && trap.openGap > CFG.trapArc;
    const openDuel = hunter && (shortRush || ordinaryDuel) &&
      world.edgeR - Math.hypot(me.xx - world.cx, me.yy - world.cy) > CFG.trapNear;
    const wrapped = !openDuel && (closingRing || trap.wrapping ||
      (trap.wrapFrac >= 0.5 && !!wrapE && wrapE.len >= myLen * 0.5 && (curving || trap.wrapFrac >= 0.6)) ||
      // any size: a snake curled over half a turn round a third of us while the ring is half shut
      // (live: a len-64 snake boosted round us at a kill pile; we fed until the gap was gone)
      (!!wrapE && Math.abs(wrapE.bend) >= 2 && trap.wrapFrac >= 0.33 && trap.gapWidth < CFG.warnArc));
    const trapped = (!openDuel && trap.gapWidth < CFG.trapArc) || wrapped;
    const closed = trapped && trap.openGap === 0;   // no ray gets out even before heads close it: nothing to break out through
    // ring forming: leave while the opening is wide (far arc narrow only counts when one snake curls around us)
    const pressed = !openDuel && !trapped && ((boxed && trap.farGap < CFG.trapArc) || trap.gapWidth < CFG.warnArc || (curving && trap.farGap < CFG.trapArc && trap.wrapFrac >= 0.25) ||
      (curving && bigWrap && trap.wrapFrac >= 0.33));
    // Try the challenger's lane first. If a cut isn't open, swing onto a
    // flank and try again next tick. Only disengage under immediate pressure.
    // continueCut already rechecks all other heads with full margins.
    // A second snake following from behind should not cancel that lane.
    const twoThreatLane = hunter && threat === 2 && !crowded && !trapped && !pressed &&
      !sweeping && trap.coverage < 0.625 && trap.openGap > CFG.trapArc;
    if (pursuer && !twoThreatLane) crossing = null;
    const duel = hunter && !trapped && !pressed && threat <= 1 && !crowded && pursuer;
    // Two incoming heads used to cancel every attack, even when the
    // second was well behind us. Allow a clean crossing on the faster
    // threat while checking the other one's full turn and boost envelope.
    const counter = (duel || (twoThreatLane && !crossing && pursuer)) &&
      hunterCut(me, world, speed, boostSpeed, omega, canBoost, pursuer);
    const hook = duel && !counter && duel.dist > duel.r + bodyRadius(me) + duel.v * state.lat;
    // A large booster can gain the full radius of a coil before the
    // normal trap alarm. Match its sprint while the lane is still open.
    let charger = null;
    if (CFG === growth && !trapped && !pressed) {
      for (const h of world.heads) {
        if (!h.boosting || h.len < Math.max(60, myLen * 0.7) || h.dist > 1500) continue;
        const toward = Math.atan2(me.yy - h.y, me.xx - h.x);
        if (Math.cos(h.wang - toward) < 0.55 || Math.cos(h.ang - toward) < 0.35) continue;
        if (!charger || h.dist < charger.dist) charger = h;
      }
    }
    if (counter || hook || crossing || openDuel) state.flee = null;
    if ((wrapped || pressed) && bigWrap) state.flee = { id: wrapE.id, until: now + (hunter ? 250 : CFG.fleeMs) };
    else if (charger) state.flee = { id: charger.id, until: now + 900, pursuit: true };
    else if (pursuer && !counter && !hook && !crossing) state.flee = { id: pursuer.id, until: now + 200, pursuit: true };
    else if (!state.flee && !hunter) {
      // every recorded wrap began with a much bigger head coming our way while we fed: leave before it curls
      for (const h of world.heads) {
        if (h.len < Math.max(myLen * CFG.predatorK, myLen + 30) || h.dist > CFG.predatorRange) continue;
        if (Math.cos(angDiff(h.ang, Math.atan2(me.yy - h.y, me.xx - h.x))) > 0.6) { state.flee = { id: h.id, until: now + CFG.fleeMs }; break; }
      }
    }
    let fleeE = state.flee && now < state.flee.until ? world.enemies.find((e) => e.id === state.flee.id && e.dist < 2000) : null;
    if (hunter && fleeE && state.flee.pursuit && !pursuer && fleeE.dist > 250 && !pressed && !trapped) {
      const toward = Math.atan2(me.yy - fleeE.y, me.xx - fleeE.x);
      if (Math.cos(fleeE.ang - toward) < 0 && Math.cos(fleeE.wang - toward) < 0) fleeE = null;
    }
    if (!fleeE) state.flee = null;
    else if (!hunter && !state.flee.pursuit && fleeE.dist < CFG.fleeHoldRange) state.flee.until = Math.max(state.flee.until, now + 3000);
    // inside the hunter's curl "away from its body" points into the ring (live: fled into the far wall
    // while the way out was behind us): flee through the opening instead
    const fleeAng = !fleeE ? null : fleeE.id === trap.wrapId && trap.wrapFrac >= 0.25 ? trap.escape
      : state.flee.pursuit ? Math.atan2(me.yy - fleeE.y, me.xx - fleeE.x) : Math.atan2(me.yy - fleeE.bcy, me.xx - fleeE.bcx);
    // every wrap so far started with a much bigger snake's head getting close: keep those heads at a distance
    let bx = 0, by = 0;
    for (const h of world.heads) {
      if (h.len < myLen * 2 || h.len < myLen + 30 || h.dist > 800) continue;
      const away = Math.abs(angDiff(h.ang, Math.atan2(me.yy - h.y, me.xx - h.x))) > 2;
      const w = clamp(1 - (h.dist - 150) / 650, 0, 1) * (away ? 0.5 : 1);
      bx += (me.xx - h.x) / h.dist * w; by += (me.yy - h.y) / h.dist * w;
    }
    const bullyW = hunter ? 0 : Math.min(1, Math.hypot(bx, by)) * CFG.bullyW;
    const bullyAng = bullyW > 3 ? Math.atan2(by, bx) : null;
    // Food along a path can score thousands of points for one fresh kill.
    // In a closing ring this swamped even the best escape direction.
    const leavePile = CFG === growth && (trapped || pressed || sweeping || !!charger || (crowd >= 3 && threat) ||
      (trap.coverage >= 0.5 && (threat || trap.wrapFrac >= 0.33)));
    const defensive = leavePile || crowded || trapped || (pressed && bigWrap) || !!fleeE;

    let chaser = null;
    if (!hunter && !leavePile && state.attack && !trapped && crowd <= 2) {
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
      if (!icp && canBoost && !refuel) { icp = findIntercept(me, world, boostSpeed, range, maxTurn, onlyId); if (icp) icp.boost = true; }
      return icp;
    };
    const hunting = myLen >= CFG.huntLen;
    // attacking (circling a small snake, chasing a cut) keeps us busy in one spot: exactly when a bigger
    // snake coils around both of us (live death). only hunt with no bigger snake around
    const bigNear = !hunter && world.heads.some((h) => h.len > myLen * 1.2 && h.dist < CFG.bigNearR);
    // pacerBoost: smaller boosters pacing us from behind-beside (live A 11143: x0.44 and x0.74 one each side for 9 s;
    // B 6548, B 7031) only got level and cut across our front once we dropped to normal speed. Matching their speed
    // costs ~4 score/s; in the sim's flank2 every run that kept boosting lived
    // Not for tiny ones (< 0.1x) or within 1200 of the edge: live B 4394 boosted 9 s with two x0.05-0.08 pacers on a
    // heading 0-0.9 rad off the outward direction, from 2000 out, into the map edge
    const pacer = CFG.pacerBoost > 0 && world.edgeR - Math.hypot(me.xx - world.cx, me.yy - world.cy) > 1200 &&
      world.heads.some((h) => h.boosting && h.dist < 450 && h.len < myLen && h.len >= myLen * 0.1 &&
        Math.abs(angDiff(Math.atan2(h.y - me.yy, h.x - me.xx), me.ang)) > 1.3);
    const calm = !trapped && !pressed && !bigNear && !fleeE && threat <= 1 && now - state.lastDangerT > CFG.attackCooldown * 1000;
    let attack = null, cutPlan = null;
    if (hunter && !trapped && !pressed && (threat <= 1 || twoThreatLane)) {
      cutPlan = counter || crossing || (!pursuer && threat <= 1 && hunterCut(me, world, speed, boostSpeed, omega, canBoost));
    }
    const nearbyTarget = hunter && world.heads.some(h => h.dist < 950);
    // A snake at our shoulder always gets priority. Even at four
    // segments we can still spend a short burst on a crossing.
    const canForage = !cutPlan && !closeRival && !pursuer && !trapped && !pressed && !crowded && !fleeE && !threat;
    let goal = null;
    if (hunter && !sweeping && canForage && world.foods.length) {
      // Rank only eligible piles. An unrelated jackpot across the map
      // must not hide the smaller trail from the kill we just made.
      const limitDetours = nearbyTarget && (!refuel || canBoost);
      if (!limitDetours || state.drop || world.foods.length >= CFG.nearDropCount) goal = findFoodGoal(me, world, trap, turnR, speed, omega, boostSpeed, 'loot', limitDetours);
      if (goal) goal.killDrop = true;
      else if (refuel && (!nearbyTarget || !canBoost)) {
        goal = findFoodGoal(me, world, trap, turnR, speed, omega, boostSpeed, 'refuel');
      }
    } else if (!hunter && !leavePile) goal = findFoodGoal(me, world, trap, turnR, speed, omega, boostSpeed);
    if (!hunter && !leavePile && CFG.pathFoodW > 0) buildFoodGrid(me, world.foods, curHorizon * CFG.boostSp * CFG.unitsPerSp + 100);
    // Once a safe drop wins, follow its curve using only large pellets
    // from that patch. Selecting a rival above disables this immediately.
    if (goal?.killDrop) {
      const trail = world.foods.filter(f => f.rich && Math.hypot(f.x - goal.x, f.y - goal.y) < 380);
      buildFoodGrid(me, trail, curHorizon * boostSpeed + 100);
    }
    if (hunter) {
      if (cutPlan) {
        attack = cutPlan.attack;
        state.encircle = null;
      } else if (hook) {
        // Pass off the incoming head's shoulder and face back into the fight.
        const bearing = Math.atan2(duel.y - me.yy, duel.x - me.xx);
        const side = angDiff(bearing, me.ang) > 0 ? -1 : 1;
        const b = angNorm(bearing + side * Math.asin(Math.min(0.95, (duel.r + bodyRadius(me) + 30 + duel.v * state.lat * 0.35) / duel.dist)));
        attack = { kind: 'counter', id: duel.id, b, w: CFG.attackW, boost: false,
          x: me.xx + Math.cos(b) * duel.dist, y: me.yy + Math.sin(b) * duel.dist };
        state.encircle = null;
      } else if (!sweeping && !crowded && !goal && (calm || (!trapped && !pressed && !fleeE && threat <= 1 && nearbyTarget))) {
        if (closeRival) state.encircle = null;
        const enc = !closeRival && encircleTarget(me, world);
        attack = enc ? { ...enc, kind: 'encircle', w: CFG.encircleW } : flankTarget(me, world, trap, closeRival);
      } else state.encircle = null;
    } else if (chaser) {
      state.encircle = null;
      const icp = findCut(CFG.counterRange, Math.PI, chaser.h.id);
      attack = {
        kind: 'counter', id: chaser.h.id, w: CFG.counterW, spin: chaser.rel > 0 ? 1 : -1, boost: !!(icp && icp.boost),
        b: icp ? icp.b : null, x: icp ? icp.x : chaser.h.x, y: icp ? icp.y : chaser.h.y,
      };
      world.ignoreRiskId = chaser.h.id;
    } else if (!calm || !state.attack || CFG === growth) state.encircle = null;
    else {
      const enc = encircleTarget(me, world);
      // weight by what the kill drops (live: 136s of circling small snakes for 1 kill lost to plain feeding)
      if (enc) attack = { kind: 'encircle', b: enc.b, x: enc.x, y: enc.y, w: Math.min(CFG.encircleW, CFG.encircleLenW * enc.len), R: enc.R, id: enc.id };
      else if (hunting) {
        const icp = findCut(900);
        if (icp) attack = { kind: 'cutoff', b: icp.b, x: icp.x, y: icp.y, w: CFG.attackW, id: icp.e.id, boost: !!icp.boost };
      }
      if (attack && crowd <= 1) world.ignoreRiskId = attack.id;
    }

    // Work around the outside of traffic until a real crossing opens.
    // Boosting on approach spent the only safe turn between two tiny heads.
    // Without fresh server positions a boost can carry us through a
    // turn we haven't seen yet. Stay on the flank at cruise speed
    // until the next update. A committed crossing has its own checks.
    if (hunter && window.lagging && attack?.kind === 'pursue') attack.boost = false;
    const busyApproach = attack?.kind === 'pursue' &&
      (crowd >= 3 || (myLen >= CFG.coilLen && trap.coverage >= 0.5) || (trap.coverage >= 0.38 && (crowd >= 2 ||
        world.heads.some(h => h.id === attack.id && h.len < myLen * CFG.ramShieldRatio))));
    if (busyApproach) {
      attack.boost = false;
      attack.w *= 0.3;
    }
    if (hunter && !busyApproach && canBoost && !refuel && !cutPlan && attack && ((attack.kind === 'pursue' && attack.boost) || hook)) {
      cutPlan = shoulderRun(me, world, attack, boostSpeed, omega);
      if (cutPlan) attack = cutPlan.attack;
    }
    if (cutPlan && !crossing && cutPlan.boosted && cutPlan.attack.crossTime != null) {
      const h = world.heads.find(e => e.id === cutPlan.attack.id);
      const side = (me.yy - h.y) * Math.cos(h.wang) - (me.xx - h.x) * Math.sin(h.wang);
      state.crossing = { cand: cutPlan.cand, attack: cutPlan.attack, boosted: cutPlan.boosted,
        course: h.wang, wasBoosting: h.boosting, side: Math.sign(side), until: now + 1000 * (cutPlan.attack.crossTime + 0.22) };
    } else if (!crossing || !cutPlan) state.crossing = null;
    // When two pursuit lines are almost identical, take the one
    // through the dropped mass. This cannot start a detour or move
    // the interception point of an actual cutoff.
    const chaseTrail = hunter && attack?.kind === 'pursue' && !cutPlan && !busyApproach &&
      !threat && !window.lagging && world.foods.length >= (refuel ? 1 : CFG.dropCount);
    if (chaseTrail) {
      const near = world.foods.filter(f => (refuel || f.rich) && f.d < speed * curHorizon + 90);
      if (near.length && (refuel || near.length >= CFG.dropCount)) buildFoodGrid(me, near, speed * curHorizon + 100);
    }
    world.goalX = goal ? goal.x : 1e9; world.goalY = goal ? goal.y : 1e9;
    const goalReach = goal ? Math.min(goal.d, speed * curHorizon) : 1;
    const jackpot = !!goal && goal.sum >= CFG.jackpot;
    const goalW = goal ? clamp(goal.sum / CFG.goalDiv, hunter ? 60 : 4, CFG.goalMaxW) * (closed ? 0.05 : fleeE || trapped ? 0.15 : defensive ? (jackpot ? 0.7 : 0.3) : 1) : 0;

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
    if (attack && attack.b !== null) {
      cands.push({ target: attack.b });
      // Only the chosen rival gets the close-pass margin. Try both sides
      // of its shoulder, keeping the normal margins for every other snake.
      if (hunter && !busyApproach && !cutPlan && (hook || attack.kind === 'pursue')) {
        for (let i = -6; i <= 6; i++) cands.push({ target: angNorm(attack.b + i * 0.075), duelId: attack.id });
      }
    }
    if (goal) cands.push({ target: goal.b });
    if (trapped) cands.push({ target: trap.escape });
    if (state.lastTarget !== null) cands.push({ target: state.lastTarget });

    const foodMul = trapped ? 0.1 : coil ? 0.2 : fleeE ? 0.3 : 1;
    // tie-break for plans that all hit (tieKeepW): last tick's command, except a hit at the very first step near the
    // edge: there we are already in its margin, every plan "hits" at once, and keeping the command held us pressed
    // into it (live B 9544: 48 s sliding along the edge on one heading, then dead; the old tie went straight behind)
    const edgeIn = world.edgeR - Math.hypot(me.xx - world.cx, me.yy - world.cy) < CFG.edgeTieD;
    const inAng = Math.atan2(world.cy - me.yy, world.cx - me.xx);
    const keepOf = (dir, spin) => state.lastTarget === null || spin ? 0 : Math.cos(angDiff(dir, state.lastTarget));
    const tieOf = (dir, spin, tHit) => edgeIn && tHit <= CFG.simDt + 1e-6 ? (spin ? 0 : Math.cos(angDiff(dir, inAng))) : keepOf(dir, spin);
    const scoutInward = hunter && !attack && !goal && !defensive && !threat &&
      Math.hypot(me.xx - world.cx, me.yy - world.cy) > world.edgeR * 0.7;
    const trafficCost = CFG === growth && !trapped && !pressed ? growthTraffic(me, world) : null;
    const edgeDistance = world.edgeR - Math.hypot(me.xx - world.cx, me.yy - world.cy);
    // On a long boosted turn the requested angle can face inward while
    // the actual arc still ends beside the wall. Score the projected exit
    // even during a breakout, keeping every collision-free route available.
    const edgePressure = CFG === growth ? clamp(1 - edgeDistance / Math.min(3600, world.edgeR * 0.35), 0, 1) : 0;
    const edgeCost = sim => {
      if (!edgePressure || sim.x === undefined) return 0;
      const clearance = world.edgeR - Math.hypot(sim.x - world.cx, sim.y - world.cy) - world.edgeShrink;
      const loss = clamp((edgeDistance - clearance) / 500, -0.6, 1.6);
      return edgePressure * (90 * loss + 190 * clamp(1 - clearance / 1200, 0, 1));
    };
    const openW = threat || defensive ? 12 : 4;
    const spaceW = CFG.spaceW * (pressed || trapped || threat || fleeE ? 3 : 1);

    // noHold: a plan that only starts spinning after its first leg (we only ever run the first leg)
    function evaluate(sim, dir, spin, noHold) {
      const safe = finished(sim);
      // tieKeepW: when every plan hits, ties (all at 0.25 s, same gap) went to the first candidate, aimed straight behind
      // us. Re-aimed each tick, the game turned a random side every frame and we went straight into the hit:
      // in the last 15 frames of 36 death boxes 30% of commands were within 0.14 rad of straight behind (2% earlier)
      if (!safe) return { safe, score: -1000 + sim.tHit * 100 + sim.minGap * 0.01 - sim.risk * 10 + CFG.tieKeepW * tieOf(dir, spin, sim.tHit) };
      const keep = hunter && state.lastTarget === null && !spin ? Math.cos(angDiff(dir, me.ang)) : keepOf(dir, spin);
      // Once a drop wins, prefer a path through the whole trail.
      // The old cap tied routes after just a handful of pellets.
      const food = goal?.killDrop ? Math.min(450, sim.food * 0.65) :
        chaseTrail && !spin && !sim.soft && sim.minGap > CFG.attackGap &&
          Math.abs(angDiff(dir, attack.b)) < 0.16 ? Math.min(32, sim.food * 0.24) :
        hunter || leavePile ? 0 : (FG.m ? sim.food * CFG.pathFoodW : foodScore(me, world, dir, turnR) * CFG.foodLocalW) * foodMul;
      const open = clamp(sim.minGap / 250, 0, 1);
      let att = 0;
      if (attack && sim.minGap > (hunter ? 3 : CFG.attackGap)) {
        if (!spin && attack.b !== null) att = attack.w * gauss(angDiff(dir, attack.b), 0.22);
        else if (spin && attack.kind === 'counter' && spin === attack.spin) att = attack.w * 0.7;
      }
      // path mode: share of the possible approach to the goal this path makes (closest point, not end heading)
      const gb = !goal ? 0 : FG.m ? goalW * clamp((goal.d - Math.sqrt(sim.gd2)) / goalReach, 0, 1)
        : !spin ? goalW * gauss(angDiff(dir, goal.b), 0.25) : 0;
      // enclosed: no escape heading exists and "away from the hunter" points into its ring
      const esc = (trapped || pressed || leavePile || (sweeping && !attack)) && !spin && !closed ? (trapped ? 150 : bigWrap ? 100 : 60) * gauss(angDiff(dir, trap.escape), 0.25) : 0;
      const space = spaceW * rayAt(trap, dir) / CFG.trapRange +
        (scoutInward && !spin ? 24 * Math.cos(angDiff(dir, inAng)) : 0) - edgeCost(sim) -
        (trafficCost && sim.x !== undefined ? trafficCost(sim) : 0);
      const flee = closed || spin ? 0 : (fleeAng !== null ? CFG.fleeW * Math.cos(angDiff(dir, fleeAng)) : 0) +
        (bullyAng !== null ? bullyW * Math.cos(angDiff(dir, bullyAng)) : 0);
      // enclosed and off-centre: head for the middle first (the spin bonus shrinks while we're far out)
      const toMid = closed && !spin ? CFG.holdW * 0.7 * clamp(pOff / (2 * turnR), 0, 1) * Math.cos(angDiff(dir, pAng)) : 0;
      const cb = closed && spin ? (noHold ? 0 : holdB(spin)) : coil && spin === coil ? 40 : 0;
      const spinCost = spin && !coil && !closed ? 6 : 0;
      const riskW = !hunter && jackpot && gb > goalW * 0.5 ? CFG.riskWeight * 0.6 : CFG.riskWeight;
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
    // contact-only view (evadeSoft): margins and head uncertainty become risk, only touching is a hit.
    // bodyOnly (coilSmall): only bodies already there count; predicted head paths are left out. rSkip: and bodies
    // thinner than that too
    const contactOnly = (fn, bodyOnly, rSkip = 0) => {
      const bs = world.bodySlack, ts = world.trailSlack, hs = world.heads;
      world.bodySlack = CFG.margin; world.trailSlack = bodyOnly ? Infinity : CFG.margin; world.grid.rSkip = rSkip;
      if (bodyOnly) world.heads = NO_HEADS; else for (const h of hs) { h.in1 = h.in0; h.in0 = h.in0 || !(CFG.softBoostHead && h.boosting); }
      try { fn(); } finally {
        world.bodySlack = bs; world.trailSlack = ts; world.grid.rSkip = 0;
        if (bodyOnly) world.heads = hs; else for (const h of hs) h.in0 = h.in1;
      }
    };

    // coilSmall: only snakes under coilSmall x our length around and one pressing us (flankers, a curler, a ring of
    // small boosters): spin at normal speed, and keep spinning while one stays in range (in the sim the shield
    // flickered off whenever the trap view relaxed for a tick, and came back spinning the other way). Our turning circle is tighter than theirs at boost and the coil of our own
    // body walls our head in; breaking out only races them at the same speed until they cut in (live 3846: 5 s of
    // boosting between two x0.19 flankers, then evade, dead. tools/sim.js flank2: 12/32 survive as A, 31/32 spinning).
    // coilMinK: live, the first three shields were all against x0.03-0.11 snakes at normal speed; we spun 4 s as a
    // predictable target and ran into them (B 1724, 1819, 2349). Snakes that tiny are no flanking threat
    let shield = null;
    // A medium snake can already turn back behind its body. Check the
    // actual trail against a full turn at cruise speed before relying
    // on it to block a small booster. A timed crossing still wins.
    let canCoil = myLen >= CFG.coilLen;
    if (hunter && !canCoil && !cutPlan && myLen >= 28 && crowd &&
        world.heads.some(h => h.boosting && h.dist < 650 && h.len < myLen * 0.32)) {
      const cruise = (me.ssp || 5.39 + 0.4 * (me.sc || 1)) * CFG.unitsPerSp;
      const need = cruise * (TAU / omega + state.lat) + 2 * bodyRadius(me);
      canCoil = trailLength(me) >= need;
    }
    const swarm = (hunter || CFG === growth) && canCoil && crowd > 1 && (!bestStrict || threat || state.shieldSide) &&
      world.heads.filter(h => h.dist < CFG.crowdRadius && h.len < myLen * 0.32).length > 1;
    // Once two flankers are present, one can coast as the other turns
    // in. Use the same size limit for starting and maintaining the turn.
    const ramRatio = swarm ? 0.32 : CFG.ramShieldRatio;
    const ramShield = (hunter || swarm) && canCoil && world.heads.some(h =>
      h.boosting && h.dist < 650 && h.len < myLen * ramRatio);
    const shieldRatio = ramShield ? ramRatio : CFG.coilSmall;
    if (!cutPlan && (!hook || (ramShield && crowd > 1)) && shieldRatio > 0 && canCoil && !bigNear && (trapped || pressed || threat > 0 || state.shieldSide)) {
      let pest = null;
      for (const h of world.heads) {
        if (h.dist > CFG.crowdRadius) continue;
        if (h.len >= myLen * shieldRatio) { pest = null; break; }
        const pressing = ramShield ? h.boosting && h.dist < 650 : h.dist < CFG.coilRange && h.len >= myLen * CFG.coilMinK;
        if (pressing && (!pest || h.dist < pest.dist)) pest = h;
      }
      // a bigger body in the ring (its head far off) could close round the coil
      if (pest) for (const [id, n] of trap.byId) {
        const e = id === -1 ? null : world.enemies.find((q) => q.id === id);
        if (e && n >= trap.hit.length / 8 && e.len >= myLen * shieldRatio) { pest = null; break; }
      }
      if (pest) {
        // keep the side we spin to (flipping sides cancels the turn: in the sim it went straight on and died);
        // a new shield turns away from the nearest pest. Once spinning, half the clear time keeps it going.
        // Only bodies already there veto the spin: a small head can't follow us into the coil without dying on it
        // (with predicted heads as hits the spin flickered off between flankers and we died going straight).
        // Once spinning, a pest's body doesn't either: lying against the coil is all it can do, and the model's
        // contact (r + r, ~15% wider than the game's) reads that as a hit on our next lap. Live, every shield ended
        // that way: the veto dropped us to evade, evade turned out of the coil, and we died on the pest
        // (B 1724, 1819, 2349, 6987; in 6987 the pest was boosting head first into our coil when we left it)
        // a "closed" ring made of small snakes only (often one tiny booster's predicted path, 6987) is no reason to
        // stop either: spinning is what we'd do in a closed pocket anyway
        const Lp = myLen * shieldRatio;
        const rSkip = !ramShield && state.shieldSide && Lp < 520 ? 14.5 * (1 + (Lp - 2) / 106) + 1 : 0;   // bodyRadius at that length
        const pref = state.shieldSide || (angDiff(Math.atan2(pest.y - me.yy, pest.x - me.xx), me.ang) > 0 ? -1 : 1);
        let alt = null;
        contactOnly(() => {
          for (const cand of SPINS) {
            const r = { cand, dir: angNorm(me.ang + cand.spin * 1.2), sim: simulate(me, world, cand, speed, omega, state.overlay), safe: false, score: 0 };
            if (cand.spin === pref) shield = r; else alt = r;
          }
        }, true, rSkip);
        if (shield.sim.tHit < (state.shieldSide ? CFG.coilSafeT * 0.5 : CFG.coilSafeT)) shield = alt.sim.tHit >= CFG.coilSafeT ? alt : null;
        // Long-range predictions often cross our own coil. A head about to
        // meet us on this turn is different. Check for physical contact and
        // leave the coil only if there is a demonstrably clearer route.
        if (ramShield && shield) {
          const until = Math.ceil((state.lat + (swarm ? 0.58 : 0.42)) / CFG.simDt);
          contactOnly(() => {
            for (const h of world.heads) h.in0 = true;
            const clear = cand => {
              const check = v => {
                if (simulate(me, world, cand, v, omega, false, null, until, shieldTrace).tHit !== Infinity) return false;
                if (!swarm) return true;
                // A physical near-miss can disappear before the server sees
                // our next turn. Keep a latency-sized buffer at both speeds.
                for (const h of world.heads) {
                  if (h.dist > 950) continue;
                  const radius = h.r + bodyRadius(me) + clamp(h.v * state.lat * 0.65, 9, 32);
                  for (let k = 1; k <= until; k++) {
                    const j = (k + world.lagK) * 2;
                    const x = shieldTrace[k * 2] - h.main[j], y = shieldTrace[k * 2 + 1] - h.main[j + 1];
                    if (x * x + y * y < radius * radius) return false;
                  }
                }
                return true;
              };
              if (!check(speed)) return false;
              const cruise = (me.ssp || 5.39 + 0.4 * (me.sc || 1)) * CFG.unitsPerSp;
              return !swarm || speed < cruise * 1.1 || check(cruise);
            };
            if (clear(shield.cand)) return;
            if (bestSafe && clear(bestSafe.cand)) { shield = null; return; }
            const canFlip = shield !== alt && alt.sim.tHit >= CFG.coilSafeT;
            if (canFlip && clear(alt.cand)) { shield = alt; return; }
            // If a body on the outside rules out turning away, don't
            // curl into a booster pacing us shoulder to shoulder. Brake
            // in our lane until it passes, then turn across its tail.
            if (hunter && crowd === 1 && !state.shieldSide && shield.cand.spin !== pref &&
                speed > 300 && pest.dist < 240 && Math.abs(angDiff(pest.ang, me.ang)) < 0.55) {
              const cruise = (me.ssp || 5.39 + 0.4 * (me.sc || 1)) * CFG.unitsPerSp;
              const cand = { target: me.ang, ramp: throttle(me, cruise, false) };
              const sim = simulate(me, world, cand, cruise, omega, state.overlay);
              if (sim.tHit >= 0.65) {
                shield = { cand, sim, dir: me.ang, safe: false };
                return;
              }
            }
            if (!swarm) return;
            // If neither turn has the full buffer, don't throw away a
            // contact-free coil for a route that is certain to collide.
            const survives = cand => simulate(me, world, cand, speed, omega, false, null, until).tHit === Infinity;
            if (survives(shield.cand)) return;
            shield = canFlip && survives(alt.cand) ? alt : null;
          });
        }
      }
    }
    state.shieldSide = shield?.cand.spin || 0;

    let breakout = null;
    const earlyExit = CFG === growth && !trapped && sweeping && wrapE.boosting;
    if ((trapped || earlyExit) && !closed && !shield) {
      const N = trap.hit.length;
      const progress = (sim) => {
        if (!finished(sim)) return 0;
        const dx = sim.x - me.xx, dy = sim.y - me.yy;
        const ray = rayAt(trap, Math.atan2(dy, dx));
        if (ray < CFG.trapNear) return 0;
        // with a way out that clears the whole range, ending up anywhere else is still inside the ring
        return Math.min(1, Math.hypot(dx, dy) / (trap.ringR * 1.3)) * (trap.farOut && ray < CFG.trapRange ? 0.3 : 1);
      };
      // a narrow gap is closing: arriving sooner matters more than the length boosting costs
      const hurry = clamp(1 - trap.gapWidth / 1.6, 0, 1);
      let bestN = null, bestB = null;
      // Test the path we can actually drive through the gap. A boost
      // takes time to start and releasing it still carries us forward.
      const cruise = Math.min(speed, (me.ssp || 5.39 + 0.4 * (me.sc || 1)) * CFG.unitsPerSp);
      const coast = hunter && throttle(me, cruise, false);
      const sprint = hunter && canBoost && throttle(me, boostSpeed, true);
      const tryOut = (cand, sp, boosted) => {
        if (hunter) cand = { ...cand, ramp: boosted ? sprint : coast };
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
      // smallWrapK: a ring of small snakes only (no 0.8x+ snake on a quarter of the rays): leave at normal speed
      // unless only boosting gets out. they boost as fast as we do, so it buys no distance, it burns length, and at
      // 14 sp among small heads a lag jump lands on one (live: 3573, 3787 both died boosting out into a tiny head)
      let smallRing = CFG.smallWrapK > 0 && !!wrapE && wrapE.len < myLen * CFG.smallWrapK;
      if (smallRing) for (const [id, n] of trap.byId) {
        const e = id === -1 ? null : world.enemies.find((q) => q.id === id);
        if (n >= N / 4 && e && e.len >= myLen * 0.8) { smallRing = false; break; }
      }
      // a snake wrapping us is actively closing the gap: speed wins there even when the gap still looks wide
      // wrapBoost: a bigger wrapper boosting round us turns the gap faster than we turn to follow it (live B 3777: x1.25 at
      // sp 14, gap 2.2-3.9 rad, full-progress routes every frame, taken at normal speed for 5 s until it shut)
      const wrapB = CFG.wrapBoost > 0 && bigWrap && wrapE.boosting;
      if (bestB && bestB.progress >= 0.25 && (!nOk || pacer || wrapB || (!smallRing && (hurry > 0 || wrapped) && bestB.score > bestN.score))) breakout = bestB;
    }
    state.breakDir = breakout ? breakout.dir : null;

    // Two-stage search: swerve A then B for tight situations
    // A two-stage route scores the second heading, but only sends the first.
    // Don't keep delaying a clear counter-turn by another 400 ms every tick.
    const directTurn = hunter && attack && bestStrict && !bestStrict.cand.spin &&
      Math.abs(angDiff(bestStrict.dir, attack.b)) < 0.4 &&
      (bestStrict.sim.minGap > CFG.attackGap || (openApproach && safeCrossing(bestStrict.sim)));
    const followBend = goal?.killDrop && !crowd && FG.m >= CFG.nearDropCount &&
      bestStrict && bestStrict.sim.food < FG.m * 20;
    const tight = !cutPlan && !directTurn && !breakout && !shield &&
      (followBend || !bestStrict || threat > 0 || defensive || bestStrict.sim.minGap < 60);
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

    // evadeSoft: nothing survives, often because every route enters a safety margin before a new command can land
    // (live 2811: a tiny head boosting at us from 230; every candidate "died" at 0.25 s with tied scores, so the pick
    // was arbitrary). re-run the candidates with only contact as a hit and margin depth as risk: take the one that
    // stays clear of contact longest, then least deep in the margins
    let softPick = null;
    if (CFG.evadeSoft && !breakout && !bestSafe && !shield) contactOnly(() => {
      let best = -Infinity;
      // An expensive two-stage search can exhaust the time budget.
      // Still check both hard turns and straight ahead before giving up.
      const rushed = hunter && performance.now() - now >= CFG.thinkBudgetMs - 0.2;
      const options = rushed ? [...SPINS, { target: me.ang }] : cands;
      for (const cand of options) {
        if (!rushed && performance.now() - now > CFG.thinkBudgetMs) break;
        const sim = simulate(me, world, cand, speed, omega, state.overlay);
        // With every normal route blocked, a near miss is preferable
        // to hitting a body sooner just to stay out of a safety margin.
        const v = Math.min(sim.tHit, curHorizon) * 100 - sim.risk * (hunter ? 8 : 50) + CFG.tieKeepW * tieOf(cand.target, cand.spin, sim.tHit);
        if (v > best) { best = v; softPick = { cand, dir: cand.spin ? angNorm(me.ang + cand.spin * 1.2) : cand.target, sim, safe: false, score: v - 1000 }; }
      }
    });
    let choice = shield || breakout || cutPlan || bestStrict || bestSafe || softPick || bestAny;
    if (choice.then && state.overlay) {
      const pre = simulate(me, world, choice.cand, speed, omega, true, null, Math.round(CFG.switchTime / CFG.simDt));
      choice.sim = Object.assign({}, choice.sim, { path: simulate(me, world, choice.then, speed, omega, true, pre).path });
    }
    if (closed && choice.cand.spin) state.coilSide = choice.cand.spin;
    let mode = 'evade';
    const near = (a, b, tol) => b !== null && b !== undefined && Math.abs(angDiff(a, b)) < tol;
    if (breakout) mode = 'breakout';
    else if (cutPlan) mode = cutPlan.attack.kind;
    else if (bestSafe) {
      if (attack && attack.kind === 'counter' && ((attack.spin && choice.cand.spin === attack.spin) || near(choice.dir, attack.b, 0.4))) mode = 'counter';
      else if (choice.cand.spin && !choice.then) mode = closed ? 'hold' : coil ? 'coil' : 'spin';
      else if (trapped && near(choice.dir, trap.escape, 0.45)) mode = 'breakout';
      else if (charger) mode = 'retreat';
      else if (leavePile) mode = 'clear';
      else if (hunter && fleeE) mode = 'retreat';
      else if (attack && near(choice.dir, attack.b, 0.35)) mode = attack.kind;
      else if (choice.sim.risk > 0.05 || threat) mode = 'dodge';
      else if (hunter) mode = goal ? (goal.killDrop ? 'loot' : 'refuel') : 'scout';
      else if (goal && goal.sum > 30 && near(choice.dir, goal.b, 0.35)) mode = 'feast';
      else mode = 'feed';
    }
    if (shield) mode = shield.cand.spin ? 'shield' : 'dodge';

    const simBoost = (r) => {
      if (hunter && !r.then && !r.cand.spin && mode === 'pursue' && r.safe && !busyApproach) {
        const ramp = throttle(me, boostSpeed, true);
        return simulate(me, world, { ...r.cand, ramp }, boostSpeed, omega, false);
      }
      if (!r.then) return simulate(me, world, r.cand, boostSpeed, omega, false);
      const pre = simulate(me, world, r.cand, boostSpeed, omega, false, null, Math.round(CFG.switchTime / CFG.simDt));
      return pre.tHit !== Infinity ? pre : simulate(me, world, r.then, boostSpeed, omega, false, pre);
    };

    // ---- boost logic: escape, attack, and food racing ----
    let boost = false;
    if (canBoost && !shield) {
      if (breakout) boost = breakout.boosted;
      else if (cutPlan) boost = cutPlan.boosted;
      else if (!bestSafe) {
        let bestB = null;
        for (const r of results) {
          if (r.sim.tHit < curHorizon * 0.15) continue;
          const sb = simBoost(r);
          const val = sb.tHit - sb.risk * 0.2;
          if (sb.tHit > r.sim.tHit + 0.05 && (!bestB || val > bestB.val)) bestB = { r, sb, val };
        }
        if (!bestB && pacer && !choice.cand.spin) {
          // judged like the plan was: contact only when it is evadeSoft's pick
          let sb = null;
          if (choice === softPick) contactOnly(() => { sb = simBoost(choice); }); else sb = simBoost(choice);
          if (sb.tHit >= choice.sim.tHit - 0.05) bestB = { r: choice, sb };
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

        // At full boost our tail can clear a successful crossing before the rival
        // gets there. Keep steering away, matching speed only when threatened.
        const urgentRetreat = mode === 'retreat' && (fleeE.boosting || choice.sim.soft || choice.sim.minGap < 40);
        if (urgentRetreat && (charger || fleeE.dist < 700) && near(choice.dir, fleeAng, 0.75) && aligned(choice.dir)) {
          boost = !charger || edgeDistance > 1800 || near(choice.dir, inAng, Math.PI / 2);
        }
        else if ((mode === 'cutoff' || mode === 'counter' || (mode === 'pursue' && !refuel)) && attack.boost && aligned(attack.b)) boost = true;
        else if (mode === 'feast' && foodWorthBoost && near(me.ang, goal.b, jackpot ? 0.9 : 0.6)) boost = true;
        else if (pacer && CFG.pacerBoost > 1 && !choice.cand.spin) boost = true;   // vetoed below if boosting makes the plan riskier
        else if ((choice.sim.soft || choice.sim.minGap < 40) && !choice.cand.spin) {
          // in reach of an enemy's possible moves: boost if that gets us clear
          const sb = simBoost(choice);
          if (finished(sb) && ((!sb.soft && choice.sim.soft) || sb.risk < choice.sim.risk * 0.7 || sb.minGap > choice.sim.minGap + 15)) {
            boost = true; if (mode !== 'counter') mode = 'dodge';
          }
        }
        if (boost && mode !== 'dodge') {
          // never let boosting turn a safe plan into a riskier one
          const sb = simBoost(choice);
          if (!finished(sb) || (sb.soft && !choice.sim.soft) || sb.risk > choice.sim.risk + 0.05) {
            boost = false;
            // A direct sprint can meet the far side of a steering arc.
            // Check a shallow offset on either side before giving it up.
            if (hunter && mode === 'pursue' && !busyApproach && !choice.then && !choice.cand.spin &&
                !choice.sim.soft && sb.tHit > 1 && !window.lagging) {
              const ramp = throttle(me, boostSpeed, true);
              for (const offset of [-0.075, 0.075, -0.15, 0.15]) {
                const dir = angNorm(choice.dir + offset);
                if (!near(dir, attack.b, 0.22) || !aligned(dir)) continue;
                const cand = { target: dir, duelId: attack.id, ramp };
                const sim = simulate(me, world, cand, boostSpeed, omega, state.overlay);
                if (!safeCrossing(sim) || sim.risk > choice.sim.risk + 0.05) continue;
                boost = true;
                choice = { cand, dir, sim, safe: true };
                break;
              }
            }
          }
        }
      }
    }

    // A rival can reach a drop before we can turn back. If the
    // chosen route already goes alongside it, collect the near edge
    // without changing the fight, escape route or boost decision.
    if (hunter && !cutPlan && !goal && !shield && !closed && !choice.then && !choice.cand.spin &&
        !window.lagging && choice.safe && safeCrossing(choice.sim) &&
        world.nearFoods.length >= CFG.dropCount && mode !== 'counter' && mode !== 'encircle') {
      const mass = world.nearFoods.filter(f => f.rich && f.d < 540);
      if (mass.length >= CFG.dropCount) {
        buildFoodGrid(me, mass, 650);
        const v = boost ? boostSpeed : Math.min(speed, (me.ssp || 5.39 + 0.4 * (me.sc || 1)) * CFG.unitsPerSp);
        const direct = { ...choice.cand, ramp: throttle(me, v, boost) };
        const line = simulate(me, world, direct, v, omega, state.overlay);
        if (safeCrossing(line)) {
          let gain = 28;
          const dir = choice.dir;
          const exit = rayAt(trap, Math.atan2(line.y - me.yy, line.x - me.xx));
          for (const offset of [-0.08, 0.08, -0.16, 0.16, -0.24, 0.24]) {
            const target = angNorm(dir + offset);
            if (!near(target, me.ang, 2.5) || (attack && !near(target, attack.b, 0.25))) continue;
            const cand = { ...direct, target };
            const sim = simulate(me, world, cand, v, omega, state.overlay);
            if (!safeCrossing(sim) || sim.risk > line.risk || sim.food - line.food <= gain ||
                sim.minGap < Math.min(70, line.minGap) || Math.hypot(sim.x - line.x, sim.y - line.y) > 135) continue;
            const end = Math.atan2(sim.y - me.yy, sim.x - me.xx);
            if (rayAt(trap, end) < Math.min(CFG.trapRange, exit)) continue;
            gain = sim.food - line.food;
            choice = { ...choice, cand, sim, dir: target };
          }
          if (breakout) state.breakDir = choice.dir;
        }
      }
    }

    // Only keep a trail alive if we actually chose to collect it. An evasive
    // turn must not pull us back toward a depleted or dangerous pile.
    if (hunter && mode !== 'loot' && mode !== 'refuel') goal = null;
    state.lastGoal = goal;
    if (mode === 'evade' || mode === 'escape' || mode === 'breakout' || mode === 'shield' || (mode === 'dodge' && choice.sim.risk > 0.05)) state.lastDangerT = now;
    let nearest = Infinity, ratio = 0;
    for (const h of world.heads) if (h.dist < nearest) {
      nearest = h.dist; ratio = Math.round(100 * h.len / myLen) / 100;
    }
    // Count the steering decision that won. A rejected attack or food
    // candidate must not inflate the visible breakdown of this life.
    const actions = state.actions ||= { total: 0, fight: 0, loot: 0, refuel: 0, retreat: 0, lag: 0 };
    actions.total++;
    if (mode === 'cutoff' || mode === 'pursue' || mode === 'counter' || mode === 'encircle') actions.fight++;
    else if (mode === 'refuel' || mode === 'loot' || mode === 'retreat') actions[mode]++;
    if (window.lagging) actions.lag++;
    actions.radius = Math.round(world.edgeR);
    state.snap = { t: now, len: scoreOf(me), mode, boost, crowd, threat, trap: +trap.coverage.toFixed(2), wrap: +trap.wrapFrac.toFixed(2),
      bend: wrapE ? +wrapE.bend.toFixed(1) : 0, trapped, pressed, flee: !!fleeE,
      retreat: mode === 'retreat' ? {
        reason: trapped ? 'ring' : pressed ? 'pressure' : pursuer || charger ? 'rush' : 'reset',
        range: Math.round(fleeE.dist), opening: Math.round(trap.openGap * 180 / Math.PI),
      } : null,
      safe: !!bestSafe, deep: state.deep, nearest: Math.round(nearest), ratio,
      bodyGap: Math.round(world.grid.gap(me.xx, me.yy, bodyRadius(me), 0)),
      edge: Math.round(world.edgeR - Math.hypot(me.xx - world.cx, me.yy - world.cy)) };
    // A closed coil may last much longer than the five-second buffer.
    // Keep the approach to the first closure until we are free again.
    if (trap.coverage < 0.65 && trap.openGap > CFG.trapArc) state.corner = null;
    else if (!state.corner && trap.coverage >= 0.9 && trap.gapWidth < CFG.trapArc && state.snaps.length) {
      state.corner = [4200, 2000, 500].map(ms => state.snaps.find(s => now - s.t <= ms) || state.snap)
        .map(s => s.mode + (s.boost ? '+' : '') + ' ' + s.nearest + '/' + s.wrap).join(' → ');
    }
    state.snaps.push(state.snap);
    while (state.snaps.length && now - state.snaps[0].t > 5000) state.snaps.shift();
    state.debug = { world, results, choice, attack, goal, trap: trapped ? trap : null };
    state.mode = mode;
    state.tier = !choice.sim || !finished(choice.sim) ? 'NONE' : choice.sim.soft ? 'basic' : 'strict';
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
  previous?.destroy(); previous = null;
  window.addEventListener('mousedown', blockMouseDown, true);
  window.addEventListener('mouseup', blockMouseDown, true);

  function tryRespawn() {
    if (!state.respawn || window.playing) { state.wantT = 0; return; }
    const now = performance.now();
    if (window.want_play || window.connecting) {
      // The play button can also get stuck after the connection starts.
      // Allow a slow join to finish and never reload a live snake.
      const timeout = window.connecting ? 2 * CFG.stuckReloadMs : CFG.stuckReloadMs;
      if (!state.wantT) state.wantT = now;
      else if (now - state.wantT > timeout) {
        state.wantT = now;
        const key = 'slitherBot.lastReconnect';
        try {
          const last = Number(sessionStorage.getItem(key));
          if (Date.now() - last < 300000) return;
          sessionStorage.setItem(key, String(Date.now()));
        } catch (e) {}
        location.reload();
      }
      return;
    }
    state.wantT = 0;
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

  // Brave can suspend painting the whole page while the game worker
  // continues. Keep the live run visible from the tab in that case.
  const gameTitle = document.title;
  let nextTitle = 0;
  function drawHud() {
    const s = window.slither;
    const r = state.record, last = r.last;
    const playing = state.wasPlaying;
    const actions = playing ? state.actions : last?.actions;
    const share = n => Math.round(100 * n / actions.total) + '%';
    const drops = actions?.tracked ? 'tracked ' + actions.tracked + '   largest ' + actions.biggest + ' segments' : '';
    const now = performance.now();
    if (now >= nextTitle) {
      nextTitle = now + 2000;
      const live = playing ? state.lastKills + ' kills · ' + state.lastScore + ' · ' + state.mode : 'respawning';
      const stats = actions?.total && CFG.hunter ?
        ' · fight ' + share(actions.fight) + ' · retreat ' + share(actions.retreat) +
        ' · lag ' + share(actions.lag) + (drops ? ' · ' + drops : '') : '';
      const prior = last ? ' · last ' + last.kills + '/' + last.peak + ' ' + last.mode : '';
      const records = ' · best ' + Math.max(state.best, r.length) + ' · record ' + r.kills + ' kills';
      document.title = state.enabled && document.hidden ?
        gameTitle + ' · ' + live + ' · run ' + (r.lives + 1) + records + stats + prior : gameTitle;
    }
    const retreat = playing && state.snap?.retreat;
    hudText.textContent = [
      `SLITHER BOT 5.12.0 · ${CFG === growth ? 'GROW' : CFG.hunter && state.attack ? 'HUNTER' : 'CLASSIC'}  ${state.enabled ? 'RUNNING' : 'PAUSED'}`,
      `mode    ${playing ? state.mode : 'waiting'}${state.boosting ? ' +boost' : ''}${playing && state.deep ? ' (deep)' : ''}`,
      ...(retreat ? [`avoid   ${retreat.reason} at ${retreat.range}   opening ${retreat.opening}°`] : []),
      ...(actions?.total && CFG.hunter ? [
        `moves   fight ${share(actions.fight)}  loot ${share(actions.loot)}  fuel ${share(actions.refuel)}  retreat ${share(actions.retreat)}`,
      ] : []),
      ...(drops && CFG.hunter ? ['drops   ' + drops] : []),
      `score   ${s && playing ? scoreOf(s) : '-'}   kills ${s && playing ? s.kill_count || 0 : '-'}`,
      `record  ${r.kills} kills in one life   best ${state.best}`,
      `run     ${r.lives + 1}   peak ${state.lifePeak}   ${state.wasPlaying ? Math.floor((performance.now() - state.spawnT) / 1000) : 0}s`,
      ...(r.twenty ? [`twenty  run ${r.twenty.run}   length ${r.twenty.length}`,
        `length  best since 20 kills ${r.length}   run ${r.lengthRun}`] : []),
      ...(last ? [`last    ${last.kills} kills   ${last.peak}   ${last.sec}s   ${last.mode}`,
        `danger  gap ${last.gap}  head ${last.near}  crowd ${last.crowd}  ring ${last.trap}  edge ${last.edge}`] : []),
      ...(last?.approach?.length ? [`before  ${last.approach.map(s => s.mode + (s.boost ? '+' : '') + ' ×' + s.ratio + ' /' + s.ring).join(' → ')}`] : []),
      ...(last?.corner ? [`entry   ${last.corner}`] : []),
      ...(r.history?.length ? [`recent  ${r.history.slice(-4).map(s => s.kills + ' kills/' + s.peak).join('  ')}`] : []),
      ...(actions?.total ? [`arena   radius ${actions.radius}   lagging ${share(actions.lag)}`] : []),
      `think   ${state.decideMs.toFixed(1)}ms  lag ${Math.round(state.lat * 1000)}ms  fps ${state.fps}`,
      ...(state.liveBuild ? [`build   ${state.liveBuild.slice(0, 8)}   swaps ${state.swaps}`] : []),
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
    else if (k === 'a') {
      state.attack = !state.attack;
      state.lastGoal = state.crossing = state.flee = state.encircle = null;
      state.shieldSide = 0;
    }
    else if (k === 'b') state.boost = !state.boost;
    else if (k === 'r') { state.respawn = !state.respawn; state.wantT = 0; }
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
    lastDraw = lastRafT = performance.now();
    tick(true);
  }
  let ticker = null, lastDraw = 0;
  const noop = () => {};
  try {
    const url = URL.createObjectURL(new Blob(['setInterval(function(){postMessage(0)},16)'], { type: 'text/javascript' }));
    try { ticker = new Worker(url); } finally { URL.revokeObjectURL(url); }
    ticker.onmessage = () => {
      if (!alive || performance.now() - lastRafT <= 30) return;
      // The client updates its own length display in redraw. Run it at
      // low frequency when hidden, without queuing a frame per worker tick.
      if (CFG.driveHidden && typeof window.oef === 'function') {
        const rd = window.redraw, nr = window.no_raf, now = performance.now();
        if (CFG.hiddenLite && now - lastDraw < 500) window.redraw = noop;
        else lastDraw = now;
        window.no_raf = true;
        try { window.oef(); } catch (e) {}
        finally { window.redraw = rd; window.no_raf = nr; }
      }
      tick(false);
    };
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
        if (state.wasPlaying && state.player && state.player !== me && state.player.id !== me.id) {
          finishRecord(now);
          state.wasPlaying = false; state.snaps = []; state.crossing = null; state.flee = null;
        }
        if (!state.wasPlaying) { state.spawnT = now; state.lastKills = 0; state.actions = null; }
        state.wantT = 0;
        state.player = me;
        // self-heal: a send timestamp from the future would block the game's steering sends
        if (window.timeObj && window.last_e_mtm > window.timeObj.now() + 1000) window.last_e_mtm = 0;
        state.wasPlaying = true;
        const kc = me.kill_count || 0;
        if (kc > state.lastKills) { state.killAt = now; state.killsTotal += kc - state.lastKills; state.lastKills = kc; }
        measureLag(me);
        state.lastScore = scoreOf(me);
        updateRecord(kc, state.lastScore, now);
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
          finishRecord(now);
          const life = (now - state.spawnT) / 1000;
          state.lives++; state.lifeSum += life;
          if (state.snaps.length) {
            const last = state.snaps[state.snaps.length - 1];
            const before = state.snaps.find((s) => last.t - s.t < 400) || last;
            state.deathLog.push({ lifeSec: Math.round(life), before, last });
            if (state.deathLog.length > 30) state.deathLog.shift();
          }
          state.crossing = null; state.fueled = false;
          state.snaps = [];
          state.wasPlaying = false; state.deaths++; state.diedAt = now;
          state.boosting = false; state.lastTarget = null; state.encircle = null; state.lastGoal = null;
          state.debug = null; state.trap = null; state.coilSide = 0; state.shieldSide = 0; state.flee = null; state.breakDir = null;
        }
        if (state.enabled) tryRespawn();
      }
      if (fromRaf) drawOverlay();
      if (state.frames % 10 === 0) drawHud();
    } catch (err) {
      console.error('[slither-bot]', err);
    }
  }
  window.__slitherBot = {
    state, CFG: settings,
    get running() { return alive; },
    destroy() {
      if (!alive) return;
      alive = false;
      cancelAnimationFrame(raf);
      if (ticker) ticker.terminate();
      window.removeEventListener('keydown', onKey, true);
      window.removeEventListener('mousedown', blockMouseDown, true);
      window.removeEventListener('mouseup', blockMouseDown, true);
      if (window.onmousemove === guardedMouse) window.onmousemove = origMouse;
      try { window.setAcceleration(0); } catch (e) {}
      document.title = gameTitle;
      canvas.remove(); hud.remove();
    },
  };
  loop();
  console.log('[slither-bot] v5.12.0 loaded. Keys: T bot, O overlay, A attack, B boost, R respawn');
})();
