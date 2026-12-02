// Compila expressões da AST em funções JavaScript (mais rápido que interpretar a árvore a cada linha).
// A função compilada recebe (row, aggs): row é a linha "achatada" de todas as tabelas; aggs, os agregados.
import { semanticError, didYouMean } from './errors.js';
import { compare, toNumber, truth, likeToRegex, typeOf } from './values.js';

/**
 * Escopo: lista de tabelas visíveis e onde suas colunas estão na linha achatada.
 *   [{ alias, table, columns: ['id', 'nome'], offset }]
 */
export function resolveColumn(scope, ref) {
  const name = ref.name.toLowerCase();
  if (ref.table) {
    const t = scope.find((s) => s.alias.toLowerCase() === ref.table.toLowerCase());
    if (!t) {
      throw semanticError(`Tabela ou apelido '${ref.table}' não existe nesta consulta`,
        didYouMean(ref.table, scope.map((s) => s.alias)) ?? `Disponíveis: ${scope.map((s) => s.alias).join(', ')}`);
    }
    const i = t.columns.findIndex((c) => c.toLowerCase() === name);
    if (i < 0) {
      throw semanticError(`A coluna '${ref.name}' não existe em ${t.alias}`, didYouMean(ref.name, t.columns) ?? `Colunas de ${t.alias}: ${t.columns.join(', ')}`);
    }
    return t.offset + i;
  }
  const hits = [];
  for (const t of scope) {
    const i = t.columns.findIndex((c) => c.toLowerCase() === name);
    if (i >= 0) hits.push({ t, i });
  }
  if (hits.length > 1) {
    throw semanticError(`A coluna '${ref.name}' é ambígua (existe em ${hits.map((h) => h.t.alias).join(' e ')})`,
      `Escreva ${hits[0].t.alias}.${ref.name} para indicar qual`);
  }
  if (!hits.length) {
    const all = scope.flatMap((t) => t.columns);
    throw semanticError(`A coluna '${ref.name}' não existe`, didYouMean(ref.name, all) ?? (all.length ? `Colunas disponíveis: ${[...new Set(all)].join(', ')}` : null));
  }
  return hits[0].t.offset + hits[0].i;
}

/** Lista as referências de coluna (para saber quais tabelas uma expressão usa). */
export function columnRefs(node, out = []) {
  if (!node || typeof node !== 'object') return out;
  if (node.type === 'col') { out.push(node); return out; }
  for (const v of Object.values(node)) {
    if (Array.isArray(v)) v.forEach((x) => (Array.isArray(x) ? x.forEach((y) => columnRefs(y, out)) : columnRefs(x, out)));
    else if (v && typeof v === 'object') columnRefs(v, out);
  }
  return out;
}

export function hasAggregate(node) {
  if (!node || typeof node !== 'object') return false;
  if (node.type === 'func' && node.agg) return true;
  return Object.values(node).some((v) => (Array.isArray(v) ? v.some((x) => (Array.isArray(x) ? x.some(hasAggregate) : hasAggregate(x))) : v && typeof v === 'object' && hasAggregate(v)));
}

const num = (v) => (v === null ? null : toNumber(v));

function arith(op, a, b) {
  if (a === null || b === null) return null;
  const x = num(a), y = num(b);
  switch (op) {
    case '+': return x + y;
    case '-': return x - y;
    case '*': return x * y;
    case '/':
      if (y === 0) return null;
      return Number.isInteger(x) && Number.isInteger(y) ? Math.trunc(x / y) : x / y;
    case '%':
      if (y === 0) return null;
      return Number.isInteger(x) && Number.isInteger(y) ? x % y : Math.trunc(x) % Math.trunc(y);
  }
  return null;
}

function cmpOp(op, a, b) {
  if (a === null || b === null) return null;
  const c = compare(a, b);
  switch (op) {
    case '=': return c === 0 ? 1 : 0;
    case '!=': return c !== 0 ? 1 : 0;
    case '<': return c < 0 ? 1 : 0;
    case '<=': return c <= 0 ? 1 : 0;
    case '>': return c > 0 ? 1 : 0;
    case '>=': return c >= 0 ? 1 : 0;
  }
  return null;
}

const toText = (v) => (v === null ? null : String(v));
const boolNum = (b) => (b === null ? null : b ? 1 : 0);

const FUNCTIONS = {
  UPPER: [1, 1, (s) => (s === null ? null : String(s).toUpperCase())],
  LOWER: [1, 1, (s) => (s === null ? null : String(s).toLowerCase())],
  LENGTH: [1, 1, (s) => (s === null ? null : [...String(s)].length)],
  ABS: [1, 1, (x) => (x === null ? null : Math.abs(num(x)))],
  ROUND: [1, 2, (x, d = 0) => {
    if (x === null) return null;
    const f = 10 ** num(d);
    const v = Math.sign(num(x)) * Math.round(Math.abs(num(x)) * f) / f;
    return v;
  }],
  COALESCE: [2, Infinity, (...a) => a.find((v) => v !== null) ?? null],
  IFNULL: [2, 2, (a, b) => (a === null ? b : a)],
  NULLIF: [2, 2, (a, b) => (compare(a, b) === 0 ? null : a)],
  SUBSTR: [2, 3, (s, start, len) => {
    if (s === null) return null;
    const chars = [...String(s)];
    let st = num(start);
    st = st > 0 ? st - 1 : st < 0 ? Math.max(0, chars.length + st) : 0;
    return chars.slice(st, len === undefined ? undefined : st + Math.max(0, num(len))).join('');
  }],
  REPLACE: [3, 3, (s, a, b) => (s === null ? null : String(s).split(String(a)).join(String(b)))],
  TRIM: [1, 1, (s) => (s === null ? null : String(s).trim())],
  TYPEOF: [1, 1, (v) => typeOf(v)],
  MAX: [2, Infinity, (...a) => (a.some((v) => v === null) ? null : a.reduce((m, v) => (compare(v, m) > 0 ? v : m)))],
  MIN: [2, Infinity, (...a) => (a.some((v) => v === null) ? null : a.reduce((m, v) => (compare(v, m) < 0 ? v : m)))],
};

/**
 * Compila uma expressão.
 *   aggSlots: Map(nó de agregação -> índice em aggs) quando a expressão é avaliada após o GROUP BY.
 */
export function compile(node, scope, aggSlots = null) {
  const c = (n) => compile(n, scope, aggSlots);
  switch (node.type) {
    case 'lit': { const v = node.value; return () => v; }
    case 'col': { const i = resolveColumn(scope, node); return (row) => row[i] ?? null; }
    case 'unary': {
      const f = c(node.expr);
      if (node.op === '-') return (r, a) => { const v = f(r, a); return v === null ? null : -num(v); };
      return (r, a) => { const t = truth(f(r, a)); return t === null ? null : t ? 0 : 1; };
    }
    case 'bin': {
      const l = c(node.left), r = c(node.right), op = node.op;
      if (op === 'AND') return (row, a) => {
        const x = truth(l(row, a));
        if (x === false) return 0;
        const y = truth(r(row, a));
        if (y === false) return 0;
        return x === null || y === null ? null : 1;
      };
      if (op === 'OR') return (row, a) => {
        const x = truth(l(row, a));
        if (x === true) return 1;
        const y = truth(r(row, a));
        if (y === true) return 1;
        return x === null || y === null ? null : 0;
      };
      if (op === '||') return (row, a) => { const x = l(row, a), y = r(row, a); return x === null || y === null ? null : toText(x) + toText(y); };
      if (op === 'LIKE') {
        if (node.right.type === 'lit' && typeof node.right.value === 'string') {
          const re = likeToRegex(node.right.value);
          return (row, a) => { const x = l(row, a); return x === null ? null : re.test(String(x)) ? 1 : 0; };
        }
        return (row, a) => { const x = l(row, a), p = r(row, a); return x === null || p === null ? null : likeToRegex(String(p)).test(String(x)) ? 1 : 0; };
      }
      if (['+', '-', '*', '/', '%'].includes(op)) return (row, a) => arith(op, l(row, a), r(row, a));
      return (row, a) => cmpOp(op, l(row, a), r(row, a));
    }
    case 'isnull': {
      const f = c(node.expr);
      return node.not ? (r, a) => (f(r, a) === null ? 0 : 1) : (r, a) => (f(r, a) === null ? 1 : 0);
    }
    case 'in': {
      const f = c(node.expr), list = node.list.map(c);
      return (r, a) => {
        const v = f(r, a);
        if (v === null) return null;
        let sawNull = false;
        for (const g of list) {
          const x = g(r, a);
          if (x === null) sawNull = true;
          else if (compare(v, x) === 0) return node.not ? 0 : 1;
        }
        if (sawNull) return null;
        return node.not ? 1 : 0;
      };
    }
    case 'between': {
      const f = c(node.expr), lo = c(node.lo), hi = c(node.hi);
      return (r, a) => {
        const v = f(r, a), x = lo(r, a), y = hi(r, a);
        const ge = cmpOp('>=', v, x), le = cmpOp('<=', v, y);
        let res;
        if (ge === 0 || le === 0) res = 0; else if (ge === null || le === null) res = null; else res = 1;
        return node.not ? (res === null ? null : 1 - res) : res;
      };
    }
    case 'case': {
      const base = node.base ? c(node.base) : null;
      const whens = node.whens.map(([w, t]) => [c(w), c(t)]);
      const otherwise = node.else ? c(node.else) : () => null;
      return (r, a) => {
        const b = base ? base(r, a) : undefined;
        for (const [w, t] of whens) {
          const cond = base ? cmpOp('=', b, w(r, a)) : w(r, a);
          if (truth(cond)) return t(r, a);
        }
        return otherwise(r, a);
      };
    }
    case 'func': {
      if (node.agg) {
        if (!aggSlots) {
          throw semanticError(`A função de agregação ${node.name}() não pode ser usada aqui`,
            'Agregações (COUNT, SUM, AVG, MIN, MAX) só valem em SELECT e HAVING, não em WHERE. Para filtrar por agregado, use HAVING');
        }
        const slot = aggSlots.get(node);
        return (r, a) => a[slot];
      }
      const def = FUNCTIONS[node.name];
      if (!def) throw semanticError(`Função desconhecida: ${node.name}()`, didYouMean(node.name, [...Object.keys(FUNCTIONS), 'COUNT', 'SUM', 'AVG', 'MIN', 'MAX']));
      const [min, max, fn] = def;
      if (node.args.length < min || node.args.length > max) {
        throw semanticError(`${node.name}() recebe ${min === max ? min : `de ${min} a ${max === Infinity ? 'vários' : max}`} argumento(s), mas recebeu ${node.args.length}`);
      }
      const args = node.args.map(c);
      return (r, a) => fn(...args.map((g) => g(r, a)));
    }
  }
  throw semanticError(`Expressão não suportada: ${node.type}`);
}

/** Avalia uma expressão constante (sem colunas). */
export function evalConst(node) {
  return compile(node, [], null)([], []);
}

export { boolNum };
