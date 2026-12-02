#!/usr/bin/env node
// Terminal interativo do CapivaraDB.
//   node bin/capivara.js                 banco em memória
//   node bin/capivara.js loja.capivara   abre/cria um arquivo (salvo a cada alteração)
//   node bin/capivara.js -e "SQL"        executa e sai
import { readFileSync, writeFileSync, existsSync } from 'node:fs';
import { createInterface } from 'node:readline';
import { Database } from '../src/database.js';
import { loadSample } from '../src/sample.js';
import { display } from '../src/values.js';
import { DBError } from '../src/errors.js';

const color = process.stdout.isTTY && !process.env.NO_COLOR;
const c = (code) => (s) => (color ? `\x1b[${code}m${s}\x1b[0m` : String(s));
const dim = c('2'), green = c('32'), red = c('31'), yellow = c('33'), bold = c('1'), cyan = c('36');

const args = process.argv.slice(2);
const eIdx = args.indexOf('-e');
const oneShot = eIdx >= 0 ? args[eIdx + 1] : null;
const file = args.find((a, i) => !a.startsWith('-') && (eIdx < 0 || i !== eIdx + 1)) ?? null;

let db = new Database();
if (file && existsSync(file)) {
  db = Database.fromJSON(JSON.parse(readFileSync(file, 'utf8')));
}
const save = () => { if (file) writeFileSync(file, JSON.stringify(db.toJSON())); };

function table(columns, rows, max = 60) {
  const shown = rows.slice(0, max).map((r) => r.map(display));
  const widths = columns.map((h, i) => Math.min(40, Math.max([...h].length, ...shown.map((r) => [...r[i]].length))));
  const cut = (s, w) => ([...s].length > w ? `${[...s].slice(0, w - 1).join('')}…` : s);
  const line = (cells, f = (x) => x) => `│ ${cells.map((s, i) => f(cut(s, widths[i]).padEnd(widths[i]))).join(' │ ')} │`;
  const sep = (l, m, r) => `${l}${widths.map((w) => '─'.repeat(w + 2)).join(m)}${r}`;
  const out = [sep('┌', '┬', '┐'), line(columns, bold), sep('├', '┼', '┤'), ...shown.map((r) => line(r, (s) => (s.trim() === 'NULL' ? dim(s) : s))), sep('└', '┴', '┘')];
  if (rows.length > max) out.push(dim(`… mais ${rows.length - max} linhas`));
  return out.join('\n');
}

function exec(sql) {
  try {
    const results = db.exec(sql);
    for (const r of results) {
      if (r.type === 'rows') {
        console.log(table(r.columns, r.rows));
        console.log(dim(`${r.rows.length} linha(s) · ${r.ms.toFixed(2)} ms · ${r.stats.rowsScanned} lidas · ${r.stats.indexLookups} buscas em índice`));
      } else if (r.type === 'explain') {
        console.log(cyan(r.rows.map((x) => x[0]).join('\n')));
      } else console.log(green(`✔ ${r.message}`));
    }
    if (results.some((r) => r.type === 'ok') && !db.inTransaction) save();
  } catch (err) {
    console.log(red(err instanceof DBError ? err.format(err.pos != null ? sql : err.sql) : `Erro interno: ${err.stack}`));
    return false;
  }
  return true;
}

if (oneShot) process.exit(exec(oneShot) ? 0 : 1);

const HELP = `${bold('Comandos especiais')}
  .tabelas            lista as tabelas
  .esquema [tabela]   mostra colunas e índices
  .exemplo            carrega a loja de exemplo (5 mil clientes, 50 mil pedidos)
  .salvar arquivo     salva o banco num arquivo
  .ajuda              esta ajuda
  .sair               sai
Termine cada comando SQL com ${bold(';')}  (pode ocupar várias linhas)`;

console.log(`${bold('🦫 CapivaraDB')} ${dim(`— ${file ? `arquivo ${file}` : 'banco em memória'} · digite .ajuda`)}`);
const rl = createInterface({ input: process.stdin, output: process.stdout, prompt: green('capivara> ') });
let buffer = '';
rl.prompt();
rl.on('line', (line) => {
  const t = line.trim();
  if (!buffer && t.startsWith('.')) {
    const [cmd, arg] = t.split(/\s+/);
    if (cmd === '.sair' || cmd === '.exit' || cmd === '.quit') { rl.close(); return; }
    else if (cmd === '.ajuda' || cmd === '.help') console.log(HELP);
    else if (cmd === '.tabelas' || cmd === '.tables') {
      const s = db.schema();
      console.log(s.length ? s.map((x) => `${bold(x.name)} ${dim(`(${x.rows} linhas)`)}`).join('\n') : dim('nenhuma tabela'));
    } else if (cmd === '.esquema' || cmd === '.schema') {
      for (const t2 of db.schema().filter((x) => !arg || x.name.toLowerCase() === arg.toLowerCase())) {
        console.log(bold(t2.name));
        for (const col of t2.columns) console.log(`  ${col.pk ? yellow('🔑 ') : '   '}${col.name} ${dim(col.type)}${col.notNull ? dim(' NOT NULL') : ''}${col.unique ? dim(' UNIQUE') : ''}`);
        for (const ix of t2.indexes) console.log(dim(`  ⚡ índice ${ix.name} (${ix.column}) · árvore B+ altura ${ix.height}`));
      }
    } else if (cmd === '.exemplo') {
      const t0 = performance.now();
      const info = loadSample(db);
      save();
      console.log(green(`✔ ${info.clientes} clientes, ${info.produtos} produtos e ${info.pedidos} pedidos em ${Math.round(performance.now() - t0)} ms`));
    } else if (cmd === '.salvar') {
      if (!arg) console.log(red('Uso: .salvar arquivo'));
      else { writeFileSync(arg, JSON.stringify(db.toJSON())); console.log(green(`✔ salvo em ${arg}`)); }
    } else console.log(red(`Comando desconhecido ${cmd}. Digite .ajuda`));
    rl.prompt();
    return;
  }
  buffer += `${line}\n`;
  if (!buffer.trim().endsWith(';')) { rl.setPrompt(dim('     ...> ')); rl.prompt(); return; }
  exec(buffer);
  buffer = '';
  rl.setPrompt(green('capivara> '));
  rl.prompt();
});
rl.on('close', () => { console.log(dim('\naté mais! 🦫')); process.exit(0); });
