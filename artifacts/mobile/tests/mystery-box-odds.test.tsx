import React from 'react';
import TestRenderer, { act, type ReactTestRenderer } from 'react-test-renderer';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const fixture = vi.hoisted(() => ({
  params: {} as { demo?: string; mystery?: string; bt_preview?: string },
  allowed: true, platform: 'web',
}));
vi.mock('expo-router', () => ({ useLocalSearchParams: () => fixture.params }));
vi.mock('react-native', () => ({
  Platform: { get OS() { return fixture.platform; } },
  StyleSheet: { create: (styles: unknown) => styles },
  View: 'View', Text: 'Text',
}));
vi.mock('@/hooks/useColors', () => ({ useColors: () => ({ foreground: '#fff', mutedForeground: '#aaa' }) }));
vi.mock('@/lib/api', () => ({ API_BASE_URL: 'https://api.example.test' }));
vi.mock('@/lib/devPreview', () => ({
  getDevWebPreviewRole: () => 'buyer',
  isPreviewDemoMode: (search: string) => fixture.allowed && new URLSearchParams(search).get('demo') === '1',
}));
vi.mock('@/lib/previewProducts', () => ({ isPreviewProductId: (id: string) => id.startsWith('preview-product-') }));
vi.mock('@/lib/theme', () => ({
  FONT: { semibold: 'semibold', regular: 'regular' }, FS: { sm: 14, meta: 12 }, SP: { sm: 8 },
}));
import { MysteryBoxLabel } from '@/components/products/MysteryBoxLabel';

(globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
let root: ReactTestRenderer | undefined;
async function render(productId = 'preview-product-01') {
  await act(async () => { root = TestRenderer.create(<MysteryBoxLabel productId={productId} />); });
}
beforeEach(() => {
  fixture.params = { demo: '1', mystery: '1', bt_preview: 'buyer' };
  fixture.allowed = true;
  fixture.platform = 'web';
  vi.stubGlobal('fetch', vi.fn());
});
afterEach(async () => {
  if (root) await act(async () => root!.unmount());
  root = undefined;
  vi.unstubAllGlobals();
});

describe('buyer mystery-box odds', () => {
  it('shows every sample chance using explicit route parameters', async () => {
    await render();
    const screen = JSON.stringify(root!.toJSON());
    expect(screen).toContain('Logo Tee (M) 50%');
    expect(screen).toContain('Studio Hoodie (M) 30%');
    expect(screen).toContain('Everyday Cap 20%');
    expect(screen).toContain('Possible item value: $40–$90');
    expect(fetch).not.toHaveBeenCalled();
  });
  it('does not populate a fresh preview without demo=1', async () => {
    fixture.params = { mystery: '1' };
    await render();
    expect(root!.toJSON()).toBeNull();
  });
  it('never exposes demo odds when the production gate rejects the request', async () => {
    fixture.allowed = false;
    await render();
    expect(root!.toJSON()).toBeNull();
  });
  it('does not populate native previews', async () => {
    fixture.platform = 'ios';
    await render();
    expect(root!.toJSON()).toBeNull();
  });
  it('clears sample odds when demo mode is removed from the route', async () => {
    await render();
    fixture.params = {};
    await act(async () => root!.update(<MysteryBoxLabel productId="preview-product-01" />));
    expect(root!.toJSON()).toBeNull();
  });
  it('renders actual public API probabilities without any demo parameters', async () => {
    fixture.params = {};
    vi.mocked(fetch).mockResolvedValue({
      ok: true,
      json: async () => ({
        isMysteryBox: true, itemCount: 2, reveal: 'at_purchase',
        priceRange: { minCents: 2500, maxCents: 7500 },
        odds: [
          { name: 'Tee', variantLabel: 'L', chanceBps: 2500 },
          { name: 'Cap', variantLabel: null, chanceBps: 7500 },
        ],
      }),
    } as Response);
    await render('aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa');
    expect(fetch).toHaveBeenCalledWith('https://api.example.test/api/mystery-boxes/public/aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa');
    const screen = JSON.stringify(root!.toJSON());
    expect(screen).toContain('Tee (L) 25%');
    expect(screen).toContain('Cap 75%');
    expect(screen).toContain('Possible item value: $25–$75');
  });
});
