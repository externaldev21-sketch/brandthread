import React, { useState, useCallback, useEffect } from 'react';
import { useColors } from '@/hooks/useColors';
import { normalizeCustomDomain } from '@/lib/customDomain';
import { useAppTheme } from '@/contexts/AppThemeContext';
import {
  View, Text, ScrollView, TextInput, TouchableOpacity,
  StyleSheet, Alert, ActivityIndicator,
} from 'react-native';
import * as Clipboard from 'expo-clipboard';
import { useRouter, useFocusEffect, useLocalSearchParams } from 'expo-router';
import { Icon } from '@/components/ui/Icon';
import { promptUpgradeOnPlanGate } from '@/lib/planUpgradePrompt';
import { ScreenHeader } from '@/components/ScreenHeader';
import { confirmChoice } from '@/lib/confirmChoice';
import {
  SURFACE,
  FG, MUTED, SUBTLE, PURPLE, PURPLE_LIGHT, PURPLE_DIM,
  CYAN, CYAN_DIM, SUCCESS, SUCCESS_DIM, ORANGE, ORANGE_DIM,
  FONT, FS, SP, RADIUS, ICON,
} from '@/lib/theme';
import { BrandthreadCard, PrimaryButton, SecondaryButton, SectionHeader, StatusBadge } from '@/components/BrandthreadUI';
import { getStorefront } from '@/services/storeService';
import { useApi, type StoreSubdomainState } from '@/lib/api';
import { ErrorState } from '@/components/ui/ErrorState';
import { isSellerDevPreview, isPreviewDemoMode } from '@/lib/devPreview';
import {
  DEMO_STORE_SUBDOMAIN, EMPTY_STORE_SUBDOMAIN, canSaveSubdomain, initialSubdomainInput,
  normalizeSubdomainInput, subdomainErrorMessage,
} from '@/lib/storeSubdomain';
import type { StoreAddress } from '@/lib/storeAddress.types';
import { StoreDomain } from '@/services/storeTypes';
import { isSellerSetupOrigin, leaveSetupFlow } from '@/lib/setupNavigation';
import { completeSetupTaskWhen } from '@/lib/setupCompletion';
import { isBuyerDevPreview } from '@/lib/devPreview';

type MergedDomain = StoreDomain & { dnsToken?: string };

export default function StoreDomainScreen() {
  const { theme } = useAppTheme();
  const dm = makeStyles(theme);
  const { primary: PURPLE, accent: PURPLE_DIM, accentForeground: PURPLE_LIGHT, info: CYAN } = useColors();
  const router = useRouter();
  const params = useLocalSearchParams<{ from?: string }>();
  const api = useApi();
  const [domains, setDomains] = useState<MergedDomain[]>([]);
  const [adding, setAdding] = useState(false);
  const [newDomain, setNewDomain] = useState('');
  const [subdomainInput, setSubdomainInput] = useState('');
  const [saving, setSaving] = useState(false);
  const [verifying, setVerifying] = useState<string | null>(null);
  // Brandthread subdomain — server-owned (GET/PUT /api/store/subdomain).
  const [btState, setBtState] = useState<StoreSubdomainState | null>(null);
  const [btLoading, setBtLoading] = useState(true);
  const [btLoadFailed, setBtLoadFailed] = useState(false);
  const [availabilityError, setAvailabilityError] = useState<string | null>(null);
  // Signed-out dev web preview: never call protected APIs.
  const inPreview = isSellerDevPreview();
  // What the server says is actually switched on (BT-307/317/318): nothing is
  // shown as live or verified until it really serves the store.
  const [address, setAddress] = useState<StoreAddress | null>(null);
  const hosting = {
    subdomainsLive: address?.subdomainsLive === true,
    customDomainsLive: address?.customDomainsLive === true,
    cnameTarget: address?.cnameTarget ?? null,
  };

  const leaveSetupDestination = () => {
    // Pop to the exact screen underneath (dashboard / setup checklist / tab);
    // only a cold deep link with no history falls back to the `from` origin.
    leaveSetupFlow(router, params.from);
  };

  const loadSubdomain = useCallback(async () => {
    setBtLoading(true);
    setBtLoadFailed(false);
    try {
      const next = inPreview
        ? (isPreviewDemoMode() ? DEMO_STORE_SUBDOMAIN : EMPTY_STORE_SUBDOMAIN)
        : await api.store.subdomain();
      setBtState(next);
      setSubdomainInput(initialSubdomainInput(next));
      setAvailabilityError(null);
    } catch {
      setBtLoadFailed(true);
    } finally {
      setBtLoading(false);
    }
  }, [api, inPreview]);

  const load = useCallback(async () => {
    // Signed-out web preview: custom domains come from a protected API.
    if (inPreview || isBuyerDevPreview()) { setDomains([]); return; }
    const nextAddress = await api.store.address().catch(() => null);
    setAddress(nextAddress);
    try {
      const apiDomains = await (api as any).store.domains() as any[];
      const customFromApi: MergedDomain[] = (apiDomains ?? []).map((d: any) => ({
        id:                 d.id,
        type:               'custom' as const,
        customDomain:       d.domain,
        verificationStatus: d.verified ? 'verified' : 'pending',
        sslStatus:          d.verified ? 'active' : 'pending',
        isPrimary:          false,
        dnsToken:           d.verifyToken,
      }));
      setDomains(customFromApi);
      await completeSetupTaskWhen(
        'connect_domain',
        customFromApi.some(domain => domain.verificationStatus === 'verified'),
      );
    } catch {
      // Device-only entries were never DNS-checked by the server: never show them as verified.
      const s = await getStorefront().catch(() => null);
      if (!s) return;
      setDomains(s.domains
        .filter(d => d.type === 'custom')
        .map(d => ({ ...d, verificationStatus: 'pending' as const, sslStatus: 'pending' as const })));
    }
  }, [api, inPreview]);

  useFocusEffect(useCallback(() => { load(); loadSubdomain(); }, [load, loadSubdomain]));

  const customDomains = domains.filter(d => d.type === 'custom') as MergedDomain[];

  // Live availability check (debounced) for a changed subdomain.
  useEffect(() => {
    const value = normalizeSubdomainInput(subdomainInput);
    setAvailabilityError(null);
    if (inPreview || !btState || !value || value === btState.subdomain) return;
    let cancelled = false;
    const t = setTimeout(() => {
      api.store.subdomainAvailability(value)
        .then(r => { if (!cancelled && !r.available) setAvailabilityError(r.message ?? 'That subdomain is not available.'); })
        .catch(() => { /* the claim itself re-validates on Save */ });
    }, 400);
    return () => { cancelled = true; clearTimeout(t); };
  }, [api, inPreview, btState, subdomainInput]);

  const canSave = canSaveSubdomain({
    loading: btLoading, loadFailed: btLoadFailed, saving,
    input: subdomainInput, state: btState, unavailable: !!availabilityError,
  });

  const saveSubdomain = async () => {
    if (!canSave) return;
    const value = normalizeSubdomainInput(subdomainInput);
    setSaving(true);
    try {
      const next = inPreview
        ? { ...(btState ?? EMPTY_STORE_SUBDOMAIN), subdomain: value, assignedSlug: value, status: 'active' as const, suggestion: null, url: `https://${value}.brandthread.app` }
        : await api.store.claimSubdomain(value);
      setBtState(next);
      setSubdomainInput(initialSubdomainInput(next));
      Alert.alert('Saved', 'Subdomain updated.');
    } catch (err) {
      const message = subdomainErrorMessage(err);
      setAvailabilityError(message);
      Alert.alert("Couldn't update subdomain", message);
    } finally {
      setSaving(false);
    }
  };

  const handleSaveSubdomain = async () => {
    if (!canSave) return;
    const previous = btState?.subdomain;
    if (previous && normalizeSubdomainInput(subdomainInput) !== previous) {
      const confirmed = await confirmChoice({
        title: 'Change store address?',
        message: `Your old address ${previous}.brandthread.app will redirect to your new address for 30 days, then stop working. Nobody else can claim it during those 30 days.`,
        cancel: 'Cancel', confirm: 'Change address',
      });
      if (!confirmed) return;
    }
    await saveSubdomain();
  };

  const handleCopySubdomain = async () => {
    if (!btState?.url) return;
    try {
      await Clipboard.setStringAsync(btState.url);
      Alert.alert('Copied', btState.url);
    } catch {
      Alert.alert("Couldn't copy", btState.url);
    }
  };

  const handleConnectDomain = async () => {
    if (connectingDomain) return;
    const parsed = normalizeCustomDomain(newDomain);
    if (!parsed.ok) { setDomainError(parsed.error); return; }
    setDomainError(null);
    setConnectingDomain(true);
    try {
      const result = await (api as any).store.addDomain(parsed.domain);
      await load();
      setNewDomain('');
      setAdding(false);
      const instructions = result?.verificationInstructions ?? `Add a TXT record _brandthread-verify.${parsed.domain} pointing to your verification token.`;
      Alert.alert('Domain Added', instructions);
    } catch (e) {
      if (promptUpgradeOnPlanGate(e, router)) return;
      Alert.alert("Couldn't connect domain", 'Check your connection and try again.');
    } finally {
      setConnectingDomain(false);
    }
  };
  // Busy + inline error for "Add Domain" (double taps used to submit twice,
  // and "my brand" or a pasted URL was sent as-is).
  const [connectingDomain, setConnectingDomain] = useState(false);
  const [domainError, setDomainError] = useState<string | null>(null);

  const handleVerifyDomain = async (domainId: string) => {
    setVerifying(domainId);
    try {
      const verifiedDomain = await (api as any).store.verifyDomain(domainId);
      if (verifiedDomain?.verified !== true) {
        throw new Error('Domain verification is still pending.');
      }
      await completeSetupTaskWhen('connect_domain', verifiedDomain?.verified === true);
      await load();
      // Only the TXT record is checked; the domain serves the store once the
      // CNAME points at our host (BT-318).
      Alert.alert('DNS verified', hosting.cnameTarget
        ? `Point a CNAME for ${verifiedDomain?.domain ?? 'your domain'} to ${hosting.cnameTarget} to finish connecting it.`
        : 'Your TXT record is in place.');
    } catch {
      Alert.alert('Not verified yet', 'DNS changes can take up to 48 hours to propagate. Check your registrar and try again.');
    } finally {
      setVerifying(null);
    }
  };

  const handleRemoveDomain = async (domainId: string, domainName: string) => {
    Alert.alert('Remove domain?', `Remove ${domainName}?`, [
      { text: 'Keep', style: 'cancel' },
      {
        text: 'Remove domain', style: 'destructive', onPress: async () => {
          try {
            await (api as any).store.deleteDomain(domainId);
          } catch {
            Alert.alert("Couldn't remove domain", 'Check your connection and try again.');
          }
          await load();
        },
      },
    ]);
  };

  const verificationBadge = (status: StoreDomain['verificationStatus']) => {
    if (status === 'verified') return <StatusBadge label="Verified" variant="success" small />;
    if (status === 'pending') return <StatusBadge label="Pending DNS" variant="warning" small />;
    if (status === 'failed') return <StatusBadge label="Failed" variant="error" small />;
    return <StatusBadge label="Not Started" variant="neutral" small />;
  };

  return (
    <View style={dm.root}>
      <ScreenHeader title="Domains" onBack={leaveSetupDestination} />

      <ScrollView showsVerticalScrollIndicator={false} contentContainerStyle={dm.scroll}>

        {/* Brandthread Subdomain */}
        <SectionHeader title="SUBDOMAIN" style={dm.sh} />
        {btLoadFailed ? (
          <BrandthreadCard style={dm.card}>
            <ErrorState message="Couldn't load your subdomain." onRetry={loadSubdomain} />
          </BrandthreadCard>
        ) : btLoading && !btState ? (
          <BrandthreadCard style={dm.card}>
            <ActivityIndicator color={MUTED} />
          </BrandthreadCard>
        ) : (
          <BrandthreadCard style={dm.card}>
            <View style={dm.urlInputRow}>
              <TextInput returnKeyType="done"
                // minWidth 0: on web a TextInput keeps its intrinsic width under
                // flex: 1 and pushes the .brandthread.app suffix off the card.
                style={[dm.input, { flex: 1, minWidth: 0 }]}
                value={subdomainInput}
                onChangeText={setSubdomainInput}
                placeholder="yourstore"
                placeholderTextColor={SUBTLE}
                autoCapitalize="none"
                autoCorrect={false}
                editable={!btLoading && !saving}
              />
              <Text style={dm.urlSuffix}>.brandthread.app</Text>
            </View>
            {hosting.subdomainsLive && subdomainInput ? (
              <Text style={dm.urlPreview}>https://{subdomainInput}.brandthread.app</Text>
            ) : address?.liveUrl ? (
              <Text style={dm.urlPreview}>Store link: {address.liveUrl.replace(/^https:\/\//, '')}</Text>
            ) : null}
            {availabilityError ? <Text style={dm.noteText}>{availabilityError}</Text> : null}
            <View style={dm.badgeRow}>
              {hosting.subdomainsLive && btState?.status === 'active'
                ? <StatusBadge label="Live" variant="success" small />
                : <StatusBadge label={btState?.status === 'active' ? 'Claimed' : 'Not claimed'} variant="neutral" small />}
            </View>
            {btState?.status === 'active' && btState.url ? (
              <SecondaryButton label="Copy link" small accent={MUTED} onPress={handleCopySubdomain} style={{ marginBottom: SP.sm }} />
            ) : null}
            <PrimaryButton label={saving ? 'Saving...' : 'Save Subdomain'} onPress={handleSaveSubdomain} loading={saving} disabled={!canSave} small />
          </BrandthreadCard>
        )}

        {/* Custom Domains */}
        {(hosting.customDomainsLive || customDomains.length > 0) && <SectionHeader title="CUSTOM" style={dm.sh} />}
        {customDomains.map(cd => (
          <BrandthreadCard key={cd.id} style={dm.card}>
            <View style={dm.domainRow}>
              <Text style={dm.domainName}>{cd.customDomain}</Text>
              {cd.isPrimary && <StatusBadge label="★ Primary" variant="purple" small />}
            </View>
            <View style={dm.badgeRow}>
              {cd.verificationStatus === 'verified'
                ? <StatusBadge label="DNS verified" variant="neutral" small />
                : verificationBadge(cd.verificationStatus)}
            </View>

            {cd.verificationStatus === 'pending' && (
              <BrandthreadCard style={dm.dnsCard}>
                <Text style={dm.dnsTitle}>Add these DNS records to your registrar:</Text>
                <View style={dm.dnsRow}>
                  <Text style={dm.dnsType}>TXT</Text>
                  <Text style={dm.dnsHost}>_brandthread-verify.{cd.customDomain}</Text>
                </View>
                {cd.dnsToken ? (
                  <View style={dm.dnsRow}>
                    <Text style={[dm.dnsType, { color: CYAN }]}>Value</Text>
                    <Text style={[dm.dnsHost, { color: CYAN, flexWrap: 'wrap', flex: 1 }]}>{cd.dnsToken}</Text>
                  </View>
                ) : null}
                {hosting.cnameTarget ? (
                  <View style={dm.dnsRow}>
                    <Text style={dm.dnsType}>CNAME</Text>
                    <Text style={dm.dnsHost}>{cd.customDomain} → {hosting.cnameTarget}</Text>
                  </View>
                ) : null}
                <Text style={dm.dnsNote}>DNS changes can take up to 48 hours to propagate.</Text>
                <SecondaryButton
                  label={verifying === cd.id ? 'Checking...' : 'Verify DNS'}
                  small
                  accent={SUCCESS}
                  onPress={() => handleVerifyDomain(cd.id)}
                  disabled={verifying === cd.id}
                />
              </BrandthreadCard>
            )}

            {cd.verificationStatus === 'verified' && hosting.customDomainsLive && (
              <BrandthreadCard style={[dm.dnsCard, { borderColor: SUCCESS, backgroundColor: SUCCESS_DIM }]}>
                <View style={{ flexDirection: 'row', alignItems: 'center', gap: SP.sm }}>
                  <Icon name="check-circle" size={ICON.sm} color={SUCCESS} />
                  <Text style={{ color: SUCCESS, fontFamily: FONT.semibold, fontSize: FS.sm }}>
                    Domain is live at https://{cd.customDomain}
                  </Text>
                </View>
              </BrandthreadCard>
            )}

            <View style={dm.actionRow}>
              <SecondaryButton
                label="Remove"
                small
                accent={MUTED}
                onPress={() => handleRemoveDomain(cd.id, cd.customDomain ?? '')}
                style={{ flex: 1 }}
              />
            </View>
          </BrandthreadCard>
        ))}

        {hosting.customDomainsLive ? (
        !adding ? (
          <TouchableOpacity style={dm.addDomainBtn} onPress={() => setAdding(true)}>
            <Icon name="plus" size={ICON.sm} color={PURPLE_LIGHT} />
            <Text style={dm.addDomainText}>Connect custom domain</Text>
          </TouchableOpacity>
        ) : (
          <BrandthreadCard style={dm.card}>
            <Text style={dm.fieldLabel}>Custom Domain</Text>
            <TextInput returnKeyType="done"
              style={dm.input}
              value={newDomain}
              onChangeText={(v) => { setNewDomain(v); setDomainError(null); }}
              placeholder="yourbrand.com"
              placeholderTextColor={SUBTLE}
              autoCapitalize="none"
              autoCorrect={false}
              keyboardType="url"
              autoFocus
            />
            {domainError ? <Text style={[dm.noteText, { color: theme.error }]} accessibilityLiveRegion="polite">{domainError}</Text> : null}
            <Text style={dm.noteText}>
              You'll receive DNS instructions after adding. No domain purchase required — just configure your existing domain registrar.
            </Text>
            <View style={dm.actionRow}>
              <SecondaryButton label="Cancel" small accent={MUTED} onPress={() => { setAdding(false); setNewDomain(''); }} style={{ flex: 1 }} />
              <PrimaryButton label="Add Domain" small onPress={handleConnectDomain} disabled={!newDomain.trim() || connectingDomain} loading={connectingDomain} style={{ flex: 1 }} />
            </View>
          </BrandthreadCard>
        )
        ) : null}
      </ScrollView>
    </View>
  );
}

const makeStyles = (theme: ReturnType<typeof useAppTheme>['theme']) => {
  const PURPLE_LIGHT = theme.accentLight;
  const CYAN = theme.secondary;
  const FG = theme.text;
  const MUTED = theme.muted;
  const SURFACE = theme.surface;
  return StyleSheet.create({
  root: { flex: 1, backgroundColor: 'transparent' },
  scroll: { paddingBottom: 60, paddingTop: SP.md },
  sh: { marginTop: SP.lg, marginBottom: SP.sm },
  card: { marginHorizontal: SP.md, marginBottom: SP.sm, gap: SP.md },
  urlInputRow: { flexDirection: 'row', alignItems: 'center', gap: SP.sm },
  input: {
    fontSize: FS.base, fontFamily: FONT.regular, color: FG,
    backgroundColor: SURFACE, borderRadius: RADIUS.sm,
    borderWidth: 1, borderColor: 'rgba(255,255,255,0.07)',
    paddingHorizontal: SP.md, paddingVertical: 10,
  },
  urlSuffix: { flexShrink: 0, fontSize: FS.sm, fontFamily: FONT.medium, color: MUTED },
  urlPreview: { fontSize: FS.sm, fontFamily: FONT.medium, color: CYAN },
  badgeRow: { flexDirection: 'row', gap: SP.sm, flexWrap: 'wrap' },
  domainRow: { flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between' },
  domainName: { fontSize: FS.base, fontFamily: FONT.semibold, color: FG },
  dnsCard: { backgroundColor: SURFACE, gap: SP.sm },
  dnsTitle: { fontSize: FS.sm, fontFamily: FONT.semibold, color: MUTED },
  dnsRow: { flexDirection: 'row', gap: SP.md, alignItems: 'flex-start' },
  dnsType: { fontSize: FS.xs, fontFamily: FONT.bold, color: FG, minWidth: 50 },
  dnsHost: { fontSize: FS.xs, fontFamily: FONT.regular, color: FG },
  dnsNote: { fontSize: FS.xs, fontFamily: FONT.regular, color: MUTED },
  actionRow: { flexDirection: 'row', gap: SP.sm },
  addDomainBtn: {
    flexDirection: 'row', alignItems: 'center', gap: SP.sm,
    marginHorizontal: SP.md, paddingVertical: SP.md,
    borderWidth: 1, borderColor: PURPLE_LIGHT, borderStyle: 'dashed',
    borderRadius: RADIUS.md, justifyContent: 'center',
  },
  addDomainText: { fontSize: FS.base, fontFamily: FONT.semibold, color: PURPLE_LIGHT },
  fieldLabel: { fontSize: FS.sm, fontFamily: FONT.semibold, color: MUTED },
  noteText: { fontSize: FS.xs, fontFamily: FONT.regular, color: MUTED },
  });
};
