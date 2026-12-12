import { describe, expect, it } from 'vitest';
import { evaluate, ExprError, identifiers, MissingValueError } from '../src/core/expr.js';

const vars: Record<string, number> = { 'pack.cells': 22, 'pack.parallel': 1, 'mc.bms.limit_mode': 3 };
const r = (p: string) => vars[p];

describe('expression evaluator', () => {
  it('does arithmetic with precedence and unary minus', () => {
    expect(evaluate('1 + 2 * 3', r)).toBe(7);
    expect(evaluate('(1 + 2) * 3', r)).toBe(9);
    expect(evaluate('-(35 * pack.parallel)', r)).toBe(-35);
    expect(evaluate('2.7 * pack.cells', r)).toBeCloseTo(59.4, 10);
    expect(evaluate('1e3 / 4', r)).toBe(250);
  });

  it('supports min/max/abs/round', () => {
    expect(evaluate('min(60 * pack.parallel, 90)', r)).toBe(60);
    expect(evaluate('max(1, 2, 3)', r)).toBe(3);
    expect(evaluate('abs(-4)', r)).toBe(4);
    expect(evaluate('round(1.2345, 2)', r)).toBe(1.23);
  });

  it('resolves dotted field names', () => {
    expect(evaluate('mc.bms.limit_mode', r)).toBe(3);
  });

  it('reports missing values and bad syntax', () => {
    expect(() => evaluate('device.hwVinMax', r)).toThrow(MissingValueError);
    expect(() => evaluate('1 +', r)).toThrow(ExprError);
    expect(() => evaluate('foo(1)', r)).toThrow(/Unknown function/);
    expect(() => evaluate('1; process.exit()', r)).toThrow(ExprError);
  });

  it('lists identifiers but not function names', () => {
    expect(identifiers('min(pack.cells * 2, board.vinMax)')).toEqual(['pack.cells', 'board.vinMax']);
  });
});
