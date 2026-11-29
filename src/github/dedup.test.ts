import { test } from 'node:test';
import assert from 'node:assert/strict';
import { FakeClock } from '../util/clock.ts';
import { DeliveryDedupStore } from './dedup.ts';

test('add returns true the first time and false for a repeat', () => {
  const store = new DeliveryDedupStore();
  assert.equal(store.add('a'), true);
  assert.equal(store.add('a'), false);
  assert.equal(store.add('b'), true);
  assert.equal(store.size, 2);
  assert.equal(store.has('a'), true);
  assert.equal(store.has('c'), false);
});

test('evicts the least recently seen ID past maxEntries', () => {
  const store = new DeliveryDedupStore({ maxEntries: 2 });
  store.add('a');
  store.add('b');
  store.add('c'); // evicts a
  assert.equal(store.size, 2);
  assert.equal(store.has('a'), false);
  assert.equal(store.add('a'), true, 'a was evicted, so it is new again'); // evicts b
  assert.equal(store.has('b'), false);
  assert.equal(store.has('c'), true);
});

test('a repeat refreshes recency, so the busy ID survives eviction', () => {
  const store = new DeliveryDedupStore({ maxEntries: 2 });
  store.add('a');
  store.add('b');
  assert.equal(store.add('a'), false); // a is now most recent
  store.add('c'); // evicts b, not a
  assert.equal(store.has('a'), true);
  assert.equal(store.has('b'), false);
});

test('has does not refresh recency', () => {
  const store = new DeliveryDedupStore({ maxEntries: 2 });
  store.add('a');
  store.add('b');
  assert.equal(store.has('a'), true);
  store.add('c');
  assert.equal(store.has('a'), false);
});

test('IDs expire ttlMs after they were first seen; repeats do not extend it', () => {
  const clock = new FakeClock({ start: 1_000 });
  const store = new DeliveryDedupStore({ ttlMs: 100, clock });
  assert.equal(store.add('a'), true);
  clock.advance(60);
  assert.equal(store.add('a'), false);
  clock.advance(39);
  assert.equal(store.has('a'), true, 'still inside the window at 99 ms');
  clock.advance(1);
  assert.equal(store.has('a'), false, 'expired at exactly 100 ms');
  assert.equal(store.add('a'), true);
  clock.advance(99);
  assert.equal(store.add('a'), false, 'a fresh window started on re-add');
});

test('an expired ID found by add is treated as new', () => {
  const clock = new FakeClock();
  const store = new DeliveryDedupStore({ ttlMs: 10, clock });
  store.add('a');
  clock.advance(10);
  assert.equal(store.add('a'), true);
  assert.equal(store.size, 1);
});

test('delete lets a redelivery through and clear forgets everything', () => {
  const store = new DeliveryDedupStore();
  store.add('a');
  store.add('b');
  assert.equal(store.delete('a'), true);
  assert.equal(store.delete('a'), false);
  assert.equal(store.add('a'), true);
  store.clear();
  assert.equal(store.size, 0);
  assert.equal(store.add('b'), true);
});

test('IDs are compared exactly, and odd keys are plain data', () => {
  const store = new DeliveryDedupStore();
  assert.equal(store.add('ABC'), true);
  assert.equal(store.add('abc'), true);
  assert.equal(store.add('__proto__'), true);
  assert.equal(store.add('__proto__'), false);
  assert.equal(store.has('constructor'), false);
});

test('throws for bad options and empty IDs', () => {
  for (const maxEntries of [0, -1, 1.5, Number.NaN, Infinity]) {
    assert.throws(() => new DeliveryDedupStore({ maxEntries }), RangeError, String(maxEntries));
  }
  for (const ttlMs of [0, -5, Number.NaN, Infinity]) {
    assert.throws(() => new DeliveryDedupStore({ ttlMs }), RangeError, String(ttlMs));
  }
  const store = new DeliveryDedupStore();
  assert.throws(() => store.add(''), TypeError);
  assert.throws(() => store.has(42 as unknown as string), TypeError);
});

test('stays bounded under many unique deliveries', () => {
  const store = new DeliveryDedupStore({ maxEntries: 100 });
  for (let i = 0; i < 10_000; i++) store.add(`delivery-${i}`);
  assert.equal(store.size, 100);
  assert.equal(store.has('delivery-9999'), true);
  assert.equal(store.has('delivery-9899'), false);
});
