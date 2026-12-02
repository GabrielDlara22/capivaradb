// Analisador léxico de SQL.
import { syntaxError } from './errors.js';

export const KEYWORDS = new Set(`
  SELECT FROM WHERE AND OR NOT AS DISTINCT ALL ORDER BY ASC DESC LIMIT OFFSET GROUP HAVING
  INSERT INTO VALUES UPDATE SET DELETE CREATE TABLE DROP INDEX ON UNIQUE PRIMARY KEY NULL IS IN
  LIKE BETWEEN JOIN INNER LEFT OUTER CROSS EXPLAIN BEGIN COMMIT ROLLBACK TRANSACTION IF EXISTS
  DEFAULT INTEGER INT REAL FLOAT DOUBLE TEXT VARCHAR CHAR BOOLEAN TRUE FALSE CASE WHEN THEN ELSE END
`.trim().split(/\s+/));

const OPS = ['<=', '>=', '<>', '!=', '==', '||', '=', '<', '>', '+', '-', '*', '/', '%', '(', ')', ',', ';', '.'];

export function tokenize(sql) {
  const tokens = [];
  let i = 0;
  while (i < sql.length) {
    const c = sql[i];
    if (/\s/.test(c)) { i++; continue; }
    if (c === '-' && sql[i + 1] === '-') { while (i < sql.length && sql[i] !== '\n') i++; continue; }
    if (c === '/' && sql[i + 1] === '*') {
      const end = sql.indexOf('*/', i + 2);
      if (end < 0) throw syntaxError('Comentário /* sem fechamento */', i);
      i = end + 2;
      continue;
    }
    const start = i;
    if (/[0-9]/.test(c) || (c === '.' && /[0-9]/.test(sql[i + 1]))) {
      while (/[0-9]/.test(sql[i])) i++;
      let isReal = false;
      if (sql[i] === '.' && /[0-9]/.test(sql[i + 1] ?? '')) { isReal = true; i++; while (/[0-9]/.test(sql[i])) i++; }
      if (/[eE]/.test(sql[i] ?? '') && /[-+0-9]/.test(sql[i + 1] ?? '')) { isReal = true; i += 2; while (/[0-9]/.test(sql[i])) i++; }
      const text = sql.slice(start, i);
      tokens.push({ type: 'number', value: Number(text), real: isReal, pos: start });
      continue;
    }
    if (c === "'") {
      let s = '';
      i++;
      for (;;) {
        if (i >= sql.length) throw syntaxError('Texto sem aspas de fechamento', start, "Feche o texto com ' (para uma aspa dentro do texto, use '')");
        if (sql[i] === "'") {
          if (sql[i + 1] === "'") { s += "'"; i += 2; continue; }
          i++;
          break;
        }
        s += sql[i++];
      }
      tokens.push({ type: 'string', value: s, pos: start });
      continue;
    }
    if (c === '"' || c === '`') {
      const end = sql.indexOf(c, i + 1);
      if (end < 0) throw syntaxError('Identificador entre aspas sem fechamento', start);
      tokens.push({ type: 'ident', value: sql.slice(i + 1, end), pos: start, quoted: true });
      i = end + 1;
      continue;
    }
    if (/[\p{L}_]/u.test(c)) {
      while (i < sql.length && /[\p{L}\p{N}_]/u.test(sql[i])) i++;
      const word = sql.slice(start, i);
      const up = word.toUpperCase();
      if (KEYWORDS.has(up)) tokens.push({ type: 'kw', value: up, raw: word, pos: start });
      else tokens.push({ type: 'ident', value: word, pos: start });
      continue;
    }
    const op = OPS.find((o) => sql.startsWith(o, i));
    if (op) { tokens.push({ type: 'op', value: op, pos: start }); i += op.length; continue; }
    throw syntaxError(`Caractere inesperado '${c}'`, start, c === '"' ? "Textos em SQL usam aspas simples: 'assim'" : null);
  }
  tokens.push({ type: 'eof', value: null, pos: sql.length });
  // posição final de cada token (para recuperar o texto original de expressões)
  for (let k = 0; k < tokens.length - 1; k++) {
    const t = tokens[k];
    if (t.end === undefined) {
      let e = t.pos + String(t.raw ?? t.value).length;
      if (t.type === 'string') e = sql.indexOf("'", t.pos + 1 + t.value.replace(/'/g, "''").length) + 1;
      if (t.type === 'number') { e = t.pos; while (e < sql.length && /[0-9.eE+-]/.test(sql[e]) && !(sql[e] === '-' && !/[eE]/.test(sql[e - 1])) && !(sql[e] === '+' && !/[eE]/.test(sql[e - 1]))) e++; }
      if (t.quoted) e = t.pos + t.value.length + 2;
      t.end = e;
    }
  }
  return tokens;
}
