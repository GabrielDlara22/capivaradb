# Como contribuir

Obrigado pelo interesse! 🦫

1. Faça um fork e crie uma branch: `git checkout -b feat/subconsultas`
2. Rode `npm test` e `npm run fuzz`: **nenhuma mudança entra se o teste diferencial contra o SQLite falhar**
3. Recurso novo de SQL? Adicione também ao gerador em `scripts/fuzz_sqlite.py`, para que ele passe a ser comparado com o SQLite
4. Use [Conventional Commits](https://www.conventionalcommits.org/pt-br/)

## Ideias

- Subconsultas (`IN (SELECT …)`, `EXISTS`)
- Índices compostos e *covering indexes*
- `UNION` / `INTERSECT`
- Páginas em disco + write-ahead log
- Estatísticas de histograma para estimar cardinalidade
