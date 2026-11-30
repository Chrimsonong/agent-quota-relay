import fs from 'node:fs';

const args = process.argv.slice(2);
if (args.includes('--version')) {
  process.stdout.write('9.9.9\n');
  process.exit(0);
}

let stdin = '';
process.stdin.setEncoding('utf8');
process.stdin.on('data', (chunk) => { stdin += chunk; });
process.stdin.on('end', () => {
  const modeIndex = args.indexOf('--mode');
  const mode = modeIndex >= 0 ? args[modeIndex + 1] : 'write';
  if (mode === 'write') fs.writeFileSync('cli-result.txt', 'CLI runner result\n');
  const modelIndex = args.indexOf('--model');
  const model = modelIndex >= 0 ? args[modelIndex + 1] : null;
  process.stdout.write(`${JSON.stringify({
    type: 'result',
    ok: true,
    text: 'cli report',
    sessionId: 'ses_fake_cli',
    usage: { inputTokens: 3, outputTokens: 2 },
    cost: { usd: 0, unit: 'usd' },
    error: null,
    meta: { model },
  })}\n`);
});
