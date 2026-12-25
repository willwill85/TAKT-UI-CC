// node check-inline.js <html>: syntax-check every inline <script> of an HTML file
const fs = require('fs'); const vm = require('vm');
const html = fs.readFileSync(process.argv[2], 'utf8');
const re = /<script(\s[^>]*)?>([\s\S]*?)<\/script>/gi; let m, n = 0, bad = 0;
while ((m = re.exec(html))) {
  const attrs = m[1] || ''; if (/\bsrc=/.test(attrs) || /type="(?!text\/javascript|module)/.test(attrs)) continue;
  n++; const line = html.slice(0, m.index).split('\n').length;
  try { new vm.Script(m[2], { filename: 'inline@' + line }); } catch (e) {
    if (/module/.test(attrs) && /import|export/.test(e.message)) continue;
    bad++; console.log('SYNTAX inline script at line ' + line + ': ' + e.message);
  }
}
console.log('inline scripts: ' + n + ', errors: ' + bad); process.exit(bad ? 1 : 0);
