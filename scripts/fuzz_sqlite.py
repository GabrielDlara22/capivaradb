#!/usr/bin/env python3
"""
Teste diferencial: gera consultas SQL aleatórias, executa no SQLite real e salva
as respostas esperadas em tests/fixtures/differential.json.
O teste em Node (tests/differential.test.js) roda as mesmas consultas no CapivaraDB
e exige resultados idênticos.

Uso:  python3 scripts/fuzz_sqlite.py [quantidade] [semente]
"""
import json, random, sqlite3, sys
from pathlib import Path

N = int(sys.argv[1]) if len(sys.argv) > 1 else 1500
SEED = int(sys.argv[2]) if len(sys.argv) > 2 else 2026
rng = random.Random(SEED)

WORDS = ['ana', 'bia', 'caio', 'davi', 'Edu', 'FABI', 'gil', 'hugo', 'iris', 'ju']

def setup_sql():
    out = [
        'CREATE TABLE t1 (id INTEGER PRIMARY KEY, a INTEGER, b TEXT, c REAL, d INTEGER NOT NULL)',
        'CREATE TABLE t2 (id INTEGER PRIMARY KEY, t1_id INTEGER, x INTEGER, y TEXT)',
        'CREATE TABLE t3 (k TEXT, v INTEGER)',
    ]
    def val(kind):
        if rng.random() < 0.12: return 'NULL'
        if kind == 'int': return str(rng.randint(-3, 12))
        if kind == 'real': return str(rng.choice([0.5, 1.25, 2.5, -1.5, 3.0, 10.75]))
        return "'" + rng.choice(WORDS) + rng.choice(['', '', 'x', 'zz']) + "'"
    for i in range(1, 61):
        out.append(f"INSERT INTO t1 VALUES ({i}, {val('int')}, {val('text')}, {val('real')}, {rng.randint(0, 5)})")
    for i in range(1, 91):
        t1 = 'NULL' if rng.random() < 0.08 else str(rng.randint(1, 70))
        out.append(f"INSERT INTO t2 VALUES ({i}, {t1}, {val('int')}, {val('text')})")
    for i in range(25):
        out.append(f"INSERT INTO t3 VALUES ({val('text')}, {val('int')})")
    return out

INDEXES = ['CREATE INDEX ix_t1_a ON t1 (a)', 'CREATE INDEX ix_t1_b ON t1 (b)', 'CREATE INDEX ix_t2_t1 ON t2 (t1_id)', 'CREATE INDEX ix_t2_x ON t2 (x)']

COLS = {
    't1': {'id': 'int', 'a': 'int', 'b': 'text', 'c': 'real', 'd': 'int'},
    't2': {'id': 'int', 't1_id': 'int', 'x': 'int', 'y': 'text'},
    't3': {'k': 'text', 'v': 'int'},
}

def lit(kind):
    if kind == 'text': return "'" + rng.choice(WORDS + ['caiox', 'zz']) + "'"
    if kind == 'real': return rng.choice(['0.5', '2.5', '1', '3'])
    return str(rng.randint(-2, 12))

def col_of(tables, kinds=None):
    opts = [(t, c, k) for t in tables for c, k in COLS[t[0]].items() if kinds is None or k in kinds]
    t, c, k = rng.choice(opts)
    return f'{t[1]}.{c}', k

def num_expr(tables, depth=0):
    r = rng.random()
    if depth > 1 or r < 0.45:
        c, _ = col_of(tables, ['int'])
        return c
    if r < 0.6: return lit('int')
    op = rng.choice(['+', '-', '*'])
    return f'({num_expr(tables, depth + 1)} {op} {num_expr(tables, depth + 1)})'

def pred(tables, depth=0):
    r = rng.random()
    if depth < 2 and r < 0.18:
        return f'({pred(tables, depth + 1)} {rng.choice(["AND", "OR"])} {pred(tables, depth + 1)})'
    if depth < 2 and r < 0.23:
        return f'NOT ({pred(tables, depth + 1)})'
    c, k = col_of(tables)
    r = rng.random()
    if r < 0.45: return f'{c} {rng.choice(["=", "!=", "<", "<=", ">", ">="])} {lit(k)}'
    if r < 0.55: return f'{c} IS {rng.choice(["", "NOT "])}NULL'
    if r < 0.67: return f'{c} {rng.choice(["", "NOT "])}IN ({", ".join(lit(k) for _ in range(rng.randint(1, 4)))})'
    if r < 0.77 and k != 'text': return f'{c} {rng.choice(["", "NOT "])}BETWEEN {lit(k)} AND {lit(k)}'
    if r < 0.87:
        tc, _ = col_of(tables, ['text'])
        return f"{tc} {rng.choice(['', 'NOT '])}LIKE '{rng.choice(['%a%', 'a%', '%x', '_i%', 'FAB%', '%z_', '%'])}'"
    a, b = col_of(tables, ['int'])[0], col_of(tables, ['int'])[0]
    return f'{a} {rng.choice(["=", "<", ">="])} {b}'

def scalar(tables):
    r = rng.random()
    c, k = col_of(tables)
    if r < 0.4: return c
    if r < 0.55: return num_expr(tables)
    if r < 0.65:
        tc, _ = col_of(tables, ['text'])
        return rng.choice([f'UPPER({tc})', f'LOWER({tc})', f'LENGTH({tc})', f"{tc} || '-'", f'SUBSTR({tc}, 2, 2)'])
    if r < 0.75: return f'COALESCE({c}, {lit(k)})'
    if r < 0.85:
        return f"CASE WHEN {pred(tables, 1)} THEN {lit('int')} ELSE {lit('int')} END"
    ic, _ = col_of(tables, ['int'])
    return rng.choice([f'ABS({ic})', f'MAX({ic}, 3)', f'MIN({ic}, 3)', f'{ic} % 3'])

def from_clause():
    r = rng.random()
    if r < 0.5: return [('t1', 't1')], 'FROM t1'
    if r < 0.62: return [('t2', 't2')], 'FROM t2'
    if r < 0.68: return [('t3', 't3')], 'FROM t3'
    kind = rng.choice(['JOIN', 'LEFT JOIN', 'INNER JOIN'])
    on = rng.choice(['b.t1_id = a.id', 'a.id = b.t1_id', 'b.t1_id = a.id AND b.x > 0', 'b.x = a.a'])
    return [('t1', 'a'), ('t2', 'b')], f'FROM t1 a {kind} t2 b ON {on}'

def keys_for(tables):
    return [f'{t[1]}.{"id" if t[0] != "t3" else "k"}' for t in tables] + ([f'{t[1]}.v' for t in tables if t[0] == 't3'])

def gen_select():
    tables, frm = from_clause()
    where = f' WHERE {pred(tables)}' if rng.random() < 0.75 else ''
    r = rng.random()
    if r < 0.3:
        # agregação
        gc, gk = col_of(tables)
        aggs = []
        for _ in range(rng.randint(1, 3)):
            ac, ak = col_of(tables, ['int', 'real'])
            aggs.append(rng.choice([f'COUNT(*)', f'COUNT({ac})', f'SUM({ac})', f'MIN({ac})', f'MAX({ac})', f'COUNT(DISTINCT {gc})', f'AVG({ac})']))
        if rng.random() < 0.25:
            return f'SELECT {", ".join(aggs)} {frm}{where}', False
        having = f' HAVING COUNT(*) {rng.choice([">", ">=", "<"])} {rng.randint(1, 4)}' if rng.random() < 0.3 else ''
        return f'SELECT {gc}, {", ".join(aggs)} {frm}{where} GROUP BY {gc}{having} ORDER BY 1', 'group'
    cols = [scalar(tables) for _ in range(rng.randint(1, 4))]
    if rng.random() < 0.12:
        cols = ['DISTINCT ' + cols[0]] + cols[1:2]
        return f'SELECT {", ".join(cols)} {frm}{where}', False
    if rng.random() < 0.5:
        # ordem determinística: termina com as chaves únicas
        oc, _ = col_of(tables)
        order = f' ORDER BY {oc} {rng.choice(["ASC", "DESC", ""])}, {", ".join(keys_for(tables))}'
        limit = f' LIMIT {rng.randint(0, 15)}' + (f' OFFSET {rng.randint(0, 10)}' if rng.random() < 0.4 else '') if rng.random() < 0.5 else ''
        if any(t[0] == 't3' for t in tables): limit = ''  # t3 não tem chave única
        return f'SELECT {", ".join(cols)} {frm}{where}{order}{limit}', True
    return f'SELECT {", ".join(cols)} {frm}{where}', False

def gen_dml():
    r = rng.random()
    if r < 0.35:
        return f'UPDATE t1 SET a = {num_expr([("t1", "t1")])}, b = {lit("text")} WHERE {pred([("t1", "t1")])}'
    if r < 0.55:
        return f'DELETE FROM t2 WHERE {pred([("t2", "t2")])}'
    if r < 0.8:
        rows = ', '.join(f"({rng.randint(1, 70)}, {rng.randint(-2, 9)}, {lit('text')})" for _ in range(rng.randint(1, 3)))
        return f'INSERT INTO t2 (t1_id, x, y) VALUES {rows}'
    return f'UPDATE t2 SET x = x + 1 WHERE {pred([("t2", "t2")])}'

def norm(v):
    if isinstance(v, float) and v.is_integer() and abs(v) < 1e15: return int(v)
    return v

def run(con, sql):
    try:
        cur = con.execute(sql)
        return {'rows': [[norm(v) for v in row] for row in cur.fetchall()]}
    except sqlite3.Error as e:
        return {'error': str(e)}

def main():
    setup = setup_sql()
    con = sqlite3.connect(':memory:')
    for s in setup + INDEXES: con.execute(s)
    cases = []
    while len(cases) < N:
        sql, ordered = gen_select()
        res = run(con, sql)
        if 'error' in res: continue  # só consultas válidas
        cases.append({'sql': sql, 'ordered': bool(ordered), **res})
    # sequência de escritas: depois de cada uma, o estado completo das tabelas é comparado
    dml = []
    for _ in range(N // 5):
        sql = gen_dml()
        res = run(con, sql)
        if 'error' in res: continue
        con.commit()
        state = {t: run(con, f'SELECT * FROM {t} ORDER BY {"id" if t != "t3" else "k, v"}')['rows'] for t in ['t1', 't2']}
        dml.append({'sql': sql, 'state': state})
    out = Path(__file__).resolve().parent.parent / 'tests' / 'fixtures' / 'differential.json'
    out.parent.mkdir(parents=True, exist_ok=True)
    out.write_text(json.dumps({'sqlite': sqlite3.sqlite_version, 'seed': SEED, 'setup': setup, 'indexes': INDEXES, 'cases': cases, 'dml': dml}, ensure_ascii=False, separators=(',', ':')))
    print(f'{len(cases)} consultas + {len(dml)} escritas geradas com SQLite {sqlite3.sqlite_version} -> {out}')

main()
