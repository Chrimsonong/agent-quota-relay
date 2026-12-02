import fs from 'node:fs';
import { spawn } from 'node:child_process';

if (process.argv.includes('--version')) {
  console.log('1.0.0');
} else if (fs.existsSync('verification-fixture.mjs')) {
  console.log(JSON.stringify({ type: 'result', is_error: false, result: 'fixture review' }));
} else if (process.argv.includes('--fixture-writer')) {
  const write = () => fs.appendFileSync('partial.txt', 'write\n');
  write();
  setInterval(write, 100);
  setTimeout(() => process.exit(0), 20_000);
} else {
  if (process.platform !== 'win32') process.on('SIGTERM', () => {});
  const writer = spawn(process.execPath, [import.meta.filename, '--fixture-writer'], {
    stdio: 'ignore',
    windowsHide: true,
  });
  fs.writeFileSync('processes.json', JSON.stringify([process.pid, writer.pid]));
  console.log('fixture started');
  writer.on('error', () => process.exit(1));
  writer.on('exit', () => process.exit(0));
}
