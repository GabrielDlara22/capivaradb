import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { BPlusTree } from '../src/btree.js';

let seed = 3;
const rand = () => ((seed = (seed * 16807) % 2147483647) / 2147483647);

describe('árvore B+', () => {
  for (const order of [3, 4, 7, 64]) {
    test(`ordem ${order}: 15 mil operações aleatórias batem com um Map e mantêm as invariantes`, () => {
      const t = new BPlusTree(undefined, order);
      const ref = new Map();
      for (let i = 0; i < 15000; i++) {
        const k = Math.floor(rand() * 2000);
        if (rand() < 0.6) { t.set(k, i); ref.set(k, i); } else assert.equal(t.delete(k), ref.get(k)), ref.delete(k);
        if (i % 1500 === 0) t.check();
      }
      t.check();
      assert.equal(t.size, ref.size);
      assert.deepEqual([...t.entries()].map(([k]) => k), [...ref.keys()].sort((a, b) => a - b));
    });
  }

  test('varredura por intervalo com limites inclusivos e exclusivos', () => {
    const t = new BPlusTree(undefined, 4);
    for (let i = 0; i < 100; i++) t.set(i * 2, i);
    const keys = (...a) => [...t.range(...a)].map(([k]) => k);
    assert.deepEqual(keys(10, 16), [10, 12, 14, 16]);
    assert.deepEqual(keys(10, 16, { loInclusive: false, hiInclusive: false }), [12, 14]);
    assert.deepEqual(keys(11, 15), [12, 14]);
    assert.deepEqual(keys(190, undefined), [190, 192, 194, 196, 198]);
    assert.deepEqual(keys(undefined, 4), [0, 2, 4]);
  });

  test('substituir valor não muda o tamanho; remover tudo esvazia', () => {
    const t = new BPlusTree(undefined, 3);
    for (let i = 0; i < 500; i++) t.set(i, i);
    t.set(10, 'novo');
    assert.equal(t.size, 500);
    assert.equal(t.get(10), 'novo');
    for (let i = 0; i < 500; i++) t.delete(i);
    t.check();
    assert.equal(t.size, 0);
    assert.equal(t.height, 1);
    assert.equal(t.lastKey(), undefined);
  });

  test('altura logarítmica: 100 mil chaves com ordem 64 → altura ≤ 4', () => {
    const t = new BPlusTree();
    for (let i = 0; i < 100000; i++) t.set(i, i);
    assert.ok(t.height <= 4, `altura ${t.height}`);
    assert.equal(t.lastKey(), 99999);
  });

  test('comparador customizado (chaves compostas)', () => {
    const t = new BPlusTree((a, b) => a[0] - b[0] || a[1] - b[1], 4);
    t.set([1, 2], 'a'); t.set([1, 1], 'b'); t.set([0, 9], 'c');
    assert.deepEqual([...t.entries()].map(([, v]) => v), ['c', 'b', 'a']);
  });
});
