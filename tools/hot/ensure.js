// Once paired, normal project builds can resume live updates after a restart.
'use strict';
const fs = require('node:fs');
const path = require('node:path');
const { spawn } = require('node:child_process');
const { setTimeout: wait } = require('node:timers/promises');
const { digest, origin, dir } = require('./server');

async function ensure() {
  if (!fs.existsSync(path.join(dir, 'pair.json'))) return;
  const pair = JSON.parse(fs.readFileSync(path.join(dir, 'pair.json')));
  const id = digest(fs.readFileSync(path.join(__dirname, '../../slither-bot.user.js'), 'utf8'));
  let child;
  for (let attempt = 0; attempt < 75; attempt++) {
    try {
      const response = await fetch(origin + '/' + pair.route + '/current?current=' + id + '&check=1',
        { redirect: 'error', signal: AbortSignal.timeout(2000) });
      if (!response.ok) throw Error('Hunter updater port is already in use');
      const data = await response.json();
      if (data.proof !== pair.proof) throw Error('Hunter updater pairing mismatch');
      if (!data.build) {
        console.log('Hunter updater ready', id);
        return;
      }
    } catch (error) {
      if (error.cause?.code !== 'ECONNREFUSED') throw error;
      if (!child) {
        const log = fs.openSync(path.join(dir, 'updater.log'), 'a', 0o600);
        child = spawn(process.execPath, [path.join(__dirname, 'server.js')], {
          detached: true, stdio: ['ignore', log, log],
        });
        fs.closeSync(log);
        child.unref();
      } else if (child.exitCode !== null) break;
    }
    await wait(500);
  }
  throw Error('Hunter update unavailable. See .hunter-live/updater.log');
}
ensure().catch(error => { console.error(error.message); process.exitCode = 1; });
