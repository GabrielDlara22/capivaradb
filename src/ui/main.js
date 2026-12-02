import { Database } from '../database.js';
import { loadSample, EXAMPLES } from '../sample.js';
import { KEYWORDS } from '../lexer.js';
import { display } from '../values.js';
import { DBError } from '../errors.js';
import { parse } from '../parser.js';

const $ = (s) => document.querySelector(s);
const esc = (s) => String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
const fmtMs = (ms) => (ms < 0.1 ? `${Math.round(ms * 1000)} µs` : ms < 1 ? `${ms.toFixed(2)} ms` : ms < 100 ? `${ms.toFixed(1)} ms` : `${Math.round(ms)} ms`);
const fmtN = (n) => n.toLocaleString('pt-BR');

let db;
let lastPlan = null;

function boot() {
  db = new Database();
  const t0 = performance.now();
  const info = loadSample(db);
  renderSchema();
  setStatus(`dados de exemplo: ${fmtN(info.clientes)} clientes, ${info.produtos} produtos, ${fmtN(info.pedidos)} pedidos · carregados em ${fmtMs(performance.now() - t0)}`, 'ok');
}

// ---------- Editor ----------
const sql = $('#sql');
const FUNCS = new Set(['COUNT', 'SUM', 'AVG', 'MIN', 'MAX', 'UPPER', 'LOWER', 'LENGTH', 'ABS', 'ROUND', 'COALESCE', 'IFNULL', 'NULLIF', 'SUBSTR', 'REPLACE', 'TRIM', 'TYPEOF']);

function highlight(text) {
  return `${text.replace(/(--[^\n]*)|('(?:[^']|'')*'?)|(\b\d+(?:\.\d+)?\b)|([\p{L}_][\p{L}\p{N}_]*)|([<>=!|*+\-/%]+)|([^\p{L}\p{N}_'<>=!|*+\-/%-]+)/gu, (m, com, str, num, word, op) => {
    if (com) return `<span class="t-com">${esc(com)}</span>`;
    if (str) return `<span class="t-str">${esc(str)}</span>`;
    if (num) return `<span class="t-num">${num}</span>`;
    if (word) {
      const up = word.toUpperCase();
      if (KEYWORDS.has(up)) return `<span class="t-kw">${esc(word)}</span>`;
      if (FUNCS.has(up)) return `<span class="t-fn">${esc(word)}</span>`;
      return esc(word);
    }
    if (op) return `<span class="t-op">${esc(op)}</span>`;
    return esc(m);
  })}\n`;
}

let errorLine = null;
function refreshEditor() {
  $('#highlight').innerHTML = highlight(sql.value);
  const n = sql.value.split('\n').length;
  $('#gutter').innerHTML = Array.from({ length: n }, (_, i) => `<div class="${i + 1 === errorLine ? 'err' : ''}">${i + 1}</div>`).join('');
  try { localStorage.setItem('capivara:sql', sql.value); } catch { /* ok */ }
}
sql.addEventListener('input', () => { errorLine = null; refreshEditor(); });
sql.addEventListener('keydown', (e) => {
  if ((e.ctrlKey || e.metaKey) && e.key === 'Enter') { e.preventDefault(); runSQL(); }
  if (e.key === 'Tab') { e.preventDefault(); sql.setRangeText('  ', sql.selectionStart, sql.selectionEnd, 'end'); refreshEditor(); }
});
function setSQL(text) { sql.value = text; errorLine = null; refreshEditor(); }

// ---------- Execução ----------
function setStatus(text, cls = '') {
  const s = $('#status');
  s.textContent = text;
  s.className = `status ${cls}`;
}

function runSQL() {
  const text = sql.value;
  const messages = $('#messages');
  messages.innerHTML = '';
  $('#grid').innerHTML = '';
  errorLine = null;
  const t0 = performance.now();
  let results = [];
  let failed = null;
  // executa comando a comando para mostrar o que deu certo antes de um erro
  try {
    for (const stmt of parse(text)) results.push(db.run(stmt));
  } catch (err) {
    failed = err;
  }
  for (const r of results) {
    if (r.type === 'ok') messages.insertAdjacentHTML('beforeend', `<div class="ok">✔ ${esc(r.message)} <span class="meta">· ${fmtMs(r.ms)}</span></div>`);
  }
  if (failed) {
    const msg = failed instanceof DBError ? failed.format(failed.sql && failed.pos == null ? failed.sql : text) : `Erro interno: ${failed.message}`;
    const html = esc(msg).split('\n').map((l) => (l.startsWith('💡') ? `<span class="hint">${l}</span>` : l)).join('\n');
    messages.insertAdjacentHTML('beforeend', `<div class="err">${html}</div>`);
    if (failed.pos != null) { errorLine = text.slice(0, failed.pos).split('\n').length; refreshEditor(); }
    setStatus('✗ erro', 'err');
    showTab('result');
  } else {
    setStatus(`✓ ${results.length} comando${results.length === 1 ? '' : 's'} · ${fmtMs(performance.now() - t0)}`, 'ok');
  }
  const last = [...results].reverse().find((r) => r.type === 'rows' || r.type === 'explain');
  if (last) {
    renderGrid(last);
    if (last.plan) { lastPlan = last.plan; renderPlan(lastPlan); }
    if (last.type === 'explain') showTab('plan');
  }
  if (results.some((r) => r.type === 'ok')) renderSchema();
}

function renderGrid(r) {
  const MAX = 500;
  const head = r.columns.map((c) => `<th>${esc(c)}</th>`).join('');
  const body = r.rows.slice(0, MAX).map((row) => `<tr>${row.map((v) => {
    if (v === null || v === undefined) return '<td class="null">NULL</td>';
    return `<td class="${typeof v === 'number' ? 'num' : ''}" title="${esc(display(v))}">${esc(display(v))}</td>`;
  }).join('')}</tr>`).join('');
  const s = r.stats;
  const foot = r.type === 'explain' ? '' : `<div class="grid-foot">
      <span><b>${fmtN(r.rows.length)}</b> linha${r.rows.length === 1 ? '' : 's'}${r.rows.length > MAX ? ` (mostrando ${MAX})` : ''}</span>
      <span>⏱ <b>${fmtMs(r.ms)}</b></span>
      ${s ? `<span>📖 linhas lidas: <b>${fmtN(s.rowsScanned)}</b></span><span>🔎 buscas em índice: <b>${fmtN(s.indexLookups)}</b></span>` : ''}
    </div>`;
  $('#grid').innerHTML = `<table><thead><tr>${head}</tr></thead><tbody>${body}</tbody></table>${foot}`;
}

// ---------- Plano visual ----------
const NODE_CLASS = { SeqScan: 'scan', IndexScan: 'index', PrimaryKeyLookup: 'index', PrimaryKeyRange: 'index', HashJoin: 'join', NestedLoopJoin: 'join', IndexNestedLoopJoin: 'join', Aggregate: 'agg' };
const NODE_ICON = { SeqScan: '🐢', IndexScan: '⚡', PrimaryKeyLookup: '🎯', PrimaryKeyRange: '🎯', HashJoin: '#️⃣', NestedLoopJoin: '🔁', IndexNestedLoopJoin: '🔗', Aggregate: 'Σ', Filter: '🧹', Sort: '↕️', Project: '📋', Limit: '✂️', Distinct: '🧬', Update: '✏️', Delete: '🗑️' };

function planHTML(n) {
  const kids = n.children.length ? `<ul>${n.children.map((c) => `<li>${planHTML(c)}</li>`).join('')}</ul>` : '';
  return `<div class="node ${NODE_CLASS[n.op] ?? ''}"><div class="op">${NODE_ICON[n.op] ?? '•'} ${n.op}</div>${n.detail ? `<div class="detail">${esc(n.detail)}</div>` : ''}<div class="est">≈ ${fmtN(n.estRows)} linhas</div></div>${kids}`;
}
function renderPlan(plan) { $('#plan').innerHTML = `<ul><li>${planHTML(plan)}</li></ul>`; }

// ---------- Esquema ----------
function renderSchema() {
  const tables = db.schema();
  $('#schema').innerHTML = `<h2>Tabelas</h2>${tables.map((t) => `
    <div class="tbl">
      <div class="tbl-head" data-table="${esc(t.name)}" title="Clique para consultar"><strong>${esc(t.name)}</strong><span>${fmtN(t.rows)} linhas</span></div>
      <ul class="cols">${t.columns.map((c) => `<li><span>${c.pk ? '<span class="k">🔑 </span>' : ''}${esc(c.name)}</span><em>${c.type}${c.notNull ? ' · NOT NULL' : ''}${c.unique ? ' · UNIQUE' : ''}</em></li>`).join('')}</ul>
      <div class="idx">
        <div><span>🌳 B+ · altura ${t.tree.height}</span><b>${fmtN(t.tree.nodes)} nó${t.tree.nodes === 1 ? "" : "s"}</b></div>
        ${t.indexes.map((ix) => `<div><span title="${esc(ix.name)}">⚡ índice em ${esc(ix.column)}${ix.unique ? ' (único)' : ''}</span><b>altura ${ix.height}</b></div>`).join('')}
      </div>
    </div>`).join('') || '<p class="muted small">Nenhuma tabela.</p>'}`;
  document.querySelectorAll('[data-table]').forEach((el) => el.addEventListener('click', () => {
    setSQL(`SELECT * FROM ${el.dataset.table} LIMIT 50;`);
    runSQL();
  }));
  fillBench(tables);
}

// ---------- Benchmark de índice ----------
function fillBench(tables) {
  const tSel = $('#bench-table'), cSel = $('#bench-col');
  const current = tSel.value || 'pedidos';
  tSel.innerHTML = tables.map((t) => `<option ${t.name === current ? 'selected' : ''}>${esc(t.name)}</option>`).join('');
  const fillCols = () => {
    const t = tables.find((x) => x.name === tSel.value);
    const prev = cSel.value || 'cliente_id';
    cSel.innerHTML = (t?.columns ?? []).filter((c) => !c.rowid).map((c) => `<option ${c.name === prev ? 'selected' : ''}>${esc(c.name)}</option>`).join('');
  };
  tSel.onchange = fillCols;
  fillCols();
}

$('#bench-run').addEventListener('click', () => {
  const table = $('#bench-table').value, col = $('#bench-col').value;
  const raw = $('#bench-value').value.trim();
  const value = /^-?\d+(\.\d+)?$/.test(raw) ? raw : `'${raw.replace(/'/g, "''")}'`;
  const query = `SELECT * FROM ${table} WHERE ${col} = ${value}`;
  const t = db.table(table);
  const existing = [...t.indexes.values()].find((ix) => ix.column.toLowerCase() === col.toLowerCase());
  const measure = () => {
    // repete em lote até somar ~80 ms e tira a média (consultas rápidas ficam abaixo da precisão do relógio)
    db.exec(query); // aquecimento
    let r, n = 0;
    const t0 = performance.now();
    do { r = db.exec(query)[0]; n++; } while (performance.now() - t0 < 80 || n < 3);
    const best = (performance.now() - t0) / n;
    const plan = db.exec(`EXPLAIN ${query}`)[0].rows.map((x) => x[0]).join('\n');
    return { ms: best, rows: r.rows.length, scanned: r.stats.rowsScanned, plan };
  };
  // sem índice
  if (existing && !existing.auto) t.indexes.delete(existing.name);
  const slow = existing?.auto ? null : measure();
  // com índice
  const tmp = `bench_${table}_${col}`;
  if (!t.indexOn(t.columnIndex(col))) db.exec(`CREATE INDEX ${tmp} ON ${table} (${col})`);
  const fast = measure();
  // volta como estava
  if (t.indexes.has(tmp)) t.indexes.delete(tmp);
  if (existing && !existing.auto) t.indexes.set(existing.name, existing);
  renderSchema();

  const out = $('#bench-out');
  if (!slow) { out.innerHTML = '<p class="muted">Essa coluna tem um índice UNIQUE automático; escolha outra.</p>'; return; }
  const speedup = slow.ms / Math.max(fast.ms, 0.001);
  const maxMs = Math.max(slow.ms, fast.ms), maxScan = Math.max(slow.scanned, fast.scanned, 1);
  out.innerHTML = `
    <div class="bench-headline">Com índice: <span>${speedup >= 1.5 ? `${speedup.toFixed(0)}× mais rápido` : 'diferença pequena nesta tabela'}</span> · ${fmtN(slow.scanned)} → ${fmtN(fast.scanned)} linhas lidas</div>
    <div class="muted small"><code>${esc(query)}</code> · ${fmtN(fast.rows)} linha(s) no resultado · média de várias execuções em lote</div>
    <div class="bench-row"><span>🐢 sem índice</span><div class="bar slow"><i data-w="${(slow.ms / maxMs) * 100}"></i></div><b>${fmtMs(slow.ms)}</b></div>
    <div class="bench-row"><span>⚡ com índice</span><div class="bar fast"><i data-w="${Math.max(1, (fast.ms / maxMs) * 100)}"></i></div><b>${fmtMs(fast.ms)}</b></div>
    <div class="bench-row"><span>📖 lidas (sem)</span><div class="bar slow"><i data-w="${(slow.scanned / maxScan) * 100}"></i></div><b>${fmtN(slow.scanned)}</b></div>
    <div class="bench-row"><span>📖 lidas (com)</span><div class="bar fast"><i data-w="${Math.max(0.5, (fast.scanned / maxScan) * 100)}"></i></div><b>${fmtN(fast.scanned)}</b></div>
    <div class="bench-plans"><div><b>Plano sem índice</b><pre>${esc(slow.plan)}</pre></div><div><b>Plano com índice</b><pre>${esc(fast.plan)}</pre></div></div>`;
  requestAnimationFrame(() => out.querySelectorAll('[data-w]').forEach((i) => { i.style.width = `${i.dataset.w}%`; }));
});

// ---------- Abas, exemplos, botões ----------
function showTab(name) {
  document.querySelectorAll('.tab').forEach((t) => t.classList.toggle('active', t.dataset.tab === name));
  document.querySelectorAll('.tab-body').forEach((b) => { b.hidden = b.dataset.body !== name; });
}
document.querySelectorAll('.tab').forEach((t) => t.addEventListener('click', () => showTab(t.dataset.tab)));

const exSel = $('#examples');
EXAMPLES.forEach((ex, i) => exSel.add(new Option(ex.title, i)));
exSel.addEventListener('change', () => {
  if (exSel.value === '') return;
  setSQL(EXAMPLES[Number(exSel.value)].sql);
  exSel.value = '';
  runSQL();
});

$('#run').addEventListener('click', runSQL);
$('#reset').addEventListener('click', () => { boot(); toast('Dados de exemplo recriados 🦫'); });

let toastTimer;
function toast(msg) {
  const t = $('#toast');
  t.textContent = msg;
  t.classList.add('show');
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => t.classList.remove('show'), 2200);
}

// ---------- Início ----------
boot();
let saved = null;
try { saved = localStorage.getItem('capivara:sql'); } catch { /* ok */ }
setSQL(saved || EXAMPLES[1].sql);
runSQL();
window.capivara = { get db() { return db; }, run: runSQL, setSQL };
