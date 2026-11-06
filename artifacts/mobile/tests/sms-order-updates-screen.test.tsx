import React from 'react';
import { act, create, type ReactTestRenderer } from 'react-test-renderer';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

(globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
const state = vi.hoisted(() => ({ get: vi.fn(), preview: false }));
vi.mock('react-native', () => ({ View: 'View', Text: 'Text', StyleSheet: { create: (value: unknown) => value } }));
vi.mock('expo-router', () => ({ useRouter: () => ({}) }));
vi.mock('@clerk/expo', () => ({ useUser: () => ({ user: null }) }));
vi.mock('@/lib/api', () => ({ useApi: () => ({ notificationPrefs: { sms: { get: state.get } } }) }));
vi.mock('@/components/ScreenHeader', () => ({ ScreenHeader: 'ScreenHeader' }));
vi.mock('@/components/ui/Button', () => ({ Button: 'Button' }));
vi.mock('@/components/ui', () => ({ Card: 'Card', ListRow: 'ListRow', SkeletonBlock: 'SkeletonBlock' }));
vi.mock('@/components/ui/SuccessSheet', () => ({ SuccessSheet: () => null }));
vi.mock('@/components/security/SecurityFormKit', () => ({
  SecurityBody: 'SecurityBody', SecurityIntro: 'SecurityIntro', SecurityField: 'SecurityField', SecurityErrorBox: 'SecurityErrorBox',
}));
vi.mock('@/hooks/useColors', () => ({ useColors: () => ({}) }));
vi.mock('@/lib/haptics', () => ({ hapticToggle: vi.fn() }));
vi.mock('@/lib/navigation/goBackOr', () => ({ goBackOr: vi.fn() }));
vi.mock('@/lib/safety', () => ({ apiErrorMessage: (_error: unknown, fallback: string) => fallback }));
vi.mock('@/lib/devPreview', () => ({
  isBuyerDevPreview: () => state.preview, isSellerDevPreview: () => false, isPreviewDemoMode: () => false,
}));
import SmsOrderUpdates from '@/app/sms-order-updates';

let renderer: ReactTestRenderer | undefined;
beforeEach(() => { vi.clearAllMocks(); state.preview = false; });
afterEach(() => { act(() => renderer?.unmount()); renderer = undefined; });
async function render() {
  await act(async () => { renderer = create(<SmsOrderUpdates />); });
  return renderer!.root;
}
const available = { available: true, phone: null, enabled: false };
describe('text order updates loading and retry', () => {
  it('shows a skeleton and the normal header until the settings arrive', async () => {
    let finish!: (value: typeof available) => void;
    state.get.mockReturnValueOnce(new Promise(resolve => { finish = resolve; }));
    const root = await render();
    expect(root.findByProps({ testID: 'sms-loading' })).toBeTruthy();
    expect(root.findAllByType('SkeletonBlock' as any)).toHaveLength(3);
    expect(root.findByType('ScreenHeader' as any).props.title).toBe('Text messages');
    await act(async () => { finish(available); });
    expect(root.findAllByProps({ testID: 'sms-loading' })).toHaveLength(0);
    expect(root.findByProps({ testID: 'sms-turn-on' })).toBeTruthy();
  });
  it.each(['failure', 'unavailable'])('retries %s rather than showing a blank page', async kind => {
    if (kind === 'failure') state.get.mockRejectedValueOnce(new Error('offline'));
    else state.get.mockResolvedValueOnce({ ...available, available: false });
    state.get.mockResolvedValueOnce(available);
    const root = await render();
    expect(root.findByType('SecurityIntro' as any).props.children).toMatch(/Couldn't load|unavailable/);
    await act(async () => { root.findByProps({ testID: 'sms-retry' }).props.onPress(); });
    expect(state.get).toHaveBeenCalledTimes(2);
    expect(root.findByProps({ testID: 'sms-turn-on' })).toBeTruthy();
  });
  it('shows an unavailable explanation instead of blank content in protected previews', async () => {
    state.preview = true;
    const root = await render();
    expect(root.findByType('SecurityIntro' as any).props.children).toContain('unavailable');
    expect(root.findByProps({ testID: 'sms-retry' })).toBeTruthy();
    expect(state.get).not.toHaveBeenCalled();
  });
});
