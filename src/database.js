// CapivaraDB: o banco de dados. Recebe SQL, devolve resultados.
import { parse } from './parser.js';
import { Table } from './storage.js';
import { planSelect, planWhere, explainTree, planToJSON } from './planner.js';
import { compile, evalConst } from './expr.js';
import { truth } from './values.js';
import { semanticError, didYouMean, DBError } from './errors.js';

const newStats = () => ({ rowsScanned: 0, indexLookups: 0, comparisons: 0, hashBuckets: 0, groups: 0, sorted: 0 });

export class Database {
  constructor({ order = 64 } = {}) {
    this.order = order;
    this.tables = new Map(); // nome minúsculo -> Table
    this.inTransaction = false;
    this.undo = []; // log de desfazer da transação atual
  }

  table(name) {
    const t = this.tables.get(String(name).toLowerCase());
    if (!t) {
      const names = [...this.tables.values()].map((x) => x.name);
      throw semanticError(`A tabela '${name}' não existe`, didYouMean(name, names) ?? (names.length ? `Tabelas: ${names.join(', ')}` : 'Crie uma com CREATE TABLE'));
    }
    return t;
  }

  findIndex(name) {
    for (const t of this.tables.values()) {
      const ix = [...t.indexes.values()].find((i) => i.name.toLowerCase() === name.toLowerCase());
      if (ix) return ix;
    }
    return null;
  }

  /** Executa um ou mais comandos. Retorna um resultado por comando. */
  exec(sql) {
    const results = [];
    for (const stmt of parse(sql)) results.push(this.run(stmt));
    return results;
  }

  /** Atalho: executa e devolve as linhas do último SELECT como objetos. */
  query(sql) {
    const r = this.exec(sql).at(-1);
    if (r?.type !== 'rows') return [];
    return r.rows.map((row) => Object.fromEntries(r.columns.map((c, i) => [c, row[i]])));
  }

  run(stmt) {
    const t0 = performance.now();
    const mark = this.undo.length;
    try {
      const result = this.dispatch(stmt);
      result.ms = performance.now() - t0;
      result.sql = stmt.sql;
      if (!this.inTransaction) this.undo.length = 0;
      return result;
    } catch (err) {
      // atomicidade por comando: desfaz o que este comando já tinha feito
      this.rollbackTo(mark);
      if (!this.inTransaction) this.undo.length = 0;
      if (err instanceof DBError) err.sql = stmt.sql;
      throw err;
    }
  }

  dispatch(stmt) {
    switch (stmt.type) {
      case 'select': return this.select(stmt);
      case 'explain': return this.explain(stmt.stmt);
      case 'insert': return this.insert(stmt);
      case 'update': return this.update(stmt);
      case 'delete': return this.delete(stmt);
      case 'create_table': return this.createTable(stmt);
      case 'drop_table': return this.dropTable(stmt);
      case 'create_index': return this.createIndex(stmt);
      case 'drop_index': return this.dropIndex(stmt);
      case 'begin':
        if (this.inTransaction) throw semanticError('Já existe uma transação aberta', 'Use COMMIT ou ROLLBACK antes de abrir outra');
        this.inTransaction = true;
        this.undo = [];
        return { type: 'ok', message: 'Transação iniciada' };
      case 'commit':
        if (!this.inTransaction) throw semanticError('Nenhuma transação aberta para COMMIT');
        this.inTransaction = false;
        this.undo = [];
        return { type: 'ok', message: 'Transação confirmada ✔' };
      case 'rollback': {
        if (!this.inTransaction) throw semanticError('Nenhuma transação aberta para ROLLBACK');
        const n = this.undo.length;
        this.rollbackTo(0);
        this.inTransaction = false;
        return { type: 'ok', message: `Transação desfeita (${n} alteraç${n === 1 ? 'ão revertida' : 'ões revertidas'})` };
      }
    }
    throw semanticError(`Comando não suportado: ${stmt.type}`);
  }

  rollbackTo(mark) {
    while (this.undo.length > mark) this.undo.pop()();
  }

  // ---------- consultas ----------
  select(stmt) {
    const { root, columns } = planSelect(stmt, this);
    const stats = newStats();
    const rows = [];
    for (const r of root.run(stats)) rows.push(r.values);
    return { type: 'rows', columns, rows, stats, plan: planToJSON(root) };
  }

  explain(stmt) {
    let root;
    if (stmt.type === 'select') root = planSelect(stmt, this).root;
    else if (stmt.type === 'update' || stmt.type === 'delete') {
      root = planWhere(this.table(stmt.table), stmt.where).root;
      root = { op: stmt.type === 'update' ? 'Update' : 'Delete', detail: stmt.table, estRows: root.estRows, children: [root] };
    } else throw semanticError('EXPLAIN funciona com SELECT, UPDATE e DELETE');
    const lines = explainTree(root);
    return { type: 'explain', columns: ['plano'], rows: lines.map((l) => [l]), plan: planToJSON(root) };
  }

  // ---------- escrita ----------
  insert(stmt) {
    const table = this.table(stmt.table);
    const cols = stmt.columns ? stmt.columns.map((c) => table.columnIndex(c)) : table.columns.map((_, i) => i);
    if (stmt.columns && new Set(cols).size !== cols.length) throw semanticError('Coluna repetida no INSERT');
    const defaults = table.columns.map((c) => (c.default ? evalConst(c.default) : null));
    let n = 0;
    for (const { values } of stmt.rows) {
      if (values.length !== cols.length) {
        throw semanticError(`A tabela ${table.name} espera ${cols.length} valor(es) por linha, mas recebeu ${values.length}`,
          stmt.columns ? null : `Colunas: ${table.names.join(', ')}. Ou indique quais: INSERT INTO ${table.name} (col1, col2) VALUES ...`);
      }
      const row = [...defaults];
      values.forEach((v, i) => { row[cols[i]] = evalConst(v); });
      const { rowid } = table.insert(row);
      this.undo.push(() => table.delete(rowid));
      n++;
    }
    return { type: 'ok', message: `${n} linha${n === 1 ? ' inserida' : 's inseridas'}`, changes: n };
  }

  update(stmt) {
    const table = this.table(stmt.table);
    const scope = [{ alias: table.name, table: table.name, columns: table.names, offset: 0 }];
    const sets = stmt.set.map((s) => ({ col: table.columnIndex(s.column), fn: compile(s.expr, scope) }));
    const { root } = planWhere(table, stmt.where);
    const stats = newStats();
    // fase 1: calcula todas as mudanças com os valores antigos (evita o "problema do Halloween")
    const changes = [];
    for (const row of root.run(stats)) {
      const rowid = table.rowidCol >= 0 ? row[table.rowidCol] : findRowid(table, row);
      const next = [...row];
      for (const s of sets) next[s.col] = s.fn(row, null);
      changes.push({ rowid, next });
    }
    // fase 2: aplica
    for (const { rowid, next } of changes) {
      const { old, rowid: newId } = table.update(rowid, next);
      this.undo.push(() => { table.delete(newId); table.restore(rowid, old); });
    }
    return { type: 'ok', message: `${changes.length} linha${changes.length === 1 ? ' atualizada' : 's atualizadas'}`, changes: changes.length, stats };
  }

  delete(stmt) {
    const table = this.table(stmt.table);
    const { root } = planWhere(table, stmt.where);
    const stats = newStats();
    const victims = [];
    for (const row of root.run(stats)) victims.push(table.rowidCol >= 0 ? row[table.rowidCol] : findRowid(table, row));
    for (const rowid of victims) {
      const row = table.delete(rowid);
      if (row) this.undo.push(() => table.restore(rowid, row));
    }
    return { type: 'ok', message: `${victims.length} linha${victims.length === 1 ? ' removida' : 's removidas'}`, changes: victims.length, stats };
  }

  // ---------- esquema ----------
  createTable(stmt) {
    const key = stmt.name.toLowerCase();
    if (this.tables.has(key)) {
      if (stmt.ifNotExists) return { type: 'ok', message: `Tabela ${stmt.name} já existia` };
      throw semanticError(`A tabela '${stmt.name}' já existe`, `Use CREATE TABLE IF NOT EXISTS ou DROP TABLE ${stmt.name}`);
    }
    const table = new Table(stmt.name, stmt.columns, { order: this.order });
    stmt.columns.forEach((c, i) => {
      if ((c.unique || (c.pk && i !== table.rowidCol))) table.createIndex(`auto_${stmt.name}_${c.name}`, c.name, { unique: true, auto: true });
    });
    this.tables.set(key, table);
    this.undo.push(() => this.tables.delete(key));
    return { type: 'ok', message: `Tabela ${stmt.name} criada (${stmt.columns.length} colunas)` };
  }

  dropTable(stmt) {
    const key = stmt.name.toLowerCase();
    const t = this.tables.get(key);
    if (!t) {
      if (stmt.ifExists) return { type: 'ok', message: 'Nada a remover' };
      this.table(stmt.name);
    }
    this.tables.delete(key);
    this.undo.push(() => this.tables.set(key, t));
    return { type: 'ok', message: `Tabela ${t.name} removida` };
  }

  createIndex(stmt) {
    if (this.findIndex(stmt.name)) {
      if (stmt.ifNotExists) return { type: 'ok', message: `Índice ${stmt.name} já existia` };
      throw semanticError(`O índice '${stmt.name}' já existe`);
    }
    const table = this.table(stmt.table);
    const t0 = performance.now();
    table.createIndex(stmt.name, stmt.column, { unique: stmt.unique });
    this.undo.push(() => table.indexes.delete(stmt.name));
    const st = table.indexes.get(stmt.name).tree.stats();
    return { type: 'ok', message: `Índice ${stmt.name} criado em ${table.name}(${stmt.column}): árvore B+ com ${st.size} chaves, altura ${st.height}, em ${Math.round(performance.now() - t0)} ms` };
  }

  dropIndex(stmt) {
    const ix = this.findIndex(stmt.name);
    if (!ix) {
      if (stmt.ifExists) return { type: 'ok', message: 'Nada a remover' };
      throw semanticError(`O índice '${stmt.name}' não existe`);
    }
    if (ix.auto) throw semanticError(`O índice ${ix.name} é criado automaticamente pela restrição UNIQUE e não pode ser removido`);
    ix.table.indexes.delete(ix.name);
    this.undo.push(() => ix.table.indexes.set(ix.name, ix));
    return { type: 'ok', message: `Índice ${ix.name} removido` };
  }

  // ---------- persistência ----------
  toJSON() {
    return { format: 'capivaradb/1', tables: [...this.tables.values()].map((t) => t.toJSON()) };
  }

  static fromJSON(data, opts = {}) {
    const db = new Database(opts);
    for (const t of data.tables) db.tables.set(t.name.toLowerCase(), Table.fromJSON(t, db.order));
    return db;
  }

  schema() {
    return [...this.tables.values()].map((t) => ({
      name: t.name,
      rows: t.size,
      columns: t.columns.map((c) => ({ ...c, rowid: t.columns.indexOf(c) === t.rowidCol })),
      indexes: [...t.indexes.values()].map((ix) => ({ name: ix.name, column: ix.column, unique: ix.unique, auto: ix.auto, ...ix.tree.stats() })),
      tree: t.rows.stats(),
    }));
  }
}

/** Tabelas sem INTEGER PRIMARY KEY guardam o rowid só como chave da árvore. */
function findRowid(table, row) {
  if (!table._rowidOf) table._rowidOf = new WeakMap();
  const cached = table._rowidOf.get(row);
  if (cached !== undefined && table.rows.get(cached) === row) return cached;
  for (const [rowid, r] of table.rows.entries()) {
    table._rowidOf.set(r, rowid);
    if (r === row) return rowid;
  }
  throw new Error('rowid não encontrado');
}

export { truth };
