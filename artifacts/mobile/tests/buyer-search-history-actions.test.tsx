import React from 'react';
import { act, create, type ReactTestRenderer } from 'react-test-renderer';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';

(globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
const mocks = vi.hoisted(() => ({
  auth: { isSignedIn: true, userId: 'buyer-a' },
  recent: vi.fn(), clearRecent: vi.fn(), alert: vi.fn(),
  local: vi.fn(), clearLocal: vi.fn(),
}));
vi.mock('react-native', () => {
  const host = (name: string) => (props: any) => React.createElement(name, props, props.children);
  return { View: host('View'), Text: host('Text'), FlatList: host('FlatList'), Alert: { alert: mocks.alert } };
});
vi.mock('expo-router', () => ({ useRouter: () => ({ push: vi.fn() }) }));
vi.mock('@clerk/expo', () => ({ useAuth: () => mocks.auth }));
vi.mock('@/lib/api', () => {
  const api = { public: { recent: mocks.recent, clearRecent: mocks.clearRecent, removeRecent: vi.fn() } };
  return { useApi: () => api };
});
vi.mock('@/lib/recentSearches', () => ({
  loadRecentSearches: mocks.local, clearRecentSearches: mocks.clearLocal,
  removeRecentSearch: vi.fn(), mergeRecent: (local: string[], server: string[]) => [...local, ...server],
}));
vi.mock('@/components/ScreenHeader', () => ({
  ScreenHeader: (props: any) => React.createElement('Header', props, props.rightElement),
}));
vi.mock('@/components/BrandthreadUI', () => ({
  PressableScale: (props: any) => React.createElement('Pressable', props, props.children),
  EmptyState: (props: any) => React.createElement('EmptyState', props),
}));
vi.mock('@/components/search/RecentSearchRow', () => ({ RecentSearchRow: () => null }));
vi.mock('@/components/ui/ErrorState', () => ({ ErrorState: () => null }));
vi.mock('@/contexts/AppThemeContext', () => ({
  useAppTheme: () => ({ theme: { background: '#000', text: '#fff' } }),
}));
vi.mock('react-native-safe-area-context', () => ({ useSafeAreaInsets: () => ({ bottom: 0 }) }));
vi.mock('@/lib/haptics', () => ({ haptics: { warning: vi.fn() } }));
vi.mock('@/hooks/usePullToRefresh', () => ({ usePullToRefresh: () => ({ refreshControl: null }) }));

import Screen from '@/app/buyer-search-history';
let tree: ReactTestRenderer | undefined;
beforeEach(() => {
  vi.clearAllMocks();
  mocks.auth = { isSignedIn: true, userId: 'buyer-a' };
  mocks.local.mockResolvedValue([]);
  mocks.recent.mockResolvedValue({ recent: [{ query: 'shirt' }] });
  mocks.clearRecent.mockResolvedValue({});
});
afterEach(async () => { if (tree) await act(async () => tree!.unmount()); tree = undefined; });

it('reloads the correct local scope and server history after identity changes', async () => {
  await act(async () => { tree = create(<Screen />); });
  expect(mocks.local).toHaveBeenLastCalledWith('buyer-a');
  mocks.auth = { isSignedIn: true, userId: 'buyer-b' };
  mocks.recent.mockResolvedValue({ recent: [{ query: 'coat' }] });
  await act(async () => { tree!.update(<Screen />); });
  expect(mocks.local).toHaveBeenLastCalledWith('buyer-b');
  expect(tree!.root.findByType('FlatList' as any).props.data).toEqual(['coat']);
  mocks.auth = { isSignedIn: false, userId: '' };
  await act(async () => { tree!.update(<Screen />); });
  expect(mocks.local).toHaveBeenLastCalledWith(null);
  expect(mocks.recent).toHaveBeenCalledTimes(2);
});

it('shows a clear error and restores server history when clearing fails', async () => {
  mocks.clearRecent.mockRejectedValue(new Error('offline'));
  await act(async () => { tree = create(<Screen />); });
  await act(async () => {
    tree!.root.findByType('Pressable' as any).props.onPress();
  });
  const buttons = mocks.alert.mock.calls[0][2];
  await act(async () => { await buttons[1].onPress(); });
  expect(mocks.clearLocal).toHaveBeenCalledWith('buyer-a');
  expect(mocks.alert).toHaveBeenLastCalledWith('Couldn’t clear search history', expect.stringContaining('Please try again'));
  expect(tree!.root.findByType('FlatList' as any).props.data).toEqual(['shirt']);
});

it('ignores a previous account’s delayed history response', async () => {
  let finish!: (value: unknown) => void;
  mocks.recent.mockImplementationOnce(() => new Promise((resolve) => { finish = resolve; }));
  await act(async () => { tree = create(<Screen />); });
  mocks.auth = { isSignedIn: true, userId: 'buyer-b' };
  mocks.recent.mockResolvedValue({ recent: [{ query: 'current' }] });
  await act(async () => { tree!.update(<Screen />); });
  await act(async () => { finish({ recent: [{ query: 'private old account' }] }); });
  expect(tree!.root.findByType('FlatList' as any).props.data).toEqual(['current']);
});
