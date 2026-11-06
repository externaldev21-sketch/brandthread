import React, { createContext, useCallback, useContext, useEffect, useMemo, useRef, useState } from 'react';
import AsyncStorage from '@react-native-async-storage/async-storage';
import { useAuth } from '@clerk/expo';
import { Platform, type TextStyle } from 'react-native';
import { useApi } from '@/lib/api';
import { isProductionPreviewHost } from '@/lib/devPreview';
import { ALLOW_DEV_TOOLS } from '@/lib/buildFlags';
import { secondaryText } from '@/lib/whiteOver';

export type AppThemeId =
  | 'monochrome' | 'purple' | 'olive' | 'navy' | 'champagne' | 'black' | 'silver'
  | 'black-gold' | 'emerald-gold' | 'leopard-red' | 'maroon' | 'gold';

export type AppThemePreset = {
  id: AppThemeId; name: string;
  background: string; surface: string; card: string; cardElevated: string;
  surfaceGlass: string; cardGlass: string; cardElevatedGlass: string;
  border: string; borderSubtle: string; text: string; muted: string; subtle: string;
  accent: string; accentLight: string; accentDim: string; onAccent: string;
  secondary: string; secondaryDim: string;
  primaryGradient: readonly [string, string, ...string[]];
  heroGradient: readonly [string, string, ...string[]];
  glowGradient: readonly [string, string, ...string[]];
  tabBarBackground: string; success: string; warning: string; error: string;
  shadowColor: string;
  /** Text fields / search bars — one step above cards. */
  input: string;
};

export function getOnAccentTextStyle(theme: AppThemePreset): TextStyle {
  // Just the colour: a soft text shadow under black-on-white labels smeared
  // every glyph edge ("Crisp everywhere").
  return { color: theme.onAccent };
}

type Palette = Omit<AppThemePreset, 'id' | 'name'>;
const palette = (
  background: string, surface: string, card: string, accent: string, onAccent: string,
  primaryGradient: readonly [string, string, ...string[]],
  heroGradient: readonly [string, string, ...string[]],
  glowGradient: readonly [string, string, ...string[]],
  status: Pick<AppThemePreset, 'success' | 'warning' | 'error'>,
): Palette => ({
  background, surface, card, cardElevated: card,
  // Surfaces are opaque (no glass fills) and hairlines are white at 14%
  // (BRANDTHREAD_DESIGN.md, "Surfaces" / "Color usage").
  surfaceGlass: surface, cardGlass: card, cardElevatedGlass: card,
  border: '#FFFFFF24', borderSubtle: '#FFFFFF14',
  text: '#FFFFFF', muted: secondaryText(background, [background, surface, card], 0.6, 4.9), subtle: secondaryText(background, [background, surface, card], 0.56, 4.6),
  accent, accentLight: accent, accentDim: `${accent}2E`, onAccent,
  secondary: accent, secondaryDim: `${accent}24`,
  // No glow washes: the seller tab-bar swipe glow is the app's only glow.
  primaryGradient, heroGradient, glowGradient: ['transparent', 'transparent'], tabBarBackground: `${background}F5`,
  ...status, shadowColor: '#000000',
  input: card,
});
const STATUS = { success: '#7FF0B0', warning: '#FFD580', error: '#FFB4B4' } as const;
// Black, white, and silver with one elevation system (Dev, Oct 13): page
// #000, cards and sheets #1C1C1E, inputs #2C2C2E — nothing else.
const MONOCHROME: Palette = {
  ...palette('#000000', '#000000', '#1C1C1E', '#FFFFFF', '#000000', ['#FFFFFF', '#FFFFFF'], ['#000000', '#000000'], ['#FFFFFF0F', '#FFFFFF03'], STATUS),
  input: '#2C2C2E',
};
MONOCHROME.subtle = '#8E8E93';
const PRESET_PALETTES: Record<Exclude<AppThemeId, 'monochrome'>, Palette> = {
  purple: palette('#281235', '#321844', '#3B1B4B', '#D990FF', '#190A24', ['#A24EDD', '#D990FF'], ['#281235', '#5A2670'], ['#A24EDD44', '#A24EDD0A'], STATUS),
  olive: palette('#2C311E', '#353B25', '#3B4129', '#C9D8A7', '#1C2113', ['#8D9B70', '#C9D8A7'], ['#2C311E', '#59633B'], ['#A5B38844', '#A5B3880A'], STATUS),
  navy: palette('#09142F', '#0C1A3D', '#10234C', '#78A8FF', '#071025', ['#235EDE', '#78A8FF'], ['#09142F', '#173E84'], ['#235EDE44', '#235EDE0A'], STATUS),
  champagne: palette('#2A211A', '#382A1D', '#473522', '#F2C78C', '#21150B', ['#B88145', '#F2C78C'], ['#2A211A', '#664524'], ['#D6A65644', '#D6A6560A'], STATUS),
  black: palette('#171717', '#202020', '#292929', '#E5E5E5', '#111111', ['#9F9E9E', '#E5E5E5'], ['#171717', '#363636'], ['#FFFFFF26', '#FFFFFF05'], STATUS),
  silver: palette('#25272A', '#303236', '#3B3E43', '#E7E7E7', '#111214', ['#A6A5A5', '#E7E7E7'], ['#25272A', '#50545A'], ['#FFFFFF2E', '#FFFFFF06'], STATUS),
  'black-gold': palette('#0C0C0C', '#141414', '#1D1D1D', '#F0C36B', '#211505', ['#A9782D', '#F0C36B'], ['#0C0C0C', '#453C2E'], ['#D6A65644', '#D6A6560A'], STATUS),
  'emerald-gold': palette('#182411', '#25351A', '#304421', '#F0C66F', '#211604', ['#977029', '#F0C66F'], ['#182411', '#473915'], ['#D3A85444', '#D3A8540A'], STATUS),
  'leopard-red': palette('#4A080D', '#5C0C12', '#70131A', '#F0C36B', '#211505', ['#A70807', '#F0C36B'], ['#4A080D', '#70131A'], ['#DC0F0D44', '#DC0F0D0A'], { success: '#A7FFBE', warning: '#FFE29A', error: '#FFD0D0' }),
  maroon: palette('#310711', '#460A18', '#5A1022', '#FF7B82', '#31030A', ['#B51F32', '#FF7B82'], ['#310711', '#5A1022'], ['#ED394544', '#ED39450A'], { success: '#A7FFBE', warning: '#FFE29A', error: '#FFD0D0' }),
  gold: palette('#241A0D', '#382710', '#4B3416', '#FFD27A', '#211303', ['#B67E2E', '#FFD27A'], ['#241A0D', '#725124'], ['#EFC57744', '#EFC5770A'], STATUS),
};
const makePreset = (id: AppThemeId, name: string, colors: Palette): AppThemePreset => ({ id, name, ...colors });
export const APP_THEME_PRESETS: readonly AppThemePreset[] = [
  makePreset('monochrome', 'Monochrome', MONOCHROME),
  makePreset('purple', 'Purple', PRESET_PALETTES.purple),
  makePreset('olive', 'Olive', PRESET_PALETTES.olive),
  makePreset('navy', 'Navy', PRESET_PALETTES.navy),
  makePreset('champagne', 'Champagne', PRESET_PALETTES.champagne),
  makePreset('black', 'Black', PRESET_PALETTES.black),
  makePreset('silver', 'Silver', PRESET_PALETTES.silver),
  makePreset('black-gold', 'Black & Gold', PRESET_PALETTES['black-gold']),
  makePreset('emerald-gold', 'Emerald & Gold', PRESET_PALETTES['emerald-gold']),
  makePreset('leopard-red', 'Leopard Red', PRESET_PALETTES['leopard-red']),
  makePreset('maroon', 'Maroon', PRESET_PALETTES.maroon),
  makePreset('gold', 'Gold', PRESET_PALETTES.gold),
] as const;
export const DEFAULT_THEME = APP_THEME_PRESETS[0];
const getTheme = (id: unknown) => APP_THEME_PRESETS.find((theme) => theme.id === id) ?? DEFAULT_THEME;
const isThemeId = (id: unknown): id is AppThemeId => typeof id === 'string' && APP_THEME_PRESETS.some((theme) => theme.id === id);
const THEME_STORAGE_PREFIX = '@brandthread/app-theme:v1:';
const storageKeyFor = (userId?: string | null) => `${THEME_STORAGE_PREFIX}${userId ?? 'guest'}`;
const LAST_USER_THEME_KEY = '@brandthread/app-theme:last-user-key:v1';
const pendingKeyFor = (key: string) => `${key}:pending`;

export interface ThemePeekStorage {
  getItem(key: string): Promise<string | null>;
  getAllKeys?(): Promise<readonly string[]>;
}

/**
 * Best-effort read of the last-persisted theme, for code that must render
 * before `AppThemeProvider` (and therefore `useAuth()`) exists — namely the
 * launch intro, which wraps the whole provider tree so it can hand off to
 * the native splash before anything else has mounted. Falls back to
 * `DEFAULT_THEME` whenever nothing usable is found or storage throws.
 */
export async function peekPersistedTheme(storage: ThemePeekStorage): Promise<AppThemePreset> {
  try {
    const lastUserKey = await storage.getItem(LAST_USER_THEME_KEY);
    if (lastUserKey?.startsWith(THEME_STORAGE_PREFIX) && !lastUserKey.endsWith(':pending')) {
      const value = await storage.getItem(lastUserKey);
      if (isThemeId(value)) return getTheme(value);
    }
    if (storage.getAllKeys) {
      const keys = await storage.getAllKeys();
      const userKey = keys.find((key) => key.startsWith(THEME_STORAGE_PREFIX) && key !== storageKeyFor(null) && !key.endsWith(':pending'));
      if (userKey) {
        const value = await storage.getItem(userKey);
        if (isThemeId(value)) return getTheme(value);
      }
    }
    const guestValue = await storage.getItem(storageKeyFor(null));
    if (isThemeId(guestValue)) return getTheme(guestValue);
  } catch {
    // Best effort only — the splash still needs to render something.
  }
  return DEFAULT_THEME;
}

// Mirrors lib/devPreview.ts's own __DEV__ || NAVIGATION_ISOLATION_TEST gate:
// an exported (non-__DEV__) preview build — e.g. scripts/store-screenshots'
// own harness, which sets EXPO_PUBLIC_NAVIGATION_ISOLATION_TEST=1 so a
// production-like export can still be screenshotted with ?bt_preview= —
// needs ?bt_theme= to work too, or every theme-dependent screenshot/crawl
// check silently falls back to the default theme regardless of what's
// requested. Still never active in a real production build (neither flag
// set there).
const getPreviewThemeId = (): AppThemeId | null => {
  if (!ALLOW_DEV_TOOLS) return null;
  if (Platform.OS !== 'web' || typeof window === 'undefined') return null;
  if (isProductionPreviewHost()) return null;
  const requested = new URLSearchParams(window.location.search).get('bt_theme');
  return isThemeId(requested) ? requested : null;
};

type ThemeContextValue = { theme: AppThemePreset; isHydrated: boolean; selectTheme: (id: AppThemeId) => Promise<void> };
const AppThemeContext = createContext<ThemeContextValue>({ theme: DEFAULT_THEME, isHydrated: false, selectTheme: async () => undefined });

export function AppThemeProvider({ children }: { children: React.ReactNode }) {
  const { userId } = useAuth();
  const api = useApi();
  const [themeId, setThemeId] = useState<AppThemeId>(DEFAULT_THEME.id);
  const [isHydrated, setIsHydrated] = useState(false);
  const selectionVersionRef = useRef(0);
  const storageKey = storageKeyFor(userId);
  useEffect(() => {
    let active = true;
    const reconciliationVersion = selectionVersionRef.current;
    setIsHydrated(false);
    const previewThemeId = getPreviewThemeId();
    if (previewThemeId) {
      setThemeId(previewThemeId);
      setIsHydrated(true);
      return () => { active = false; };
    }

    void (async () => {
      let saved: string | null = null;
      let pending: string | null = null;
      try {
        saved = await AsyncStorage.getItem(storageKey);
        pending = await AsyncStorage.getItem(pendingKeyFor(storageKey));
        if (userId) await AsyncStorage.setItem(LAST_USER_THEME_KEY, storageKey);
      } catch {
        // A storage failure must not keep the app behind the boot screen.
      }

      if (!active || reconciliationVersion !== selectionVersionRef.current) return;
      const localThemeId = isThemeId(pending) ? pending : isThemeId(saved) ? saved : DEFAULT_THEME.id;
      setThemeId((current) => current === localThemeId ? current : localThemeId);
      setIsHydrated(true);

      if (!userId) return;
      if (isThemeId(pending)) {
        try {
          await api.auth.updateProfile({ appThemeId: pending });
          if (!active || reconciliationVersion !== selectionVersionRef.current) return;
          await AsyncStorage.setItem(storageKey, pending);
          await AsyncStorage.removeItem(pendingKeyFor(storageKey));
        } catch {
          // Keep the pending local choice for the next launch.
        }
        return;
      }
      try {
        const profile: any = await api.auth.me();
        if (!active || reconciliationVersion !== selectionVersionRef.current) return;
        if (!isThemeId(profile?.appThemeId)) return;
        const serverThemeId = profile.appThemeId;
        if (serverThemeId !== localThemeId) setThemeId(serverThemeId);
        if (serverThemeId !== saved) void AsyncStorage.setItem(storageKey, serverThemeId);
      } catch {
        // The locally saved theme remains authoritative while offline.
      }
    })();

    return () => { active = false; };
  }, [api, storageKey, userId]);
  const selectTheme = useCallback(async (id: AppThemeId) => {
    if (!isThemeId(id)) return;
    const version = ++selectionVersionRef.current;
    setThemeId(id);
    try {
      await AsyncStorage.setItem(storageKey, id);
      if (userId) {
        await AsyncStorage.setItem(pendingKeyFor(storageKey), id);
        await api.auth.updateProfile({ appThemeId: id });
        if (version === selectionVersionRef.current) await AsyncStorage.removeItem(pendingKeyFor(storageKey));
      }
    } catch {
      // Local state/storage remain authoritative while offline.
    }
  }, [api, storageKey, userId]);
  const value = useMemo(() => ({ theme: getTheme(themeId), isHydrated, selectTheme }), [isHydrated, selectTheme, themeId]);
  useEffect(() => {
    // Exposes the live theme for the theme-consistency crawl (e2e/theme-consistency-crawl.spec.ts)
    // to compare computed element styles against, in the same preview-only build the crawl runs
    // against — never present in a real production build.
    if (Platform.OS !== 'web' || typeof window === 'undefined') return;
    if (!ALLOW_DEV_TOOLS) return;
    (window as unknown as { __btActiveTheme?: AppThemePreset }).__btActiveTheme = value.theme;
  }, [value.theme]);
  return <AppThemeContext.Provider value={value}>{children}</AppThemeContext.Provider>;
}
export function useAppTheme() { return useContext(AppThemeContext); }