/**
 * Tiny, safe arithmetic expression evaluator for data-driven rules.
 * Supports numbers, + - * /, unary minus, parentheses, and the functions
 * min, max, abs, round. Identifiers are dotted paths resolved by a callback,
 * e.g. "pack.cells * 2.7" or "mc.l_battery_cut_start" or "mc.bms.limit_mode".
 * No eval, no property access beyond the resolver.
 */

export type Expr = number | string;

export type Resolver = (path: string) => number | undefined;

export class ExprError extends Error {}

type Tok =
  | { t: 'num'; v: number }
  | { t: 'id'; v: string }
  | { t: 'op'; v: string };

function tokenize(src: string): Tok[] {
  const toks: Tok[] = [];
  let i = 0;
  while (i < src.length) {
    const c = src[i]!;
    if (/\s/.test(c)) { i++; continue; }
    const num = /^(\d+\.?\d*|\.\d+)([eE][+-]?\d+)?/.exec(src.slice(i));
    if (num) { toks.push({ t: 'num', v: Number(num[0]) }); i += num[0].length; continue; }
    const id = /^[A-Za-z_][\w.]*/.exec(src.slice(i));
    if (id) { toks.push({ t: 'id', v: id[0] }); i += id[0].length; continue; }
    if ('+-*/(),'.includes(c)) { toks.push({ t: 'op', v: c }); i++; continue; }
    throw new ExprError(`Unexpected character '${c}' in expression: ${src}`);
  }
  return toks;
}

const FUNCS: Record<string, (...a: number[]) => number> = {
  min: Math.min,
  max: Math.max,
  abs: (a) => Math.abs(a!),
  round: (a, d = 0) => { const k = 10 ** d!; return Math.round(a! * k) / k; },
};

export class MissingValueError extends ExprError {
  constructor(public path: string) { super(`Value not available: ${path}`); }
}

export function evaluate(expr: Expr, resolve: Resolver): number {
  if (typeof expr === 'number') return expr;
  const toks = tokenize(expr);
  let p = 0;
  const peek = () => toks[p];
  const eat = (v?: string): Tok => {
    const t = toks[p];
    if (!t || (v !== undefined && !(t.t === 'op' && t.v === v))) {
      throw new ExprError(`Expected '${v ?? 'token'}' in expression: ${expr}`);
    }
    p++;
    return t;
  };

  const primary = (): number => {
    const t = peek();
    if (!t) throw new ExprError(`Unexpected end of expression: ${expr}`);
    if (t.t === 'num') { p++; return t.v; }
    if (t.t === 'op' && t.v === '(') { eat('('); const v = add(); eat(')'); return v; }
    if (t.t === 'op' && t.v === '-') { p++; return -primary(); }
    if (t.t === 'op' && t.v === '+') { p++; return primary(); }
    if (t.t === 'id') {
      p++;
      const nxt = peek();
      if (nxt && nxt.t === 'op' && nxt.v === '(') {
        const fn = FUNCS[t.v];
        if (!fn) throw new ExprError(`Unknown function ${t.v} in: ${expr}`);
        eat('(');
        const args: number[] = [add()];
        while (peek()?.t === 'op' && peek()!.v === ',') { eat(','); args.push(add()); }
        eat(')');
        return fn(...args);
      }
      const v = resolve(t.v);
      if (v === undefined) throw new MissingValueError(t.v);
      return v;
    }
    throw new ExprError(`Unexpected token in expression: ${expr}`);
  };
  const mul = (): number => {
    let v = primary();
    for (;;) {
      const t = peek();
      if (t?.t === 'op' && t.v === '*') { p++; v *= primary(); }
      else if (t?.t === 'op' && t.v === '/') { p++; v /= primary(); }
      else return v;
    }
  };
  const add = (): number => {
    let v = mul();
    for (;;) {
      const t = peek();
      if (t?.t === 'op' && t.v === '+') { p++; v += mul(); }
      else if (t?.t === 'op' && t.v === '-') { p++; v -= mul(); }
      else return v;
    }
  };

  const v = add();
  if (p !== toks.length) throw new ExprError(`Trailing tokens in expression: ${expr}`);
  return v;
}

/** Identifiers referenced by an expression (for validation). */
export function identifiers(expr: Expr): string[] {
  if (typeof expr === 'number') return [];
  return tokenize(expr)
    .filter((t, i, all) => t.t === 'id' && !(all[i + 1]?.t === 'op' && all[i + 1]!.v === '('))
    .map((t) => t.v as string);
}
