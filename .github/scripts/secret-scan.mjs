#!/usr/bin/env node
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';

const root = execFileSync('git', ['rev-parse', '--show-toplevel'], { encoding: 'utf8' }).trim();
const files = execFileSync('git', ['-C', root, 'ls-files', '-z'], { encoding: 'utf8' })
  .split('\0')
  .filter(Boolean);

const patterns = [
  ['OpenAI-style key', new RegExp(`sk-${'[A-Za-z0-9]{20,}'}`)],
  ['OpenCode key', new RegExp(`oc_sk_${'[A-Za-z0-9_-]{12,}'}`)],
  ['GitHub fine-grained PAT', new RegExp(`github_pat_${'[A-Za-z0-9_]{20,}'}`)],
  ['GitHub classic token', new RegExp(`gh[pousr]_${'[A-Za-z0-9]{30,}'}`)],
  ['AWS access key', new RegExp(`AKIA${'[0-9A-Z]{16}'}`)],
  ['Slack token', new RegExp(`xox[baprs]-${'[A-Za-z0-9-]{10,}'}`)],
  ['private key', /-----BEGIN (?:RSA |EC |OPENSSH )?PRIVATE KEY-----/],
];

const findings = [];
for (const rel of files) {
  const file = path.join(root, rel);
  let stat;
  try { stat = fs.statSync(file); } catch { continue; }
  if (!stat.isFile() || stat.size > 2 * 1024 * 1024) continue;
  let text;
  try { text = fs.readFileSync(file, 'utf8'); } catch { continue; }
  const lines = text.split(/\r?\n/);
  for (const [name, pattern] of patterns) {
    lines.forEach((line, index) => {
      if (pattern.test(line)) findings.push({ file: rel, line: index + 1, rule: name });
    });
  }
}

if (findings.length) {
  for (const finding of findings) console.error(`${finding.file}:${finding.line}: possible ${finding.rule}`);
  console.error(`secret scan failed: ${findings.length} potential secret(s) in tracked files`);
  process.exit(1);
}
console.log(`secret scan OK: ${files.length} tracked files`);
