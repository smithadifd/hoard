import net from 'node:net';
import childProcess from 'node:child_process';
import { syncBuiltinESMExports } from 'node:module';
import { appendFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

const directory = process.env.HOARD_RECORDER_DIR;
if (!directory) throw new Error('Recorder directory is required');
const attempts = join(directory, 'attempts.jsonl');
const originalConnect = net.Socket.prototype.connect;
net.Socket.prototype.connect = function (...args) {
  // net.connect passes its normalized [options, callback] form to Socket.connect.
  const values = Array.isArray(args[0]) ? args[0] : args;
  const options = typeof values[0] === 'object' && values[0] !== null
    ? values[0]
    : { port: values[0], host: typeof values[1] === 'string' ? values[1] : 'localhost' };
  if (!options.path && !['127.0.0.1', '::1', 'localhost'].includes(options.host ?? options.hostname ?? 'localhost')) {
    appendFileSync(attempts, JSON.stringify({ refused: true }) + '\n');
    throw new Error('Independent recorder refused non-loopback connection');
  }
  return originalConnect.apply(this, args);
};

// Instrument the real launcher at the child-process boundary, not its policy.
// The application's allow-list is unchanged; only this test injects the recorder.
const originalSpawn = childProcess.spawn;
childProcess.spawn = function (command, args, options) {
  const env = { ...options.env, HOARD_RECORDER_DIR: directory };
  env.NODE_OPTIONS = `--import=${fileURLToPath(import.meta.url)} ${env.NODE_OPTIONS ?? ''}`;
  return originalSpawn(command, args, { ...options, env });
};
syncBuiltinESMExports();

const snapshot = () => {
  const registry = globalThis[Symbol.for('hoard.scheduler.tasks')];
  const fetches = globalThis[Symbol.for('hoard.test.fetch')];
  writeFileSync(join(directory, `${process.pid}.json`), JSON.stringify({
    jobs: registry?.size ?? 0,
    notices: fetches?.discord ?? 0,
    inherited: Object.hasOwn(process.env, 'HOARD_INHERITED_PROBE'),
    serving: Boolean(registry || fetches),
  }));
};
if (process.env.HOARD_TEST_CONTEXT) {
  snapshot();
  setInterval(snapshot, 100).unref();
  process.on('exit', snapshot);
}
