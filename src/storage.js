// Armazenamento: tabelas (árvore B+ por rowid) e índices secundários (árvore B+ por (valor, rowid)).
import { BPlusTree } from './btree.js';
import { compareIndexKey, applyAffinity, display } from './values.js';
import { constraintError, semanticError, didYouMean } from './errors.js';

const rowidCompare = (a, b) => (a < b ? -1 : a > b ? 1 : 0);

export class Index {
  constructor(name, table, column, { unique = false, auto = false, order = 64 } = {}) {
    this.name = name;
    this.table = table;
    this.column = column; // nome
    this.col = table.columnIndex(column);
    this.unique = unique;
    this.auto = auto; // criado automaticamente por UNIQUE
    this.tree = new BPlusTree(compareIndexKey, order);
  }

  add(row, rowid) { this.tree.set([row[this.col], rowid], rowid); }
  remove(row, rowid) { this.tree.delete([row[this.col], rowid]); }

  /** Algum outro rowid já tem este valor? (NULLs nunca conflitam, como no SQLite) */
  conflicts(value, rowid) {
    if (value === null) return false;
    for (const [[v, id]] of this.tree.range([value, -Infinity], [value, Infinity])) {
      if (id !== rowid) return true;
      void v;
    }
    return false;
  }

  /** rowids com valores no intervalo, em ordem de valor. NULL nunca entra num intervalo. */
  *scan(lo, hi, { loInclusive = true, hiInclusive = true } = {}) {
    if (lo === undefined) { lo = null; loInclusive = false; } // começa depois de todos os NULLs
    const from = [lo, loInclusive ? -Infinity : Infinity];
    const to = hi === undefined ? undefined : [hi, hiInclusive ? Infinity : -Infinity];
    for (const [, rowid] of this.tree.range(from, to)) yield rowid;
  }

  rebuild() {
    this.tree = new BPlusTree(compareIndexKey, this.tree.order);
    for (const [rowid, row] of this.table.rows.entries()) this.add(row, rowid);
  }
}

export class Table {
  constructor(name, columns, { order = 64 } = {}) {
    this.name = name;
    this.columns = columns; // [{ name, type, pk, notNull, unique, default }]
    this.names = columns.map((c) => c.name);
    this.order = order;
    this.rows = new BPlusTree(rowidCompare, order); // rowid -> array de valores
    this.indexes = new Map(); // nome -> Index
    this.nextRowid = 1;
    // INTEGER PRIMARY KEY é o próprio rowid (como no SQLite)
    const pk = columns.findIndex((c) => c.pk);
    this.rowidCol = pk >= 0 && columns[pk].type === 'INTEGER' ? pk : -1;
  }

  columnIndex(name) {
    const i = this.names.findIndex((n) => n.toLowerCase() === String(name).toLowerCase());
    if (i < 0) throw semanticError(`A coluna '${name}' não existe na tabela ${this.name}`, didYouMean(name, this.names) ?? `Colunas: ${this.names.join(', ')}`);
    return i;
  }

  get size() { return this.rows.size; }

  indexOn(colIdx) {
    for (const ix of this.indexes.values()) if (ix.col === colIdx) return ix;
    return null;
  }

  /** Normaliza e valida uma linha antes de gravar. */
  prepare(values) {
    const row = this.columns.map((c, i) => applyAffinity(values[i], c.type));
    this.columns.forEach((c, i) => {
      if ((c.notNull || (c.pk && this.rowidCol !== i)) && row[i] === null) {
        throw constraintError(`NOT NULL: a coluna ${this.name}.${c.name} não pode ser vazia`);
      }
    });
    if (this.rowidCol >= 0 && row[this.rowidCol] !== null && !Number.isInteger(row[this.rowidCol])) {
      throw constraintError(`A chave primária ${this.name}.${this.names[this.rowidCol]} precisa ser um número inteiro (recebeu ${display(row[this.rowidCol])})`);
    }
    return row;
  }

  /** rowid = null quando é uma linha nova (qualquer valor igual já é conflito). */
  checkUnique(row, rowid) {
    if (this.rowidCol >= 0) {
      const existing = this.rows.get(row[this.rowidCol]);
      if (existing !== undefined && (rowid === null || row[this.rowidCol] !== rowid)) {
        throw constraintError(`PRIMARY KEY: já existe ${this.name}.${this.names[this.rowidCol]} = ${display(row[this.rowidCol])}`);
      }
    }
    for (const ix of this.indexes.values()) {
      if (ix.unique && ix.conflicts(row[ix.col], rowid)) {
        throw constraintError(`UNIQUE: já existe ${this.name}.${ix.column} = ${display(row[ix.col])}`, `O índice ${ix.name} não permite valores repetidos`);
      }
    }
  }

  insert(values) {
    const row = this.prepare(values);
    let rowid;
    const next = (this.rows.lastKey() ?? 0) + 1; // como o SQLite: maior rowid existente + 1
    if (this.rowidCol >= 0) {
      if (row[this.rowidCol] === null) row[this.rowidCol] = next;
      rowid = row[this.rowidCol];
    } else rowid = next;
    this.checkUnique(row, null);
    this.rows.set(rowid, row);
    for (const ix of this.indexes.values()) ix.add(row, rowid);
    this.nextRowid = Math.max(this.nextRowid, rowid + 1);
    return { rowid, row };
  }

  delete(rowid) {
    const row = this.rows.get(rowid);
    if (row === undefined) return null;
    for (const ix of this.indexes.values()) ix.remove(row, rowid);
    this.rows.delete(rowid);
    return row;
  }

  /** Substitui uma linha (o rowid pode mudar se a INTEGER PRIMARY KEY mudar). */
  update(rowid, values) {
    const old = this.rows.get(rowid);
    const row = this.prepare(values);
    const newRowid = this.rowidCol >= 0 ? row[this.rowidCol] : rowid;
    if (newRowid === null) throw constraintError(`A chave primária não pode ser NULL`);
    this.checkUnique(row, rowid);
    if (newRowid !== rowid && this.rows.has(newRowid)) throw constraintError(`PRIMARY KEY: já existe ${this.name}.${this.names[this.rowidCol]} = ${newRowid}`);
    for (const ix of this.indexes.values()) ix.remove(old, rowid);
    this.rows.delete(rowid);
    this.rows.set(newRowid, row);
    for (const ix of this.indexes.values()) ix.add(row, newRowid);
    this.nextRowid = Math.max(this.nextRowid, newRowid + 1);
    return { old, row, rowid: newRowid };
  }

  /** Reinsere exatamente uma linha (usado pelo ROLLBACK). */
  restore(rowid, row) {
    this.rows.set(rowid, row);
    for (const ix of this.indexes.values()) ix.add(row, rowid);
  }

  createIndex(name, column, opts = {}) {
    const ix = new Index(name, this, column, { order: this.order, ...opts });
    for (const [rowid, row] of this.rows.entries()) {
      if (ix.unique && ix.conflicts(row[ix.col], rowid)) {
        throw constraintError(`Não dá para criar o índice UNIQUE: já existem valores repetidos em ${this.name}.${column} (ex.: ${display(row[ix.col])})`);
      }
      ix.add(row, rowid);
    }
    this.indexes.set(name, ix);
    return ix;
  }

  toJSON() {
    return {
      name: this.name,
      columns: this.columns,
      nextRowid: this.nextRowid,
      rows: [...this.rows.entries()],
      indexes: [...this.indexes.values()].map((ix) => ({ name: ix.name, column: ix.column, unique: ix.unique, auto: ix.auto })),
    };
  }

  static fromJSON(data, order) {
    const t = new Table(data.name, data.columns, { order });
    for (const [rowid, row] of data.rows) t.rows.set(rowid, row);
    t.nextRowid = data.nextRowid;
    for (const ix of data.indexes) t.createIndex(ix.name, ix.column, { unique: ix.unique, auto: ix.auto });
    return t;
  }
}
