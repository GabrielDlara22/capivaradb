// Árvore B+ em memória: todas as chaves ficam ordenadas; os valores só nas folhas;
// as folhas são ligadas entre si para varreduras por intervalo rápidas.
//
// Nó interno: { leaf: false, keys: [k1..kn], children: [c0..cn] }
//   c[i] guarda chaves < keys[i]; c[i+1] guarda chaves >= keys[i]
// Folha:      { leaf: true, keys: [...], values: [...], next: Folha | null }

function bsearch(keys, key, cmp) {
  let lo = 0, hi = keys.length;
  while (lo < hi) {
    const mid = (lo + hi) >> 1;
    if (cmp(keys[mid], key) < 0) lo = mid + 1; else hi = mid;
  }
  return lo; // primeira posição com keys[pos] >= key
}

function childIndex(node, key, cmp) {
  // primeiro filho cujo intervalo pode conter key
  let lo = 0, hi = node.keys.length;
  while (lo < hi) {
    const mid = (lo + hi) >> 1;
    if (cmp(node.keys[mid], key) <= 0) lo = mid + 1; else hi = mid;
  }
  return lo;
}

export class BPlusTree {
  constructor(compare = (a, b) => (a < b ? -1 : a > b ? 1 : 0), order = 64) {
    if (order < 3) throw new Error('A ordem mínima da árvore B+ é 3');
    this.cmp = compare;
    this.order = order; // máximo de chaves por nó
    this.root = { leaf: true, keys: [], values: [], next: null };
    this.size = 0;
  }

  get minKeys() { return Math.ceil(this.order / 2) - 1; }

  findLeaf(key, path = null) {
    let node = this.root;
    while (!node.leaf) {
      const i = childIndex(node, key, this.cmp);
      if (path) path.push([node, i]);
      node = node.children[i];
    }
    return node;
  }

  get(key) {
    const leaf = this.findLeaf(key);
    const i = bsearch(leaf.keys, key, this.cmp);
    return i < leaf.keys.length && this.cmp(leaf.keys[i], key) === 0 ? leaf.values[i] : undefined;
  }

  has(key) { return this.get(key) !== undefined; }

  /** Insere ou substitui. Retorna true se a chave era nova. */
  set(key, value) {
    const path = [];
    const leaf = this.findLeaf(key, path);
    const i = bsearch(leaf.keys, key, this.cmp);
    if (i < leaf.keys.length && this.cmp(leaf.keys[i], key) === 0) {
      leaf.values[i] = value;
      return false;
    }
    leaf.keys.splice(i, 0, key);
    leaf.values.splice(i, 0, value);
    this.size++;
    if (leaf.keys.length > this.order) this.split(leaf, path);
    return true;
  }

  split(node, path) {
    const mid = Math.ceil(node.keys.length / 2);
    let right, up;
    if (node.leaf) {
      right = { leaf: true, keys: node.keys.splice(mid), values: node.values.splice(mid), next: node.next };
      node.next = right;
      up = right.keys[0];
    } else {
      up = node.keys[mid];
      right = { leaf: false, keys: node.keys.splice(mid + 1), children: node.children.splice(mid + 1) };
      node.keys.pop(); // a chave do meio sobe
    }
    if (!path.length) {
      this.root = { leaf: false, keys: [up], children: [node, right] };
      return;
    }
    const [parent, idx] = path.pop();
    parent.keys.splice(idx, 0, up);
    parent.children.splice(idx + 1, 0, right);
    if (parent.keys.length > this.order) this.split(parent, path);
  }

  /** Remove. Retorna o valor removido ou undefined. */
  delete(key) {
    const path = [];
    const leaf = this.findLeaf(key, path);
    const i = bsearch(leaf.keys, key, this.cmp);
    if (i >= leaf.keys.length || this.cmp(leaf.keys[i], key) !== 0) return undefined;
    const value = leaf.values[i];
    leaf.keys.splice(i, 1);
    leaf.values.splice(i, 1);
    this.size--;
    this.rebalance(leaf, path);
    return value;
  }

  rebalance(node, path) {
    if (!path.length) {
      // raiz: se ficou interna com um único filho, a árvore encolhe
      if (!node.leaf && node.keys.length === 0) this.root = node.children[0];
      return;
    }
    if (node.keys.length >= this.minKeys) return;
    const [parent, idx] = path[path.length - 1];
    const left = idx > 0 ? parent.children[idx - 1] : null;
    const right = idx < parent.children.length - 1 ? parent.children[idx + 1] : null;

    // 1) pegar emprestado do irmão esquerdo
    if (left && left.keys.length > this.minKeys) {
      if (node.leaf) {
        node.keys.unshift(left.keys.pop());
        node.values.unshift(left.values.pop());
        parent.keys[idx - 1] = node.keys[0];
      } else {
        node.keys.unshift(parent.keys[idx - 1]);
        parent.keys[idx - 1] = left.keys.pop();
        node.children.unshift(left.children.pop());
      }
      return;
    }
    // 2) pegar emprestado do irmão direito
    if (right && right.keys.length > this.minKeys) {
      if (node.leaf) {
        node.keys.push(right.keys.shift());
        node.values.push(right.values.shift());
        parent.keys[idx] = right.keys[0];
      } else {
        node.keys.push(parent.keys[idx]);
        parent.keys[idx] = right.keys.shift();
        node.children.push(right.children.shift());
      }
      return;
    }
    // 3) fundir com um irmão
    const [a, b, sepIdx] = left ? [left, node, idx - 1] : [node, right, idx];
    if (a.leaf) {
      a.keys.push(...b.keys);
      a.values.push(...b.values);
      a.next = b.next;
    } else {
      a.keys.push(parent.keys[sepIdx], ...b.keys);
      a.children.push(...b.children);
    }
    parent.keys.splice(sepIdx, 1);
    parent.children.splice(sepIdx + 1, 1);
    path.pop();
    this.rebalance(parent, path);
  }

  /** Maior chave da árvore (ou undefined). */
  lastKey() {
    let node = this.root;
    while (!node.leaf) node = node.children[node.children.length - 1];
    return node.keys.length ? node.keys[node.keys.length - 1] : undefined;
  }

  firstLeaf() {
    let node = this.root;
    while (!node.leaf) node = node.children[0];
    return node;
  }

  /**
   * Varre em ordem as chaves no intervalo [lo, hi] (limites opcionais).
   * Gera [chave, valor].
   */
  *range(lo = undefined, hi = undefined, { loInclusive = true, hiInclusive = true } = {}) {
    let leaf, i;
    if (lo === undefined) { leaf = this.firstLeaf(); i = 0; }
    else {
      leaf = this.findLeaf(lo);
      i = bsearch(leaf.keys, lo, this.cmp);
    }
    while (leaf) {
      for (; i < leaf.keys.length; i++) {
        const k = leaf.keys[i];
        if (lo !== undefined && !loInclusive && this.cmp(k, lo) === 0) continue;
        if (hi !== undefined) {
          const c = this.cmp(k, hi);
          if (c > 0 || (c === 0 && !hiInclusive)) return;
        }
        yield [k, leaf.values[i]];
      }
      leaf = leaf.next;
      i = 0;
    }
  }

  *entries() { yield* this.range(); }

  get height() {
    let h = 1, node = this.root;
    while (!node.leaf) { node = node.children[0]; h++; }
    return h;
  }

  /** Estatísticas para o painel e para os testes. */
  stats() {
    let nodes = 0, leaves = 0;
    const walk = (n) => { nodes++; if (n.leaf) leaves++; else n.children.forEach(walk); };
    walk(this.root);
    return { size: this.size, height: this.height, nodes, leaves, order: this.order };
  }

  /** Verifica todas as invariantes (usado nos testes). Lança erro se algo estiver errado. */
  check() {
    const leafDepths = new Set();
    let count = 0;
    const walk = (n, lo, hi, depth, isRoot) => {
      if (!isRoot && n.keys.length < this.minKeys) throw new Error(`nó com ${n.keys.length} chaves (< mínimo ${this.minKeys})`);
      if (n.keys.length > this.order) throw new Error('nó estourado');
      for (let k = 1; k < n.keys.length; k++) if (this.cmp(n.keys[k - 1], n.keys[k]) >= 0) throw new Error('chaves fora de ordem');
      for (const k of n.keys) {
        if (lo !== undefined && this.cmp(k, lo) < 0) throw new Error('chave menor que o limite do pai');
        if (hi !== undefined && this.cmp(k, hi) >= 0) throw new Error('chave maior que o limite do pai');
      }
      if (n.leaf) { leafDepths.add(depth); count += n.keys.length; return; }
      if (n.children.length !== n.keys.length + 1) throw new Error('número de filhos inconsistente');
      n.children.forEach((c, i) => walk(c, i === 0 ? lo : n.keys[i - 1], i === n.keys.length ? hi : n.keys[i], depth + 1, false));
    };
    walk(this.root, undefined, undefined, 0, true);
    if (leafDepths.size > 1) throw new Error('folhas em profundidades diferentes');
    if (count !== this.size) throw new Error(`tamanho inconsistente: ${count} vs ${this.size}`);
    // a lista ligada de folhas percorre tudo em ordem
    let prev, linked = 0;
    for (const [k] of this.range()) {
      if (prev !== undefined && this.cmp(prev, k) >= 0) throw new Error('lista de folhas fora de ordem');
      prev = k; linked++;
    }
    if (linked !== this.size) throw new Error('lista de folhas incompleta');
    return true;
  }
}
