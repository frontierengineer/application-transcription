import { mock, test } from 'node:test';
import assert from 'node:assert/strict';
import type { Failure, StoreChange } from '../../application';
import { watchStore } from '../src/watching.ts';

test('a store watch lost as a connection dropped is opened again two seconds on and what it tells of is read again; one lost for good or left is not', () => {
  mock.timers.enable({ apis: ['setTimeout'] });
  try {
    const watches: { prefix: string; tell: (change: StoreChange) => void; lost: (failure: Failure) => void; left: boolean }[] = [];
    const store = {
      watch: (prefix: string, tell: (change: StoreChange) => void) => {
        const one = { prefix, tell, lost: (_failure: Failure): void => undefined, left: false };
        watches.push(one);
        return { unsubscribe: () => { one.left = true; }, onLost: (lost: (failure: Failure) => void) => { one.lost = lost; } };
      },
    };
    const dropped: Failure = { ok: false, message: 'The connection dropped.', retriable: true };
    const heard: string[] = [];
    let missed = 0;
    const watching = watchStore(store, 'notes/', (change) => heard.push(change.key), () => { missed += 1; });
    watches[0]?.tell({ key: 'notes/1', kind: 'written' });
    assert.deepEqual([watches.map((watch) => watch.prefix), heard, missed], [['notes/'], ['notes/1'], 0]);
    watches[0]?.lost(dropped);
    mock.timers.tick(1999);
    assert.deepEqual([watches.length, missed], [1, 0]);
    mock.timers.tick(1);
    assert.deepEqual([watches.length, missed], [2, 1], 'opened again, and told to read again');
    watches[1]?.tell({ key: 'notes/2', kind: 'deleted' });
    assert.deepEqual(heard, ['notes/1', 'notes/2']);
    watches[1]?.lost(dropped);
    watching.unsubscribe();
    mock.timers.tick(10_000);
    assert.deepEqual([watches.length, missed], [2, 1], 'nothing is opened once left');

    const refused = watchStore(store, 'notes/', () => undefined, () => { missed += 1; });
    watches[2]?.lost({ ok: false, message: 'prefix is not a key.', retriable: false });
    mock.timers.tick(10_000);
    assert.deepEqual([watches.length, missed], [3, 1], 'one lost for good is left');
    refused.unsubscribe();
    assert.equal(watches[2]?.left, true);
  } finally {
    mock.timers.reset();
  }
});
