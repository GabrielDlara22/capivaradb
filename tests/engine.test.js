import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { Database } from '../src/database.js';
import { parse } from '../src/parser.js';

function fresh() {
  const db = new Database({ order: 4 });
  db.exec(`
    CREATE TABLE clientes (id INTEGER PRIMARY KEY, nome TEXT NOT NULL, estado TEXT, email TEXT UNIQUE);
    CREATE TABLE pedidos (id INTEGER PRIMARY KEY, cliente_id INTEGER, valor REAL, status TEXT DEFAULT 'novo');
    INSERT INTO clientes VALUES (1, 'Ana', 'SP', 'ana@x.com'), (2, 'Bruno', 'RJ', 'b@x.com'), (3, 'Carla', 'SP', NULL), (4, 'Diego', NULL, NULL);
    INSERT INTO pedidos (cliente_id, valor) VALUES (1, 10.5), (1, 20), (2, 99.9), (3, 5), (3, 7), (3, 8), (9, 1);
  `);
  return db;
}
const rows = (db, sql) => db.exec(sql).at(-1).rows;
const plan = (db, sql) => db.exec(`EXPLAIN ${sql}`)[0].rows.map((r) => r[0]).join('\n');
const fails = (db, sql, re) => assert.throws(() => db.exec(sql), (e) => re.test(`${e.message} ${e.hint ?? ''}`));

describe('consultas', () => {
  test('LEFT JOIN + GROUP BY + ORDER BY com NULLs no fim do DESC', () => {
    const db = fresh();
    assert.deepEqual(rows(db, `SELECT c.nome, COUNT(p.id) qtd, SUM(p.valor) total FROM clientes c
      LEFT JOIN pedidos p ON p.cliente_id = c.id GROUP BY c.nome ORDER BY total DESC`),
    [['Bruno', 1, 99.9], ['Ana', 2, 30.5], ['Carla', 3, 20], ['Diego', 0, null]]);
  });

  test('HAVING, DISTINCT, LIMIT/OFFSET, CASE, LIKE e funções', () => {
    const db = fresh();
    assert.deepEqual(rows(db, 'SELECT cliente_id, COUNT(*) n FROM pedidos GROUP BY cliente_id HAVING COUNT(*) > 1 ORDER BY n DESC'), [[3, 3], [1, 2]]);
    assert.deepEqual(rows(db, 'SELECT DISTINCT estado FROM clientes ORDER BY 1'), [[null], ['RJ'], ['SP']]);
    assert.deepEqual(rows(db, 'SELECT id FROM pedidos ORDER BY id LIMIT 2 OFFSET 3'), [[4], [5]]);
    assert.deepEqual(rows(db, "SELECT nome, CASE WHEN estado = 'SP' THEN 'sim' ELSE 'não' END FROM clientes WHERE nome LIKE '%a%' ORDER BY nome"),
      [['Ana', 'sim'], ['Carla', 'sim']]);
    assert.deepEqual(rows(db, "SELECT UPPER(nome) || '!', LENGTH(nome), COALESCE(estado, '?') FROM clientes WHERE id = 4"), [['DIEGO!', 5, '?']]);
  });

  test('lógica de três valores do NULL', () => {
    const db = fresh();
    assert.deepEqual(rows(db, "SELECT COUNT(*) FROM clientes WHERE estado != 'SP'"), [[1]]); // Diego (NULL) não entra
    assert.deepEqual(rows(db, 'SELECT NULL = NULL, NULL IS NULL, 1 IN (2, NULL), NULL AND 0, NULL OR 1'), [[null, 1, null, 0, 1]]);
  });

  test('agregação sem linhas devolve uma linha', () => {
    const db = fresh();
    assert.deepEqual(rows(db, 'SELECT COUNT(*), SUM(valor), MAX(valor) FROM pedidos WHERE valor > 1000'), [[0, null, null]]);
  });

  test('SELECT sem FROM e aritmética inteira como no SQLite', () => {
    const db = new Database();
    assert.deepEqual(rows(db, "SELECT 7 / 2, 7 % 3, 1 / 0, 'a' || 1, -(2 + 3) * 2"), [[3, 1, null, 'a1', -10]]);
  });
});

describe('otimizador', () => {
  test('usa a chave primária para igualdade e intervalo', () => {
    const db = fresh();
    assert.match(plan(db, 'SELECT * FROM pedidos WHERE id = 3'), /PrimaryKeyLookup/);
    assert.match(plan(db, 'SELECT * FROM pedidos WHERE id BETWEEN 2 AND 4'), /PrimaryKeyRange/);
  });

  test('sem índice faz SeqScan; com índice faz IndexScan', () => {
    const db = fresh();
    assert.match(plan(db, 'SELECT * FROM pedidos WHERE cliente_id = 3'), /SeqScan/);
    db.exec('CREATE INDEX ix_cli ON pedidos (cliente_id)');
    const p = plan(db, 'SELECT * FROM pedidos WHERE cliente_id = 3 AND valor > 5');
    assert.match(p, /IndexScan {2}pedidos usando ix_cli/);
    assert.match(p, /Filter {2}valor > 5/);
  });

  test('índice examina menos linhas', () => {
    const db = new Database();
    db.exec('CREATE TABLE t (id INTEGER PRIMARY KEY, g INTEGER)');
    db.exec(`INSERT INTO t (g) VALUES ${Array.from({ length: 2000 }, (_, i) => `(${i % 100})`).join(',')}`);
    const before = db.exec('SELECT COUNT(*) FROM t WHERE g = 42')[0];
    db.exec('CREATE INDEX ix_g ON t (g)');
    const after = db.exec('SELECT COUNT(*) FROM t WHERE g = 42')[0];
    assert.deepEqual(before.rows, after.rows);
    assert.equal(before.stats.rowsScanned, 2000);
    assert.equal(after.stats.rowsScanned, 20);
  });

  test('escolhe hash join ou index nested loop', () => {
    const db = fresh();
    assert.match(plan(db, 'SELECT * FROM clientes c JOIN pedidos p ON p.cliente_id = c.id'), /HashJoin/);
    db.exec('CREATE INDEX ix_cli ON pedidos (cliente_id)');
    assert.match(plan(db, 'SELECT * FROM clientes c JOIN pedidos p ON p.cliente_id = c.id'), /IndexNestedLoopJoin/);
  });

  test('empurra condições do WHERE para perto da tabela', () => {
    const db = fresh();
    const p = plan(db, "SELECT * FROM clientes c JOIN pedidos p ON p.cliente_id = c.id WHERE c.estado = 'SP' AND p.valor > 6");
    assert.match(p, /Filter {2}c.estado = 'SP'[\s\S]*SeqScan {2}clientes/);
    assert.match(p, /Filter {2}p.valor > 6[\s\S]*SeqScan {2}pedidos/);
  });
});

describe('escrita, restrições e transações', () => {
  test('UNIQUE, NOT NULL e PRIMARY KEY', () => {
    const db = fresh();
    fails(db, "INSERT INTO clientes VALUES (5, 'Eva', 'MG', 'ana@x.com')", /UNIQUE/);
    fails(db, "INSERT INTO clientes (id, estado) VALUES (6, 'MG')", /NOT NULL/);
    fails(db, "INSERT INTO clientes VALUES (1, 'Repetido', 'MG', 'r@x.com')", /PRIMARY KEY/);
  });

  test('um INSERT com várias linhas é atômico', () => {
    const db = fresh();
    fails(db, "INSERT INTO clientes VALUES (10, 'X', 'MG', 'x@x.com'), (11, 'Y', 'MG', 'ana@x.com')", /UNIQUE/);
    assert.deepEqual(rows(db, 'SELECT COUNT(*) FROM clientes'), [[4]]);
  });

  test('DEFAULT, afinidade de tipos e rowid automático', () => {
    const db = fresh();
    db.exec("INSERT INTO pedidos (cliente_id, valor) VALUES ('2', '3.5')");
    assert.deepEqual(rows(db, 'SELECT id, cliente_id, valor, status FROM pedidos ORDER BY id DESC LIMIT 1'), [[8, 2, 3.5, 'novo']]);
  });

  test('UPDATE numa coluna indexada não processa a mesma linha duas vezes ("problema do Halloween")', () => {
    const db = new Database({ order: 3 });
    db.exec('CREATE TABLE t (id INTEGER PRIMARY KEY, v INTEGER); CREATE INDEX ix_v ON t (v)');
    db.exec(`INSERT INTO t (v) VALUES ${Array.from({ length: 50 }, (_, i) => `(${i})`).join(',')}`);
    db.exec('UPDATE t SET v = v + 100 WHERE v >= 0'); // o plano percorre ix_v enquanto v muda
    assert.deepEqual(rows(db, 'SELECT MIN(v), MAX(v), COUNT(*) FROM t'), [[100, 149, 50]]);
  });

  test('UPDATE que colide com a chave primária falha como no SQLite', () => {
    const db = new Database();
    db.exec('CREATE TABLE t (id INTEGER PRIMARY KEY, v INTEGER); INSERT INTO t VALUES (1, 1), (2, 2)');
    fails(db, 'UPDATE t SET id = id + 1', /PRIMARY KEY/);
    assert.deepEqual(rows(db, 'SELECT id FROM t ORDER BY id'), [[1], [2]], 'o comando é desfeito por inteiro');
  });

  test('BEGIN / ROLLBACK desfaz tudo; COMMIT mantém', () => {
    const db = fresh();
    db.exec("BEGIN; DELETE FROM pedidos; UPDATE clientes SET nome = 'X'; INSERT INTO clientes VALUES (9, 'Z', NULL, NULL); CREATE TABLE tmp (a INTEGER)");
    assert.deepEqual(rows(db, 'SELECT COUNT(*) FROM pedidos'), [[0]]);
    db.exec('ROLLBACK');
    assert.deepEqual(rows(db, 'SELECT COUNT(*) FROM pedidos'), [[7]]);
    assert.deepEqual(rows(db, 'SELECT nome FROM clientes ORDER BY id'), [['Ana'], ['Bruno'], ['Carla'], ['Diego']]);
    assert.throws(() => db.exec('SELECT * FROM tmp'), /não existe/);
    db.exec('BEGIN; DELETE FROM pedidos WHERE id = 1; COMMIT');
    assert.deepEqual(rows(db, 'SELECT COUNT(*) FROM pedidos'), [[6]]);
  });

  test('salvar e carregar (JSON) preserva dados e índices', () => {
    const db = fresh();
    db.exec('CREATE INDEX ix_cli ON pedidos (cliente_id)');
    const copy = Database.fromJSON(JSON.parse(JSON.stringify(db.toJSON())));
    assert.deepEqual(rows(copy, 'SELECT * FROM pedidos ORDER BY id'), rows(db, 'SELECT * FROM pedidos ORDER BY id'));
    assert.match(plan(copy, 'SELECT * FROM pedidos WHERE cliente_id = 1'), /IndexScan/);
  });
});

describe('mensagens de erro', () => {
  test('sugestões de nomes e comandos', () => {
    const db = fresh();
    fails(db, 'SELECT nme FROM clientes', /Você quis dizer 'nome'/);
    fails(db, 'SELECT * FROM cliente', /Você quis dizer 'clientes'/);
    fails(db, 'SELEC * FROM clientes', /Você quis dizer 'SELECT'/);
    fails(db, 'SELECT id FROM clientes c JOIN pedidos p ON p.cliente_id = c.id', /ambígua/);
    fails(db, 'SELECT * FROM clientes WHERE COUNT(*) > 1', /HAVING/);
    fails(db, 'SELECT nome, FROM clientes', /vírgula/);
  });

  test('erro de sintaxe aponta a posição', () => {
    try { parse('SELECT * FROM t WHERE (a = 1'); assert.fail(); } catch (e) {
      assert.match(e.format('SELECT * FROM t WHERE (a = 1'), /\^/);
    }
  });
});
