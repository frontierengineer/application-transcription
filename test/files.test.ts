import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { existsSync, readFileSync, writeFileSync, mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { fetchAll, fetchFile, present } from '../src/files.ts';
import { realMachine } from '../src/machine.ts';
import { harness, remoteOf } from './harness.ts';

test('a file is kept under its name only once its size and SHA-256 are the pinned ones', async () => {
  const h = harness();
  const { remote, bytes } = remoteOf('model.onnx', 'the model itself');
  h.served.set(remote.url, bytes);
  const progress: number[] = [];
  assert.deepEqual(await fetchFile(h.machine, remote, h.directories.placed, (done) => progress.push(done)), { ok: true });
  assert.equal(readFileSync(join(h.directories.placed, 'model.onnx'), 'utf8'), 'the model itself');
  assert.equal(progress.at(-1), bytes.length);
  assert.equal(await present(h.directories.placed, [remote]), true);

  const damaged = remoteOf('voices.bin', 'the voices');
  h.served.set(damaged.remote.url, new TextEncoder().encode('the voiceZ'));
  assert.deepEqual(await fetchFile(h.machine, damaged.remote, h.directories.placed, () => undefined), { ok: false, reason: 'voices.bin arrived damaged' });
  assert.equal(existsSync(join(h.directories.placed, 'voices.bin')), false);
  assert.equal(existsSync(join(h.directories.placed, 'voices.bin.part')), false);

  const missing = remoteOf('tokens.txt', 'tokens');
  assert.deepEqual(await fetchAll(h.machine, [remote, missing.remote], h.directories.placed, () => undefined), { ok: false, reason: 'models.test answered 404 for tokens.txt' });
});

test('what an earlier attempt left is continued from, over a real connection, and a server that ignores the range starts again', async () => {
  const body = Buffer.from('0123456789'.repeat(1000));
  const ranges: string[] = [];
  let honour = true;
  const server = createServer((request, response) => {
    const range = request.headers.range ?? '';
    ranges.push(range);
    const from = honour && range !== '' ? Number(/bytes=(\d+)-/.exec(range)?.[1]) : 0;
    response.writeHead(from > 0 ? 206 : 200, { 'content-length': body.length - from });
    response.end(body.subarray(from));
  });
  await new Promise<void>((listening) => server.listen(0, '127.0.0.1', listening));
  const port = (server.address() as { port: number }).port;
  try {
    const h = harness();
    const { remote } = remoteOf('encoder.onnx', body.toString());
    const pinned = { ...remote, url: `http://127.0.0.1:${port}/encoder.onnx` };
    mkdirSync(h.directories.placed, { recursive: true });
    writeFileSync(join(h.directories.placed, 'encoder.onnx.part'), body.subarray(0, 4000));
    assert.deepEqual(await fetchFile(realMachine, pinned, h.directories.placed, () => undefined), { ok: true });
    assert.deepEqual(ranges, ['bytes=4000-']);
    assert.deepEqual(readFileSync(join(h.directories.placed, 'encoder.onnx')), body);

    honour = false;
    const again = harness();
    mkdirSync(again.directories.placed, { recursive: true });
    writeFileSync(join(again.directories.placed, 'encoder.onnx.part'), body.subarray(0, 4000));
    assert.deepEqual(await fetchFile(realMachine, pinned, again.directories.placed, () => undefined), { ok: true });
    assert.deepEqual(readFileSync(join(again.directories.placed, 'encoder.onnx')), body);

    const closed = createServer();
    await new Promise<void>((listening) => closed.listen(0, '127.0.0.1', listening));
    const closedPort = (closed.address() as { port: number }).port;
    await new Promise((done) => closed.close(done));
    const unreachable = { ...pinned, url: `http://127.0.0.1:${closedPort}/encoder.onnx` };
    const refused = await fetchFile(realMachine, unreachable, harness().directories.placed, () => undefined);
    assert.equal(refused.ok, false);
    assert.match(refused.ok ? '' : refused.reason, /^encoder\.onnx could not be fetched: fetch failed: .*ECONNREFUSED/);
  } finally {
    server.close();
  }
});
