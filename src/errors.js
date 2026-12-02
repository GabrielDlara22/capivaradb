// Erros com posição e sugestões ("você quis dizer...?").

export class DBError extends Error {
  constructor(message, { pos = null, hint = null, kind = 'Erro' } = {}) {
    super(message);
    this.name = 'DBError';
    this.pos = pos; // índice no texto SQL
    this.hint = hint;
    this.kind = kind;
  }

  format(sql) {
    let out = `${this.kind}: ${this.message}`;
    if (this.pos != null && sql != null) {
      const before = sql.slice(0, this.pos);
      const line = before.split('\n').length;
      const col = before.length - before.lastIndexOf('\n');
      const text = sql.split('\n')[line - 1];
      out += `\n  ${line} | ${text}\n  ${' '.repeat(String(line).length)} | ${' '.repeat(col - 1)}^`;
    }
    if (this.hint) out += `\n💡 ${this.hint}`;
    return out;
  }
}

export const syntaxError = (msg, pos, hint) => new DBError(msg, { pos, hint, kind: 'Erro de sintaxe' });
export const semanticError = (msg, hint) => new DBError(msg, { hint });
export const constraintError = (msg, hint) => new DBError(msg, { hint, kind: 'Violação de restrição' });

export function distance(a, b) {
  const dp = Array.from({ length: a.length + 1 }, (_, i) => [i]);
  for (let j = 1; j <= b.length; j++) dp[0][j] = j;
  for (let i = 1; i <= a.length; i++) {
    for (let j = 1; j <= b.length; j++) {
      dp[i][j] = Math.min(dp[i - 1][j] + 1, dp[i][j - 1] + 1, dp[i - 1][j - 1] + (a[i - 1] === b[j - 1] ? 0 : 1));
    }
  }
  return dp[a.length][b.length];
}

export function suggest(name, candidates) {
  let best = null, bestD = Infinity;
  for (const c of candidates) {
    const d = distance(name.toLowerCase(), c.toLowerCase());
    if (d < bestD) { best = c; bestD = d; }
  }
  return bestD <= Math.max(1, Math.floor(name.length / 3)) ? best : null;
}

export const didYouMean = (name, candidates) => {
  const s = suggest(name, candidates);
  return s ? `Você quis dizer '${s}'?` : null;
};
