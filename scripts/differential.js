#!/usr/bin/env node
// Compara o CapivaraDB com as respostas do SQLite salvas em tests/fixtures/differential.json.
//   node scripts/differential.js            -> resumo
//   node scripts/differential.js --verbose  -> mostra cada diferença
import { readFileSync } from 'node:fs';
import { Database } from '../src/database.js';
import { compare } from '../src/values.js';

export function loadFixture() {
  return JSON.parse(readFileSync(new URL('../tests/fixtures/differential.json', import.meta.url), 'utf8'));
}

const same = (a, b) => {
  if (typeof a === 'number' && typeof b === 'number') return Math.abs(a - b) <= 1e-9 * Math.max(1, Math.abs(a), Math.abs(b));
  return a === b;
};
const rowsEqual = (x, y) => x.length === y.length && x.every((r, i) => r.length === y[i].length && r.every((v, j) => same(v, y[i][j])));
const sortRows = (rows) => [...rows].sort((a, b) => {
  for (let i = 0; i < a.length; i++) { const c = compare(a[i], b[i]); if (c) return c; }
  return 0;
});

export function makeDb(fx, { withIndexes = true, order = 4 } = {}) {
  // ordem pequena = árvores altas, exercita divisões e fusões de nós
  const db = new Database({ order });
  db.exec(fx.setup.join(';\n'));
  if (withIndexes) db.exec(fx.indexes.join(';\n'));
  return db;
}

export function checkCase(db, c) {
  let got;
  try {
    const r = db.exec(c.sql).at(-1);
    got = r.rows.map((row) => row.map((v) => (v === undefined ? null : v)));
  } catch (e) {
    return { ok: false, why: `erro: ${e.message}` };
  }
  const ok = c.ordered ? rowsEqual(got, c.rows) : rowsEqual(sortRows(got), sortRows(c.rows));
  return ok ? { ok } : { ok, why: `esperado ${JSON.stringify(c.rows.slice(0, 6))}… obtido ${JSON.stringify(got.slice(0, 6))}…` };
}

export function checkDml(db, fx) {
  const fails = [];
  for (const step of fx.dml) {
    try { db.exec(step.sql); } catch (e) { fails.push({ sql: step.sql, why: `erro: ${e.message}` }); continue; }
    for (const [t, expected] of Object.entries(step.state)) {
      const got = db.exec(`SELECT * FROM ${t} ORDER BY id`)[0].rows;
      if (!rowsEqual(got, expected)) { fails.push({ sql: step.sql, why: `tabela ${t} divergiu` }); break; }
    }
  }
  return fails;
}

if (import.meta.url === `file://${process.argv[1]}`) {
  const fx = loadFixture();
  const verbose = process.argv.includes('--verbose');
  for (const withIndexes of [true, false]) {
    const db = makeDb(fx, { withIndexes });
    let ok = 0;
    const fails = [];
    for (const c of fx.cases) {
      const r = checkCase(db, c);
      if (r.ok) ok++; else fails.push({ sql: c.sql, why: r.why });
    }
    const dmlFails = checkDml(makeDb(fx, { withIndexes }), fx);
    console.log(`${withIndexes ? 'com índices' : 'sem índices'}: ${ok}/${fx.cases.length} consultas idênticas ao SQLite ${fx.sqlite} · escritas: ${fx.dml.length - dmlFails.length}/${fx.dml.length}`);
    if (verbose) for (const f of [...fails, ...dmlFails].slice(0, 25)) console.log(`  ✗ ${f.sql}\n    ${f.why}`);
  }
}
