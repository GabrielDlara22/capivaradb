<div align="center">

<img src="icon.svg" width="84" alt="CapivaraDB" />

# CapivaraDB

**Um banco de dados SQL relacional escrito do zero, em JavaScript puro.**

Parser SQL · árvore B+ · otimizador de consultas baseado em custo · índices · hash join · transações ACID em memória ·
**validado contra o SQLite com 13.500 consultas aleatórias, com 100% de resultados idênticos.**

### [🦫 Abrir o playground](https://gabrieldlara22.github.io/capivaradb)

![Zero dependências](https://img.shields.io/badge/depend%C3%AAncias-0-34d399)
![Testes](https://img.shields.io/badge/testes-31%20passando-2ea043?logo=node.js&logoColor=fff)
![SQLite](https://img.shields.io/badge/id%C3%AAntico%20ao%20SQLite-100%25-003B57?logo=sqlite&logoColor=fff)
![Licença MIT](https://img.shields.io/badge/licen%C3%A7a-MIT-blue)

<img src="docs/playground.jpg" alt="Playground do CapivaraDB" width="920" />

</div>

---

## ✨ O que ele faz

```sql
CREATE TABLE pedidos (id INTEGER PRIMARY KEY, cliente_id INTEGER, valor REAL, status TEXT DEFAULT 'novo');
CREATE INDEX ix_cliente ON pedidos (cliente_id);

SELECT c.estado, COUNT(DISTINCT c.id) AS clientes, ROUND(SUM(p.valor)) AS faturamento
FROM clientes c
LEFT JOIN pedidos p ON p.cliente_id = c.id
WHERE p.status != 'cancelado'
GROUP BY c.estado
HAVING COUNT(*) > 100
ORDER BY faturamento DESC
LIMIT 5;
```

| Recurso | Suporte |
|---|---|
| **Consultas** | `SELECT` com `DISTINCT`, `WHERE`, `JOIN` / `LEFT JOIN` / `CROSS JOIN` (várias tabelas), `GROUP BY`, `HAVING`, `ORDER BY` (por expressão, apelido ou posição), `LIMIT`/`OFFSET` |
| **Expressões** | aritmética, `\|\|`, `AND`/`OR`/`NOT` com lógica de três valores, `IN`, `BETWEEN`, `LIKE`, `IS NULL`, `CASE WHEN` |
| **Funções** | `COUNT` (inclusive `DISTINCT`), `SUM`, `AVG`, `MIN`, `MAX`, `UPPER`, `LOWER`, `LENGTH`, `SUBSTR`, `ROUND`, `ABS`, `COALESCE`, `IFNULL`, `NULLIF`, `REPLACE`, `TRIM`, `TYPEOF` |
| **Escrita** | `INSERT` (várias linhas), `UPDATE`, `DELETE` |
| **Esquema** | `CREATE`/`DROP TABLE`, `CREATE [UNIQUE]`/`DROP INDEX`, `PRIMARY KEY`, `NOT NULL`, `UNIQUE`, `DEFAULT`, afinidade de tipos |
| **Transações** | `BEGIN`, `COMMIT`, `ROLLBACK` (inclusive de `CREATE`/`DROP`), atomicidade por comando |
| **Diagnóstico** | `EXPLAIN` com o plano de execução, estatísticas de linhas lidas e buscas em índice |

## 🏗️ Arquitetura

```mermaid
flowchart LR
    SQL["SQL"] --> L["Lexer<br/><sub>lexer.js</sub>"] --> P["Parser<br/><sub>descendente recursivo + Pratt</sub>"]
    P -- AST --> O["Otimizador<br/><sub>planner.js</sub>"]
    O -- "plano físico" --> E["Executor<br/><sub>iteradores Volcano</sub>"]
    E --> S["Armazenamento<br/><sub>storage.js</sub>"]
    S --> B["Árvore B+<br/><sub>btree.js</sub>"]
    D["database.js<br/><sub>catálogo · transações · undo log</sub>"] --- O & S
```

| Camada | Arquivo | Destaques |
|---|---|---|
| **Lexer + Parser** | [`lexer.js`](src/lexer.js), [`parser.js`](src/parser.js) | Descendente recursivo para comandos e **Pratt** para precedência de operadores. Recupera o texto original de cada expressão para nomear colunas igual ao SQLite. Erros com posição exata e sugestões ("você quis dizer `SELECT`?"). |
| **Expressões** | [`expr.js`](src/expr.js) | A AST é **compilada em closures JavaScript** uma vez só, em vez de ser interpretada a cada linha. Lógica de três valores do `NULL`, resolução de colunas com detecção de ambiguidade. |
| **Árvore B+** | [`btree.js`](src/btree.js) | Inserção com divisão de nós e remoção com **empréstimo e fusão de irmãos**. Folhas encadeadas para varredura por intervalo, ordem configurável e um verificador de invariantes usado nos testes. |
| **Armazenamento** | [`storage.js`](src/storage.js) | Tabela = árvore B+ por `rowid` (`INTEGER PRIMARY KEY` é o próprio rowid, como no SQLite). Índice secundário = árvore B+ com chave composta `(valor, rowid)`, que permite valores repetidos sem listas auxiliares. |
| **Otimizador** | [`planner.js`](src/planner.js) | Escolhe o caminho de acesso (busca por PK → índice por igualdade/`IN` → índice por intervalo → varredura), **empurra filtros** para perto das tabelas (*predicate pushdown*, respeitando a semântica do `LEFT JOIN`) e escolhe o algoritmo de junção. Estima cardinalidades com amostragem do índice. |
| **Executor** | [`planner.js`](src/planner.js) | Modelo de **iteradores Volcano** com geradores JS: `SeqScan`, `IndexScan`, `PrimaryKeyLookup/Range`, `Filter`, `HashJoin`, `IndexNestedLoopJoin`, `NestedLoopJoin`, `Aggregate`, `Sort`, `Distinct`, `Limit`. |
| **Transações** | [`database.js`](src/database.js) | **Undo log**: cada alteração registra como desfazê-la. `ROLLBACK` reverte tudo, e um erro no meio de um comando desfaz só aquele comando. `UPDATE` em duas fases evita o **problema do Halloween**. |

### O otimizador em ação

<img src="docs/plano.jpg" alt="Plano de execução visual" width="920" />

Numa consulta com dois `JOIN`s, ele empurrou `p.valor > 3000` e `c.estado = 'RJ'` para perto das tabelas, escolheu **hash join** para `clientes` e **index nested loop** pela chave primária de `produtos`.

### Índice: antes e depois

<img src="docs/benchmark.jpg" alt="Benchmark com e sem índice" width="920" />

A aba de benchmark do playground roda a mesma consulta **sem** e **com** índice: de 50.000 linhas lidas para 5, cerca de **150× mais rápido**.

## 🧪 Como foi testado

### Teste diferencial contra o SQLite

A técnica usada para testar bancos de dados de verdade: [`scripts/fuzz_sqlite.py`](scripts/fuzz_sqlite.py) **gera consultas SQL aleatórias** (filtros aninhados, `JOIN`s, agregações, `CASE`, `LIKE`, `NULL`s por toda parte…), executa no **SQLite real** e salva as respostas. Depois, o CapivaraDB executa as mesmas consultas e precisa dar **exatamente** o mesmo resultado.

Tudo roda duas vezes, **com e sem índices**, e com árvores B+ de **ordem 4**, o que deixa a árvore alta e força divisões e fusões de nós o tempo todo.

| Campanha | Consultas | Escritas (estado comparado após cada uma) | Resultado |
|---|---|---|---|
| semente 2026 (no repositório, roda no CI) | 1.500 | 300 | ✅ 100% idêntico |
| sementes 1, 77 e 4242 | 12.000 | 2.400 | ✅ 100% idêntico |

O fuzzer encontrou **4 bugs reais** durante o desenvolvimento, que viraram correções:

1. Uma busca por intervalo no índice (`a < 11`) incluía linhas com `NULL`, porque o `NULL` é o menor valor na árvore, mas `NULL < 11` não é verdadeiro.
2. O `rowid` automático não reaproveitava "maior id + 1" depois de um `DELETE`, como o SQLite faz.
3. Duas condições na mesma coluna (`x > 0` no `ON` e `x > 9` no `WHERE`) eram fundidas com o limite errado.
4. Um `INSERT` com chave primária explícita repetida não era barrado. Esse foi pego pelos testes unitários.

```bash
npm run fuzz           # gera 1.500 consultas novas no SQLite e compara (precisa de Python 3)
npm run differential   # compara com as respostas salvas
```

### Testes unitários (31)

- **Árvore B+**: 15 mil operações aleatórias por ordem (3, 4, 7, 64) comparadas com um `Map`, com **verificação de todas as invariantes**: ordem das chaves, ocupação mínima dos nós, folhas na mesma profundidade e lista encadeada completa
- **Motor**: `JOIN`s, agregação vazia, lógica de três valores, escolhas do otimizador, restrições, atomicidade, transações, problema do Halloween, persistência
- **Erros**: sugestões de nomes, ambiguidade de colunas, agregação no `WHERE`, posição do erro de sintaxe

## 💬 Erros que ajudam

<img src="docs/erro.jpg" alt="Erro de sintaxe com sugestão" width="820" />

```
Erro: A coluna 'cidde' não existe
💡 Você quis dizer 'cidade'?

Erro: A coluna 'id' é ambígua (existe em c e p)
💡 Escreva c.id para indicar qual

Erro: A função de agregação COUNT() não pode ser usada aqui
💡 Agregações só valem em SELECT e HAVING, não em WHERE. Para filtrar por agregado, use HAVING
```

## 🚀 Usando

Só precisa do [Node.js](https://nodejs.org) 18+. Não tem nada para instalar.

```bash
npm start                                # playground em http://localhost:5173
npm test                                 # 31 testes (inclui 1.800 comparações com o SQLite)
node bin/capivara.js                     # terminal interativo (banco em memória)
node bin/capivara.js loja.capivara       # abre/cria um arquivo de banco
node bin/capivara.js loja.capivara -e "SELECT COUNT(*) FROM pedidos"
```

No terminal, `.exemplo` carrega uma loja com 5 mil clientes e 50 mil pedidos, e `.esquema` mostra tabelas, colunas e a altura de cada árvore B+.

Também dá para usar como biblioteca:

```js
import { Database } from './src/database.js';

const db = new Database();
db.exec("CREATE TABLE t (id INTEGER PRIMARY KEY, nome TEXT); INSERT INTO t (nome) VALUES ('capivara')");
db.query('SELECT * FROM t'); // → [{ id: 1, nome: 'capivara' }]
```

## ⚖️ Limitações conhecidas

O objetivo é ser didático e correto, não substituir o SQLite:

- Os dados ficam em memória. A persistência no terminal é um snapshot JSON, sem *write-ahead log* nem páginas em disco
- Sem subconsultas, `UNION`, *window functions*, chaves estrangeiras ou índices compostos
- Um único usuário (sem controle de concorrência / MVCC)
- Números são `double` do JavaScript (sem distinção entre `2` e `2.0`)

## 📚 Referências

- Graefe, G. (1994). *Volcano — An Extensible and Parallel Query Evaluation System*
- Comer, D. (1979). *The Ubiquitous B-Tree*. ACM Computing Surveys
- Selinger, P. et al. (1979). *Access Path Selection in a Relational Database Management System*
- [SQLite: Query Optimizer Overview](https://www.sqlite.org/optoverview.html) e [SQLite testing](https://www.sqlite.org/testing.html)
- Pratt, V. (1973). *Top Down Operator Precedence*

## 📄 Licença

[MIT](LICENSE)
