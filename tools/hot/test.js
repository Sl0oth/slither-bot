'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const vm = require('node:vm');
const fs = require('node:fs');
const { installer, handler, digest, origin } = require('./server');
const pair = { install: 'install-key', route: 'route-key', proof: 'server-key' };
const source = fs.readFileSync(require.resolve('../../slither-bot.user.js'), 'utf8');
const initial = { source, id: digest(source) };

test('only the paired local routes can read builds', () => {
  const serve = handler(pair, () => initial, () => {});
  function request(url, method = 'GET', host = new URL(origin).host) {
    const res = { writeHead(code) { this.code = code; }, end(body) { this.body = body; } };
    serve({ url, method, headers: { host } }, res);
    return res;
  }
  const route = '/' + pair.route + '/current';
  assert.equal(request('/').code, 404);
  assert.equal(request('/pair.json').code, 404);
  assert.equal(request(route, 'POST').code, 404);
  assert.equal(request(route, 'GET', 'other.test').code, 404);
  assert.equal(request('/wrong/current').code, 404);
  assert.equal(JSON.parse(request(route + '?current=' + initial.id).body).build, null);
  assert.deepEqual(JSON.parse(request(route).body).build, initial);
  assert.equal(request('/install-key/slither-bot.user.js').body, installer(initial, pair));
});

// No network, module loader or Tampermonkey APIs are available in this page.
function createPage() {
  let count = 0;
  const listeners = new Map(), nodes = new Set(), raf = new Set(), workers = new Set();
  function el() {
    return { style: {}, appendChild() {}, remove() { nodes.delete(this); }, addEventListener() {},
      getContext() { return new Proxy({}, { get: () => () => {} }); } };
  }
  const resources = () => [Array.from(listeners.values()).reduce((n, set) => n + set.size, 0),
    nodes.size, raf.size, workers.size];
  const page = vm.createContext({
    console: { log() {}, error(error) { throw error; } }, performance, Blob, URL,
    document: { createElement: el, body: { appendChild(n) { nodes.add(n); } } },
    localStorage: { getItem() { return null; } }, innerWidth: 1000, innerHeight: 800,
    addEventListener(type, cb) {
      if (!listeners.has(type)) listeners.set(type, new Set());
      listeners.get(type).add(cb);
    },
    removeEventListener(type, cb) { listeners.get(type).delete(cb); },
    requestAnimationFrame() { const id = ++count; raf.add(id); return id; }, cancelAnimationFrame(id) { raf.delete(id); },
    Worker: class { constructor() { workers.add(this); } terminate() { workers.delete(this); } },
  });
  vm.runInContext('this.window = this; this.Function = Function;', page);
  return { page, resources };
}

test('the GitHub userscript starts Hunter on its own without the live updater', () => {
  const { page, resources } = createPage();
  assert.match(source, /^\/\/ ==UserScript==/);
  assert.match(source, /^\/\/ @grant\s+none$/m);
  assert.doesNotMatch(source, /^\/\/\s+@(?:require|resource|connect)\b/m);
  for (const match of ['*://slither.io/*', '*://slither.com/io*']) {
    assert.ok(source.split('\n').some(line => /^\/\/ @match\s+/.test(line) && line.endsWith(match)));
  }
  vm.runInContext(source, page, { filename: 'slither-bot.user.js' });
  const bot = page.__slitherBot;
  assert.equal(bot.running, true);
  assert.equal(bot.CFG.hunter, true);
  assert.equal(bot.state.enabled, true);
  assert.equal(bot.state.attack, true);
  assert.equal(bot.state.respawn, true);
  assert.deepEqual(resources(), [3, 2, 1, 1]);
  bot.destroy();
  assert.deepEqual(resources(), [0, 0, 0, 0]);
});

// Run the actual bootstrap and userscript through repeated swaps.
test('one loop survives updates, invalid builds, offline startup and restarts', () => {
  const { page, resources } = createPage();
  let saved, request, later;
  const boot = () => vm.runInNewContext(installer(initial, pair), {
    unsafeWindow: page, console: { error() {}, warn() {} },
    GM_setValue(key, build) { saved = build; }, GM_getValue() { return saved; },
    GM_xmlhttpRequest(r) { request = r; }, setTimeout(cb) { later = cb; },
  });
  const update = (build, proof = pair.proof) => {
    request.onload({ status: 200, responseText: JSON.stringify({ build, proof }) });
    later();
  };
  boot();
  const first = page.__slitherBot;
  Object.assign(first.state, { killsTotal: 7, lastKills: 2, deaths: 3, enabled: false, overlay: false, best: 450 });
  const candidate = { source: source + '\n// next', id: 'second' };
  update(candidate, 'wrong');
  assert.equal(page.__slitherBot, first);
  update({ source: 'syntax error', id: 'bad' });
  assert.equal(page.__slitherBot, first);
  update(candidate);
  assert.equal(first.running, false);
  const second = page.__slitherBot;
  assert.equal(second.state.liveBuild, 'second');
  assert.equal(second.state.swaps, 1);
  assert.equal(second.state.killsTotal, 7);
  assert.equal(second.state.lastKills, 2);
  assert.equal(second.state.deaths, 3);
  assert.equal(second.state.best, 450);
  assert.equal(second.state.enabled, false);
  assert.equal(second.state.overlay, false);
  update(candidate);
  assert.equal(page.__slitherBot, second);
  update({ source: 'window.__slitherBot.destroy(); throw Error("startup");', id: 'broken' });
  assert.equal(page.__slitherBot.running, true);
  assert.equal(page.__slitherBot.state.liveBuild, 'second');
  assert.deepEqual(resources(), [3, 2, 1, 1]);
  page.__slitherBot.destroy();
  delete page.__slitherBot;
  boot();
  request.onerror();
  assert.equal(page.__slitherBot.state.liveBuild, 'second');
  assert.deepEqual(resources(), [3, 2, 1, 1]);
  page.__slitherBot.destroy();
  assert.deepEqual(resources(), [0, 0, 0, 0]);
});
