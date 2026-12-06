// node tools/hot/server.js — publish only validated versions of this project's bot.
'use strict';
const { createHash, randomBytes } = require('node:crypto');
const fs = require('node:fs');
const http = require('node:http');
const path = require('node:path');
const { execFile } = require('node:child_process');
const { promisify } = require('node:util');
const startHunter = require('./loader');
const root = path.resolve(__dirname, '../..');
const sourceFile = path.join(root, 'slither-bot.user.js');
const dir = path.join(root, '.hunter-live');
const host = '127.0.0.1';
const port = 18254;
const origin = 'http://' + host + ':' + port;
const digest = source => createHash('sha256').update(source).digest('hex').slice(0, 16);

function installer(build, pair) {
  const header = build.source.split('// ==/UserScript==')[0]
    .replace(/^\/\/ @grant\s+none$/m, `// @noframes
// @updateURL    none
// @downloadURL  none
// @grant        unsafeWindow
// @grant        GM_xmlhttpRequest
// @grant        GM_getValue
// @grant        GM_setValue
// @connect      127.0.0.1`);
  const args = [build, origin + '/' + pair.route + '/current', pair.proof].map(v => JSON.stringify(v));
  return header + '// ==/UserScript==\n(' + startHunter + ')(' + args.join(',') + ');\n';
}

function handler(pair, current, report) {
  return (req, res) => {
    const send = (code, type, body) => {
      res.writeHead(code, { 'Content-Type': type, 'Cache-Control': 'no-store',
        'X-Content-Type-Options': 'nosniff', 'Referrer-Policy': 'no-referrer' });
      res.end(body);
    };
    const reject = () => send(404, 'text/plain', 'Not found');
    if (req.method !== 'GET' || req.headers.host !== host + ':' + port || !req.url.startsWith('/')) return reject();
    const [route, query] = req.url.split('?');
    const build = current();
    if (route === '/' + pair.install + '/slither-bot.user.js') {
      report('Tampermonkey installer requested');
      return send(200, 'application/javascript; charset=utf-8', installer(build, pair));
    }
    if (route !== '/' + pair.route + '/current') return reject();
    const params = new URLSearchParams(query);
    const id = params.get('current');
    if (id === build.id && !params.has('check')) report('Tab running ' + id);
    return send(200, 'application/json', JSON.stringify({ proof: pair.proof, build: id === build.id ? null : build }));
  };
}

async function validate(source) {
  if (!source.includes('// ==/UserScript==') || !source.includes('window.__slitherBot = {') ||
      !source.trimEnd().endsWith('})();')) throw Error('Incomplete userscript');
  const id = digest(source);
  const tmp = fs.mkdtempSync(path.join(dir, 'test-'));
  const file = path.join(tmp, 'candidate.js');
  try {
    fs.writeFileSync(file, source);
    const { stdout } = await promisify(execFile)(process.execPath, [path.join(root, 'tools/harness.js'), file],
      { cwd: root, timeout: 60000, maxBuffer: 2000000 });
    if (!stdout.trimEnd().endsWith('ALL PASSED')) throw Error('Decision checks failed');
    return { id, source };
  } finally {
    fs.rmSync(file, { force: true });
    fs.rmdirSync(tmp);
  }
}

async function main() {
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  const keyPath = path.join(dir, 'pair.json');
  if (!fs.existsSync(keyPath)) {
    const key = () => randomBytes(32).toString('hex');
    fs.writeFileSync(keyPath, JSON.stringify({ install: key(), route: key(), proof: key() }), { flag: 'wx', mode: 0o600 });
  }
  const pair = JSON.parse(fs.readFileSync(keyPath));
  const read = () => fs.readFileSync(sourceFile, 'utf8');
  let build = await validate(read()), last = build.id, busy = false, reported;
  const report = message => {
    if (reported !== message) console.log(message);
    reported = message;
  };
  const server = http.createServer(handler(pair, () => build, report));
  server.listen(port, host, () => {
    const url = origin + '/' + pair.install + '/slither-bot.user.js';
    fs.writeFileSync(path.join(dir, 'Install Hunter.webloc'),
      '<?xml version="1.0"?><plist version="1.0"><dict><key>URL</key><string>' + url + '</string></dict></plist>', { mode: 0o600 });
    console.log('Ready', build.id, '— installer in .hunter-live/Install Hunter.webloc');
    // Poll one small file so atomic editor saves and branch switches work.
    setInterval(async () => {
      if (busy) return;
      busy = true;
      try {
        const source = read(), id = digest(source);
        if (last === id) return;
        last = id;
        if (id === build.id) return;
        const next = await validate(source);
        if (read() !== source) { last = null; return; }
        build = next;
        report('Published ' + build.id);
      } catch (error) {
        console.error('Keeping', build.id, String(error.message).slice(0, 250));
      } finally { busy = false; }
    }, 1000);
  });
}

if (require.main === module) main().catch(error => { console.error(error); process.exitCode = 1; });
module.exports = { installer, handler, digest, origin, dir };
