/**
 * Team invite accept screen — the deep-link target for invite links
 * (web: https://<domain>/team-invite?token=…, native: brandthread://team-invite?token=…).
 *
 * Signed-out visitors see the invite details and are routed into the normal
 * sign-up/onboarding flow; the token is stashed in AsyncStorage and the
 * AuthGate redirects back here once they're signed in and onboarded.
 */
import React, { useState, useEffect } from 'react';
import { View, Text, TouchableOpacity, StyleSheet, ActivityIndicator } from 'react-native';

import AsyncStorage from '@react-native-async-storage/async-storage';
import { useAuth } from '@clerk/expo';

import { useLocalSearchParams, useRouter } from 'expo-router';

import { Icon } from '@/components/ui/Icon';

import { Feather } from '@expo/vector-icons';

import { useColors } from '@/hooks/useColors';

import { useApi } from '@/lib/api';

import { ScreenHeader } from '@/components/ScreenHeader';

import { FONT } from '@/lib/theme';

export const PENDING_INVITE_KEY = 'bt:pendingTeamInvite';

const ROLE_LABEL: Record<string, string> = {
  owner: 'Owner', admin: 'Admin', finance: 'Finance', orders: 'Orders', marketing: 'Marketing', viewer: 'Viewer',
  manager: 'Manager', staff: 'Staff', packer: 'Packer',
};
const ROLE_DESC: Record<string, string> = {
  admin: 'Manage products, orders, inventory, analytics, customers, marketing, payouts and the team',
  finance: 'View balance, payouts, transactions and statements',
  orders: 'Manage orders, fulfillment and inventory',
  packer: 'See orders to pack and ship',
  marketing: 'Manage ads, boosts and discount codes',
  viewer: 'Read-only access to analytics and store data',
  manager: 'Manage products, orders, inventory, and analytics',
  staff: 'View and fulfill orders',
};

export default function TeamInviteScreen() {
  const colors = useColors();
  const router = useRouter();
  const api    = useApi();
  const { isSignedIn, isLoaded } = useAuth();
  const { token } = useLocalSearchParams<{ token?: string }>();

  const [invite, setInvite]     = useState<any | null>(null);
  const [loading, setLoading]   = useState(true);
  const [error, setError]       = useState<string | null>(null);
  const [accepting, setAccepting] = useState(false);
  const [accepted, setAccepted]   = useState(false);

  // Single-shot: arriving here consumes any pending-invite redirect.
  useEffect(() => {
    if (token) AsyncStorage.removeItem(PENDING_INVITE_KEY).catch(() => {});
  }, [token]);

  useEffect(() => {
    if (!token) {
      setError("This invite link isn't valid.");
      setLoading(false);
      return;
    }
    api.team.resolveInvite(String(token))
      .then((data: any) => {
        // Expired links return valid:false + expired:true (not a thrown error)
        if (data && !data.valid && data.expired) {
          setInvite(data); // keep in invite so we can render the expired state
        } else {
          setInvite(data);
        }
      })
      .catch(() => setError('This invite link is invalid or has expired.'))
      .finally(() => setLoading(false));
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [token]);

  const goToAuth = async () => {
    // Stash the token so the AuthGate brings the user back after sign-in + onboarding.
    await AsyncStorage.setItem(PENDING_INVITE_KEY, String(token));
    router.replace('/splash' as never);
  };

  const acceptInvite = async () => {
    setAccepting(true);
    try {
      await api.team.accept(String(token));
      await AsyncStorage.removeItem(PENDING_INVITE_KEY).catch(() => {});
      setAccepted(true);
    } catch (err: any) {
      const status = err?.status;
      setError(
        status === 409 ? 'This invite has already been used.'
          : status === 400 ? "You can't join your own team."
          : status === 404 || status === 410 ? 'This invite link is invalid or has expired.'
          : "Couldn't join the team. Check your connection and try again.",
      );
    }
    setAccepting(false);
  };

  const goToDashboard = async () => {
    // Team members work in the seller dashboard.
    await AsyncStorage.setItem('user_role', 'seller');
    router.replace('/(tabs)/' as never);
  };

  const brand = invite?.owner?.brandName ?? invite?.owner?.name ?? 'a Brandthread seller';
  const roleLabel = ROLE_LABEL[invite?.role] ?? invite?.role ?? '';

  return (
    <View style={styles.root}>
    <ScreenHeader title="Team invite" />
    <View style={[styles.container, { backgroundColor: 'transparent' }]}>
      <View style={[styles.card, { backgroundColor: colors.card, borderColor: colors.border }]}>
        {loading ? (
          <ActivityIndicator color={colors.primary} style={{ margin: 24 }} />
        ) : invite?.expired ? (
          <>
            <View style={[styles.icon, { backgroundColor: colors.warning + '22' }]}>
              <Icon name="clock" size={26} color={colors.warning} />
            </View>
            <Text style={[styles.title, { color: colors.foreground }]}>Invite link expired</Text>
            <Text style={[styles.sub, { color: colors.mutedForeground }]}>
              This invite link is no longer valid. Ask the store owner to send you a fresh one.
            </Text>
            <TouchableOpacity accessibilityRole="button" onPress={() => router.replace('/' as never)} activeOpacity={0.8} style={[styles.btn, { backgroundColor: colors.secondary, borderWidth: 1, borderColor: colors.border }]}>
              <Text style={[styles.btnText, { color: colors.foreground }]}>Back to Brandthread</Text>
            </TouchableOpacity>
          </>
        ) : error ? (
          <>
            <View style={[styles.icon, { backgroundColor: colors.secondary }]}>
              <Icon name="x-circle" size={26} color={colors.mutedForeground} />
            </View>
            <Text style={[styles.title, { color: colors.foreground }]}>Invite not available</Text>
            <Text style={[styles.sub, { color: colors.mutedForeground }]}>{error}</Text>
            <TouchableOpacity accessibilityRole="button" onPress={() => router.replace('/' as never)} activeOpacity={0.8} style={[styles.btn, { backgroundColor: colors.secondary, borderWidth: 1, borderColor: colors.border }]}>
              <Text style={[styles.btnText, { color: colors.foreground }]}>Back to Brandthread</Text>
            </TouchableOpacity>
          </>
        ) : accepted ? (
          <>
            <View style={[styles.icon, { backgroundColor: colors.success + '22' }]}>
              <Icon name="check-circle" size={26} color={colors.success} />
            </View>
            <Text style={[styles.title, { color: colors.foreground }]}>Invitation accepted</Text>
            <Text style={[styles.sub, { color: colors.mutedForeground }]}>
              You joined {brand} as {roleLabel}. You can now work in their store from the seller dashboard.
            </Text>
            <TouchableOpacity accessibilityRole="button" onPress={goToDashboard} activeOpacity={0.8} style={[styles.btn, { backgroundColor: colors.primary }]}>
              <Text style={[styles.btnText, { color: colors.primaryForeground }]}>Open dashboard</Text>
            </TouchableOpacity>
          </>
        ) : invite?.alreadyAccepted ? (
          <>
            <View style={[styles.icon, { backgroundColor: colors.primary + '22' }]}>
              <Icon name="info" size={26} color={colors.primary} />
            </View>
            <Text style={[styles.title, { color: colors.foreground }]}>Invite already accepted</Text>
            <Text style={[styles.sub, { color: colors.mutedForeground }]}>
              This invite to join {brand} has already been used.
            </Text>
            <TouchableOpacity accessibilityRole="button" onPress={() => router.replace('/' as never)} activeOpacity={0.8} style={[styles.btn, { backgroundColor: colors.secondary, borderWidth: 1, borderColor: colors.border }]}>
              <Text style={[styles.btnText, { color: colors.foreground }]}>Back to Brandthread</Text>
            </TouchableOpacity>
          </>
        ) : (
          <>
            <View style={[styles.icon, { backgroundColor: colors.primary + '22' }]}>
              <Icon name="users" size={26} color={colors.primary} />
            </View>
            <Text style={[styles.title, { color: colors.foreground }]}>Join {brand}</Text>
            <Text style={[styles.sub, { color: colors.mutedForeground }]}>
              You've been invited to join the team as <Text style={{ color: colors.foreground, fontFamily: FONT.semibold }}>{roleLabel}</Text>
              {ROLE_DESC[invite?.role] ? ` — ${ROLE_DESC[invite.role].toLowerCase()}` : ''}.
            </Text>
            <View style={[styles.inviteMeta, { borderColor: colors.border }]}>
              <Icon name="mail" size={13} color={colors.mutedForeground} />
              <Text style={{ color: colors.mutedForeground, fontSize: 12 }}>{invite?.email ? `Invite sent to ${invite.email}` : 'Invite sent'}</Text>
            </View>
            {!isLoaded ? (
              <ActivityIndicator color={colors.primary} style={{ marginTop: 20 }} />
            ) : isSignedIn ? (
              <TouchableOpacity accessibilityRole="button" onPress={acceptInvite} disabled={accepting} activeOpacity={0.8} style={[styles.btn, { backgroundColor: colors.primary, opacity: accepting ? 0.6 : 1 }]}>
                <Text style={[styles.btnText, { color: colors.primaryForeground }]}>
                  {accepting ? 'Joining…' : 'Accept invite'}
                </Text>
              </TouchableOpacity>
            ) : (
              <>
                <TouchableOpacity accessibilityRole="button" onPress={goToAuth} activeOpacity={0.8} style={[styles.btn, { backgroundColor: colors.primary }]}>
                  <Text style={[styles.btnText, { color: colors.primaryForeground }]}>Sign in to join</Text>
                </TouchableOpacity>
                <Text style={[styles.hint, { color: colors.mutedForeground }]}>
                  After you sign in, we'll bring you right back here.
                </Text>
              </>
            )}
          </>
        )}
      </View>
    </View>
    </View>
  );
}

const styles = StyleSheet.create({
  root: { flex: 1, backgroundColor: 'transparent' },
  container: { flex: 1, justifyContent: 'center', padding: 24 },
  card: { borderRadius: 16, borderWidth: 1, padding: 24, alignItems: 'center' },
  icon: { width: 56, height: 56, borderRadius: 28, alignItems: 'center', justifyContent: 'center', marginBottom: 14 },
  title: { fontSize: 20, fontFamily: FONT.bold, textAlign: 'center' },
  sub: { fontSize: 15, fontFamily: FONT.regular, textAlign: 'center', marginTop: 8, lineHeight: 20 },
  inviteMeta: { flexDirection: 'row', alignItems: 'center', gap: 6, borderWidth: 1, borderRadius: 8, paddingHorizontal: 12, paddingVertical: 8, marginTop: 16 },
  btn: { borderRadius: 12, paddingHorizontal: 20, paddingVertical: 13, marginTop: 18, alignSelf: 'stretch', alignItems: 'center' },
  btnText: { fontSize: 15, fontFamily: FONT.semibold },
  hint: { fontSize: 12, fontFamily: FONT.regular, marginTop: 10, textAlign: 'center' },
});
