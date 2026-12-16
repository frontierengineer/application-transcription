import { test } from 'node:test';
import assert from 'node:assert/strict';
import { Nearest, nearestOf, TOGETHER_MS } from '../src/phrases/nearest.ts';

const RATE = 16000;

// Something like a voice: noise in syllables, the same each time.
function voice(): Float32Array {
  let seed = 7;
  const random = (): number => {
    seed = (seed * 1103515245 + 12345) % 2147483648;
    return seed / 1073741824 - 1;
  };
  return Float32Array.from({ length: RATE * 1.4 }, (_, n) => {
    const at = n / RATE;
    const syllable = at < 0.3 ? 0 : Math.max(0, Math.sin(2 * Math.PI * 4 * (at - 0.3)));
    return random() * syllable * 0.2;
  });
}
// The same through a doorway: quieter, dull and with the rooms' echo behind it.
function nextRoom(near: Float32Array): Float32Array {
  const far = new Float32Array(near.length);
  let passed = 0;
  const delays = [701, 1409, 2503, 3907, 5197].map((delay, index) => ({ delay, kept: 0.75 ** (index + 1) }));
  for (let n = 0; n < near.length; n += 1) {
    passed += 0.3 * ((near[n] ?? 0) - passed);
    far[n] = 0.3 * (passed + delays.reduce((sum, { delay, kept }) => sum + kept * (far[n - delay] ?? 0), 0));
  }
  return far;
}
const louder = (samples: Float32Array, times: number): Float32Array => samples.map((sample) => sample * times);

test('the nearest swings furthest, however loud each microphone was turned up and whichever is first', () => {
  const near = voice();
  const far = nextRoom(near);
  for (const times of [0.1, 1, 8]) {
    assert.equal(nearestOf([near, louder(far, times)]), 0, `the other ${times} times as loud`);
    assert.equal(nearestOf([louder(far, times), louder(far, 0.5), near]), 2);
  }
  assert.equal(nearestOf([new Float32Array(0), new Float32Array(RATE)]), 0, 'silence is nobody\'s');
});

test('a phrase is for the one that heard it at once unless another waits for the same, and for one of them if several heard it', async () => {
  const runs: { ms: number; run: () => void }[] = [];
  const nearest = new Nearest((ms, run) => { runs.push({ ms, run }); return () => undefined; });
  const [wall, laptop, phone] = [{}, {}, {}];
  const near = voice();
  nearest.waiting(wall, ['hey frontier']);
  nearest.waiting(phone, ['hey computer']);
  assert.equal(await nearest.heard(wall, 'hey frontier', near), true);
  assert.equal(runs.length, 0, 'nothing is waited for');
  nearest.waiting(laptop, ['hey house', 'hey frontier']);
  const both = [nearest.heard(laptop, 'hey frontier', nextRoom(near)), nearest.heard(wall, 'hey frontier', near)];
  assert.deepEqual(runs.map(({ ms }) => ms), [TOGETHER_MS]);
  runs.shift()?.run();
  assert.deepEqual(await Promise.all(both), [false, true]);
  const alone = nearest.heard(laptop, 'hey frontier', near);
  runs.shift()?.run();
  assert.equal(await alone, true, 'the other did not hear it');
  nearest.gone(wall);
  assert.equal(await nearest.heard(laptop, 'hey frontier', near), true);
  assert.equal(runs.length, 0);
});
