import { describe, expect, it } from 'vitest';
import { formatCents, formatDeductionCents } from './money';

describe('formatDeductionCents', () => {
  it('renders zero as a plain $0.00, never negative zero', () => {
    expect(formatDeductionCents(0)).toBe('$0.00');
    expect(formatDeductionCents(-0)).toBe('$0.00');
  });

  it('renders a deduction as negative whichever sign it is passed with', () => {
    expect(formatDeductionCents(320)).toBe('-$3.20');
    expect(formatDeductionCents(-320)).toBe('-$3.20');
    expect(formatDeductionCents(123_456)).toBe('-$1,234.56');
  });

  it('keeps formatCents unchanged for zero', () => {
    expect(formatCents(0)).toBe('$0.00');
    expect(formatCents(-0)).toBe('$0.00');
  });

  it('rounds fractional cents for deductions', () => {
    expect(formatDeductionCents(1.5)).toBe('-$0.02');
    expect(formatDeductionCents(-1.5)).toBe('-$0.02');
  });

  it.each([null, undefined, NaN, Infinity, -Infinity, Number.MAX_SAFE_INTEGER + 1])('never throws for invalid money: %s', value => {
    expect(formatCents(value)).toBe('—');
    expect(formatDeductionCents(value)).toBe('—');
  });

  it('rounds fractional cents for regular money', () => {
    expect(formatCents(1250.6, 'USD', 'en-US')).toBe('$12.51');
  });
});
