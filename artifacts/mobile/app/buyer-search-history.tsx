/**
 * Recent Searches — dedicated "See all" page (Mobbin "Instagram iOS
 * Clearing search history"): full list, "Clear all" top-right, a
 * confirmation alert before wiping the history, and an empty state with
 * "Clear all" disabled once it's gone. History is kept on the device
 * (lib/recentSearches) and merged with the signed-in server history.
 */
import React, { useCallback, useEffect, useRef, useState } from 'react';
import { Alert, FlatList, Text, View } from 'react-native';
import { useRouter } from 'expo-router';
import { useAuth } from '@clerk/expo';
import { useApi } from '@/lib/api';
import { ScreenHeader } from '@/components/ScreenHeader';
import { PressableScale, EmptyState } from '@/components/BrandthreadUI';
import { RecentSearchRow } from '@/components/search/RecentSearchRow';
import { useAppTheme } from '@/contexts/AppThemeContext';
import { FONT, TEXT_DISABLED } from '@/lib/theme';
import { useSafeAreaInsets } from 'react-native-safe-area-context';
import { SPACING } from '@/constants/spacing';
import { TYPE_SCALE } from '@/constants/typography';
import { haptics } from '@/lib/haptics';
import { usePullToRefresh } from '@/hooks/usePullToRefresh';
import { ErrorState } from '@/components/ui/ErrorState';
import { clearRecentSearches, loadRecentSearches, mergeRecent, removeRecentSearch } from '@/lib/recentSearches';

export default function BuyerSearchHistoryScreen() {
  const router = useRouter();
  const api = useApi();
  const { isSignedIn, userId } = useAuth();
  const { theme } = useAppTheme();
  const insets = useSafeAreaInsets();

  const scope = isSignedIn ? userId : null;
  const [storedTerms, setTerms] = useState<string[]>([]);
  const [termsOwner, setTermsOwner] = useState(scope);
  const terms = termsOwner === scope ? storedTerms : [];
  const [loading, setLoading] = useState(true);
  const [failed, setFailed] = useState(false);
  const loadGeneration = useRef(0);

  const load = useCallback(async () => {
    const generation = ++loadGeneration.current;
    const local = await loadRecentSearches(isSignedIn ? userId : null);
    try {
      const server = isSignedIn ? (await api.public.recent(30)).recent.map((r) => r.query) : [];
      if (generation !== loadGeneration.current) return;
      setTermsOwner(isSignedIn ? userId : null);
      setTerms(mergeRecent(local, server, 30));
      setFailed(false);
    } catch {
      if (generation !== loadGeneration.current) return;
      setTermsOwner(isSignedIn ? userId : null);
      // The on-device list still shows when the server history can't load.
      setTerms(local);
      setFailed(local.length === 0);
    } finally {
      if (generation === loadGeneration.current) setLoading(false);
    }
  }, [api, isSignedIn, userId]);

  useEffect(() => {
    setTerms([]);
    setLoading(true);
    void load();
    return () => { loadGeneration.current += 1; };
  }, [load]);
  const pull = usePullToRefresh(load);

  function submitTerm(term: string) {
    router.push({ pathname: '/buyer-search', params: { q: term } } as never);
  }

  async function removeTerm(term: string) {
    setTerms((current) => current.filter((t) => t !== term));
    await removeRecentSearch(term, isSignedIn ? userId : null);
    if (isSignedIn) {
      try { await api.public.removeRecent(term); } catch { /* row already optimistically removed */ }
    }
  }

  function confirmClearAll() {
    // Same explanatory copy Instagram uses on this alert — the owner asked
    // for a 1:1 mimic of this exact flow.
    Alert.alert(
      'Clear search history?',
      "You're about to clear your search history. This can't be undone.",
      [
        { text: 'Keep', style: 'cancel' },
        {
          text: 'Clear history',
          style: 'destructive',
          onPress: async () => {
            haptics.warning();
            setTerms([]);
            await clearRecentSearches(isSignedIn ? userId : null);
            if (isSignedIn) {
              try { await api.public.clearRecent(); } catch {
                Alert.alert('Couldn’t clear search history', 'Your searches were cleared on this device, but could not be cleared from your account. Please try again.');
                await load();
              }
            }
          },
        },
      ],
    );
  }

  const hasTerms = terms.length > 0;

  return (
    <View style={{ flex: 1, backgroundColor: theme.background }}>
      <ScreenHeader
        title="Recent searches"
        // Only offered when there is something to clear.
        rightElement={hasTerms ? (
          <PressableScale
            onPress={() => { confirmClearAll(); }}
            disabled={!hasTerms}
            accessibilityRole="button"
            accessibilityLabel="Clear all recent searches"
            accessibilityState={{ disabled: !hasTerms }}
            // justifyContent: PressableScale's 44pt min height otherwise
            // pins the label to the top, above the title's center line.
            style={{ paddingHorizontal: 4, paddingVertical: 4, justifyContent: 'center' }}
          >
            <Text style={[TYPE_SCALE.body, { fontFamily: FONT.semibold, color: hasTerms ? theme.text : TEXT_DISABLED }]}>Clear all</Text>
          </PressableScale>
        ) : undefined}
      />
      {!loading && !hasTerms && failed ? (
        <ErrorState message="Couldn't load your searches." onRetry={() => { void load(); }} style={{ flex: 1 }} />
      ) : !loading && !hasTerms ? (
        <EmptyState icon="clock" title="No search history" description="Searches you make will show up here." />
      ) : (
        <FlatList
          data={terms}
          refreshControl={pull.refreshControl}
          contentContainerStyle={{ paddingBottom: insets.bottom + SPACING.xl }}
          keyExtractor={(term) => term}
          renderItem={({ item }) => (
            <RecentSearchRow term={item} onPress={() => submitTerm(item)} onRemove={() => removeTerm(item)} />
          )}
        />
      )}
    </View>
  );
}
