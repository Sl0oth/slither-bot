// node mkpatch.js prev new -> patch.json { base, hash, ops: [[line, deleteCount, [insertLines]]] }
// Line numbers index the injected function source ("function () {" is line 0, so file line i is i + 1).
// The page checks the base hash before applying (bottom-up splices) and the result hash after.
const fs = require('fs');
const A = fs.readFileSync(process.argv[2], 'utf8').split('\n');
const B = fs.readFileSync(process.argv[3], 'utf8').split('\n');
const n = A.length, m = B.length;
const L = Array.from({ length: n + 1 }, () => new Uint16Array(m + 1));
for (let i = n - 1; i >= 0; i--) for (let j = m - 1; j >= 0; j--) L[i][j] = A[i] === B[j] ? L[i + 1][j + 1] + 1 : Math.max(L[i + 1][j], L[i][j + 1]);
const ops = [];
let i = 0, j = 0;
while (i < n || j < m) {
  if (i < n && j < m && A[i] === B[j]) { i++; j++; continue; }
  const a0 = i, b0 = j;
  while ((i < n || j < m) && !(i < n && j < m && A[i] === B[j])) {
    if (j < m && (i >= n || L[i][j + 1] >= L[i + 1][j])) j++; else i++;
  }
  ops.push([a0 + 1, i - a0, B.slice(b0, j)]);
}
const fnv = (s) => { let h = 0x811c9dc5; for (let k = 0; k < s.length; k++) { h ^= s.charCodeAt(k); h = Math.imul(h, 16777619) >>> 0; } return h.toString(16); };
const wrap = (lines) => 'function () {\n' + lines.join('\n') + '\n}';
const cur = wrap(A).split('\n');
for (const [a, d, ins] of ops.slice().reverse()) cur.splice(a, d, ...ins);
if (cur.join('\n') !== wrap(B)) { console.error('PATCH MISMATCH'); process.exit(1); }
const out = { base: fnv(wrap(A)), hash: fnv(wrap(B)), ops };
fs.writeFileSync('patch.json', JSON.stringify(out));
console.log('ops', ops.length, 'bytes', JSON.stringify(out).length, 'base', out.base, 'hash', out.hash);
