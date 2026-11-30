import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

if (process.env.AGENT_BRIDGE_TEST_REGISTRY_PID !== String(process.pid)) {
  const registry = path.join(os.tmpdir(), `agent-bridge-test-registry-${process.pid}.json`);
  process.env.AGENT_BRIDGE_REGISTRY = registry;
  process.env.AGENT_BRIDGE_TEST_REGISTRY_PID = String(process.pid);
  process.once('exit', () => {
    fs.rmSync(registry, { force: true });
    fs.rmSync(`${registry}.lock`, { force: true });
  });
}
