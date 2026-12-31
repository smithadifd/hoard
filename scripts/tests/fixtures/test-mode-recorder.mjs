import net from 'node:net';
import childProcess from 'node:child_process';
import { syncBuiltinESMExports } from 'node:module';
import { appendFileSync, renameSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { threadId } from 'node:worker_threads';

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

const listeners = [];
const originalListen = net.Server.prototype.listen;
net.Server.prototype.listen = function (...args) {
  const first = args[0];
  if (typeof first === 'object' && first !== null) {
    if (!first.path && first.fd === undefined) listeners.push(first.host ?? '*');
  } else if (typeof first === 'number' || (typeof first === 'string' && /^\d+$/.test(first))) {
    listeners.push(typeof args[1] === 'string' ? args[1] : '*');
  }
  return originalListen.apply(this, args);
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
  // Written whole, then renamed: the test reads these files while this process is still rewriting them.
  const file = join(directory, `${process.pid}.json`);
  writeFileSync(`${file}.${threadId}.tmp`, JSON.stringify({
    jobs: registry?.size ?? 0,
    notices: fetches?.discord ?? 0,
    refused: fetches?.refused ?? 0,
    inherited: Object.hasOwn(process.env, 'HOARD_INHERITED_PROBE'),
    serving: process.argv.includes('start'),
    listeners,
  }));
  renameSync(`${file}.${threadId}.tmp`, file);
};
if (process.env.HOARD_TEST_CONTEXT) {
  snapshot();
  setInterval(snapshot, 100).unref();
  process.on('exit', snapshot);
}
