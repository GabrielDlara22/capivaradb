// Parser SQL: descendente recursivo para comandos, Pratt para expressões. Gera a AST.
import { tokenize, KEYWORDS } from './lexer.js';
import { syntaxError, suggest } from './errors.js';

// Palavras-chave que também podem ser nomes de colunas/tabelas
const NON_RESERVED = new Set(['TEXT', 'KEY', 'INDEX', 'INTEGER', 'INT', 'REAL', 'FLOAT', 'DOUBLE', 'VARCHAR', 'CHAR', 'BOOLEAN', 'TRANSACTION', 'BEGIN', 'COMMIT', 'ROLLBACK']);

const TYPES = { INTEGER: 'INTEGER', INT: 'INTEGER', BOOLEAN: 'INTEGER', REAL: 'REAL', FLOAT: 'REAL', DOUBLE: 'REAL', TEXT: 'TEXT', VARCHAR: 'TEXT', CHAR: 'TEXT' };
const AGGREGATES = new Set(['COUNT', 'SUM', 'AVG', 'MIN', 'MAX']);

const BINARY = {
  OR: 1, AND: 2,
  '=': 4, '==': 4, '!=': 4, '<>': 4, '<': 4, '<=': 4, '>': 4, '>=': 4, IS: 4, IN: 4, LIKE: 4, BETWEEN: 4, NOT: 4,
  '||': 5, '+': 6, '-': 6, '*': 7, '/': 7, '%': 7,
};

export function parse(sql) {
  const tokens = tokenize(sql);
  let i = 0;
  const peek = (o = 0) => tokens[Math.min(i + o, tokens.length - 1)];
  const next = () => tokens[i++];
  const isKw = (v, o = 0) => peek(o).type === 'kw' && peek(o).value === v;
  const isOp = (v, o = 0) => peek(o).type === 'op' && peek(o).value === v;
  const describe = (t) => (t.type === 'eof' ? 'o fim do comando' : t.type === 'string' ? `'${t.value}'` : `'${t.raw ?? t.value}'`);

  function expectKw(v, ctx) {
    if (isKw(v)) return next();
    const t = peek();
    let hint = null;
    if (t.type === 'ident') { const s = suggest(t.value, [v]); if (s) hint = `Você quis dizer '${v}'?`; }
    throw syntaxError(`Esperava ${v}${ctx ? ` ${ctx}` : ''}, mas encontrei ${describe(t)}`, t.pos, hint);
  }
  function expectOp(v, ctx) {
    if (isOp(v)) return next();
    const t = peek();
    throw syntaxError(`Esperava '${v}'${ctx ? ` ${ctx}` : ''}, mas encontrei ${describe(t)}`, t.pos,
      v === ')' ? 'Faltou fechar um parêntese ou uma vírgula entre os itens?' : null);
  }
  function ident(what) {
    const t = peek();
    if (t.type === 'ident') { next(); return t.value; }
    if (t.type === 'kw' && NON_RESERVED.has(t.value)) { next(); return t.raw.toLowerCase(); }
    const hint = t.type === 'kw' ? `'${t.raw}' é uma palavra reservada. Use aspas duplas: "${t.raw}"` : null;
    throw syntaxError(`Esperava ${what}, mas encontrei ${describe(t)}`, t.pos, hint);
  }

  // ---------- comandos ----------
  function statement() {
    const t = peek();
    if (isKw('EXPLAIN')) { next(); return { type: 'explain', stmt: statement() }; }
    if (isKw('SELECT')) return select();
    if (isKw('INSERT')) return insert();
    if (isKw('UPDATE')) return update();
    if (isKw('DELETE')) return del();
    if (isKw('CREATE')) return create();
    if (isKw('DROP')) return drop();
    if (isKw('BEGIN')) { next(); if (isKw('TRANSACTION')) next(); return { type: 'begin' }; }
    if (isKw('COMMIT')) { next(); if (isKw('TRANSACTION')) next(); return { type: 'commit' }; }
    if (isKw('ROLLBACK')) { next(); if (isKw('TRANSACTION')) next(); return { type: 'rollback' }; }
    let hint = null;
    if (t.type === 'ident') {
      const s = suggest(t.value.toUpperCase(), ['SELECT', 'INSERT', 'UPDATE', 'DELETE', 'CREATE', 'DROP', 'EXPLAIN', 'BEGIN', 'COMMIT', 'ROLLBACK']);
      if (s) hint = `Você quis dizer '${s}'?`;
    }
    throw syntaxError(`Comando desconhecido: ${describe(t)}`, t.pos, hint ?? 'Comandos válidos: SELECT, INSERT, UPDATE, DELETE, CREATE, DROP, EXPLAIN, BEGIN, COMMIT, ROLLBACK');
  }

  function create() {
    next();
    let unique = false;
    if (isKw('UNIQUE')) { next(); unique = true; }
    if (isKw('INDEX')) {
      next();
      const ifNotExists = ifNot();
      const name = ident('o nome do índice');
      expectKw('ON', 'depois do nome do índice');
      const table = ident('o nome da tabela');
      expectOp('(');
      const column = ident('o nome da coluna');
      if (isOp(',')) throw syntaxError('Índices compostos (várias colunas) ainda não são suportados', peek().pos);
      expectOp(')');
      return { type: 'create_index', name, table, column, unique, ifNotExists };
    }
    if (unique) throw syntaxError('Esperava INDEX depois de UNIQUE', peek().pos);
    expectKw('TABLE', 'depois de CREATE');
    const ifNotExists = ifNot();
    const name = ident('o nome da tabela');
    expectOp('(', 'antes das colunas');
    const columns = [];
    let tablePk = null;
    do {
      if (isKw('PRIMARY')) {
        next(); expectKw('KEY');
        expectOp('('); tablePk = ident('a coluna da chave primária'); expectOp(')');
        continue;
      }
      const colPos = peek().pos;
      const col = { name: ident('o nome da coluna'), type: 'TEXT', pk: false, notNull: false, unique: false, default: null };
      if (peek().type === 'kw' && TYPES[peek().value]) {
        col.type = TYPES[next().value];
        if (isOp('(')) { next(); next(); if (isOp(',')) { next(); next(); } expectOp(')'); } // VARCHAR(80), DECIMAL(10,2)
      } else if (peek().type === 'ident') {
        const t = next();
        const s = suggest(t.value.toUpperCase(), Object.keys(TYPES));
        throw syntaxError(`Tipo desconhecido '${t.value}'`, t.pos, s ? `Você quis dizer ${s}?` : 'Tipos: INTEGER, REAL, TEXT');
      }
      for (;;) {
        if (isKw('PRIMARY')) { next(); expectKw('KEY'); col.pk = true; continue; }
        if (isKw('NOT')) { next(); expectKw('NULL'); col.notNull = true; continue; }
        if (isKw('UNIQUE')) { next(); col.unique = true; continue; }
        if (isKw('DEFAULT')) { next(); col.default = primary(); continue; }
        break;
      }
      if (columns.some((c) => c.name.toLowerCase() === col.name.toLowerCase())) throw syntaxError(`Coluna '${col.name}' repetida`, colPos);
      columns.push(col);
    } while (isOp(',') && next());
    expectOp(')', 'para fechar a lista de colunas');
    if (tablePk) {
      const c = columns.find((x) => x.name.toLowerCase() === tablePk.toLowerCase());
      if (!c) throw syntaxError(`PRIMARY KEY referencia coluna inexistente '${tablePk}'`, peek().pos);
      c.pk = true;
    }
    if (columns.filter((c) => c.pk).length > 1) throw syntaxError('Só uma coluna pode ser PRIMARY KEY', peek().pos);
    return { type: 'create_table', name, columns, ifNotExists };
  }

  function ifNot() {
    if (isKw('IF')) { next(); expectKw('NOT'); expectKw('EXISTS'); return true; }
    return false;
  }

  function drop() {
    next();
    const kind = isKw('INDEX') ? 'drop_index' : (expectKw('TABLE', 'ou INDEX depois de DROP'), 'drop_table');
    if (kind === 'drop_index') next();
    let ifExists = false;
    if (isKw('IF')) { next(); expectKw('EXISTS'); ifExists = true; }
    return { type: kind, name: ident('o nome'), ifExists };
  }

  function insert() {
    next();
    expectKw('INTO', 'depois de INSERT');
    const table = ident('o nome da tabela');
    let columns = null;
    if (isOp('(')) {
      next();
      columns = [ident('o nome da coluna')];
      while (isOp(',')) { next(); columns.push(ident('o nome da coluna')); }
      expectOp(')');
    }
    expectKw('VALUES');
    const rows = [];
    do {
      const pos = peek().pos;
      expectOp('(', 'antes dos valores');
      const row = [expr()];
      while (isOp(',')) { next(); row.push(expr()); }
      expectOp(')', 'depois dos valores');
      rows.push({ values: row, pos });
    } while (isOp(',') && next());
    return { type: 'insert', table, columns, rows };
  }

  function update() {
    next();
    const table = ident('o nome da tabela');
    expectKw('SET');
    const set = [];
    do {
      const column = ident('o nome da coluna');
      expectOp('=', `depois de ${column}`);
      set.push({ column, expr: expr() });
    } while (isOp(',') && next());
    let where = null;
    if (isKw('WHERE')) { next(); where = expr(); }
    return { type: 'update', table, set, where };
  }

  function del() {
    next();
    expectKw('FROM', 'depois de DELETE');
    const table = ident('o nome da tabela');
    let where = null;
    if (isKw('WHERE')) { next(); where = expr(); }
    return { type: 'delete', table, where };
  }

  function tableRef() {
    const name = ident('o nome da tabela');
    let alias = null;
    if (isKw('AS')) { next(); alias = ident('o apelido da tabela'); }
    else if (peek().type === 'ident') alias = next().value;
    return { name, alias: alias ?? name };
  }

  function select() {
    next();
    let distinct = false;
    if (isKw('DISTINCT')) { next(); distinct = true; } else if (isKw('ALL')) next();
    const columns = [];
    do {
      if (isOp('*')) { next(); columns.push({ star: true }); continue; }
      if (peek().type === 'ident' && isOp('.', 1) && isOp('*', 2)) {
        const table = next().value; next(); next();
        columns.push({ star: true, table });
        continue;
      }
      const start = peek().pos;
      const e = expr();
      const text = sql.slice(start, tokens[i - 1].end).trim();
      let alias = null;
      if (isKw('AS')) { next(); alias = ident('o apelido da coluna'); }
      else if (peek().type === 'ident') alias = next().value;
      columns.push({ expr: e, alias, text });
    } while (isOp(',') && next());

    let from = null;
    const joins = [];
    if (isKw('FROM')) {
      next();
      from = tableRef();
      for (;;) {
        let kind = null;
        if (isKw('JOIN') || isKw('INNER')) { if (isKw('INNER')) next(); expectKw('JOIN'); kind = 'inner'; }
        else if (isKw('LEFT')) { next(); if (isKw('OUTER')) next(); expectKw('JOIN'); kind = 'left'; }
        else if (isKw('CROSS')) { next(); expectKw('JOIN'); kind = 'cross'; }
        else if (isOp(',')) { next(); kind = 'cross'; }
        else break;
        const t = tableRef();
        let on = null;
        if (kind !== 'cross') { expectKw('ON', `depois de JOIN ${t.name}`); on = expr(); }
        joins.push({ kind: kind === 'cross' ? 'inner' : kind, ...t, on });
      }
    }
    let where = null, groupBy = [], having = null, orderBy = [], limit = null, offset = null;
    if (isKw('WHERE')) { next(); where = expr(); }
    if (isKw('GROUP')) { next(); expectKw('BY'); groupBy = [expr()]; while (isOp(',')) { next(); groupBy.push(expr()); } }
    if (isKw('HAVING')) { next(); having = expr(); }
    if (isKw('ORDER')) {
      next(); expectKw('BY');
      do {
        const e = expr();
        let desc = false;
        if (isKw('DESC')) { next(); desc = true; } else if (isKw('ASC')) next();
        orderBy.push({ expr: e, desc });
      } while (isOp(',') && next());
    }
    if (isKw('LIMIT')) {
      next(); limit = expr();
      if (isKw('OFFSET')) { next(); offset = expr(); }
      else if (isOp(',')) { next(); offset = limit; limit = expr(); }
    }
    return { type: 'select', distinct, columns, from, joins, where, groupBy, having, orderBy, limit, offset };
  }

  // ---------- expressões ----------
  function expr(minPrec = 0) {
    let left = unary();
    for (;;) {
      const t = peek();
      const key = t.type === 'op' || t.type === 'kw' ? t.value : null;
      let prec = BINARY[key];
      // NOT só é binário em "NOT IN / NOT LIKE / NOT BETWEEN"
      if (key === 'NOT' && !(isKw('IN', 1) || isKw('LIKE', 1) || isKw('BETWEEN', 1))) prec = undefined;
      if (prec === undefined || prec <= minPrec) break;
      next();
      if (key === 'IS') {
        const not = isKw('NOT') ? (next(), true) : false;
        expectKw('NULL', 'depois de IS');
        left = { type: 'isnull', expr: left, not };
        continue;
      }
      let not = false;
      let op = key;
      if (key === 'NOT') { not = true; op = next().value; }
      if (op === 'IN') {
        expectOp('(', 'depois de IN');
        const list = [expr()];
        while (isOp(',')) { next(); list.push(expr()); }
        expectOp(')');
        left = { type: 'in', expr: left, list, not };
      } else if (op === 'BETWEEN') {
        const lo = expr(BINARY['||'] - 1);
        expectKw('AND', 'em BETWEEN ... AND ...');
        const hi = expr(BINARY['||'] - 1);
        left = { type: 'between', expr: left, lo, hi, not };
      } else if (op === 'LIKE') {
        left = { type: 'bin', op: 'LIKE', left, right: expr(prec) };
        if (not) left = { type: 'unary', op: 'NOT', expr: left };
      } else {
        const norm = { '==': '=', '<>': '!=' }[op] ?? op;
        left = { type: 'bin', op: norm, left, right: expr(prec) };
      }
    }
    return left;
  }

  function unary() {
    if (isKw('NOT')) { next(); return { type: 'unary', op: 'NOT', expr: expr(BINARY.NOT - 1) }; }
    if (isOp('-')) { next(); return { type: 'unary', op: '-', expr: unary() }; }
    if (isOp('+')) { next(); return unary(); }
    return primary();
  }

  function primary() {
    const t = peek();
    if (t.type === 'number') { next(); return { type: 'lit', value: t.value, real: t.real }; }
    if (t.type === 'string') { next(); return { type: 'lit', value: t.value }; }
    if (isKw('NULL')) { next(); return { type: 'lit', value: null }; }
    if (isKw('TRUE')) { next(); return { type: 'lit', value: 1 }; }
    if (isKw('FALSE')) { next(); return { type: 'lit', value: 0 }; }
    if (isOp('(')) {
      next();
      const e = expr();
      expectOp(')', 'para fechar o parêntese');
      return e;
    }
    if (isKw('CASE')) {
      next();
      const base = isKw('WHEN') ? null : expr();
      const whens = [];
      while (isKw('WHEN')) { next(); const c = expr(); expectKw('THEN'); whens.push([c, expr()]); }
      if (!whens.length) throw syntaxError('CASE precisa de pelo menos um WHEN', peek().pos);
      let otherwise = null;
      if (isKw('ELSE')) { next(); otherwise = expr(); }
      expectKw('END', 'para fechar o CASE');
      return { type: 'case', base, whens, else: otherwise };
    }
    if (t.type === 'ident' || (t.type === 'kw' && NON_RESERVED.has(t.value))) {
      const name = ident('um nome');
      if (isOp('(')) {
        next();
        const fname = name.toUpperCase();
        if (isOp('*')) {
          next(); expectOp(')');
          if (fname !== 'COUNT') throw syntaxError(`${fname}(*) não existe; só COUNT(*)`, t.pos);
          return { type: 'func', name: 'COUNT', args: [], star: true, agg: true, pos: t.pos };
        }
        let distinct = false;
        if (isKw('DISTINCT')) { next(); distinct = true; }
        const args = [];
        if (!isOp(')')) { args.push(expr()); while (isOp(',')) { next(); args.push(expr()); } }
        expectOp(')', `para fechar ${name}(`);
        // MIN/MAX com vários argumentos são funções escalares (como no SQLite): MAX(a, b)
        const agg = AGGREGATES.has(fname) && !((fname === 'MIN' || fname === 'MAX') && args.length > 1);
        return { type: 'func', name: fname, args, distinct, agg, pos: t.pos };
      }
      if (isOp('.')) {
        next();
        return { type: 'col', table: name, name: ident('o nome da coluna'), pos: t.pos };
      }
      return { type: 'col', table: null, name, pos: t.pos };
    }
    let hint = null;
    if (isOp('*')) hint = 'O * sozinho só vale logo depois de SELECT (ou dentro de COUNT(*))';
    if (t.type === 'eof') hint = 'O comando terminou no meio de uma expressão';
    if (t.type === 'kw' && ['FROM', 'WHERE'].includes(t.value)) hint = 'Sobrou uma vírgula antes?';
    throw syntaxError(`Não esperava ${describe(t)} aqui`, t.pos, hint);
  }

  // Script: vários comandos separados por ;
  const statements = [];
  while (peek().type !== 'eof') {
    if (isOp(';')) { next(); continue; }
    const start = peek().pos;
    const stmt = statement();
    stmt.sql = sql.slice(start, peek().pos).trim();
    statements.push(stmt);
    if (!isOp(';') && peek().type !== 'eof') {
      const t = peek();
      let hint = 'Separe comandos com ;';
      if (t.type === 'ident') { const s = suggest(t.value.toUpperCase(), [...KEYWORDS]); if (s) hint = `Você quis dizer '${s}'?`; }
      throw syntaxError(`Não entendi ${describe(t)} aqui`, t.pos, hint);
    }
  }
  return statements;
}
