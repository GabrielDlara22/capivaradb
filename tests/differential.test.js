// Teste diferencial: as mesmas consultas, executadas no SQLite real (respostas salvas em
// tests/fixtures/differential.json pelo scripts/fuzz_sqlite.py), precisam dar resultados idênticos aqui.
import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { loadFixture, makeDb, checkCase, checkDml } from '../scripts/differential.js';

const fx = loadFixture();

for (const withIndexes of [true, false]) {
  describe(`idêntico ao SQLite ${fx.sqlite} (${withIndexes ? 'com' : 'sem'} índices)`, () => {
    test(`${fx.cases.length} consultas aleatórias`, () => {
      const db = makeDb(fx, { withIndexes });
      const fails = [];
      for (const c of fx.cases) { const r = checkCase(db, c); if (!r.ok) fails.push(`${c.sql}\n  ${r.why}`); }
      assert.equal(fails.length, 0, `${fails.length} diferenças:\n${fails.slice(0, 5).join('\n')}`);
    });

    test(`${fx.dml.length} escritas (INSERT/UPDATE/DELETE) com o estado completo comparado após cada uma`, () => {
      const fails = checkDml(makeDb(fx, { withIndexes }), fx);
      assert.equal(fails.length, 0, fails.slice(0, 5).map((f) => `${f.sql}: ${f.why}`).join('\n'));
    });
  });
}
