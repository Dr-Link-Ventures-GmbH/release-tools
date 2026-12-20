// src/core/delta.js — what a deploy has to upload (v0.9.6).
//
// A web bundle changes little from release to release: NAKPortal ships 24 MB, 17 MB of it images whose hashed
// names never change. The deploy remembers what it put on the server (<parent>/.deploy-manifest-<dir>.json:
// path → sha1) and the next one uploads only files that are new or different. The server builds the new
// directory from hard links to the live one plus the uploaded files, and the result is CHECKED there: one sha1
// over the sha1 of every file must equal what was built locally. Anything else — no manifest, a file somebody
// changed on the server, a failed link — and the deploy uploads everything as before.
import fs from 'fs';
import path from 'path';
import crypto from 'crypto';

/** { files: Map(rel → sha1), digest } of a local directory; rel with "/" separators. */
export function localManifest(dir) {
  const files = new Map();
  const walk = (abs, rel) => {
    for (const n of fs.readdirSync(abs)) {
      const a = path.join(abs, n);
      const r = rel ? `${rel}/${n}` : n;
      const st = fs.statSync(a);
      if (st.isDirectory()) walk(a, r);
      else if (st.isFile()) files.set(r, crypto.createHash('sha1').update(fs.readFileSync(a)).digest('hex'));
    }
  };
  walk(dir, '');
  return { files, digest: digestOf(files) };
}

/** The same value as on the server:  find . -type f -print0 | LC_ALL=C sort -z | xargs -0 -r sha1sum | sha1sum */
export function digestOf(files) {
  const names = [...files.keys()].map((r) => Buffer.from(`./${r}`, 'utf8')).sort(Buffer.compare);
  const h = crypto.createHash('sha1');
  for (const name of names) h.update(`${files.get(name.toString('utf8').slice(2))}  `).update(name).update('\n');
  return h.digest('hex');
}
export const REMOTE_DIGEST = `find . -type f -print0 | LC_ALL=C sort -z | xargs -0 -r sha1sum | sha1sum | cut -d' ' -f1`;

/** Names sha1sum would escape (backslash, newline) or that break a line-based list: no delta for such a tree. */
export const plainNames = (files) => [...files.keys()].every((r) => !/[\\\n\r]/.test(r));

/** { upload: Set(rel), remove: [rel] } against the manifest of the previous deploy ({ files: { rel: sha1 } }). */
export function diff(files, previous) {
  const upload = new Set();
  for (const [r, sha] of files) if (previous.files[r] !== sha) upload.add(r);
  const remove = Object.keys(previous.files).filter((r) => !files.has(r));
  return { upload, remove };
}
