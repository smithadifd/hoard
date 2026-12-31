import { expect, it } from 'vitest';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, realpathSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';

it.each([
  "socket.connect({ host: 'outside.fixture.invalid', port: 443 })",
  "socket.connect(443, 'outside.fixture.invalid')",
  "socket.connect([{ host: 'outside.fixture.invalid', port: 443 }])",
])('the independent recorder refuses before the socket transport: %s', (call) => {
  const directory = realpathSync(mkdtempSync(join(tmpdir(), 'hoard-recorder-unit-')));
  const recorder = pathToFileURL(join(process.cwd(), 'scripts/tests/fixtures/test-mode-recorder.mjs')).href;
  const result = spawnSync(process.execPath, ['--input-type=module', '--eval', `
    import net from 'node:net';
    import assert from 'node:assert/strict';
    let touched = false;
    net.Socket.prototype.connect = function () { touched = true; throw new Error('Underlying transport touched'); };
    await import(${JSON.stringify(recorder)});
    const socket = new net.Socket();
    assert.throws(() => ${call}, /Independent recorder refused non-loopback connection/);
    assert.equal(touched, false);
  `], { encoding: 'utf8', env: { NODE_ENV: 'test', HOARD_RECORDER_DIR: directory } });
  expect(result.stderr).toBe('');
  expect(result.status).toBe(0);
  expect(readFileSync(join(directory, 'attempts.jsonl'), 'utf8')).toBe('{"refused":true}\n');
});
