#!/bin/sh
# Verify step: strip the userscript into bot.min.js, run the harness on it, and emit patch.json
# (a hash-checked live patch from the previous build) for window.__applyOps in the page.
set -e
cd "$(dirname "$0")"
[ -f bot.min.js ] && cp bot.min.js bot.min.js.prev
node -e '
const fs=require("fs");
const out=fs.readFileSync("../slither-bot.user.js","utf8").split("\n").map(l=>l.trim()).filter(l=>l&&!l.startsWith("//")&&!l.startsWith("*")&&!l.startsWith("/*")).map(l=>l.replace(/\s+\/\/ .*$/,"")).join("\n");
fs.writeFileSync("bot.min.js",out);'
result=$(node harness.js bot.min.js) || { printf '%s\n' "$result"; exit 1; }
printf '%s\n' "$result" | tail -1
node --test hot/test.js
if [ -f bot.min.js.prev ]; then node mkpatch.js bot.min.js.prev bot.min.js; fi
node hot/ensure.js
