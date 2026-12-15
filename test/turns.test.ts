import { test } from 'node:test';
import assert from 'node:assert/strict';
import { type Place, type Purpose, Turns } from '../src/turns.ts';

// Turns whose decodes end only when a test says so, with the order they began.
function table(atOnce: number) {
  const turns = new Turns(atOnce);
  const began: string[] = [];
  const ending = new Map<string, () => void>();
  const ask = (name: string, place: Place, purpose: Purpose): Promise<string> => turns.run(place, purpose, () => new Promise((resolve) => {
    began.push(name);
    ending.set(name, () => resolve(name));
  }));
  const end = async (name: string): Promise<void> => {
    ending.get(name)?.();
    await new Promise((resolve) => { setImmediate(resolve); });
  };
  return { turns, began, ask, end };
}

test('what someone has finished saying goes before every partial, the one that finished first before the others', async () => {
  const { turns, began, ask, end } = table(1);
  const [a, b, c] = [turns.place(), turns.place(), turns.place()];
  void ask('a partial', a, 'partial');
  void ask('b partial', b, 'partial');
  void ask('c final', c, 'final');
  void ask('a final', a, 'final');
  assert.equal(turns.ahead('final'), 3);
  assert.equal(turns.ahead('partial'), 4);
  for (const name of ['a partial', 'c final', 'a final']) await end(name);
  assert.deepEqual(began, ['a partial', 'c final', 'a final', 'b partial']);
});

test('partials take turns: the one whose last began longest ago is next, whoever asked first', async () => {
  const { turns, began, ask, end } = table(1);
  const [a, b, c] = [turns.place(), turns.place(), turns.place()];
  void ask('a 1', a, 'partial');
  void ask('b 1', b, 'partial');
  await end('a 1');
  void ask('a 2', a, 'partial');
  void ask('c 1', c, 'partial');
  await end('b 1');
  await end('c 1');
  assert.deepEqual(began, ['a 1', 'b 1', 'c 1', 'a 2']);
});

test('where several are decoded at once, partials leave room for a final', async () => {
  const { turns, began, ask, end } = table(3);
  const places = [turns.place(), turns.place(), turns.place()] as const;
  void ask('1', places[0], 'partial');
  void ask('2', places[1], 'partial');
  void ask('3', places[2], 'partial');
  assert.deepEqual(began, ['1', '2']);
  assert.equal(turns.ahead('final'), 0);
  void ask('final', places[2], 'final');
  assert.deepEqual(began, ['1', '2', 'final']);
  await end('1');
  assert.deepEqual(began, ['1', '2', 'final', '3']);
});

test('a decode that fails answers whoever asked for it, and the next has its turn', async () => {
  const turns = new Turns(1);
  const place = turns.place();
  const failed = turns.run(place, 'final', () => Promise.reject(new Error('out of memory')));
  const next = turns.run(place, 'final', async () => 'heard');
  await assert.rejects(failed, /out of memory/);
  assert.equal(await next, 'heard');
  assert.equal(turns.ahead('partial'), 0);
});
