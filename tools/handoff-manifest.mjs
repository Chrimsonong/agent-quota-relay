#!/usr/bin/env node
/**
 * Handoff manifest: the only artifact that should cross an agent boundary.
 *
 *   node tools/handoff-manifest.mjs build  --root <dir> --out <file> [--label text] [--exclude a,b]
 *   node tools/handoff-manifest.mjs verify --file <manifest.json>
 *
 * Rules this tool enforces:
 *   - the receiver gets paths, sizes and hashes, never the payload itself;
 *   - a digest over the sorted (path, bytes, sha256) triples makes silent edits
 *     between sender and receiver detectable;
 *   - files above --max-hash-bytes are listed but not hashed, and that is
 *     recorded explicitly instead of being hidden.
 */
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';

const DEFAULTS = {
  exclude: ['.git', 'node_modules', '__pycache__', '.handoff', '.venv', 'dist', 'build'],
  maxHashBytes: 50 * 1024 * 1024,
};

function parseArgs(argv) {
  const [command, ...rest] = argv;
  const values = { command };
  for (let i = 0; i < rest.length; i += 1) {
    const key = rest[i];
    if (!key.startsWith('--')) continue;
    const name = key.slice(2);
    const next = rest[i + 1];
    if (!next || next.startsWith('--')) values[name] = true;
    else { values[name] = next; i += 1; }
  }
  return values;
}

function shouldSkip(rel, excludes) {
  const normalized = rel.replace(/\\/g, '/');
  return excludes.some((part) => normalized === part || normalized.startsWith(part + '/') || normalized.split('/').includes(part));
}

function walk(root, excludes) {
  const files = [];
  const stack = [''];
  while (stack.length > 0) {
    const rel = stack.pop();
    const dir = path.join(root, rel);
    let entries;
    try { entries = fs.readdirSync(dir, { withFileTypes: true }); }
    catch (error) { continue; }
    for (const entry of entries) {
      const childRel = rel ? `${rel}/${entry.name}` : entry.name;
      if (shouldSkip(childRel, excludes)) continue;
      if (entry.isDirectory()) stack.push(childRel);
      else if (entry.isFile()) files.push(childRel);
    }
  }
  files.sort();
  return files;
}

function hashFile(file, limit) {
  const stat = fs.statSync(file);
  if (stat.size > limit) return { sha256: null, note: `skipped: ${stat.size} bytes exceeds max-hash-bytes` };
  const hash = crypto.createHash('sha256');
  hash.update(fs.readFileSync(file));
  return { sha256: hash.digest('hex') };
}

function digestOf(files) {
  const hash = crypto.createHash('sha256');
  for (const file of [...files].sort((a, b) => a.path.localeCompare(b.path))) {
    hash.update(`${file.path}\0${file.bytes}\0${file.sha256 ?? ''}\n`);
  }
  return hash.digest('hex');
}

function build(values) {
  const root = path.resolve(values.root || '.');
  if (!fs.existsSync(root)) throw new Error(`root not found: ${root}`);
  const out = path.resolve(values.out);
  const excludes = values.exclude ? String(values.exclude).split(',').map((s) => s.trim()).filter(Boolean) : DEFAULTS.exclude;
  const maxHashBytes = Number(values['max-hash-bytes'] || DEFAULTS.maxHashBytes);
  const rels = walk(root, excludes).filter((rel) => path.resolve(root, rel) !== out);
  const files = rels.map((rel) => {
    const full = path.join(root, rel);
    const stat = fs.statSync(full);
    const hashed = hashFile(full, maxHashBytes);
    return {
      path: rel,
      bytes: stat.size,
      mtime: stat.mtime.toISOString(),
      sha256: hashed.sha256,
      ...(hashed.note ? { note: hashed.note } : {}),
    };
  });
  const totalBytes = files.reduce((sum, file) => sum + file.bytes, 0);
  const unhashed = files.filter((file) => !file.sha256).length;
  const manifest = {
    schema: 'agent-handoff-manifest/v1',
    label: typeof values.label === 'string' ? values.label : null,
    createdAt: new Date().toISOString(),
    root,
    exclude: excludes,
    maxHashBytes,
    fileCount: files.length,
    totalBytes,
    unhashed,
    digest: digestOf(files),
    files,
  };
  fs.mkdirSync(path.dirname(out), { recursive: true });
  fs.writeFileSync(out, JSON.stringify(manifest, null, 2), 'utf8');
  console.log(`manifest: ${out}`);
  console.log(`files:    ${manifest.fileCount} (${(totalBytes / 1024 / 1024).toFixed(2)} MB, unhashed ${unhashed})`);
  console.log(`digest:   ${manifest.digest}`);
  return manifest;
}

function verify(values) {
  const file = path.resolve(values.file);
  const manifest = JSON.parse(fs.readFileSync(file, 'utf8').replace(/^\uFEFF/, ''));
  if (manifest.schema !== 'agent-handoff-manifest/v1') throw new Error(`unknown schema: ${manifest.schema}`);
  const record = new Map(manifest.files.map((entry) => [entry.path, entry]));
  const seen = new Set();
  const added = [];
  const modified = [];
  const missing = [];
  for (const rel of walk(manifest.root, manifest.exclude || DEFAULTS.exclude)) {
    if (path.resolve(manifest.root, rel) === file) continue;
    const stat = fs.statSync(path.join(manifest.root, rel));
    const known = record.get(rel);
    if (!known) { added.push(rel); continue; }
    seen.add(rel);
    const hashed = known.sha256 ? hashFile(path.join(manifest.root, rel), manifest.maxHashBytes || DEFAULTS.maxHashBytes) : { sha256: null };
    if (known.bytes !== stat.size || (known.sha256 && hashed.sha256 && known.sha256 !== hashed.sha256)) modified.push(rel);
  }
  for (const rel of record.keys()) if (!seen.has(rel)) missing.push(rel);
  const report = { added, modified, missing, ok: added.length + modified.length + missing.length === 0 };
  console.log(JSON.stringify(report, null, 2));
  return report;
}

try {
  const values = parseArgs(process.argv.slice(2));
  if (values.command === 'build') {
    if (!values.out) throw new Error('build requires --out <file>');
    build(values);
  } else if (values.command === 'verify') {
    if (!values.file) throw new Error('verify requires --file <manifest.json>');
    const report = verify(values);
    process.exitCode = report.ok ? 0 : 1;
  } else {
    console.error('usage: handoff-manifest.mjs build --root <dir> --out <file> [--label text] [--exclude a,b]');
    console.error('       handoff-manifest.mjs verify --file <manifest.json>');
    process.exitCode = 2;
  }
} catch (error) {
  console.error(`error: ${error?.message ?? error}`);
  process.exitCode = 1;
}
