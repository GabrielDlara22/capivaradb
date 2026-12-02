// Dados de exemplo: uma loja online brasileira (determinístico — sempre os mesmos dados).

const NOMES = ['Ana', 'Bruno', 'Carla', 'Diego', 'Eduarda', 'Felipe', 'Gabriela', 'Henrique', 'Isabela', 'João', 'Karina', 'Lucas', 'Mariana', 'Nicolas', 'Olívia', 'Pedro', 'Rafaela', 'Samuel', 'Tatiane', 'Vinícius', 'Yasmin', 'Gabriel', 'Larissa', 'Mateus', 'Beatriz', 'Thiago', 'Juliana', 'Rodrigo', 'Camila', 'Gustavo'];
const SOBRENOMES = ['Silva', 'Santos', 'Oliveira', 'Souza', 'Lima', 'Pereira', 'Costa', 'Rodrigues', 'Almeida', 'Nascimento', 'Carvalho', 'Araújo', 'Ribeiro', 'Martins', 'Rocha', 'Lara', 'Barbosa', 'Gomes', 'Freitas', 'Moura'];
const CIDADES = [
  ['São Paulo', 'SP', 30], ['Campinas', 'SP', 6], ['Santos', 'SP', 3], ['Rio de Janeiro', 'RJ', 14], ['Niterói', 'RJ', 3],
  ['Belo Horizonte', 'MG', 9], ['Uberlândia', 'MG', 3], ['Curitiba', 'PR', 7], ['Londrina', 'PR', 2], ['Porto Alegre', 'RS', 6],
  ['Florianópolis', 'SC', 4], ['Salvador', 'BA', 7], ['Recife', 'PE', 6], ['Fortaleza', 'CE', 6], ['Brasília', 'DF', 6],
  ['Goiânia', 'GO', 4], ['Manaus', 'AM', 4], ['Belém', 'PA', 3], ['Natal', 'RN', 2], ['Vitória', 'ES', 2],
];
const PRODUTOS = {
  Eletrônicos: [['Fone Bluetooth', 199.9], ['Smartwatch', 899], ['Caixa de Som', 349.9], ['Carregador Rápido', 89.9], ['Mouse Gamer', 159.9], ['Teclado Mecânico', 429], ['Monitor 27"', 1699], ['Webcam Full HD', 249.9], ['SSD 1TB', 469.9], ['Notebook', 4299]],
  Casa: [['Cafeteira', 279.9], ['Air Fryer', 499], ['Liquidificador', 189.9], ['Aspirador Robô', 1299], ['Jogo de Panelas', 359.9], ['Luminária LED', 99.9], ['Ventilador', 219.9], ['Organizador', 49.9]],
  Livros: [['Algoritmos', 129.9], ['Código Limpo', 89.9], ['Banco de Dados', 149.9], ['Ficção Científica', 59.9], ['Romance Nacional', 44.9], ['HQ Edição Especial', 79.9]],
  Esporte: [['Tênis de Corrida', 399.9], ['Bicicleta', 1899], ['Halteres 10kg', 179.9], ['Tapete de Yoga', 89.9], ['Garrafa Térmica', 69.9], ['Bola de Futebol', 129.9]],
  Moda: [['Camiseta Básica', 49.9], ['Jaqueta Jeans', 249.9], ['Mochila', 199.9], ['Óculos de Sol', 159.9], ['Relógio Analógico', 299.9], ['Boné', 59.9]],
  Games: [['Console', 3999], ['Controle Sem Fio', 399], ['Jogo de Aventura', 299], ['Headset Gamer', 349], ['Cadeira Gamer', 1499]],
};
const STATUS = [['entregue', 70], ['enviado', 12], ['pago', 8], ['cancelado', 6], ['novo', 4]];

function rng(seed) {
  return () => {
    seed |= 0; seed = (seed + 0x6d2b79f5) | 0;
    let t = Math.imul(seed ^ (seed >>> 15), 1 | seed);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}
const weighted = (rand, items) => {
  const total = items.reduce((a, it) => a + it[it.length - 1], 0);
  let r = rand() * total;
  for (const it of items) { r -= it[it.length - 1]; if (r <= 0) return it; }
  return items[items.length - 1];
};

export const SAMPLE_SCHEMA = `
CREATE TABLE clientes (
  id INTEGER PRIMARY KEY,
  nome TEXT NOT NULL,
  email TEXT UNIQUE,
  cidade TEXT,
  estado TEXT,
  criado_em TEXT
);
CREATE TABLE produtos (
  id INTEGER PRIMARY KEY,
  nome TEXT NOT NULL,
  categoria TEXT,
  preco REAL
);
CREATE TABLE pedidos (
  id INTEGER PRIMARY KEY,
  cliente_id INTEGER,
  produto_id INTEGER,
  quantidade INTEGER,
  valor REAL,
  status TEXT,
  data TEXT
);`;

/** Carrega a loja de exemplo. Insere direto nas tabelas (bem mais rápido que parsear SQL). */
export function loadSample(db, { clientes = 5000, pedidos = 50000, seed = 7 } = {}) {
  const rand = rng(seed);
  db.exec(SAMPLE_SCHEMA);
  const tc = db.table('clientes'), tp = db.table('produtos'), to = db.table('pedidos');

  for (let i = 1; i <= clientes; i++) {
    const nome = `${NOMES[Math.floor(rand() * NOMES.length)]} ${SOBRENOMES[Math.floor(rand() * SOBRENOMES.length)]}`;
    const [cidade, estado] = weighted(rand, CIDADES);
    const email = `${nome.toLowerCase().normalize('NFD').replace(/[̀-ͯ]/g, '').replace(' ', '.')}${i}@email.com`;
    const d = new Date(Date.UTC(2022, 0, 1) + Math.floor(rand() * 1000) * 86400000).toISOString().slice(0, 10);
    tc.insert([i, nome, email, cidade, estado, d]);
  }
  let pid = 0;
  const catalog = [];
  for (const [categoria, items] of Object.entries(PRODUTOS)) {
    for (const [nome, preco] of items) { tp.insert([++pid, nome, categoria, preco]); catalog.push([pid, preco]); }
  }
  for (let i = 1; i <= pedidos; i++) {
    // clientes "fiéis" compram mais (distribuição enviesada, como na vida real)
    const cliente = 1 + Math.floor(clientes * rand() ** 1.6);
    const [produto, preco] = catalog[Math.floor(rand() * catalog.length)];
    const qtd = rand() < 0.8 ? 1 : 2 + Math.floor(rand() * 3);
    const [status] = weighted(rand, STATUS);
    const d = new Date(Date.UTC(2024, 0, 1) + Math.floor(rand() * 700) * 86400000).toISOString().slice(0, 10);
    to.insert([i, cliente, produto, qtd, Math.round(preco * qtd * 100) / 100, status, d]);
  }
  return { clientes, produtos: pid, pedidos };
}

export const EXAMPLES = [
  {
    title: '👋 Primeira consulta',
    sql: `-- Bem-vindo ao CapivaraDB! Ctrl+Enter executa.
SELECT nome, cidade, estado
FROM clientes
WHERE estado = 'SP'
ORDER BY nome
LIMIT 10;`,
  },
  {
    title: '🏆 Top clientes (JOIN + GROUP BY)',
    sql: `SELECT c.nome, c.cidade,
       COUNT(*) AS pedidos,
       ROUND(SUM(p.valor), 2) AS total_gasto
FROM clientes c
JOIN pedidos p ON p.cliente_id = c.id
WHERE p.status != 'cancelado'
GROUP BY c.id
ORDER BY total_gasto DESC
LIMIT 10;`,
  },
  {
    title: '📦 Vendas por categoria',
    sql: `SELECT pr.categoria,
       COUNT(*) AS vendas,
       SUM(p.quantidade) AS itens,
       ROUND(AVG(p.valor), 2) AS ticket_medio
FROM pedidos p
JOIN produtos pr ON pr.id = p.produto_id
GROUP BY pr.categoria
HAVING COUNT(*) > 1000
ORDER BY vendas DESC;`,
  },
  {
    title: '🗺️ Faturamento por estado',
    sql: `SELECT c.estado,
       COUNT(DISTINCT c.id) AS clientes,
       ROUND(SUM(p.valor)) AS faturamento,
       CASE WHEN SUM(p.valor) > 1000000 THEN '🔥 forte' ELSE 'em crescimento' END AS situacao
FROM clientes c
LEFT JOIN pedidos p ON p.cliente_id = c.id
GROUP BY c.estado
ORDER BY faturamento DESC;`,
  },
  {
    title: '⚡ Índice: antes e depois',
    sql: `-- 1) Rode assim: o banco lê os 50 mil pedidos (SeqScan).
-- 2) Depois rode: CREATE INDEX ix_pedidos_cliente ON pedidos (cliente_id);
-- 3) Rode de novo e compare "linhas lidas" e o plano!
SELECT * FROM pedidos WHERE cliente_id = 4242;`,
  },
  {
    title: '🔍 EXPLAIN de um JOIN',
    sql: `EXPLAIN
SELECT c.nome, pr.nome AS produto, p.valor
FROM pedidos p
JOIN clientes c ON c.id = p.cliente_id
JOIN produtos pr ON pr.id = p.produto_id
WHERE p.valor > 3000 AND c.estado = 'RJ';`,
  },
  {
    title: '💳 Transação com ROLLBACK',
    sql: `BEGIN;
DELETE FROM pedidos WHERE status = 'cancelado';
SELECT COUNT(*) AS restantes FROM pedidos;
ROLLBACK;
SELECT COUNT(*) AS depois_do_rollback FROM pedidos;`,
  },
  {
    title: '🛠️ Criar sua própria tabela',
    sql: `CREATE TABLE tarefas (
  id INTEGER PRIMARY KEY,
  titulo TEXT NOT NULL,
  feita INTEGER DEFAULT 0
);
INSERT INTO tarefas (titulo) VALUES ('Aprender SQL'), ('Entender árvores B+'), ('Postar no LinkedIn');
UPDATE tarefas SET feita = 1 WHERE id = 1;
SELECT * FROM tarefas;`,
  },
];
