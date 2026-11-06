import React from 'react';
import { act, create, type ReactTestInstance, type ReactTestRenderer } from 'react-test-renderer';
import { afterEach, describe, expect, it, vi } from 'vitest';

(globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const schedule = vi.hoisted(() => ({
  platformFeeBps: 500, processing: { bps: 290, fixedCents: 30 },
}));
vi.mock('@/hooks/useFeeSchedule', () => ({ useFeeSchedule: () => schedule, retryFeeSchedule: vi.fn() }));
vi.mock('@/contexts/AppThemeContext', () => ({
  useAppTheme: () => ({
    theme: { background: '#000', card: '#111', text: '#fff', muted: '#aaa', subtle: '#888', border: '#333' },
  }),
}));
vi.mock('@/components/ScreenHeader', () => ({ ScreenHeader: () => null }));
vi.mock('@/components/ui/RetryRow', () => ({ RetryRow: () => null }));
vi.mock('@/components/ui/Icon', () => ({ Icon: () => null }));

import FeesScreen from '../app/fees';
import { FeeBreakdown } from '../components/money/FeeBreakdown';

let tree: ReactTestRenderer | undefined;
afterEach(() => { if (tree) act(() => tree!.unmount()); tree = undefined; });

function byId(id: string) {
  return tree!.root.find((node) => typeof node.type === 'string' && node.props.testID === id);
}
function text(node: ReactTestInstance): string {
  return node.children.map((child) => typeof child === 'string' ? child : text(child)).join('');
}
function labels() {
  return tree!.root.findAll((node) => (node.type as unknown) === 'Text').map(text);
}
function expectBalancedShippingRows() {
  expect(labels()).toEqual(['Sale price', '$50.00', 'Shipping', '$8.00',
    'Brandthread fee (5%)', '-$2.90', 'Payment processing', '-$1.98', 'You receive', '$53.12']);
}
async function mount(element: React.ReactElement) {
  await act(async () => { tree = create(element); });
}
async function type(id: string, value: string) {
  await act(async () => { byId(id).props.onChangeText(value); });
}

describe('shared fee breakdown layouts', () => {
  it.each([false, true])('shows every amount in order with flat=%s', async (flat) => {
    await mount(<FeeBreakdown flat={flat} priceCents={5000} shippingCents={800} schedule={schedule} />);
    expectBalancedShippingRows();
  });

  it('keeps the compact summary and includes shipping when expanded', async () => {
    await mount(<FeeBreakdown collapsible priceCents={5000} shippingCents={800} schedule={schedule} />);
    expect(labels()).toEqual(['You receive', '$53.12']);
    await act(async () => { byId('fee-breakdown-toggle').props.onPress(); });
    expect(labels().slice(2)).toEqual(['Sale price', '$50.00', 'Shipping', '$8.00',
      'Brandthread fee (5%)', '-$2.90', 'Payment processing', '-$1.98', 'You receive', '$53.12']);
    await act(async () => { byId('fee-breakdown-toggle').props.onPress(); });
    expect(labels()).toEqual(['You receive', '$53.12']);
  });

  it.each([undefined, 0])('omits the shipping row when shipping is %s', async (shippingCents) => {
    await mount(<FeeBreakdown priceCents={5000} shippingCents={shippingCents} schedule={schedule} />);
    expect(labels()).not.toContain('Shipping');
    expect(labels()).toContain('$45.75');
  });

  it('still hides the breakdown before an item price is entered', async () => {
    await mount(<FeeBreakdown priceCents={0} shippingCents={800} schedule={schedule} />);
    expect(tree!.toJSON()).toBeNull();
  });
});

describe('Fees & payments calculator', () => {
  it('updates the real breakdown from both dollar inputs and explains sales tax', async () => {
    await mount(<FeesScreen />);
    expect(byId('fees-shipping-input').props.accessibilityLabel).toBe('Shipping you charge');
    await type('fees-price-input', '50');
    await type('fees-shipping-input', '8');
    const resultText = text(byId('fees-calculator-result'));
    expect(resultText).toBe('Sale price$50.00Shipping$8.00Brandthread fee (5%)-$2.90Payment processing-$1.98You receive$53.12');
    expect(labels()).toContain("Stripe's standard processing fee (2.9% + 30¢ for US cards) is deducted from your payout and also applies to any sales tax the buyer pays.");
    await type('fees-shipping-input', '');
    expect(text(byId('fees-calculator-result'))).not.toContain('Shipping');
    expect(text(byId('fees-calculator-result'))).toContain('$45.75');
  });

  it.each(['-8', '1.234', 'shipping'])('does not show a misleading zero-shipping quote for invalid input %s', async (invalid) => {
    await mount(<FeesScreen />);
    await type('fees-price-input', '50');
    await type('fees-shipping-input', invalid);
    expect(tree!.root.findAll((node) => node.props.testID === 'fees-calculator-result')).toHaveLength(0);
  });
});
