// Small TOML parser covering what Smart Naming needs: tables, arrays of tables,
// strings (basic, literal, multi-line), numbers, booleans, arrays and inline tables.
// Throws TomlError with a 1-based line number on invalid input.

export class TomlError extends Error {
  constructor(message, line) {
    super(line ? `Line ${line}: ${message}` : message);
    this.name = 'TomlError';
    this.line = line;
  }
}

export function parseToml(src) {
  const root = {};
  let table = root;
  let i = 0;
  let line = 1;
  const n = src.length;

  const err = (m) => { throw new TomlError(m, line); };

  function skipWs() { while (i < n && (src[i] === ' ' || src[i] === '\t')) i++; }
  function skipComment() { if (src[i] === '#') while (i < n && src[i] !== '\n') i++; }
  function skipWsNl() {
    for (;;) {
      skipWs();
      skipComment();
      if (src[i] === '\r' && src[i + 1] === '\n') { i += 2; line++; continue; }
      if (src[i] === '\n') { i++; line++; continue; }
      break;
    }
  }
  function expectEol() {
    skipWs(); skipComment();
    if (i >= n) return;
    if (src[i] === '\r' && src[i + 1] === '\n') { i += 2; line++; return; }
    if (src[i] === '\n') { i++; line++; return; }
    err(`Unexpected character "${src[i]}" after value`);
  }

  function parseBareOrQuotedKey() {
    skipWs();
    if (src[i] === '"') return parseBasicString();
    if (src[i] === "'") return parseLiteralString();
    const start = i;
    while (i < n && /[A-Za-z0-9_-]/.test(src[i])) i++;
    if (start === i) err('Expected a key');
    return src.slice(start, i);
  }

  function parseKeyPath() {
    const parts = [parseBareOrQuotedKey()];
    skipWs();
    while (src[i] === '.') { i++; parts.push(parseBareOrQuotedKey()); skipWs(); }
    return parts;
  }

  function parseEscape() {
    const c = src[i++];
    switch (c) {
      case 'b': return '\b';
      case 't': return '\t';
      case 'n': return '\n';
      case 'f': return '\f';
      case 'r': return '\r';
      case '"': return '"';
      case '\\': return '\\';
      case 'e': return '\x1b';
      case 'u': case 'U': {
        const len = c === 'u' ? 4 : 8;
        const hex = src.slice(i, i + len);
        if (!/^[0-9a-fA-F]+$/.test(hex) || hex.length !== len) err('Invalid unicode escape');
        i += len;
        return String.fromCodePoint(parseInt(hex, 16));
      }
      default: err(`Invalid escape "\\${c}"`);
    }
    return '';
  }

  function parseBasicString() {
    if (src.startsWith('"""', i)) {
      i += 3;
      if (src[i] === '\n') { i++; line++; } else if (src[i] === '\r' && src[i + 1] === '\n') { i += 2; line++; }
      let out = '';
      for (;;) {
        if (i >= n) err('Unterminated multi-line string');
        if (src.startsWith('"""', i)) {
          // Up to two extra quotes right before the closing delimiter belong to the content.
          let q = 3;
          while (src[i + q] === '"' && q < 5) q++;
          out += '"'.repeat(q - 3);
          i += q;
          return out;
        }
        const c = src[i];
        if (c === '\\') {
          i++;
          if (src[i] === '\n' || src[i] === '\r' || src[i] === ' ' || src[i] === '\t') {
            // Line-ending backslash: trim whitespace/newlines.
            while (i < n && /[\s]/.test(src[i])) { if (src[i] === '\n') line++; i++; }
            continue;
          }
          out += parseEscape();
          continue;
        }
        if (c === '\n') line++;
        out += c; i++;
      }
    }
    i++;
    let out = '';
    for (;;) {
      if (i >= n || src[i] === '\n') err('Unterminated string');
      const c = src[i];
      if (c === '"') { i++; return out; }
      if (c === '\\') { i++; out += parseEscape(); continue; }
      out += c; i++;
    }
  }

  function parseLiteralString() {
    if (src.startsWith("'''", i)) {
      i += 3;
      if (src[i] === '\n') { i++; line++; } else if (src[i] === '\r' && src[i + 1] === '\n') { i += 2; line++; }
      const end = src.indexOf("'''", i);
      if (end < 0) err('Unterminated multi-line literal string');
      let s = src.slice(i, end);
      i = end + 3;
      while (src[i] === "'") { s += "'"; i++; }
      line += (s.match(/\n/g) || []).length;
      return s;
    }
    i++;
    const start = i;
    while (i < n && src[i] !== "'" && src[i] !== '\n') i++;
    if (src[i] !== "'") err('Unterminated literal string');
    const s = src.slice(start, i);
    i++;
    return s;
  }

  function parseArray() {
    i++; // [
    const out = [];
    for (;;) {
      skipWsNl();
      if (src[i] === ']') { i++; return out; }
      out.push(parseValue());
      skipWsNl();
      if (src[i] === ',') { i++; continue; }
      if (src[i] === ']') { i++; return out; }
      err('Expected "," or "]" in array');
    }
  }

  function parseInlineTable() {
    i++; // {
    const out = {};
    skipWs();
    if (src[i] === '}') { i++; return out; }
    for (;;) {
      skipWs();
      const path = parseKeyPath();
      skipWs();
      if (src[i] !== '=') err('Expected "=" in inline table');
      i++;
      skipWs();
      setPath(out, path, parseValue());
      skipWs();
      if (src[i] === ',') { i++; continue; }
      if (src[i] === '}') { i++; return out; }
      err('Expected "," or "}" in inline table');
    }
  }

  function parseValue() {
    skipWs();
    const c = src[i];
    if (c === '"') return parseBasicString();
    if (c === "'") return parseLiteralString();
    if (c === '[') return parseArray();
    if (c === '{') return parseInlineTable();
    if (src.startsWith('true', i) && !/[A-Za-z0-9_]/.test(src[i + 4] || '')) { i += 4; return true; }
    if (src.startsWith('false', i) && !/[A-Za-z0-9_]/.test(src[i + 5] || '')) { i += 5; return false; }
    const m = /^[+-]?(inf|nan|0x[0-9a-fA-F_]+|0o[0-7_]+|0b[01_]+|[0-9_]+(\.[0-9_]+)?([eE][+-]?[0-9_]+)?)/.exec(src.slice(i, i + 64));
    if (m) {
      i += m[0].length;
      const t = m[0].replace(/_/g, '');
      if (/inf$/.test(t)) return t.startsWith('-') ? -Infinity : Infinity;
      if (/nan$/.test(t)) return NaN;
      if (/^[+-]?0x/i.test(t)) return parseInt(t.replace(/0x/i, ''), 16) * (t.startsWith('-') ? -1 : 1);
      if (/^[+-]?0o/i.test(t)) return parseInt(t.replace(/0o/i, ''), 8);
      if (/^[+-]?0b/i.test(t)) return parseInt(t.replace(/0b/i, ''), 2);
      return Number(t);
    }
    err(`Invalid value starting with "${c ?? 'end of file'}"`);
    return null;
  }

  function setPath(obj, path, value) {
    let o = obj;
    for (let k = 0; k < path.length - 1; k++) {
      const p = path[k];
      if (o[p] == null) o[p] = {};
      else if (typeof o[p] !== 'object' || Array.isArray(o[p])) err(`Key "${p}" is not a table`);
      o = o[p];
    }
    const last = path[path.length - 1];
    if (Object.prototype.hasOwnProperty.call(o, last)) err(`Duplicate key "${last}"`);
    o[last] = value;
  }

  function getTable(path, isArray) {
    let o = root;
    for (let k = 0; k < path.length; k++) {
      const p = path[k];
      const lastPart = k === path.length - 1;
      if (lastPart && isArray) {
        if (o[p] == null) o[p] = [];
        if (!Array.isArray(o[p])) err(`Key "${p}" is not an array of tables`);
        const t = {};
        o[p].push(t);
        return t;
      }
      if (o[p] == null) o[p] = {};
      let next = o[p];
      if (Array.isArray(next)) next = next[next.length - 1];
      if (typeof next !== 'object' || next === null) err(`Key "${p}" is not a table`);
      o = next;
    }
    return o;
  }

  while (i < n) {
    skipWsNl();
    if (i >= n) break;
    if (src[i] === '[') {
      const isArray = src[i + 1] === '[';
      i += isArray ? 2 : 1;
      const path = parseKeyPath();
      skipWs();
      if (isArray) { if (!src.startsWith(']]', i)) err('Expected "]]"'); i += 2; } else { if (src[i] !== ']') err('Expected "]"'); i++; }
      table = getTable(path, isArray);
      expectEol();
      continue;
    }
    const path = parseKeyPath();
    skipWs();
    if (src[i] !== '=') err('Expected "=" after key');
    i++;
    skipWs();
    const v = parseValue();
    setPath(table, path, v);
    expectEol();
  }
  return root;
}
