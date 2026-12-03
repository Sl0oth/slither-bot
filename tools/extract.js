// node extract.js <saved tool result> <out.json>: pulls the page's returned JSON string out of a saved javascript_tool result
const fs = require('fs');
const arr = JSON.parse(fs.readFileSync(process.argv[2], 'utf8'));
const text = arr[0].text;
const s = text.slice(text.indexOf('"'), text.lastIndexOf('"') + 1);
const data = JSON.parse(JSON.parse(s));
fs.writeFileSync(process.argv[3], JSON.stringify(data));
console.log('frames', (data.frames || []).length);
