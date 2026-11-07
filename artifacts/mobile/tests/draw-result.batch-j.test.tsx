import React from 'react';
import { act, create, type ReactTestRenderer } from 'react-test-renderer';
import { beforeEach, describe, expect, it, vi } from 'vitest';

(globalThis as any).IS_REACT_ACT_ENVIRONMENT = true;
const mocks = vi.hoisted(() => ({
  entry: vi.fn(), product: vi.fn(),
  router: { canGoBack: vi.fn(() => false), back: vi.fn(), replace: vi.fn(), navigate: vi.fn() },
}));
const api = { productDraws: { entry: mocks.entry }, publicProducts: { get: mocks.product } };
vi.mock('@/lib/api', () => ({ useApi: () => api }));
vi.mock('expo-router', () => ({
  useRouter: () => mocks.router, useLocalSearchParams: () => ({ productId: 'product-1' }),
}));
vi.mock('react-native', () => ({
  View: 'View', Text: 'Text', Image: 'Image', Pressable: 'Pressable', ActivityIndicator: 'Spinner',
  StyleSheet: { create: (styles: unknown) => styles, absoluteFillObject: {} },
}));
vi.mock('react-native-safe-area-context', () => ({ useSafeAreaInsets: () => ({ top: 0, bottom: 0 }) }));
vi.mock('@expo/vector-icons', () => ({ Feather: 'Icon' }));
vi.mock('@/hooks/useColors', () => ({ useColors: () => ({ background: '#fff', foreground: '#000', mutedForeground: '#666' }) }));
vi.mock('@/lib/theme', () => ({
  FONT: { regular: 'System', medium: 'System' }, FS: { base: 14, h2: 24 },
  ICON: { md: 20 }, RADIUS: { md: 8 }, SP: { sm: 8, md: 16, xl: 32 },
}));
import Screen from '../app/draw-result';

let tree: ReactTestRenderer;
const text = () => tree.root.findAllByType('Text' as any).map(node => node.children.join('')).join(' ');
async function render() { await act(async () => { tree = create(<Screen />); }); }
beforeEach(() => {
  vi.clearAllMocks();
  mocks.router.canGoBack.mockReturnValue(false);
  mocks.product.mockResolvedValue({ name: 'Hoodie', images: [] });
  mocks.entry.mockResolvedValue({ entry: { status: 'lost', amountCents: 1000 } });
});
describe('draw result outcomes and recovery', () => {
  it('explains that a picked entry failed payment and the next entry gets the unit', async () => {
    mocks.entry.mockResolvedValue({ entry: { status: 'charge_failed', amountCents: 1000 } });
    await render();
    expect(text()).toContain("Your card couldn't be charged");
    expect(text()).toContain("so this one went to the next entry. You weren't charged.");
    expect(text()).not.toContain('Not this time');
    await act(async () => tree.unmount());
  });
  it('shows a retry on entry failures, not an undecided result, and retries', async () => {
    mocks.entry.mockRejectedValueOnce(new Error('Network failed'));
    await render();
    expect(text()).toContain("Couldn't load your result");
    expect(text()).not.toContain('Results aren’t in yet');
    await act(async () => tree.root.findAllByType('Pressable' as any).at(-1)!.props.onPress());
    expect(mocks.entry).toHaveBeenCalledTimes(2);
    expect(text()).toContain('Not this time');
    await act(async () => tree.unmount());
  });
  it('reserves the undecided copy for an actual pending result', async () => {
    mocks.entry.mockResolvedValue({ entry: { status: 'entered' } });
    await render();
    expect(text()).toContain('Results aren’t in yet');
    await act(async () => tree.unmount());
  });
  it('does not call a missing entry or a released entry undecided', async () => {
    mocks.entry.mockResolvedValueOnce({ entry: null });
    await render();
    expect(text()).toContain("Couldn't load your result");
    expect(text()).not.toContain('Results aren’t in yet');
    await act(async () => tree.unmount());
    mocks.entry.mockResolvedValueOnce({ entry: { status: 'released' } });
    await render();
    expect(text()).toContain('Your entry was released');
    expect(text()).not.toContain('Results aren’t in yet');
    await act(async () => tree.unmount());
  });
  it('both close and done fall back to orders with no back history', async () => {
    await render();
    await act(async () => tree.root.findByProps({ accessibilityLabel: 'Close' }).props.onPress());
    await act(async () => tree.root.findAllByType('Pressable' as any).at(-1)!.props.onPress());
    expect(mocks.router.replace).toHaveBeenCalledTimes(2);
    expect(mocks.router.replace).toHaveBeenCalledWith('/(buyer)/orders');
    expect(mocks.router.back).not.toHaveBeenCalled();
    await act(async () => tree.unmount());
  });
});
