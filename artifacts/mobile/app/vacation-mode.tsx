import { friendlyError } from '@/lib/friendlyError';
import * as Haptics from 'expo-haptics';
/**
 * Seller Vacation Mode
 * Route: /vacation-mode
 */
import React, { useState, useCallback } from 'react';
import { goBackOr } from '@/lib/navigation/goBackOr';

import { futureDateInputError, toDateInputValue } from '@/lib/calendarDate';

import { View, Text, ScrollView, TouchableOpacity, TextInput, StyleSheet, Alert, ActivityIndicator } from 'react-native';

import { Icon } from '@/components/ui/Icon';

import { useRouter, useFocusEffect } from 'expo-router';

import { useSafeAreaInsets } from 'react-native-safe-area-context';


import { haptics } from '@/lib/haptics';

import { useApi } from '@/hooks/useApi';

import { ScreenHeader } from '@/components/ScreenHeader';

import { BG, CARD, CARD_ELEVATED, BORDER, FG, MUTED, SUBTLE, PURPLE, PURPLE_LIGHT, PURPLE_DIM, SUCCESS, SUCCESS_DIM, ORANGE, RED, FONT, FS, SP, RADIUS, COMP } from '@/lib/theme';

import { useAppTheme } from '@/contexts/AppThemeContext';

import { HapticSwitch } from '@/components/BrandthreadUI';

import { ErrorState } from '@/components/ui/ErrorState';

import { useAuth } from '@clerk/expo';

import { isSellerDevPreview } from '@/lib/devPreview';

import { NativeDateTimeField } from '@/components/ui/NativeDateTimeField';

import { dateToYmd, startOfToday, startOfTomorrow, ymdToDate } from '@/lib/dateTimeField';

import { crispPx } from '@/lib/crispPixel';

export default function VacationModeScreen() {
  const { theme } = useAppTheme();
  const { accent: PURPLE } = theme;
  const s = React.useMemo(() => createStyles(theme), [theme]);
  const router = useRouter();
  const insets = useSafeAreaInsets();
  const api    = useApi();
  const { isLoaded: isAuthLoaded, isSignedIn, userId } = useAuth();
  // ?bt_preview=seller with no signed-in account: no token for the protected
  // vacation endpoints — never call them (same guard as app/finance.tsx).
  const isPreviewMode = isSellerDevPreview();
  const skipProtectedReads = (isPreviewMode && !userId) || (isPreviewMode && (!isAuthLoaded || !isSignedIn));

  const [loading,         setLoading]         = useState(!skipProtectedReads);
  // True when the current vacation state failed to load. Save stays blocked
  // until the real state is known, so it can never PUT the defaults
  // (vacationMode:false, message:null) over a seller's live away settings.
  const [loadError,       setLoadError]       = useState(false);
  const [saving,          setSaving]          = useState(false);
  const [vacationMode,    setVacationMode]    = useState(false);
  const [message,         setMessage]         = useState('');
  const [returnDate,      setReturnDate]      = useState('');
  const [returnDateError, setReturnDateError] = useState<string | null>(null);
  const [planPauseMessage, setPlanPauseMessage] = useState<string | null>(null);

  const load = useCallback(() => {
    if (skipProtectedReads) { setLoading(false); return; }
    setLoading(true);
    setLoadError(false);
    Promise.resolve()
      .then(() => (api as any).seller.vacation.get())
      .then((d: any) => {
        setVacationMode(d?.vacationMode ?? false);
        setMessage(d?.vacationMessage ?? '');
        setPlanPauseMessage(d?.planPauseMessage ?? null);
        if (d?.vacationUntil) {
          setReturnDate(toDateInputValue(d.vacationUntil));
        }
      })
      .catch(() => setLoadError(true))
      .finally(() => setLoading(false));
  }, [api, skipProtectedReads]);

  useFocusEffect(load);

  async function handleSave() {
    if (loading || loadError || skipProtectedReads) return;
    
    const dateError = vacationMode ? futureDateInputError(returnDate)
      || (returnDate.trim() === dateToYmd(startOfToday()) ? 'Choose a return date after today.' : null) : null;
    if (dateError) { setReturnDateError(dateError); return; }
    setSaving(true);
    try {
      await api.seller.vacation.update({
        vacationMode,
        vacationMessage: message.trim() || null,
        vacationUntil:   vacationMode && returnDate.trim() ? returnDate.trim() : null,
      });
      Alert.alert(
        vacationMode ? 'Vacation mode is on' : 'Your store is open',
        vacationMode
          ? 'Buyers will see an away banner on your storefront. New orders are paused.'
          : 'Your store is open again. Buyers can place new orders.',
        [{ text: 'Done', onPress: () => goBackOr(router) }],
      );
    } catch (e: any) {
      Alert.alert("Couldn't save", friendlyError(e, 'Try again.'));
    } finally {
      setSaving(false);
    }
  }

  if (loading) {
    return (
      <View style={s.root}>
        <ScreenHeader title="Vacation mode" />
        <View style={{ flex: 1, alignItems: 'center', justifyContent: 'center' }}>
          <ActivityIndicator color={PURPLE} />
        </View>
      </View>
    );
  }

  if (loadError) {
    return (
      <View style={s.root}>
        <ScreenHeader title="Vacation mode" />
        <ErrorState message="Couldn't load your vacation settings." onRetry={load} />
      </View>
    );
  }

  const saveDisabled = saving || loading || loadError || skipProtectedReads;

  return (
    <View style={s.root}>
      <ScreenHeader title="Vacation mode" />

      <ScrollView showsVerticalScrollIndicator={false} contentContainerStyle={{ padding: SP.md, paddingBottom: Math.max(insets.bottom, SP.md) + COMP.tabBarH + SP.md }}>
        {planPauseMessage && (
          <View style={s.infoCard}>
            <Text style={s.infoBulletText}>{planPauseMessage}</Text>
            <TouchableOpacity disabled={saving} accessibilityRole="button" onPress={async () => {
              setSaving(true);
              try {
                await api.seller.subscriptionRetention.resume();
                setPlanPauseMessage(null);
                setVacationMode(false);
                setReturnDate('');
                load();
              } catch {
                Alert.alert("Couldn't resume your plan", 'Try again in a moment.');
              } finally { setSaving(false); }
            }}>
              <Text style={s.infoTitle}>Resume plan and reopen store</Text>
            </TouchableOpacity>
          </View>
        )}

        {/* Status hero card */}
        <View style={[s.statusCard, { borderColor: BORDER }]}>
          <View style={[s.statusIndicator, { backgroundColor: vacationMode ? MUTED : FG }]} />
          <View style={{ flex: 1 }}>
            <Text style={s.statusTitle}>
              {vacationMode ? 'Currently away' : 'Store open'}
            </Text>
            <Text style={s.statusSub}>
              {vacationMode
                ? 'Your storefront shows an away banner. New orders are paused.'
                : 'Your storefront is live and accepting orders.'}
            </Text>
          </View>
        </View>

        {/* Toggle */}
        <View style={s.toggleCard}>
          <View style={{ flex: 1 }}>
            <Text style={s.toggleLabel}>Enable vacation mode</Text>
            <Text style={s.toggleSub}>Pause new orders without hiding your listings</Text>
          </View>
          <HapticSwitch
            value={vacationMode}
            onValueChange={setVacationMode}
          />
        </View>

        {/* Away message (shown when toggled on) */}
        {vacationMode && (
          <View style={s.card}>
            <Text style={s.label}>Away message <Text style={s.optional}>(optional)</Text></Text>
            <TextInput
              style={s.input}
              value={message}
              onChangeText={setMessage}
              maxLength={300}
              placeholder="We're away until Mar 4. Thanks for your patience."
              placeholderTextColor={MUTED}
              multiline
              numberOfLines={3}
              textAlignVertical="top"
            />
            <Text style={s.optional}>{message.length}/300</Text>

            <NativeDateTimeField
              mode="date"
              label="Return date (optional)"
              value={ymdToDate(returnDate)}
              onChange={(d) => { setReturnDate(dateToYmd(d)); setReturnDateError(null); }}
              onClear={() => setReturnDate('')}
              minimumDate={startOfTomorrow()}
              style={{ marginTop: SP.sm }}
              testID="vacation-return-date"
            />
            {returnDateError
              ? <Text style={[s.fieldHint, { color: RED }]} accessibilityLiveRegion="polite">{returnDateError}</Text>
              : <Text style={s.fieldHint}>Your store reopens on this date.</Text>}
          </View>
        )}

        {/* Info bullets */}
        <View style={s.infoCard}>
          <Text style={s.infoTitle}>What vacation mode does</Text>
          {[
            { icon: 'alert-triangle', text: 'Buyers see an "Away" banner on your storefront', color: MUTED },
            { icon: 'x-circle',       text: 'New orders cannot be placed while active',       color: MUTED },
            { icon: 'message-circle', text: 'Buyers cannot start conversations or send new messages while active', color: MUTED },
            { icon: 'check-circle',   text: 'Your products and listings stay visible',        color: MUTED },
            { icon: 'package',        text: 'Existing orders are completely unaffected',      color: MUTED },
            { icon: 'bell-off',       text: 'Drop announcements are paused automatically',    color: MUTED },
          ].map((item, i) => (
            <View key={i} style={s.infoBullet}>
              <Icon name={item.icon as any} size={14} color={item.color} />
              <Text style={s.infoBulletText}>{item.text}</Text>
            </View>
          ))}
        </View>

        {/* Save button */}
        <TouchableOpacity
          style={[s.saveBtn, saveDisabled && { opacity: 0.6 }]}
          onPress={handleSave}
          disabled={saveDisabled}
          activeOpacity={0.85}
        >
          {saving
            ? <ActivityIndicator color={theme.onAccent} />
            : <Text style={s.saveBtnText}>Save changes</Text>
          }
        </TouchableOpacity>

      </ScrollView>
    </View>
  );
}

const createStyles = (theme: { accent: string; onAccent: string }) => {
  const { accent: PURPLE } = theme;
  return StyleSheet.create({
  root:       { flex: 1, backgroundColor: 'transparent' },

  statusCard: { flexDirection: 'row', alignItems: 'center', gap: 14, backgroundColor: CARD, borderWidth: crispPx(1.5), borderRadius: RADIUS.md, padding: SP.md, marginBottom: SP.md },
  statusIndicator: { width: 10, height: 10, borderRadius: 5 },
  statusTitle:{ fontSize: FS.base, fontFamily: FONT.bold, color: FG, marginBottom: 2 },
  statusSub:  { fontSize: FS.sm, fontFamily: FONT.regular, color: MUTED },

  toggleCard: { flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between', backgroundColor: CARD, borderWidth: 1, borderColor: BORDER, borderRadius: RADIUS.md, padding: SP.md, marginBottom: SP.md },
  toggleLabel:{ fontSize: FS.base, fontFamily: FONT.semibold, color: FG, marginBottom: 2 },
  toggleSub:  { fontSize: FS.sm, fontFamily: FONT.regular, color: MUTED },

  card:       { backgroundColor: CARD, borderWidth: 1, borderColor: BORDER, borderRadius: RADIUS.md, padding: SP.md, marginBottom: SP.md },
  label:      { fontSize: FS.xs, fontFamily: FONT.semibold, color: MUTED, marginBottom: 6 },
  optional:   { fontFamily: FONT.regular, textTransform: 'none', letterSpacing: 0 },
  input:      { backgroundColor: CARD_ELEVATED, borderWidth: 1, borderColor: BORDER, borderRadius: RADIUS.sm, paddingHorizontal: SP.sm, paddingVertical: 12, color: FG, fontFamily: FONT.regular, fontSize: FS.sm, minHeight: 44 },
  fieldHint:  { fontSize: FS.xs, fontFamily: FONT.regular, color: MUTED, marginTop: 6 },

  infoCard:     { backgroundColor: CARD, borderWidth: 1, borderColor: BORDER, borderRadius: RADIUS.md, padding: SP.md, marginBottom: SP.xl },
  infoTitle:    { fontSize: FS.sm, fontFamily: FONT.semibold, color: FG, marginBottom: SP.sm },
  infoBullet:   { flexDirection: 'row', alignItems: 'flex-start', gap: 10, marginBottom: 10 },
  infoBulletText:{ flex: 1, fontSize: FS.sm, fontFamily: FONT.regular, color: MUTED, lineHeight: 18 },

  saveBtn:    { backgroundColor: PURPLE, borderRadius: RADIUS.md, alignItems: 'center', paddingVertical: 16 },
  // onAccent, not '#fff': the accent is white in the black/white/silver
  // theme, so a hardcoded white label rendered invisible (QA-0172).
  saveBtnText:{ fontSize: FS.base, fontFamily: FONT.bold, color: theme.onAccent },
  });
};
