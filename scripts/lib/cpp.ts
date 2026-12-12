/**
 * A tiny C preprocessor, just enough to read bldc hwconf headers: #define,
 * #undef, #ifdef/#ifndef/#if/#elif/#else/#endif with defined() and simple
 * arithmetic/logic, and #include "..." resolved against the given files.
 * Anything it cannot evaluate makes the whole file "uncertain" instead of
 * guessing, so the sync reports it and the app treats that hardware as unknown.
 */

export class CppError extends Error {}

export interface CppResult {
  macros: Map<string, string>;
  /** Files that were included, in order. */
  included: string[];
}

function stripComments(src: string): string {
  return src
    .replace(/\/\*[\s\S]*?\*\//g, (m) => m.replace(/[^\n]/g, ' '))
    .replace(/\/\/[^\n]*/g, '')
    .replace(/\\\r?\n/g, ' ');
}

type Tok = { t: 'num'; v: number } | { t: 'id'; v: string } | { t: 'op'; v: string };

function tokenize(s: string): Tok[] {
  const out: Tok[] = [];
  const re = /\s*(?:(0x[0-9a-fA-F]+|\d+(?:\.\d*)?(?:[eE][+-]?\d+)?)[uUlLfF]*|([A-Za-z_]\w*)|(&&|\|\||==|!=|<=|>=|[!()<>+\-*/,]))/y;
  let m: RegExpExecArray | null;
  let i = 0;
  while (i < s.length) {
    re.lastIndex = i;
    m = re.exec(s);
    if (!m) {
      if (/^\s*$/.test(s.slice(i))) break;
      throw new CppError(`cannot tokenize '${s.slice(i)}'`);
    }
    i = re.lastIndex;
    if (m[1] !== undefined) out.push({ t: 'num', v: Number(m[1]) });
    else if (m[2] !== undefined) out.push({ t: 'id', v: m[2] });
    else out.push({ t: 'op', v: m[3]! });
  }
  return out;
}

/** Evaluate a #if expression. Unknown identifiers are 0, as in C. */
export function evalCondition(expr: string, macros: Map<string, string>, depth = 0): number {
  if (depth > 20) throw new CppError('macro recursion');
  const toks = tokenize(expr);
  let p = 0;
  const peek = () => toks[p];
  const isOp = (v: string) => peek()?.t === 'op' && peek()!.v === v;
  const expect = (v: string) => {
    if (!isOp(v)) throw new CppError(`expected '${v}' in '${expr}'`);
    p++;
  };
  const primary = (): number => {
    const t = peek();
    if (!t) throw new CppError(`unexpected end of '${expr}'`);
    p++;
    if (t.t === 'num') return t.v;
    if (t.t === 'op' && t.v === '(') { const v = or(); expect(')'); return v; }
    if (t.t === 'op' && t.v === '!') return primary() ? 0 : 1;
    if (t.t === 'op' && t.v === '-') return -primary();
    if (t.t === 'id' && t.v === 'defined') {
      const paren = isOp('(');
      if (paren) p++;
      const id = peek();
      if (!id || id.t !== 'id') throw new CppError(`bad defined() in '${expr}'`);
      p++;
      if (paren) expect(')');
      return macros.has(id.v) ? 1 : 0;
    }
    if (t.t === 'id') {
      const body = macros.get(t.v);
      if (body === undefined || body.trim() === '') return 0;
      return evalCondition(body, macros, depth + 1);
    }
    throw new CppError(`unexpected '${t.v}' in '${expr}'`);
  };
  const bin = (next: () => number, ops: Record<string, (a: number, b: number) => number>) => (): number => {
    let v = next();
    while (peek()?.t === 'op' && ops[peek()!.v]) {
      const op = ops[(toks[p++] as { v: string }).v]!;
      v = op(v, next());
    }
    return v;
  };
  const mul = bin(primary, { '*': (a, b) => a * b, '/': (a, b) => a / b });
  const add = bin(mul, { '+': (a, b) => a + b, '-': (a, b) => a - b });
  const cmp = bin(add, { '<': (a, b) => +(a < b), '>': (a, b) => +(a > b), '<=': (a, b) => +(a <= b), '>=': (a, b) => +(a >= b) });
  const eq = bin(cmp, { '==': (a, b) => +(a === b), '!=': (a, b) => +(a !== b) });
  const and = bin(eq, { '&&': (a, b) => +(!!a && !!b) });
  const or = bin(and, { '||': (a, b) => +(!!a || !!b) });
  const v = or();
  if (p !== toks.length) throw new CppError(`trailing tokens in '${expr}'`);
  return v;
}

/**
 * Preprocess `entry`. `read(path)` returns a file's text or null; `resolve(from, name)`
 * maps an #include to a path (null = outside the hwconf tree, ignored).
 */
export function preprocess(
  entry: string,
  read: (path: string) => string | null,
  resolve: (from: string, name: string) => string | null,
  predefined: Record<string, string> = {},
): CppResult {
  const macros = new Map(Object.entries(predefined));
  const included: string[] = [];

  const run = (path: string, depth: number) => {
    if (depth > 30) throw new CppError('include depth');
    const text = read(path);
    if (text === null) return;
    included.push(path);
    // Stack entries: [active, someBranchTaken, parentActive]
    const stack: [boolean, boolean, boolean][] = [];
    const active = () => stack.every((s) => s[0]);
    for (const raw of stripComments(text).split('\n')) {
      const m = /^\s*#\s*(\w+)\s*(.*?)\s*$/.exec(raw);
      if (!m) continue;
      const [, dir, rest] = m as unknown as [string, string, string];
      const parent = active();
      switch (dir) {
        case 'ifdef':
        case 'ifndef': {
          const on = parent && (macros.has(rest.split(/\s/)[0]!) === (dir === 'ifdef'));
          stack.push([on, on, parent]);
          break;
        }
        case 'if': {
          const on = parent && !!evalCondition(rest, macros);
          stack.push([on, on, parent]);
          break;
        }
        case 'elif': {
          const top = stack[stack.length - 1];
          if (!top) throw new CppError(`#elif without #if in ${path}`);
          const on = top[2] && !top[1] && !!evalCondition(rest, macros);
          top[0] = on;
          top[1] = top[1] || on;
          break;
        }
        case 'else': {
          const top = stack[stack.length - 1];
          if (!top) throw new CppError(`#else without #if in ${path}`);
          top[0] = top[2] && !top[1];
          top[1] = true;
          break;
        }
        case 'endif':
          if (!stack.pop()) throw new CppError(`#endif without #if in ${path}`);
          break;
        case 'define': {
          if (!parent) break;
          const d = /^([A-Za-z_]\w*)(\([^)]*\))?\s*(.*)$/.exec(rest);
          if (!d) throw new CppError(`bad #define '${rest}' in ${path}`);
          if (!d[2]) macros.set(d[1]!, d[3]!.trim());
          break;
        }
        case 'undef':
          if (parent) macros.delete(rest.trim());
          break;
        case 'include': {
          if (!parent) break;
          const q = /^"([^"]+)"/.exec(rest);
          if (!q) break; // <system> headers
          const target = resolve(path, q[1]!);
          if (target) run(target, depth + 1);
          break;
        }
        default:
          break; // error, warning, pragma: not needed here
      }
    }
    if (stack.length) throw new CppError(`unterminated #if in ${path}`);
  };
  run(entry, 0);
  return { macros, included };
}

/** "18.0, 95.0" → [18, 95], expanding macros used as bounds. */
export function parsePair(body: string | undefined, macros: Map<string, string>): [number, number] | null {
  if (body === undefined) return null;
  const parts = body.split(',');
  if (parts.length !== 2) return null;
  const vals = parts.map((x) => evalCondition(x.replace(/[()]/g, ' '), macros));
  return vals.every(Number.isFinite) ? [vals[0]!, vals[1]!] : null;
}
