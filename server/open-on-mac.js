'use strict';

const fs = require('node:fs');
const path = require('node:path');

// What `open` may do with a file. Documents open in their app, text in the text editor;
// anything that could execute (apps, scripts with a launcher, unknown binaries) is only revealed.
const MAC_OPEN_DOC_EXTS = new Set([
  '.png', '.jpg', '.jpeg', '.gif', '.webp', '.bmp', '.tif', '.tiff', '.heic', '.svg', '.ico', '.psd',
  '.pdf', '.html', '.htm',
  '.glb', '.gltf', '.stl', '.obj', '.fbx', '.3mf', '.ply', '.usdz', '.step', '.stp', '.iges', '.igs',
  '.fcstd', '.blend', '.dxf', '.dwg', '.epro', '.epro2', '.kicad_pcb', '.kicad_sch', '.kicad_pro',
  '.doc', '.docx', '.xls', '.xlsx', '.ppt', '.pptx', '.key', '.pages', '.numbers', '.rtf', '.csv',
  '.mp4', '.mov', '.m4v', '.webm', '.mp3', '.wav', '.m4a', '.aac', '.flac', '.ogg',
]);
const MAC_OPEN_TEXT_EXTS = new Set([
  '.txt', '.md', '.markdown', '.log', '.json', '.jsonl', '.yaml', '.yml', '.toml', '.ini', '.conf', '.cfg', '.env',
  '.js', '.mjs', '.cjs', '.ts', '.tsx', '.jsx', '.vue', '.svelte', '.css', '.scss', '.less', '.xml',
  '.py', '.ipynb', '.sh', '.bash', '.zsh', '.fish', '.c', '.cc', '.cpp', '.h', '.hpp', '.m', '.mm', '.swift',
  '.rs', '.go', '.java', '.kt', '.rb', '.php', '.pl', '.lua', '.r', '.sql', '.cmake', '.mk', '.ld', '.s',
  '.gitignore', '.stignore', '.dockerfile', '.lock',
]);

function macOpenArgs(target, reveal) {
  if (reveal) return { mode: 'reveal', args: ['-R', target] };
  let st = null;
  try { st = fs.statSync(target); } catch {}
  if (!st) return { mode: 'reveal', args: ['-R', target] };
  if (st.isDirectory()) {
    return /\.(app|bundle|framework|plugin|kext|prefpane|workflow|action|pkg|mpkg|saver|qlgenerator)$/i.test(target)
      ? { mode: 'reveal', args: ['-R', target] }
      : { mode: 'open', args: [target] };
  }
  const ext = path.extname(target).toLowerCase();
  const base = path.basename(target).toLowerCase();
  if (MAC_OPEN_DOC_EXTS.has(ext)) return { mode: 'open', args: [target] };
  if (MAC_OPEN_TEXT_EXTS.has(ext) || ['dockerfile', 'makefile', 'readme', 'license', 'claude.md'].includes(base)) {
    return { mode: 'text', args: ['-t', target] };
  }
  return { mode: 'reveal', args: ['-R', target] };
}

module.exports = { macOpenArgs };
