// Semântica de valores do SQL (seguindo o SQLite): NULL, comparação entre tipos, afinidade.

export function typeOf(v) {
  if (v === null || v === undefined) return 'null';
  if (typeof v === 'number') return Number.isInteger(v) ? 'integer' : 'real';
  return 'text';
}

/** Ordem do SQLite: NULL < números < textos. */
export function compare(a, b) {
  const na = a === null || a === undefined, nb = b === null || b === undefined;
  if (na || nb) return na && nb ? 0 : na ? -1 : 1;
  const ta = typeof a === 'number', tb = typeof b === 'number';
  if (ta && tb) return a < b ? -1 : a > b ? 1 : 0;
  if (ta !== tb) return ta ? -1 : 1;
  return a < b ? -1 : a > b ? 1 : 0;
}

/** Chave composta (valor, rowid) para índices secundários — permite valores repetidos. */
export function compareIndexKey(a, b) {
  return compare(a[0], b[0]) || (a[1] === b[1] ? 0 : a[1] < b[1] ? -1 : 1);
}

export const MIN_ROWID = -Infinity;
export const MAX_ROWID = Infinity;

/** Converte texto para número quando ele parece um número (como o SQLite faz em contas). */
export function toNumber(v) {
  if (v === null || v === undefined) return null;
  if (typeof v === 'number') return v;
  const m = String(v).trim().match(/^[+-]?(\d+(\.\d*)?|\.\d+)([eE][+-]?\d+)?/);
  return m ? Number(m[0]) : 0;
}

const looksNumeric = (s) => /^\s*[+-]?(\d+(\.\d*)?|\.\d+)([eE][+-]?\d+)?\s*$/.test(s);

/** Afinidade de coluna: o valor guardado depende do tipo declarado. */
export function applyAffinity(v, type) {
  if (v === null || v === undefined) return null;
  if (type === 'INTEGER' || type === 'REAL') {
    if (typeof v === 'string' && looksNumeric(v)) return Number(v);
    return v;
  }
  if (type === 'TEXT' && typeof v === 'number') return formatNumber(v);
  return v;
}

export function formatNumber(n) {
  if (Number.isInteger(n)) return String(n);
  return String(n);
}

/** Valor lógico: NULL é "desconhecido" (null); 0 é falso; o resto é verdadeiro. */
export function truth(v) {
  if (v === null || v === undefined) return null;
  return toNumber(v) !== 0;
}

export function likeToRegex(pattern) {
  let re = '';
  for (const ch of pattern) {
    if (ch === '%') re += '[\\s\\S]*';
    else if (ch === '_') re += '[\\s\\S]';
    else re += ch.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  }
  return new RegExp(`^${re}$`, 'i');
}

/** Chave para agrupar/deduplicar valores (1 e '1' são diferentes). */
export function groupKey(values) {
  let k = '';
  for (const v of values) k += (v === null || v === undefined ? 'n' : typeof v === 'number' ? `#${v}` : `s${v}`) + '\u0001';
  return k;
}

/** Formatação para exibir resultados. */
export function display(v) {
  if (v === null || v === undefined) return 'NULL';
  if (typeof v === 'number' && !Number.isInteger(v)) return String(Math.round(v * 1e10) / 1e10);
  return String(v);
}
