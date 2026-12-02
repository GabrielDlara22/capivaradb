// Otimizador de consultas + operadores de execução (modelo de iteradores "Volcano").
//
// Cada nó do plano tem: op, detail, estRows, children e run(stats) — um gerador de linhas.
// O EXPLAIN mostra essa árvore; o SELECT executa o nó raiz.
import { compile, columnRefs, hasAggregate, evalConst, resolveColumn } from './expr.js';
import { compare, truth, groupKey, toNumber } from './values.js';
import { semanticError, didYouMean } from './errors.js';

// ---------- utilidades ----------

/** Quebra "a AND b AND c" em [a, b, c]. */
export function conjuncts(e) {
  if (!e) return [];
  if (e.type === 'bin' && e.op === 'AND') return [...conjuncts(e.left), ...conjuncts(e.right)];
  return [e];
}
const and = (list) => list.reduce((acc, e) => (acc ? { type: 'bin', op: 'AND', left: acc, right: e } : e), null);

/** Quais aliases de tabela uma expressão usa. */
function aliasesUsed(e, scope) {
  const set = new Set();
  for (const ref of columnRefs(e)) {
    const idx = resolveColumn(scope, ref);
    const t = scope.find((s) => idx >= s.offset && idx < s.offset + s.columns.length);
    set.add(t.alias);
  }
  return set;
}

const isConst = (e) => columnRefs(e).length === 0 && !hasAggregate(e);

function exprText(e) {
  switch (e.type) {
    case 'lit': return e.value === null ? 'NULL' : typeof e.value === 'string' ? `'${e.value}'` : String(e.value);
    case 'col': return e.table ? `${e.table}.${e.name}` : e.name;
    case 'bin': return `${exprText(e.left)} ${e.op} ${exprText(e.right)}`;
    case 'unary': return e.op === 'NOT' ? `NOT ${exprText(e.expr)}` : `-${exprText(e.expr)}`;
    case 'isnull': return `${exprText(e.expr)} IS ${e.not ? 'NOT ' : ''}NULL`;
    case 'in': return `${exprText(e.expr)} ${e.not ? 'NOT ' : ''}IN (${e.list.map(exprText).join(', ')})`;
    case 'between': return `${exprText(e.expr)} ${e.not ? 'NOT ' : ''}BETWEEN ${exprText(e.lo)} AND ${exprText(e.hi)}`;
    case 'func': return `${e.name}(${e.star ? '*' : `${e.distinct ? 'DISTINCT ' : ''}${e.args.map(exprText).join(', ')}`})`;
    case 'case': return 'CASE…END';
  }
  return '?';
}
export { exprText };

// ---------- caminhos de acesso a uma tabela ----------

/**
 * Procura, entre as condições, a melhor forma de ler a tabela:
 *   1. busca pela chave primária (rowid)       — O(log n), 1 linha
 *   2. índice com igualdade / IN               — O(log n + k)
 *   3. índice com intervalo (<, >, BETWEEN)    — O(log n + k)
 *   4. varredura completa (SeqScan)             — O(n)
 */
function accessPath(table, alias, preds, scope) {
  const n = table.size;
  const colOf = (e) => {
    if (e.type !== 'col') return -1;
    if (e.table && e.table.toLowerCase() !== alias.toLowerCase()) return -1;
    try { return table.columnIndex(e.name); } catch { return -1; }
  };
  const flip = { '<': '>', '<=': '>=', '>': '<', '>=': '<=', '=': '=' };
  const candidates = [];

  preds.forEach((p, pi) => {
    // col OP const  ou  const OP col
    if (p.type === 'bin' && flip[p.op]) {
      let c = colOf(p.left), op = p.op, v = p.right;
      if (c < 0 || !isConst(v)) { c = colOf(p.right); op = flip[p.op]; v = p.left; }
      if (c < 0 || !isConst(v)) return;
      candidates.push({ col: c, kind: op === '=' ? 'eq' : 'range', op, value: evalConst(v), pi });
    } else if (p.type === 'in' && !p.not && colOf(p.expr) >= 0 && p.list.every(isConst)) {
      candidates.push({ col: colOf(p.expr), kind: 'in', values: p.list.map(evalConst), pi });
    } else if (p.type === 'between' && !p.not && colOf(p.expr) >= 0 && isConst(p.lo) && isConst(p.hi)) {
      candidates.push({ col: colOf(p.expr), kind: 'between', lo: evalConst(p.lo), hi: evalConst(p.hi), pi });
    }
  });

  const colName = (c) => table.names[c];
  // 1. rowid
  for (const cand of candidates) {
    if (cand.col === table.rowidCol && cand.kind === 'eq' && typeof cand.value === 'number') {
      return { node: pkLookup(table, alias, cand.value), used: [cand.pi] };
    }
  }
  // 2. índice com igualdade / IN
  for (const kind of ['eq', 'in']) {
    for (const cand of candidates.filter((c) => c.kind === kind)) {
      const ix = table.indexOn(cand.col);
      if (cand.col === table.rowidCol && kind === 'in') {
        return { node: pkMulti(table, alias, cand.values), used: [cand.pi] };
      }
      if (!ix) continue;
      const vals = kind === 'eq' ? [cand.value] : cand.values;
      const est = ix.unique ? vals.length : Math.max(1, Math.round((n / Math.max(1, distinctEstimate(ix))) * vals.length));
      return {
        node: indexScan(table, alias, ix, vals.map((v) => ({ lo: v, hi: v })), `${colName(cand.col)} ${kind === 'eq' ? `= ${fmtV(cand.value)}` : `IN (${vals.map(fmtV).join(', ')})`}`, est),
        used: [cand.pi],
      };
    }
  }
  // 3. intervalo (junta os limites de várias condições na mesma coluna)
  const byCol = new Map();
  for (const cand of candidates.filter((c) => c.kind === 'range' || c.kind === 'between')) {
    const isRowid = cand.col === table.rowidCol;
    if (!isRowid && !table.indexOn(cand.col)) continue;
    const b = byCol.get(cand.col) ?? { lo: undefined, hi: undefined, loInc: true, hiInc: true, used: [] };
    // junta os limites ficando sempre com o mais restritivo
    const tightenLo = (v, inc) => {
      if (b.lo === undefined) { b.lo = v; b.loInc = inc; return; }
      const c = compare(v, b.lo);
      if (c > 0 || (c === 0 && !inc)) { b.lo = v; b.loInc = inc; }
    };
    const tightenHi = (v, inc) => {
      if (b.hi === undefined) { b.hi = v; b.hiInc = inc; return; }
      const c = compare(v, b.hi);
      if (c < 0 || (c === 0 && !inc)) { b.hi = v; b.hiInc = inc; }
    };
    if (cand.kind === 'between') { tightenLo(cand.lo, true); tightenHi(cand.hi, true); }
    else if (cand.op === '>' || cand.op === '>=') tightenLo(cand.value, cand.op === '>=');
    else tightenHi(cand.value, cand.op === '<=');
    b.used.push(cand.pi);
    byCol.set(cand.col, b);
  }
  for (const [col, b] of byCol) {
    if (b.lo === null || b.hi === null) continue;
    const desc = [b.lo !== undefined ? `${colName(col)} ${b.loInc ? '>=' : '>'} ${fmtV(b.lo)}` : null, b.hi !== undefined ? `${colName(col)} ${b.hiInc ? '<=' : '<'} ${fmtV(b.hi)}` : null].filter(Boolean).join(' AND ');
    const est = Math.max(1, Math.round(n * (b.lo !== undefined && b.hi !== undefined ? 0.15 : 0.33)));
    if (col === table.rowidCol) return { node: pkRange(table, alias, b, desc, est), used: b.used };
    return { node: indexScan(table, alias, table.indexOn(col), [{ lo: b.lo, hi: b.hi, loInc: b.loInc, hiInc: b.hiInc }], desc, est), used: b.used };
  }
  // 4. varredura completa
  return { node: seqScan(table, alias), used: [] };
}

const fmtV = (v) => (v === null ? 'NULL' : typeof v === 'string' ? `'${v}'` : String(v));

function distinctEstimate(ix) {
  // estimativa barata: amostra até 2000 entradas do índice
  if (ix._ndv && ix._ndvAt === ix.tree.size) return ix._ndv;
  const seen = new Set();
  let k = 0;
  for (const [[v]] of ix.tree.range()) { seen.add(typeof v + v); if (++k >= 2000) break; }
  const ndv = k < 2000 ? seen.size : Math.round((seen.size / k) * ix.tree.size);
  ix._ndv = Math.max(1, ndv); ix._ndvAt = ix.tree.size;
  return ix._ndv;
}

// ---------- operadores ----------

function seqScan(table, alias) {
  return {
    op: 'SeqScan', detail: `${table.name}${alias !== table.name ? ` AS ${alias}` : ''}`, estRows: table.size, children: [],
    cost: table.size,
    *run(stats) {
      for (const [, row] of table.rows.entries()) { stats.rowsScanned++; yield row; }
    },
  };
}

function pkLookup(table, alias, rowid) {
  return {
    op: 'PrimaryKeyLookup', detail: `${table.name} · ${table.names[table.rowidCol]} = ${rowid}`, estRows: 1, children: [], cost: Math.log2(table.size + 2),
    *run(stats) {
      const row = table.rows.get(rowid);
      stats.indexLookups++;
      if (row !== undefined) { stats.rowsScanned++; yield row; }
    },
  };
}

function pkMulti(table, alias, rowids) {
  return {
    op: 'PrimaryKeyLookup', detail: `${table.name} · ${table.names[table.rowidCol]} IN (${rowids.map(fmtV).join(', ')})`, estRows: rowids.length, children: [], cost: rowids.length * Math.log2(table.size + 2),
    *run(stats) {
      const seen = new Set();
      for (const id of [...rowids].sort((a, b) => compare(a, b))) {
        if (seen.has(id) || typeof id !== 'number') continue;
        seen.add(id);
        const row = table.rows.get(id);
        stats.indexLookups++;
        if (row !== undefined) { stats.rowsScanned++; yield row; }
      }
    },
  };
}

function pkRange(table, alias, b, desc, est) {
  return {
    op: 'PrimaryKeyRange', detail: `${table.name} · ${desc}`, estRows: est, children: [], cost: est,
    *run(stats) {
      const lo = typeof b.lo === 'number' ? b.lo : undefined, hi = typeof b.hi === 'number' ? b.hi : undefined;
      stats.indexLookups++;
      for (const [, row] of table.rows.range(lo, hi, { loInclusive: b.loInc, hiInclusive: b.hiInc })) { stats.rowsScanned++; yield row; }
    },
  };
}

function indexScan(table, alias, ix, ranges, desc, est) {
  return {
    op: 'IndexScan', detail: `${table.name} usando ${ix.name} · ${desc}`, estRows: est, children: [], cost: est + Math.log2(table.size + 2),
    *run(stats) {
      const seen = new Set();
      for (const r of ranges) {
        if (r.lo === null || r.hi === null) continue; // comparação com NULL nunca é verdadeira
        stats.indexLookups++;
        for (const rowid of ix.scan(r.lo, r.hi, { loInclusive: r.loInc ?? true, hiInclusive: r.hiInc ?? true })) {
          if (ranges.length > 1) { if (seen.has(rowid)) continue; seen.add(rowid); }
          stats.rowsScanned++;
          yield table.rows.get(rowid);
        }
      }
    },
  };
}

function filter(child, preds, scope) {
  const fns = preds.map((p) => compile(p, scope));
  return {
    op: 'Filter', detail: preds.map(exprText).join(' AND '), estRows: Math.max(1, Math.round(child.estRows * 0.5 ** preds.length)), children: [child],
    *run(stats) {
      outer: for (const row of child.run(stats)) {
        for (const f of fns) if (truth(f(row, null)) !== true) continue outer;
        yield row;
      }
    },
  };
}

/** Junta a linha da esquerda com cada linha da direita que satisfaz a condição. */
function nestedLoop(left, right, onPreds, scope, kind, rightWidth) {
  const fns = onPreds.map((p) => compile(p, scope));
  const nulls = Array(rightWidth).fill(null);
  return {
    op: 'NestedLoopJoin', detail: `${kind === 'left' ? 'LEFT ' : ''}${onPreds.length ? `ON ${onPreds.map(exprText).join(' AND ')}` : '(produto cartesiano)'}`,
    estRows: Math.round(left.estRows * right.estRows * (onPreds.length ? 0.1 : 1)), children: [left, right],
    *run(stats) {
      const rightRows = [...right.run(stats)];
      for (const l of left.run(stats)) {
        let matched = false;
        for (const r of rightRows) {
          const row = l.concat(r);
          if (++stats.comparisons > 20_000_000) {
            throw semanticError('Consulta grande demais: o JOIN passou de 20 milhões de combinações', 'Adicione uma condição ON que relacione as tabelas (ex.: ON p.cliente_id = c.id)');
          }
          if (fns.every((f) => truth(f(row, null)) === true)) { matched = true; yield row; }
        }
        if (!matched && kind === 'left') yield l.concat(nulls);
      }
    },
  };
}

/** Hash join: monta uma tabela hash do lado direito pela chave de junção. O(n + m). */
function hashJoin(left, right, leftKey, rightKey, residual, scope, leftScope, rightScope, kind, rightWidth, keyText) {
  const lk = compile(leftKey, leftScope), rk = compile(rightKey, rightScope);
  const res = residual.map((p) => compile(p, scope));
  const nulls = Array(rightWidth).fill(null);
  return {
    op: 'HashJoin', detail: `${kind === 'left' ? 'LEFT ' : ''}ON ${keyText}${residual.length ? ` AND ${residual.map(exprText).join(' AND ')}` : ''}`,
    estRows: Math.max(left.estRows, right.estRows), children: [left, right],
    *run(stats) {
      const table = new Map();
      for (const r of right.run(stats)) {
        const k = rk(r, null);
        if (k === null) continue;
        const key = groupKey([typeof k === 'string' ? k : toNumber(k)]);
        if (!table.has(key)) table.set(key, []);
        table.get(key).push(r);
      }
      stats.hashBuckets += table.size;
      for (const l of left.run(stats)) {
        const k = lk(l, null);
        let matched = false;
        if (k !== null) {
          for (const r of table.get(groupKey([typeof k === 'string' ? k : toNumber(k)])) ?? []) {
            const row = l.concat(r);
            if (res.every((f) => truth(f(row, null)) === true)) { matched = true; yield row; }
          }
        }
        if (!matched && kind === 'left') yield l.concat(nulls);
      }
    },
  };
}

/** Para cada linha da esquerda, busca no índice da tabela da direita. O(n · log m). */
function indexNestedLoop(left, table, ix, leftKey, residual, scope, leftScope, kind, keyText) {
  const lk = compile(leftKey, leftScope);
  const res = residual.map((p) => compile(p, scope));
  const nulls = Array(table.names.length).fill(null);
  const isRowid = ix === 'rowid';
  return {
    op: 'IndexNestedLoopJoin', detail: `${kind === 'left' ? 'LEFT ' : ''}${table.name} usando ${isRowid ? 'chave primária' : ix.name} · ON ${keyText}`,
    estRows: left.estRows, children: [left],
    *run(stats) {
      for (const l of left.run(stats)) {
        const k = lk(l, null);
        let matched = false;
        if (k !== null) {
          stats.indexLookups++;
          const rowids = isRowid ? (table.rows.has(k) ? [k] : []) : ix.scan(k, k);
          for (const rowid of rowids) {
            stats.rowsScanned++;
            const row = l.concat(table.rows.get(rowid));
            if (res.every((f) => truth(f(row, null)) === true)) { matched = true; yield row; }
          }
        }
        if (!matched && kind === 'left') yield l.concat(nulls);
      }
    },
  };
}

// ---------- agregação ----------

function makeAccumulator(node, scope) {
  const arg = node.star ? null : compile(node.args[0], scope);
  if (!node.star && node.args.length !== 1) throw semanticError(`${node.name}() recebe exatamente 1 argumento`);
  return () => {
    let count = 0, sum = 0, best = null, seen = node.distinct ? new Set() : null, allInt = true;
    return {
      add(row) {
        if (node.star) { count++; return; }
        const v = arg(row, null);
        if (v === null) return;
        if (seen) { const k = groupKey([v]); if (seen.has(k)) return; seen.add(k); }
        count++;
        if (node.name === 'SUM' || node.name === 'AVG') { const x = toNumber(v); sum += x; if (!Number.isInteger(x)) allInt = false; }
        if (node.name === 'MIN' && (best === null || compare(v, best) < 0)) best = v;
        if (node.name === 'MAX' && (best === null || compare(v, best) > 0)) best = v;
      },
      result() {
        switch (node.name) {
          case 'COUNT': return count;
          case 'SUM': return count ? (allInt ? sum : sum) : null;
          case 'AVG': return count ? sum / count : null;
          default: return best;
        }
      },
    };
  };
}

function collectAggregates(nodes) {
  const out = [];
  const walk = (n) => {
    if (!n || typeof n !== 'object') return;
    if (n.type === 'func' && n.agg) {
      if (n.args.some(hasAggregate)) throw semanticError(`Não é possível aninhar agregações: ${exprText(n)}`);
      out.push(n);
      return;
    }
    for (const v of Object.values(n)) {
      if (Array.isArray(v)) v.forEach((x) => (Array.isArray(x) ? x.forEach(walk) : walk(x)));
      else if (v && typeof v === 'object') walk(v);
    }
  };
  nodes.forEach(walk);
  return out;
}

// ---------- planejamento do SELECT ----------

export function planSelect(stmt, db) {
  // 1. FROM: monta o escopo (tabelas visíveis) e o layout da linha achatada
  const sources = [];
  if (stmt.from) {
    for (const ref of [stmt.from, ...stmt.joins]) {
      const table = db.table(ref.name);
      if (sources.some((s) => s.alias.toLowerCase() === ref.alias.toLowerCase())) {
        throw semanticError(`O apelido '${ref.alias}' foi usado duas vezes`, 'Dê apelidos diferentes: FROM t AS a JOIN t AS b ...');
      }
      sources.push({ alias: ref.alias, table, columns: table.names, offset: 0, join: ref === stmt.from ? null : ref });
    }
    let off = 0;
    for (const s of sources) { s.offset = off; off += s.columns.length; }
  }
  const scope = sources.map(({ alias, table, columns, offset }) => ({ alias, table: table.name, columns, offset }));

  // valida as colunas do WHERE cedo (mensagens melhores)
  for (const ref of columnRefs(stmt.where)) resolveColumn(scope, ref);
  if (hasAggregate(stmt.where)) compile(stmt.where, scope); // gera o erro explicativo

  // 2. Divide o WHERE em condições e "empurra" cada uma para a tabela que ela usa
  const whereParts = conjuncts(stmt.where).map((e) => ({ e, used: aliasesUsed(e, scope), done: false }));
  let node = null;
  let curScope = [];

  sources.forEach((src, k) => {
    const local = { alias: src.alias, table: src.table.name, columns: src.columns, offset: 0 };
    const isLeft = src.join?.kind === 'left';
    // condições só desta tabela (para LEFT JOIN, só as do ON podem ser empurradas)
    const mine = [];
    if (!isLeft) {
      for (const w of whereParts) {
        if (!w.done && w.used.size === 1 && w.used.has(src.alias)) { mine.push(w.e); w.done = true; }
      }
    }
    const onParts = src.join ? conjuncts(src.join.on) : [];
    for (const ref of onParts.flatMap((p) => columnRefs(p))) resolveColumn(scope.slice(0, k + 1), ref);
    const localScope = [local];
    const onOnlyMine = onParts.filter((p) => { const u = aliasesUsed(p, scope.slice(0, k + 1)); return u.size === 1 && u.has(src.alias); });
    const pushable = [...mine, ...onOnlyMine];

    const access = accessPath(src.table, src.alias, pushable, localScope);
    let scan = access.node;
    const rest = pushable.filter((_, i) => !access.used.includes(i));
    if (rest.length) scan = filter(scan, rest, localScope);

    if (k === 0) { node = scan; curScope = [{ ...local }]; return; }

    const leftScope = curScope.map((s) => ({ ...s }));
    const joinedScope = [...leftScope, { ...local, offset: leftScope.reduce((a, s) => a + s.columns.length, 0) }];
    const onRemaining = onParts.filter((p) => !onOnlyMine.includes(p));

    // procura uma igualdade "coluna desta tabela = expressão das anteriores"
    let equi = null;
    for (const p of onRemaining) {
      if (p.type !== 'bin' || p.op !== '=') continue;
      for (const [a, b] of [[p.left, p.right], [p.right, p.left]]) {
        if (a.type !== 'col') continue;
        const ua = aliasesUsed(a, joinedScope), ub = aliasesUsed(b, joinedScope);
        if (ua.size === 1 && ua.has(src.alias) && ub.size > 0 && !ub.has(src.alias)) { equi = { p, mine: a, other: b }; break; }
      }
      if (equi) break;
    }
    const kind = src.join.kind;
    if (equi) {
      const residual = onRemaining.filter((p) => p !== equi.p);
      const colIdx = src.table.columnIndex(equi.mine.name);
      const ix = colIdx === src.table.rowidCol ? 'rowid' : src.table.indexOn(colIdx);
      const keyText = exprText(equi.p);
      if (ix && !rest.length && access.node.op === 'SeqScan') {
        node = indexNestedLoop(node, src.table, ix, equi.other, [...residual], joinedScope, leftScope, kind, keyText);
      } else {
        node = hashJoin(node, scan, equi.other, equi.mine, residual, joinedScope, leftScope, localScope, kind, src.columns.length, keyText);
      }
    } else {
      node = nestedLoop(node, scan, onRemaining, joinedScope, kind, src.columns.length);
    }
    curScope = joinedScope;
  });

  if (!node) {
    // SELECT sem FROM: uma única linha vazia
    node = { op: 'SingleRow', detail: '', estRows: 1, children: [], *run() { yield []; } };
  }

  // condições restantes do WHERE (que envolvem várias tabelas ou LEFT JOIN)
  const remaining = whereParts.filter((w) => !w.done).map((w) => w.e);
  if (remaining.length) node = filter(node, remaining, scope);

  // 3. Colunas do resultado (expande *)
  const outCols = [];
  for (const c of stmt.columns) {
    if (c.star) {
      const targets = c.table ? scope.filter((s) => s.alias.toLowerCase() === c.table.toLowerCase()) : scope;
      if (c.table && !targets.length) throw semanticError(`Tabela '${c.table}' não existe nesta consulta`, didYouMean(c.table, scope.map((s) => s.alias)));
      if (!scope.length) throw semanticError('SELECT * precisa de FROM');
      for (const t of targets) for (const name of t.columns) outCols.push({ expr: { type: 'col', table: t.alias, name }, name });
    } else {
      const name = c.alias ?? (c.expr.type === 'col' ? c.expr.name : c.text);
      outCols.push({ expr: c.expr, name });
    }
  }

  // 4. Agregação
  const aggregating = stmt.groupBy.length > 0 || stmt.having || outCols.some((c) => hasAggregate(c.expr)) || stmt.orderBy.some((o) => hasAggregate(o.expr));
  const resolveOrder = (o) => {
    // ORDER BY 2  → segunda coluna;  ORDER BY apelido → coluna do resultado
    if (o.expr.type === 'lit' && typeof o.expr.value === 'number') {
      const k = o.expr.value;
      if (!Number.isInteger(k) || k < 1 || k > outCols.length) throw semanticError(`ORDER BY ${k}: o resultado só tem ${outCols.length} coluna(s)`);
      return { output: k - 1 };
    }
    if (o.expr.type === 'col' && !o.expr.table) {
      const k = outCols.findIndex((c) => c.name.toLowerCase() === o.expr.name.toLowerCase());
      if (k >= 0) return { output: k };
    }
    return { expr: o.expr };
  };
  const orderSpecs = stmt.orderBy.map((o) => ({ ...resolveOrder(o), desc: o.desc }));

  let project, orderFns;
  if (aggregating) {
    const groupFns = stmt.groupBy.map((g) => {
      if (g.type === 'lit' && typeof g.value === 'number') {
        const k = g.value;
        if (k < 1 || k > outCols.length) throw semanticError(`GROUP BY ${k}: o resultado só tem ${outCols.length} coluna(s)`);
        return compile(outCols[k - 1].expr, scope);
      }
      if (g.type === 'col' && !g.table) {
        const k = outCols.findIndex((c) => c.name.toLowerCase() === g.name.toLowerCase() && c.expr.type !== 'col');
        if (k >= 0 && !scope.some((s) => s.columns.some((x) => x.toLowerCase() === g.name.toLowerCase()))) return compile(outCols[k].expr, scope);
      }
      if (hasAggregate(g)) throw semanticError('GROUP BY não pode conter funções de agregação');
      return compile(g, scope);
    });
    const aggs = collectAggregates([...outCols.map((c) => c.expr), stmt.having, ...orderSpecs.filter((o) => o.expr).map((o) => o.expr)]);
    const slots = new Map(aggs.map((a, i) => [a, i]));
    const accs = aggs.map((a) => makeAccumulator(a, scope));
    const child = node;
    const width = scope.reduce((a, s) => a + s.columns.length, 0);
    node = {
      op: 'Aggregate',
      detail: `${stmt.groupBy.length ? `GROUP BY ${stmt.groupBy.map(exprText).join(', ')} · ` : ''}${aggs.map(exprText).join(', ') || '—'}`,
      estRows: stmt.groupBy.length ? Math.max(1, Math.round(child.estRows / 10)) : 1, children: [child],
      *run(stats) {
        const groups = new Map();
        for (const row of child.run(stats)) {
          const key = groupKey(groupFns.map((f) => f(row, null)));
          let g = groups.get(key);
          if (!g) { g = { rep: row, accs: accs.map((mk) => mk()) }; groups.set(key, g); }
          for (const acc of g.accs) acc.add(row);
        }
        if (!groups.size && !stmt.groupBy.length) groups.set('', { rep: Array(width).fill(null), accs: accs.map((mk) => mk()) });
        stats.groups += groups.size;
        for (const g of groups.values()) yield { row: g.rep, aggs: g.accs.map((a) => a.result()) };
      },
    };
    const outFns = outCols.map((c) => compile(c.expr, scope, slots));
    const havingFn = stmt.having ? compile(stmt.having, scope, slots) : null;
    if (havingFn) {
      const child2 = node;
      node = {
        op: 'Filter', detail: `HAVING ${exprText(stmt.having)}`, estRows: Math.max(1, Math.round(child2.estRows / 2)), children: [child2],
        *run(stats) { for (const g of child2.run(stats)) if (truth(havingFn(g.row, g.aggs)) === true) yield g; },
      };
    }
    project = (g) => outFns.map((f) => f(g.row, g.aggs));
    orderFns = orderSpecs.map((o) => (o.expr ? compile(o.expr, scope, slots) : null));
    orderFns.wrap = (f, g) => f(g.row, g.aggs);
  } else {
    if (stmt.having) throw semanticError('HAVING precisa de GROUP BY ou de uma agregação');
    const outFns = outCols.map((c) => compile(c.expr, scope));
    project = (row) => outFns.map((f) => f(row, null));
    orderFns = orderSpecs.map((o) => (o.expr ? compile(o.expr, scope) : null));
    orderFns.wrap = (f, row) => f(row, null);
  }

  // 5. Projeção + ordenação + DISTINCT + LIMIT
  const limit = stmt.limit ? toNumber(evalConst(stmt.limit)) : null;
  const offset = stmt.offset ? toNumber(evalConst(stmt.offset)) : 0;
  const child = node;
  const needSort = orderSpecs.length > 0;

  let top = {
    op: 'Project', detail: outCols.map((c) => c.name).join(', '), estRows: child.estRows, children: [child],
    *run(stats) {
      for (const r of child.run(stats)) {
        const values = project(r);
        const keys = needSort ? orderSpecs.map((o, i) => (o.output !== undefined ? values[o.output] : orderFns.wrap(orderFns[i], r))) : null;
        yield { values, keys };
      }
    },
  };
  if (stmt.distinct) {
    const c = top;
    top = {
      op: 'Distinct', detail: '', estRows: c.estRows, children: [c],
      *run(stats) { const seen = new Set(); for (const r of c.run(stats)) { const k = groupKey(r.values); if (!seen.has(k)) { seen.add(k); yield r; } } },
    };
  }
  if (needSort) {
    const c = top;
    top = {
      op: 'Sort', detail: stmt.orderBy.map((o) => `${exprText(o.expr)}${o.desc ? ' DESC' : ''}`).join(', '), estRows: c.estRows, children: [c],
      *run(stats) {
        const all = [...c.run(stats)];
        stats.sorted += all.length;
        all.sort((a, b) => {
          for (let i = 0; i < orderSpecs.length; i++) {
            const x = compare(a.keys[i], b.keys[i]);
            if (x !== 0) return orderSpecs[i].desc ? -x : x;
          }
          return 0;
        });
        yield* all;
      },
    };
  }
  if (limit !== null || offset) {
    const c = top;
    top = {
      op: 'Limit', detail: `${limit ?? '∞'}${offset ? ` OFFSET ${offset}` : ''}`, estRows: Math.min(c.estRows, limit ?? Infinity), children: [c],
      *run(stats) {
        let i = 0;
        if (limit !== null && limit >= 0 && limit === 0) return;
        for (const r of c.run(stats)) {
          if (i++ < offset) continue;
          yield r;
          if (limit !== null && limit >= 0 && i - offset >= limit) return;
        }
      },
    };
  }
  return { root: top, columns: outCols.map((c) => c.name) };
}

/** Plano para encontrar as linhas de UPDATE/DELETE (reaproveita os caminhos de acesso). */
export function planWhere(table, where) {
  const scope = [{ alias: table.name, table: table.name, columns: table.names, offset: 0 }];
  for (const ref of columnRefs(where)) resolveColumn(scope, ref);
  const preds = conjuncts(where);
  const access = accessPath(table, table.name, preds, scope);
  const rest = preds.filter((_, i) => !access.used.includes(i));
  return { root: rest.length ? filter(access.node, rest, scope) : access.node, scope };
}

export function explainTree(node, depth = 0) {
  const lines = [`${'  '.repeat(depth)}${depth ? '└─ ' : ''}${node.op}${node.detail ? `  ${node.detail}` : ''}  (≈${node.estRows} linhas)`];
  for (const c of node.children) lines.push(...explainTree(c, depth + 1));
  return lines;
}

export function planToJSON(node) {
  return { op: node.op, detail: node.detail, estRows: node.estRows, children: node.children.map(planToJSON) };
}
