// src/core/pack.js — packs a directory into a .tgz without an external tar (v0.9.5).
//
// Why: Windows' own tar.exe needs 9–10 s for a web bundle that was built a moment ago (NAKPortal, 475 files,
// 24 MB — measured 20.12.2026; the same files a second time: 0.4 s, and Node reads the fresh files in 0.5 s).
// That was a third of a release. This writer produces a plain ustar archive (pax header for paths that do not fit),
// gzip level 1, streamed to disk; GNU tar on the server unpacks it as before.
//
// Entries: directories (so empty ones survive) and regular files, symlinks are followed. Modes: on Windows 0644 /
// 0755 (the deploy runs chmod o+rX on the server anyway), elsewhere the real permission bits.
import fs from 'fs';
import path from 'path';
import zlib from 'zlib';
import { once } from 'events';

const BLOCK = 512;

function header({ name, size, mode, mtime, type, prefix = '' }) {
  const b = Buffer.alloc(BLOCK);
  const oct = (v, len) => v.toString(8).padStart(len - 1, '0') + '\0';
  b.write(name, 0, 100, 'utf8');
  b.write(oct(mode, 8), 100, 8, 'ascii');
  b.write(oct(0, 8), 108, 8, 'ascii');           // uid
  b.write(oct(0, 8), 116, 8, 'ascii');           // gid
  b.write(oct(size, 12), 124, 12, 'ascii');
  b.write(oct(Math.max(0, Math.floor(mtime)), 12), 136, 12, 'ascii');
  b.fill(' ', 148, 156);                         // checksum field counts as spaces
  b.write(type, 156, 1, 'ascii');
  b.write('ustar\0', 257, 6, 'ascii');
  b.write('00', 263, 2, 'ascii');
  b.write(prefix, 345, 155, 'utf8');
  let sum = 0;
  for (const byte of b) sum += byte;
  b.write(sum.toString(8).padStart(6, '0') + '\0 ', 148, 8, 'ascii');
  return b;
}

/** name ≤ 100 bytes, or split at a "/" into prefix (≤ 155) + name (≤ 100); null when neither fits. */
function split(p) {
  if (Buffer.byteLength(p) <= 100) return { name: p, prefix: '' };
  for (let i = p.indexOf('/'); i !== -1; i = p.indexOf('/', i + 1)) {
    const prefix = p.slice(0, i), name = p.slice(i + 1);
    if (name && Buffer.byteLength(prefix) <= 155 && Buffer.byteLength(name) <= 100) return { name, prefix };
  }
  return null;
}

function paxRecord(key, value) {
  const body = ` ${key}=${value}\n`;
  let len = Buffer.byteLength(body) + 1;
  while (String(len).length + Buffer.byteLength(body) !== len) len = String(len).length + Buffer.byteLength(body);
  return `${len}${body}`;
}

const pad = (n) => Buffer.alloc((BLOCK - (n % BLOCK)) % BLOCK);

/** Packs the CONTENT of `dir` (like `tar -C dir .`) into `outFile` (.tgz). Resolves with { files, bytes }.
 *  `only`: Set of relative paths ("a/b.js") — pack just these files, plus empty directories. */
export async function packDir(dir, outFile, { level = 1, only = null } = {}) {
  const gz = zlib.createGzip({ level });
  const out = fs.createWriteStream(outFile);
  gz.pipe(out);
  const failed = new Promise((_, reject) => { gz.on('error', reject); out.on('error', reject); });
  const write = async (buf) => { if (!gz.write(buf)) await Promise.race([once(gz, 'drain'), failed]); };
  const win = process.platform === 'win32';
  let files = 0, bytes = 0;

  const entry = async (rel, st, type) => {
    const mode = win ? (type === '5' ? 0o755 : 0o644) : (st.mode & 0o777);
    const size = type === '0' ? st.size : 0;
    let parts = split(rel);
    if (!parts) {
      const pax = Buffer.from(paxRecord('path', rel), 'utf8');
      await write(header({ name: `PaxHeader/${path.posix.basename(rel)}`.slice(0, 99), size: pax.length, mode: 0o644, mtime: st.mtimeMs / 1000, type: 'x' }));
      await write(pax);
      await write(pad(pax.length));
      parts = { name: rel.slice(0, 99), prefix: '' };   // readers take the pax path
    }
    await write(header({ ...parts, size, mode, mtime: st.mtimeMs / 1000, type }));
  };

  const walk = async (abs, rel) => {
    const names = fs.readdirSync(abs).sort();
    for (const n of names) {
      const a = path.join(abs, n);
      const r = rel ? `${rel}/${n}` : n;
      const st = fs.statSync(a);   // follows symlinks
      if (st.isDirectory()) {
        // a delta archive is unpacked over an existing tree with --unlink-first, which refuses a directory that
        // has content: only empty directories are written there (the others come with their files)
        if (!only || fs.readdirSync(a).length === 0) await entry(`${r}/`, st, '5');
        await walk(a, r);
      } else if (st.isFile()) {
        if (only && !only.has(r)) continue;   // v0.9.6 delta deploy: unchanged files stay on the server
        const data = fs.readFileSync(a);
        await entry(r, { ...st, size: data.length, mode: st.mode, mtimeMs: st.mtimeMs }, '0');
        await write(data);
        await write(pad(data.length));
        files++; bytes += data.length;
      }
    }
  };

  await Promise.race([walk(dir, ''), failed]);
  await write(Buffer.alloc(BLOCK * 2));
  gz.end();
  await Promise.race([once(out, 'finish'), failed]);
  return { files, bytes };
}
