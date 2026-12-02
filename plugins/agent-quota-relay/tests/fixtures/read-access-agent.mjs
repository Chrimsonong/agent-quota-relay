import fs from 'node:fs';

const args = process.argv.slice(2);
if (args.includes('--version')) {
  process.stdout.write('9.9.9\n');
  process.exit(0);
}
if (process.env.FAKE_ARGV_LOG) {
  fs.appendFileSync(process.env.FAKE_ARGV_LOG, `${JSON.stringify(args)}\n`);
}

let stdin = '';
process.stdin.setEncoding('utf8');
process.stdin.on('data', (chunk) => { stdin += chunk; });
process.stdin.on('end', () => {
  let denials = [];
  try {
    denials = process.env.FAKE_DENIALS ? JSON.parse(process.env.FAKE_DENIALS) : [];
  } catch {
    denials = [];
  }
  process.stdout.write(`${JSON.stringify({
    type: 'result',
    ok: true,
    text: process.env.FAKE_TEXT || 'fake report',
    sessionId: 'ses_fake_read_access',
    usage: { inputTokens: 1, outputTokens: 1 },
    cost: { usd: 0, unit: 'usd' },
    error: null,
    meta: { permissionDenials: denials, stdinChars: stdin.length },
  })}\n`);
});
