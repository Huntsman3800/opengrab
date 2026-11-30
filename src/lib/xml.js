// Minimal, forgiving XML parser. Works in service workers (no DOMParser there).
// Produces a tree of { name, local, attrs, children, text } nodes.

const ENTITIES = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'" };

export function decodeEntities(s) {
  if (!s || s.indexOf('&') < 0) return s;
  return s.replace(/&(#x[0-9a-f]+|#\d+|[a-z]+);/gi, (m, e) => {
    if (e[0] === '#') {
      const code = e[1] === 'x' || e[1] === 'X' ? parseInt(e.slice(2), 16) : parseInt(e.slice(1), 10);
      try { return String.fromCodePoint(code); } catch { return m; }
    }
    return ENTITIES[e.toLowerCase()] ?? m;
  });
}

export class XmlNode {
  constructor(name, attrs = {}) {
    this.name = name;
    const i = name.indexOf(':');
    this.local = i >= 0 ? name.slice(i + 1) : name;
    this.attrs = attrs;
    this.children = [];
    this.text = '';
    this.parent = null;
  }

  attr(name) {
    if (name in this.attrs) return this.attrs[name];
    // Fall back to namespace-insensitive lookup ("cenc:default_KID" vs "default_KID").
    for (const k of Object.keys(this.attrs)) {
      const i = k.indexOf(':');
      if (i >= 0 && k.slice(i + 1) === name) return this.attrs[k];
    }
    return undefined;
  }

  /** Direct children with the given local name. */
  all(local) { return this.children.filter((c) => c.local === local); }

  /** First direct child with the given local name. */
  one(local) { return this.children.find((c) => c.local === local) ?? null; }

  /** All descendants with the given local name. */
  deep(local, out = []) {
    for (const c of this.children) {
      if (c.local === local) out.push(c);
      c.deep(local, out);
    }
    return out;
  }

  textContent() {
    let s = this.text;
    for (const c of this.children) s += c.textContent();
    return s;
  }
}

export function parseXml(src) {
  const root = new XmlNode('#document');
  let cur = root;
  let i = 0;
  const n = src.length;
  // Strip BOM.
  if (src.charCodeAt(0) === 0xfeff) i = 1;

  while (i < n) {
    const lt = src.indexOf('<', i);
    if (lt < 0) { cur.text += decodeEntities(src.slice(i)); break; }
    if (lt > i) cur.text += decodeEntities(src.slice(i, lt));
    i = lt;
    if (src.startsWith('<!--', i)) {
      const end = src.indexOf('-->', i + 4);
      i = end < 0 ? n : end + 3;
    } else if (src.startsWith('<![CDATA[', i)) {
      const end = src.indexOf(']]>', i + 9);
      cur.text += src.slice(i + 9, end < 0 ? n : end);
      i = end < 0 ? n : end + 3;
    } else if (src.startsWith('<?', i)) {
      const end = src.indexOf('?>', i + 2);
      i = end < 0 ? n : end + 2;
    } else if (src.startsWith('<!', i)) {
      // DOCTYPE or other declaration; skip (including a simple internal subset).
      let depth = 0; let j = i + 2;
      for (; j < n; j++) {
        const ch = src[j];
        if (ch === '[') depth++;
        else if (ch === ']') depth--;
        else if (ch === '>' && depth <= 0) break;
      }
      i = j + 1;
    } else if (src[i + 1] === '/') {
      const end = src.indexOf('>', i);
      const name = src.slice(i + 2, end < 0 ? n : end).trim();
      // Pop up to the matching element (tolerates mismatched tags).
      let node = cur;
      while (node && node !== root && node.name !== name) node = node.parent;
      if (node && node !== root) cur = node.parent;
      i = end < 0 ? n : end + 1;
    } else {
      // Start tag.
      let j = i + 1;
      while (j < n && !/[\s/>]/.test(src[j])) j++;
      const name = src.slice(i + 1, j);
      const attrs = {};
      let selfClose = false;
      while (j < n) {
        while (j < n && /\s/.test(src[j])) j++;
        if (src[j] === '>') { j++; break; }
        if (src[j] === '/' && src[j + 1] === '>') { selfClose = true; j += 2; break; }
        let k = j;
        while (k < n && !/[\s=/>]/.test(src[k])) k++;
        const an = src.slice(j, k);
        j = k;
        while (j < n && /\s/.test(src[j])) j++;
        if (src[j] === '=') {
          j++;
          while (j < n && /\s/.test(src[j])) j++;
          const q = src[j];
          if (q === '"' || q === "'") {
            const end = src.indexOf(q, j + 1);
            attrs[an] = decodeEntities(src.slice(j + 1, end < 0 ? n : end));
            j = end < 0 ? n : end + 1;
          } else {
            let e = j;
            while (e < n && !/[\s>]/.test(src[e])) e++;
            attrs[an] = decodeEntities(src.slice(j, e));
            j = e;
          }
        } else if (an) {
          attrs[an] = '';
        } else {
          j++; // Unexpected character; skip it.
        }
      }
      const node = new XmlNode(name, attrs);
      node.parent = cur;
      cur.children.push(node);
      if (!selfClose) cur = node;
      i = j;
    }
  }
  return root;
}
