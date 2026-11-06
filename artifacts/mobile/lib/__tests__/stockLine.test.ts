import { describe, expect, it } from 'vitest';
import { stockCounterText, variantStockLine, type StockInfo } from '../stockLine';

const none: StockInfo = { soldOut: false, limited: false, editionSize: null, remaining: null, counterThreshold: null };
const v = (inventoryQuantity: number, isAvailable = inventoryQuantity > 0) => ({ inventoryQuantity, isAvailable });

describe('variantStockLine', () => {
  it('uses 5 when the seller set no threshold (or stock-info is unavailable)', () => {
    expect(variantStockLine(v(5), none)).toEqual({ kind: 'low', text: 'Only 5 left in stock' });
    expect(variantStockLine(v(6), none).kind).toBe('in');
    expect(variantStockLine(v(2), null)).toEqual({ kind: 'low', text: 'Only 2 left in stock' });
  });

  it("uses the seller's opted-in threshold", () => {
    const info = { ...none, counterThreshold: 10 };
    expect(variantStockLine(v(9), info)).toEqual({ kind: 'low', text: 'Only 9 left in stock' });
    expect(variantStockLine(v(4), { ...none, counterThreshold: 3 }).kind).toBe('in');
  });

  it('hides the selected-size stock line for pre-orders even with positive stock', () => {
    expect(variantStockLine(v(2), none, true)).toEqual({ kind: 'hidden', text: '' });
  });

  it('hides when the stock counter already states the stock', () => {
    expect(variantStockLine(v(2), { ...none, remaining: 4, counterThreshold: 5 }).kind).toBe('hidden');
    expect(variantStockLine(v(0), { ...none, soldOut: true }).kind).toBe('hidden');
    expect(variantStockLine(v(8), { ...none, limited: true, editionSize: 50, remaining: 12 }).kind).toBe('hidden');
  });

  it('hides nonpositive quantities regardless of availability or product stock', () => {
    for (const quantity of [0, -1, -10]) {
      for (const available of [true, false]) {
        for (const info of [null, none, { ...none, remaining: 4 }]) {
          expect(variantStockLine(v(quantity, available), info)).toEqual({ kind: 'hidden', text: '' });
        }
      }
    }
    expect(variantStockLine(v(2, false), none)).toEqual({ kind: 'out', text: 'Out of stock — select another option' });
  });
});

describe('stockCounterText', () => {
  it('matches the counter pill', () => {
    expect(stockCounterText(none)).toBeNull();
    expect(stockCounterText({ ...none, remaining: 1 })).toBe('Only 1 left');
    expect(stockCounterText({ ...none, soldOut: true })).toBe('Sold out');
    expect(stockCounterText({ ...none, remaining: 0 })).toBeNull();
    expect(stockCounterText({ ...none, remaining: -1 })).toBeNull();
  });
});
