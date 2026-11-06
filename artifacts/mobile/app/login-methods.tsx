/**
 * Brandthread — Login Methods
 * Shows all connected sign-in methods for the current account.
 */
import React, { useEffect, useMemo, useState, useRef } from 'react';
import {
  View, Text, ScrollView, StyleSheet, ActivityIndicator, Alert, TextInput, Modal, Platform, Share,
} from 'react-native';
import * as Clipboard from 'expo-clipboard';
import { useRouter } from 'expo-router';
import { Ionicons } from '@expo/vector-icons';
import { Icon } from '@/components/ui/Icon';
import { useSafeAreaInsets } from 'react-native-safe-area-context';
import { ModalSafeArea } from '@/components/ModalSafeArea';
import { useUser, useReverification } from '@clerk/expo';
import * as WebBrowser from 'expo-web-browser';
import * as AuthSession from 'expo-auth-session';
import QRCode from 'react-native-qrcode-svg';
import { KeyboardAwareScrollViewCompat } from '@/components/KeyboardAwareScrollViewCompat';
import { FONT } from '@/lib/theme';
import { useColors } from '@/hooks/useColors';
import { ScreenHeader } from '@/components/ScreenHeader';
import { showAlert } from '@/lib/actionSheet';
import { EmptyState } from '@/components/layout';
import { Button } from '@/components/ui/Button';
import { ListRow } from '@/components/ui/ListRow';
import { IconButton } from '@/components/ui/IconButton';
import { PressableScale } from '@/components/BrandthreadUI';
import { TYPE_SCALE } from '@/constants/typography';
import { SPACING } from '@/constants/spacing';
import { RADII } from '@/constants/radii';
import { SecurityErrorBox } from '@/components/security/SecurityFormKit';
import { canFinishTwoFactorSetup, describeTwoFactorError, extractBackupCodes, formatBackupCodesForShare } from '@/lib/twoFactorSetup';

WebBrowser.maybeCompleteAuthSession();

type MethodRow = {
  id: string;
  label: string;
  sublabel: string;
  icon: React.ReactNode;
  connected: boolean;
};

type OAuthProvider = 'google' | 'apple';

export default function LoginMethods() {
  const colors = useColors();
  const s = useMemo(() => makeStyles(colors), [colors]);
  const router = useRouter();
  const insets = useSafeAreaInsets();
  const { user, isLoaded } = useUser();
  const [twoFaLoading, setTwoFaLoading] = useState(false);
  const [totpModal, setTotpModal] = useState<{ secret: string; uri: string } | null>(null);
  const [verifyCode, setVerifyCode] = useState('');
  const [verifying, setVerifying] = useState(false);
  const [verifyError, setVerifyError] = useState('');
  // After verifyTOTP succeeds 2FA is live, so the modal switches to a
  // mandatory "save your backup codes" step before it can be closed.
  const [setupPhase, setSetupPhase] = useState<'scan' | 'codes'>('scan');
  const [setupCodes, setSetupCodes] = useState<string[]>([]);
  const [codesError, setCodesError] = useState('');
  const [codesBusy, setCodesBusy] = useState(false);
  const [codesSaved, setCodesSaved] = useState(false);
  const [codesCopied, setCodesCopied] = useState(false);
  const createBackupCodes = useReverification(() => user!.createBackupCode());
  const [linkingProvider, setLinkingProvider] = useState<string | null>(null);
  const [removingProvider, setRemovingProvider] = useState<OAuthProvider | null>(null);
  const [passwordSetupOpen, setPasswordSetupOpen] = useState(false);
  const [newPassword, setNewPassword] = useState('');
  const confirmPasswordRef = useRef<TextInput>(null);
  const [confirmPassword, setConfirmPassword] = useState('');
  const [passwordSetupError, setPasswordSetupError] = useState('');
  const [passwordSetupSaving, setPasswordSetupSaving] = useState(false);
  const [showPassword, setShowPassword] = useState(false);
  const [loadTimedOut, setLoadTimedOut] = useState(false);
  const [loadAttempt, setLoadAttempt] = useState(0);

  // Clerk may never hydrate (no live session, e.g. the signed-out web
  // preview) — stop spinning after a few seconds and offer a retry.
  useEffect(() => {
    if (isLoaded) return;
    const t = setTimeout(() => setLoadTimedOut(true), 4000);
    return () => clearTimeout(t);
  }, [isLoaded, loadAttempt]);
  const loadFailed = (isLoaded && !user) || (!isLoaded && loadTimedOut);

  const externalAccounts = user?.externalAccounts ?? [];
  const hasGoogle  = externalAccounts.some(a => a.provider === 'google');
  const hasApple   = externalAccounts.some(a => a.provider === 'apple');
  const hasPassword = user?.passwordEnabled ?? false;
  const email = user?.primaryEmailAddress?.emailAddress ?? '';
  const twoFactorEnabled = user?.twoFactorEnabled ?? false;

  const googleAccount = externalAccounts.find(a => a.provider === 'google');
  const appleAccount  = externalAccounts.find(a => a.provider === 'apple');

  const methods: MethodRow[] = [
    {
      id: 'email',
      label: 'Email address',
      sublabel: email || 'No email set',
      icon: <Icon name="mail" size={20} color={email ? colors.foreground : colors.subtle} />,
      connected: !!email,
    },
    {
      id: 'password',
      label: 'Password',
      sublabel: hasPassword ? 'Enabled — you can sign in with your password' : 'Not set',
      icon: <Icon name="lock" size={20} color={hasPassword ? colors.foreground : colors.subtle} />,
      connected: hasPassword,
    },
    {
      id: 'google',
      label: 'Google',
      sublabel: hasGoogle
        ? (googleAccount?.emailAddress ?? 'Connected')
        : 'Not connected',
      // Google's brand blue only clears WCAG AA (4.5:1) against a dark "G",
      // not white — the audit's own contrast check confirmed white here
      // was 3.56:1.
      icon: <View style={{ width: 20, height: 20, borderRadius: 10, backgroundColor: '#4285F4', alignItems: 'center', justifyContent: 'center' }}><Text style={{ fontFamily: FONT.bold, fontSize: 12, color: '#0A0A0B', lineHeight: 16 }}>G</Text></View>,
      connected: hasGoogle,
    },
    {
      id: 'apple',
      label: 'Apple',
      sublabel: hasApple
        ? (appleAccount?.emailAddress ?? 'Connected')
        : 'Not connected',
      icon: <Ionicons name="logo-apple" size={20} color={colors.text} />,
      connected: hasApple,
    },
  ];

  function openPasswordSetup() {
    setNewPassword('');
    setConfirmPassword('');
    setPasswordSetupError('');
    setShowPassword(false);
    setPasswordSetupOpen(true);
  }

  function closePasswordSetup() {
    if (passwordSetupSaving) return;
    setPasswordSetupOpen(false);
    setPasswordSetupError('');
  }

  async function savePassword() {
    if (!user || passwordSetupSaving) return;

    if (newPassword.length < 8) {
      setPasswordSetupError('Use at least 8 characters.');
      return;
    }
    if (newPassword !== confirmPassword) {
      setPasswordSetupError('Passwords do not match.');
      return;
    }

    setPasswordSetupSaving(true);
    setPasswordSetupError('');
    try {
      await user.updatePassword({ newPassword });
      // Clerk updates passwordEnabled asynchronously. Reload before closing so
      // the removal guard can never run against stale account state.
      await user.reload();
      setPasswordSetupOpen(false);
      setNewPassword('');
      setConfirmPassword('');
      Alert.alert('Password added', 'You can now remove a connected account while keeping your password as a sign-in method.');
    } catch (e: any) {
      setPasswordSetupError("Couldn't add your password. Try again.");
    } finally {
      setPasswordSetupSaving(false);
    }
  }

  // ── OAuth linking ────────────────────────────────────────────────────────────
  async function linkOAuth(strategy: 'oauth_google' | 'oauth_apple', provider: string) {
    if (!user) return;
    setLinkingProvider(provider);
    try {
      const redirectUrl = AuthSession.makeRedirectUri({ scheme: 'brandthread' });
      const externalAccount = await user.createExternalAccount({
        strategy,
        redirectUrl,
      });
      const verificationUrl =
        (externalAccount as any).verification?.externalVerificationRedirectURL?.href;
      if (!verificationUrl) {
        Alert.alert('Connection failed', `Couldn't connect ${provider}. Try again.`);
        return;
      }
      const result = await WebBrowser.openAuthSessionAsync(verificationUrl, redirectUrl);
      if (result.type === 'success') {
        // Reload user so externalAccounts list reflects the newly linked account
        await user.reload();
      } else if (result.type === 'cancel' || result.type === 'dismiss') {
        // User closed the browser — do nothing
      } else {
        Alert.alert('Connection failed', `Couldn't connect ${provider}. Try again.`);
      }
    } catch (e: any) {
      Alert.alert('Connection failed', `Couldn't connect ${provider}. Try again.`);
    } finally {
      setLinkingProvider(null);
    }
  }

  // ── OAuth unlinking ──────────────────────────────────────────────────────────
  async function removeOAuth(provider: OAuthProvider, externalAccount: (typeof externalAccounts)[number]) {
    if (!user) return;

    const remainingLoginMethods =
      (hasPassword ? 1 : 0) + externalAccounts.filter(account => account.id !== externalAccount.id).length;

    if (remainingLoginMethods === 0) {
      Alert.alert(
        'Keep a login method',
        'This is your only sign-in method. Add a password or connect another account before removing it.',
        [{ text: 'OK' }],
      );
      return;
    }

    const providerLabel = provider === 'google' ? 'Google' : 'Apple';
    Alert.alert(
      `Remove ${providerLabel}?`,
      `You will no longer be able to sign in with this ${providerLabel} account.`,
      [
        { text: 'Keep', style: 'cancel' },
        {
          text: `Remove ${providerLabel}`,
          style: 'destructive',
          onPress: async () => {
            setRemovingProvider(provider);
            try {
              await externalAccount.destroy();
              await user.reload();
            } catch (e: any) {
              Alert.alert(`Couldn't remove ${providerLabel}`, 'Try again.');
            } finally {
              setRemovingProvider(null);
            }
          },
        },
      ],
    );
  }

  // ── 2FA helpers ─────────────────────────────────────────────────────────────
  function resetTotpSetup() {
    setTotpModal(null);
    setVerifyCode('');
    setVerifyError('');
    setSetupPhase('scan');
    setSetupCodes([]);
    setCodesError('');
    setCodesSaved(false);
    setCodesCopied(false);
  }

  async function handleEnable2FA() {
    if (!user) return;
    setTwoFaLoading(true);
    try {
      const totp = await user.createTOTP();
      resetTotpSetup();
      setTotpModal({ secret: totp.secret ?? '', uri: totp.uri ?? '' });
    } catch (e) {
      Alert.alert("Couldn't start 2FA setup", describeTwoFactorError(e));
    } finally {
      setTwoFaLoading(false);
    }
  }

  async function generateSetupBackupCodes(confirmed = false) {
    if (!user || codesBusy) return;
    if (confirmed !== true && (setupCodes.length > 0 || user.backupCodeEnabled)) {
      showAlert('Generate new codes?', 'Your current backup codes will stop working.', [
        { text: 'Cancel', style: 'cancel' },
        { text: 'Generate', style: 'destructive', onPress: () => { void generateSetupBackupCodes(true); } },
      ]);
      return;
    }
    setCodesBusy(true);
    setCodesError('');
    try {
      const codes = extractBackupCodes(await createBackupCodes());
      if (codes.length === 0) throw new Error('No backup codes were returned. Try again.');
      setSetupCodes(codes);
    } catch (e) {
      setCodesError(describeTwoFactorError(e));
    } finally {
      setCodesBusy(false);
    }
  }

  async function handleVerifyTOTP() {
    if (!user || !verifyCode.trim()) return;
    setVerifying(true);
    setVerifyError('');
    try {
      const verified = await user.verifyTOTP({ code: verifyCode.trim() });
      setVerifyCode('');
      setSetupPhase('codes');
      const codes = extractBackupCodes(verified);
      if (codes.length > 0) {
        setSetupCodes(codes);
      } else {
        // Clerk only returns codes on the verify response when backup codes
        // are enabled for the instance; otherwise mint a set explicitly.
        await generateSetupBackupCodes();
      }
      void user.reload().catch(() => {});
    } catch (e) {
      setVerifyError(describeTwoFactorError(e, 'code'));
    } finally {
      setVerifying(false);
    }
  }

  async function copySetupCodes() {
    try {
      await Clipboard.setStringAsync(formatBackupCodesForShare(setupCodes));
      setCodesCopied(true);
    } catch (e) {
      setCodesError(e instanceof Error && e.message ? `Couldn't copy codes: ${e.message}` : "Couldn't copy codes.");
    }
  }

  async function shareSetupCodes() {
    try {
      await Share.share({ message: formatBackupCodesForShare(setupCodes) });
    } catch (e) {
      setCodesError(e instanceof Error && e.message ? `Couldn't share codes: ${e.message}` : "Couldn't share codes.");
    }
  }

  function finishTotpSetup() {
    if (!canFinishTwoFactorSetup({ codes: setupCodes, acknowledged: codesSaved })) return;
    resetTotpSetup();
    Alert.alert('Two-factor authentication enabled', 'Your account is now protected with 2FA.');
  }

  function closeTotpModal() {
    if (setupPhase !== 'codes') {
      resetTotpSetup();
      return;
    }
    if (canFinishTwoFactorSetup({ codes: setupCodes, acknowledged: codesSaved })) {
      finishTotpSetup();
      return;
    }
    if (setupCodes.length === 0) {
      // Codes could not be generated: 2FA is already on, so let the user
      // leave but tell them exactly where to get codes later.
      Alert.alert(
        'Backup codes not saved',
        'Two-factor authentication is on, but you have no backup codes yet. Generate them from Login Methods > Backup codes.',
        [{ text: 'Stay' }, { text: 'Leave', style: 'destructive', onPress: resetTotpSetup }],
      );
      return;
    }
    Alert.alert(
      'Save your backup codes',
      "Copy or share your backup codes, then confirm you've saved them. Without them you can be locked out if you lose your authenticator app.",
      [{ text: 'OK' }],
    );
  }

  // Turning 2FA off needs a current code, so it lives on its own screen.
  function handleDisable2FA() {
    router.push('/disable-two-factor' as never);
  }

  return (
    <View style={s.root}>
      <ScreenHeader title="Login methods" />

      {loadFailed ? (
        <EmptyState
          variant="error"
          icon="alert-circle"
          title="Couldn't load your login methods"
          message="Check your connection and try again."
          actionLabel="Retry"
          onAction={() => { setLoadTimedOut(false); setLoadAttempt((n) => n + 1); }}
          style={{ flex: 1 }}
        />
      ) : !isLoaded ? (
        <View style={s.loading}>
          <ActivityIndicator color={colors.primary} />
        </View>
      ) : (
        <ScrollView
          contentContainerStyle={[s.body, { paddingBottom: insets.bottom + 32 }]}
          showsVerticalScrollIndicator={false}
        >
          {/* Methods card */}
          <View style={s.card}>
            {methods.map((method, idx) => {
              const isOAuth = method.id === 'google' || method.id === 'apple';
              const strategy = method.id === 'google' ? 'oauth_google' : 'oauth_apple';
              const isLinking = linkingProvider === method.label;
              const externalAccount = method.id === 'google' ? googleAccount : appleAccount;
              const isRemoving = removingProvider === method.id;
              const isPassword = method.id === 'password';
              const tappable = (isOAuth || isPassword) && !method.connected;

              const rowContent = (
                <View style={s.row}>
                  <View style={[
                    s.iconWrap,
                    method.connected && [s.iconWrapActive, { backgroundColor: colors.accent, borderColor: colors.primary }],
                  ]}>
                    {method.icon}
                  </View>
                  <View style={{ flex: 1, gap: 2 }}>
                    <Text style={s.methodLabel}>{method.label}</Text>
                    <Text style={s.methodSub} numberOfLines={2}>{method.sublabel}</Text>
                  </View>
                  {method.connected ? (
                    <View style={s.connectedActions}>
                      <View style={s.activeBadge}>
                        <Icon name="check" size={11} color={colors.success} />
                        <Text style={s.activeBadgeText}>Active</Text>
                      </View>
                      {isOAuth && externalAccount && (
                        <Button
                          testID={`remove-${method.id}-login-method`}
                          label="Remove"
                          variant="destructive"
                          size="small"
                          disabled={!!linkingProvider || !!removingProvider}
                          loading={isRemoving}
                          onPress={() => removeOAuth(method.id as OAuthProvider, externalAccount)}
                        />
                      )}
                    </View>
                  ) : isOAuth || isPassword ? (
                    isLinking ? (
                      <ActivityIndicator size="small" color={colors.primary} />
                    ) : (
                      <View
                        style={[s.enableBtn, { backgroundColor: colors.accent, borderColor: colors.primary }]}
                      >
                        <Text style={[s.enableBtnText, { color: colors.primary }]}>
                          {isPassword ? 'Set up' : 'Connect'}
                        </Text>
                      </View>
                    )
                  ) : (
                    <Text style={s.inactiveBadge}>Not set</Text>
                  )}
                </View>
              );

              return (
                <View key={method.id}>
                  {idx > 0 && <View style={s.divider} />}
                  {tappable ? (
                    <PressableScale
                      testID={isPassword ? 'setup-password-login-method' : `connect-${method.id}-login-method`}
                      accessibilityRole="button"
                      accessibilityLabel={isPassword ? 'Set up password' : `Connect ${method.label}`}
                      disabled={!!linkingProvider || !!removingProvider || passwordSetupSaving}
                      onPress={() => {
                        if (isPassword) {
                          openPasswordSetup();
                        } else {
                          linkOAuth(strategy as 'oauth_google' | 'oauth_apple', method.label);
                        }
                      }}
                    >
                      {rowContent}
                    </PressableScale>
                  ) : (
                    rowContent
                  )}
                </View>
              );
            })}
          </View>

          {/* Change email / password — plain rows to their own screens */}
          <View style={s.card}>
            <ListRow
              testID="change-email-row"
              icon="mail"
              title="Change email"
              chevron
              // ListRow has no side padding; this card clips at its rounded
              // edge, so the row brings its own or the icon tile sits on it.
              style={s.cardRow}
              onPress={() => router.push('/change-email' as never)}
            />
            {hasPassword && (
              <>
                <View style={s.divider} />
                <ListRow
                  testID="change-password-row"
                  icon="lock"
                  title="Change password"
                  chevron
                  style={s.cardRow}
                  onPress={() => router.push('/change-password' as never)}
                />
              </>
            )}
          </View>

          {/* Two-factor authentication section */}
          <Text style={s.sectionLabel}>Two-Factor Authentication</Text>
          <View style={s.card}>
            <View style={s.row}>
              <View style={[
                s.iconWrap,
                twoFactorEnabled && [s.iconWrapActive, { backgroundColor: colors.accent, borderColor: colors.primary }],
              ]}>
                <Icon name="shield" size={20} color={twoFactorEnabled ? colors.primary : colors.subtle} />
              </View>
              <View style={{ flex: 1, gap: 2 }}>
                <Text style={s.methodLabel}>Authenticator app (TOTP)</Text>
                <Text style={s.methodSub}>
                  {twoFactorEnabled ? 'Active — required at every sign-in' : 'Adds a one-time code requirement at sign-in'}
                </Text>
              </View>
              {twoFaLoading ? (
                <ActivityIndicator size="small" color={colors.primary} />
              ) : twoFactorEnabled ? (
                <Button label="Disable" variant="destructive" size="small" onPress={handleDisable2FA} />
              ) : (
                <Button label="Enable" variant="secondary" size="small" onPress={handleEnable2FA} />
              )}
            </View>
            {twoFactorEnabled && (
              <>
                <View style={s.divider} />
                <PressableScale
                  testID="backup-codes-row"
                  accessibilityRole="button"
                  accessibilityLabel="Backup codes"
                  onPress={() => router.push('/backup-codes' as never)}
                >
                  <View style={s.row}>
                    <View style={s.iconWrap}>
                      <Icon name="key" size={20} color={colors.subtle} />
                    </View>
                    <View style={{ flex: 1, gap: 2 }}>
                      <Text style={s.methodLabel}>Backup codes</Text>
                      <Text style={s.methodSub}>One-time codes for when you can't use your app</Text>
                    </View>
                    <Icon name="chevron-right" size={16} color={colors.subtle} />
                  </View>
                </PressableScale>
              </>
            )}
          </View>

          {/* Info note */}
          <View style={s.note}>
            <Icon name="info" size={14} color={colors.mutedForeground} style={{ marginTop: 1 }} />
            <Text style={s.noteText}>
              Tap <Text style={{ color: colors.foreground }}>Connect</Text> on Google or Apple to link
              that account for faster future sign-ins. Your primary email is used for
              account recovery.
            </Text>
          </View>
        </ScrollView>
      )}

      {/* Password setup sheet */}
      <Modal
        visible={passwordSetupOpen}
        animationType="slide"
        presentationStyle="pageSheet"
        onRequestClose={closePasswordSetup}
      >
        <ModalSafeArea>
        <View style={s.modal}>
          <ScreenHeader
            title="Add a password"
            variant="modal"
            onBack={closePasswordSetup}
            backTestID="close-password-setup"
          />

          <KeyboardAwareScrollViewCompat
            contentContainerStyle={s.passwordSetupBody}
            bottomOffset={80}
            keyboardShouldPersistTaps="handled"
            showsVerticalScrollIndicator={false}
          >
            <Text style={s.passwordSetupIntro}>
              Create a password so you can keep signing in if you disconnect your social account.
            </Text>

            <Text style={s.passwordSetupLabel}>New password</Text>
            <View style={s.passwordInputRow}>
              <TextInput
                testID="new-password-input"
                style={s.passwordInput}
                value={newPassword}
                onChangeText={(value) => {
                  setNewPassword(value);
                  setPasswordSetupError('');
                }}
                placeholder="Minimum 8 characters"
                placeholderTextColor={colors.subtle}
                secureTextEntry={!showPassword}
                autoCapitalize="none"
                autoCorrect={false}
                autoComplete="new-password"
                textContentType="newPassword"
                returnKeyType="next"
                onSubmitEditing={() => confirmPasswordRef.current?.focus()}
                blurOnSubmit={false}
              />
              <IconButton
                name={showPassword ? 'eye-off' : 'eye'}
                variant="plain"
                size={18}
                color={colors.mutedForeground}
                style={s.passwordVisibilityButton}
                onPress={() => setShowPassword((visible) => !visible)}
                testID="toggle-password-visibility"
                accessibilityLabel={showPassword ? 'Hide password' : 'Show password'}
              />
            </View>

            <Text style={s.passwordSetupLabel}>Confirm password</Text>
            <TextInput
              ref={confirmPasswordRef}
              testID="confirm-password-input"
              style={s.passwordInputStandalone}
              value={confirmPassword}
              onChangeText={(value) => {
                setConfirmPassword(value);
                setPasswordSetupError('');
              }}
              placeholder="Enter it again"
              placeholderTextColor={colors.subtle}
              secureTextEntry={!showPassword}
              autoCapitalize="none"
              autoCorrect={false}
              autoComplete="new-password"
              textContentType="newPassword"
              onSubmitEditing={savePassword}
              returnKeyType="done"
            />

            {passwordSetupError ? (
              <View style={s.passwordErrorBox}>
                <Icon name="alert-circle" size={14} color={colors.destructive} />
                <Text testID="password-setup-error" style={s.passwordErrorText}>
                  {passwordSetupError}
                </Text>
              </View>
            ) : null}

            <Button
              testID="save-password-button"
              label="Add password"
              onPress={savePassword}
              loading={passwordSetupSaving}
              fullWidth
              style={s.verifyBtn}
            />
          </KeyboardAwareScrollViewCompat>
        </View>
        </ModalSafeArea>
      </Modal>

      {/* TOTP setup modal */}
      <Modal visible={!!totpModal} animationType="slide" presentationStyle="pageSheet" onRequestClose={closeTotpModal}>
        <ModalSafeArea>
        <View style={s.modal}>
          <ScreenHeader
            title={setupPhase === 'codes' ? 'Save backup codes' : 'Set up authenticator app'}
            variant="modal"
            onBack={closeTotpModal}
          />

          {setupPhase === 'codes' ? (
          <ScrollView contentContainerStyle={s.modalBody}>
            <Text style={s.modalStep}>
              Two-factor authentication is on. Save these backup codes somewhere safe. Each code works once and lets you sign in if you lose your authenticator app.
            </Text>

            {setupCodes.length > 0 ? (
              <View style={s.backupCodesBox} testID="setup-backup-codes">
                {setupCodes.map((code) => (
                  <Text key={code} style={s.backupCode} selectable>{code}</Text>
                ))}
              </View>
            ) : null}

            <SecurityErrorBox message={codesError} testID="setup-backup-codes-error" />

            {setupCodes.length > 0 ? (
              <>
                <Button
                  testID="setup-copy-backup-codes"
                  label={codesCopied ? 'Copied' : 'Copy codes'}
                  variant="secondary"
                  icon={codesCopied ? 'check' : 'copy'}
                  fullWidth
                  onPress={copySetupCodes}
                />
                <Button
                  testID="setup-share-backup-codes"
                  label="Share codes"
                  variant="secondary"
                  icon="share"
                  fullWidth
                  style={{ marginTop: SPACING.sm }}
                  onPress={shareSetupCodes}
                />
                <ListRow
                  testID="setup-backup-codes-ack"
                  title="I've saved my backup codes"
                  toggle={{ value: codesSaved, onChange: setCodesSaved }}
                  style={{ marginTop: SPACING.md }}
                />
              </>
            ) : (
              <Button
                testID="setup-generate-backup-codes"
                label="Generate backup codes"
                onPress={() => { void generateSetupBackupCodes(); }}
                loading={codesBusy}
                fullWidth
                style={s.verifyBtn}
              />
            )}

            <Button
              testID="setup-backup-codes-done"
              label="Done"
              onPress={finishTotpSetup}
              disabled={!canFinishTwoFactorSetup({ codes: setupCodes, acknowledged: codesSaved })}
              fullWidth
              style={[s.verifyBtn, { marginTop: SPACING.md }]}
            />
          </ScrollView>
          ) : (
          <ScrollView contentContainerStyle={s.modalBody}>
            <Text style={s.modalStep}>1. Open your authenticator app (Google Authenticator, Authy, 1Password, etc.)</Text>
            <Text style={s.modalStep}>2. Scan this code with your authenticator app, or enter the key below.</Text>

            {totpModal?.uri ? (
              // theme-exempt: QR codes need black modules on a white background to scan reliably
              <View style={s.qrWrap}>
                <QRCode value={totpModal.uri} size={180} backgroundColor="#FFFFFF" color="#000000" />
              </View>
            ) : null}

            <View style={s.secretBox}>
              <Text style={[s.secretText, { color: colors.primary }]} selectable>{totpModal?.secret}</Text>
            </View>

            <Text style={s.modalStep}>3. Enter the 6-digit code shown in your app:</Text>

            <TextInput returnKeyType="done"
              style={s.codeInput}
              value={verifyCode}
              onChangeText={setVerifyCode}
              placeholder="000000"
              placeholderTextColor={colors.subtle}
              keyboardType="number-pad"
              autoComplete="one-time-code"
              textContentType="oneTimeCode"
              maxLength={6}
              textAlign="center"
            />

            <SecurityErrorBox message={verifyError} testID="totp-verify-error" />

            <Button
              testID="totp-verify"
              label="Verify & enable 2FA"
              onPress={handleVerifyTOTP}
              disabled={verifyCode.length < 6}
              loading={verifying}
              fullWidth
              style={s.verifyBtn}
            />
          </ScrollView>
          )}
        </View>
        </ModalSafeArea>
      </Modal>
    </View>
  );
}

const makeStyles = (colors: ReturnType<typeof useColors>) => StyleSheet.create({
  root:    { flex: 1, backgroundColor: 'transparent' },
  loading: { flex: 1, alignItems: 'center', justifyContent: 'center' },

  body: { paddingHorizontal: SPACING.md, paddingTop: SPACING.lg },
  desc: {
    ...TYPE_SCALE.footnote,
    color: colors.mutedForeground, marginBottom: SPACING.lg,
  },

  sectionLabel: {
    fontSize: 11, fontFamily: FONT.semibold, color: colors.mutedForeground,
    marginBottom: SPACING.sm, marginTop: SPACING.lg, paddingHorizontal: 2,
  },

  card: {
    backgroundColor: colors.card, borderRadius: RADII.card,
    borderWidth: 1, borderColor: colors.border, overflow: 'hidden',
    marginBottom: SPACING.lg,
  },
  cardRow: { paddingHorizontal: SPACING.md },
  row: {
    flexDirection: 'row', alignItems: 'center',
    paddingHorizontal: SPACING.md, paddingVertical: 14, gap: SPACING.sm,
  },
  divider: { height: StyleSheet.hairlineWidth, backgroundColor: colors.border, marginHorizontal: SPACING.md },

  iconWrap: {
    width: 40, height: 40, borderRadius: RADII.chip,
    backgroundColor: colors.elevated, alignItems: 'center', justifyContent: 'center',
    borderWidth: 1, borderColor: colors.border,
  },
  iconWrapActive: {
  },

  methodLabel: { ...TYPE_SCALE.footnote, fontFamily: FONT.semibold, color: colors.foreground },
  methodSub:   { fontSize: 11, fontFamily: FONT.regular, color: colors.mutedForeground },

  activeBadge: {
    flexDirection: 'row', alignItems: 'center', gap: 4,
    backgroundColor: colors.success + '26', borderRadius: RADII.pill,
    paddingHorizontal: SPACING.xs, paddingVertical: 4,
  },
  activeBadgeText: {
    fontSize: 11, fontFamily: FONT.semibold, color: colors.success,
  },
  connectedActions: {
    flexDirection: 'row', alignItems: 'center', gap: SPACING.xs,
  },
  inactiveBadge: {
    fontSize: 11, fontFamily: FONT.regular, color: colors.subtle,
  },

  enableBtn: {
    borderRadius: RADII.chip,
    paddingHorizontal: SPACING.sm, paddingVertical: 6,
    borderWidth: 1,
  },
  enableBtnText: { fontSize: 11, fontFamily: FONT.semibold },

  note: {
    flexDirection: 'row', gap: SPACING.xs, alignItems: 'flex-start',
    paddingHorizontal: SPACING.sm,
  },
  noteText: {
    flex: 1, fontSize: 11, fontFamily: FONT.regular,
    color: colors.mutedForeground, lineHeight: 18,
  },

  // TOTP modal
  modal: { flex: 1, backgroundColor: colors.background },
  modalBody: { paddingHorizontal: SPACING.md, paddingTop: SPACING.lg, paddingBottom: 40 },
  modalStep: {
    ...TYPE_SCALE.footnote, color: colors.foreground,
    lineHeight: 22, marginBottom: SPACING.md,
  },
  qrWrap: {
    alignItems: 'center', justifyContent: 'center',
    backgroundColor: '#FFFFFF', borderRadius: RADII.chip,
    padding: SPACING.md, marginBottom: SPACING.md, alignSelf: 'center',
  },
  secretBox: {
    backgroundColor: colors.card, borderRadius: RADII.chip, borderWidth: 1, borderColor: colors.border,
    paddingHorizontal: SPACING.md, paddingVertical: SPACING.sm, marginBottom: SPACING.md,
    alignItems: 'center',
  },
  secretText: {
    fontSize: 15, fontFamily: FONT.semibold,
  },
  codeInput: {
    backgroundColor: colors.card, borderRadius: RADII.chip, borderWidth: 1, borderColor: colors.border,
    paddingHorizontal: SPACING.md, paddingVertical: 14,
    fontSize: 28, fontFamily: FONT.bold, color: colors.foreground, marginBottom: SPACING.lg,
  },
  backupCodesBox: {
    backgroundColor: colors.card, borderRadius: RADII.chip, borderWidth: 1, borderColor: colors.border,
    paddingHorizontal: SPACING.md, paddingVertical: SPACING.sm, marginBottom: SPACING.lg,
    flexDirection: 'row', flexWrap: 'wrap', gap: SPACING.xs,
  },
  backupCode: {
    fontFamily: FONT.regular, fontSize: 13, color: colors.foreground,
    backgroundColor: colors.elevated, borderRadius: 4,
    paddingHorizontal: SPACING.xxs + 2, paddingVertical: 3,
  },
  verifyBtn: { marginTop: SPACING.xs },

  passwordSetupBody: { paddingHorizontal: SPACING.md, paddingTop: SPACING.lg, paddingBottom: 40 },
  passwordSetupIntro: {
    ...TYPE_SCALE.footnote, color: colors.mutedForeground,
    lineHeight: 21, marginBottom: SPACING.lg,
  },
  passwordSetupLabel: {
    fontSize: 11, fontFamily: FONT.semibold, color: colors.mutedForeground,
    marginBottom: 6, marginTop: SPACING.sm,
  },
  passwordInputRow: {
    flexDirection: 'row', alignItems: 'center',
    backgroundColor: colors.card, borderRadius: RADII.chip,
    borderWidth: 1, borderColor: colors.border,
  },
  passwordInput: {
    flex: 1, paddingHorizontal: SPACING.md, paddingVertical: 14,
    ...TYPE_SCALE.footnote, color: colors.foreground,
  },
  passwordInputStandalone: {
    backgroundColor: colors.card, borderRadius: RADII.chip,
    borderWidth: 1, borderColor: colors.border,
    paddingHorizontal: SPACING.md, paddingVertical: 14,
    ...TYPE_SCALE.footnote, color: colors.foreground,
  },
  passwordVisibilityButton: {},
  passwordErrorBox: {
    flexDirection: 'row', alignItems: 'center', gap: SPACING.xs,
    backgroundColor: colors.destructive + '26', borderRadius: RADII.chip,
    borderWidth: 1, borderColor: colors.destructive + '4d',
    paddingHorizontal: SPACING.sm, paddingVertical: 10, marginTop: SPACING.md,
  },
  passwordErrorText: {
    flex: 1, fontSize: 11, fontFamily: FONT.regular,
    color: colors.destructive, lineHeight: 18,
  },
});
