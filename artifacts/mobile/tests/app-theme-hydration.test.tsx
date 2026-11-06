import React from 'react';
import { act, create, type ReactTestRenderer } from 'react-test-renderer';
import { beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => {
  const me = vi.fn();
  const updateProfile = vi.fn();
  return {
    getItem: vi.fn(),
    setItem: vi.fn(),
    removeItem: vi.fn(),
    me,
    updateProfile,
    api: { auth: { me, updateProfile } },
  };
});

(globalThis as any).IS_REACT_ACT_ENVIRONMENT = true;

vi.mock('@react-native-async-storage/async-storage', () => ({
  default: {
    getItem: mocks.getItem,
    setItem: mocks.setItem,
    removeItem: mocks.removeItem,
  },
}));
vi.mock('@clerk/expo', () => ({ useAuth: () => ({ userId: 'theme-user' }) }));
vi.mock('@/lib/api', () => ({
  useApi: () => mocks.api,
}));
vi.mock('react-native', () => ({ Platform: { OS: 'native' } }));

import { AppThemeProvider, useAppTheme } from '@/contexts/AppThemeContext';

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((done) => { resolve = done; });
  return { promise, resolve };
}

function ThemeProbe(_props: { themeId: string; isHydrated: boolean; selectTheme: (id: any) => Promise<void> }) {
  return null;
}

function Probe() {
  const { theme, isHydrated, selectTheme } = useAppTheme();
  return <ThemeProbe themeId={theme.id} isHydrated={isHydrated} selectTheme={selectTheme} />;
}

function probe(renderer: ReactTestRenderer) {
  return renderer.root.findByType(ThemeProbe).props as {
    themeId: string;
    isHydrated: boolean;
  };
}

describe('app theme hydration', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.setItem.mockResolvedValue(undefined);
    mocks.removeItem.mockResolvedValue(undefined);
    mocks.updateProfile.mockResolvedValue({});
  });

  it('applies the saved theme before the server profile request settles', async () => {
    const profile = deferred<{ appThemeId: string }>();
    mocks.getItem.mockImplementation(async key => key.endsWith(':pending') ? null : 'leopard-red');
    mocks.me.mockReturnValue(profile.promise);

    let renderer!: ReactTestRenderer;
    await act(async () => {
      renderer = create(<AppThemeProvider><Probe /></AppThemeProvider>);
    });

    expect(mocks.getItem).toHaveBeenCalledWith('@brandthread/app-theme:v1:theme-user');
    expect(mocks.me).toHaveBeenCalledOnce();
    expect(probe(renderer)).toMatchObject({ themeId: 'leopard-red', isHydrated: true });

    await act(async () => {
      profile.resolve({ appThemeId: 'maroon' });
      await profile.promise;
    });

    expect(probe(renderer)).toMatchObject({ themeId: 'maroon', isHydrated: true });
    expect(mocks.setItem).toHaveBeenCalledWith('@brandthread/app-theme:v1:theme-user', 'maroon');
  });

  it('keeps the saved theme when the background server request fails', async () => {
    mocks.getItem.mockImplementation(async key => key.endsWith(':pending') ? null : 'maroon');
    mocks.me.mockRejectedValue(new Error('offline'));

    let renderer!: ReactTestRenderer;
    await act(async () => {
      renderer = create(<AppThemeProvider><Probe /></AppThemeProvider>);
    });

    expect(probe(renderer)).toMatchObject({ themeId: 'maroon', isHydrated: true });
  });

  it('keeps a failed selection pending and retries it on relaunch without loading the stale server choice', async () => {
    const store = new Map<string, string>();
    mocks.getItem.mockImplementation(async key => store.get(key) ?? null);
    mocks.setItem.mockImplementation(async (key, value) => { store.set(key, value); });
    mocks.removeItem.mockImplementation(async key => { store.delete(key); });
    mocks.me.mockResolvedValue({ appThemeId: 'monochrome' });
    mocks.updateProfile.mockRejectedValueOnce(new Error('offline')).mockResolvedValue({});
    let renderer!: ReactTestRenderer;
    await act(async () => { renderer = create(<AppThemeProvider><Probe /></AppThemeProvider>); });
    await act(async () => { await renderer.root.findByType(ThemeProbe).props.selectTheme('navy'); });
    const key = '@brandthread/app-theme:v1:theme-user';
    expect(store.get(`${key}:pending`)).toBe('navy');
    expect(probe(renderer).themeId).toBe('navy');
    const callsBefore = mocks.me.mock.calls.length;
    await act(async () => { renderer.unmount(); });
    await act(async () => { renderer = create(<AppThemeProvider><Probe /></AppThemeProvider>); });
    expect(mocks.updateProfile).toHaveBeenLastCalledWith({ appThemeId: 'navy' });
    expect(mocks.me).toHaveBeenCalledTimes(callsBefore);
    expect(store.has(`${key}:pending`)).toBe(false);
    expect(probe(renderer).themeId).toBe('navy');
    expect(store.get('@brandthread/app-theme:last-user-key:v1')).toBe(key);
    await act(async () => { renderer.unmount(); });
  });

  it('retains pending sync and the local theme if retrying the save still fails', async () => {
    mocks.getItem.mockImplementation(async key => key.endsWith(':pending') ? 'navy' : 'maroon');
    mocks.updateProfile.mockRejectedValue(new Error('offline'));
    mocks.me.mockClear();
    let renderer!: ReactTestRenderer;
    await act(async () => { renderer = create(<AppThemeProvider><Probe /></AppThemeProvider>); });
    expect(probe(renderer).themeId).toBe('navy');
    expect(mocks.me).not.toHaveBeenCalled();
    expect(mocks.removeItem).not.toHaveBeenCalled();
    await act(async () => { renderer.unmount(); });
  });
});