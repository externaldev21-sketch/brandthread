import React from 'react';
import { act, create, type ReactTestRenderer, type ReactTestInstance } from 'react-test-renderer';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { Platform } from 'react-native';
import { ApiError } from '@/lib/networkNotice';
import type { AccountDeletionCheck } from '@/lib/safetyTypes';

const mocks = vi.hoisted(() => ({
  deletionCheck: vi.fn(),
  deleteAccount: vi.fn(),
  deleteLogin: vi.fn(),
  requestDeletionCode: vi.fn(),
  signOut: vi.fn(),
  replace: vi.fn(),
  appleSignIn: vi.fn(),
  clearLifecycle: vi.fn(),
}));

vi.mock('@/lib/api', () => ({
  useApi: () => api,
}));
const api = {
  auth: {
    deletionCheck: mocks.deletionCheck, deleteAccount: mocks.deleteAccount,
    requestDeletionCode: mocks.requestDeletionCode,
  },
  accounts: { deleteLogin: mocks.deleteLogin },
};
vi.mock('@clerk/expo', () => ({ useAuth: () => ({ signOut: mocks.signOut }) }));
vi.mock('expo-router', () => ({
  useRouter: () => ({ replace: mocks.replace }),
  useFocusEffect: (effect: () => void) => React.useEffect(effect, [effect]),
}));
vi.mock('expo-apple-authentication', () => ({ signInAsync: mocks.appleSignIn }));
vi.mock('@/contexts/AppThemeContext', () => ({
  useAppTheme: () => ({ theme: { text: '#fff', error: '#f00', border: '#888' } }),
}));
vi.mock('@/hooks/useHeaderTopInset', () => ({ useHeaderTopInset: () => 0 }));
vi.mock('@/hooks/useSellerTabBarInset', () => ({ useSellerTabBarInset: () => 0 }));
vi.mock('@/hooks/useLinkedProfiles', () => ({ useLinkedProfiles: () => ({ data: { profiles: [] } }) }));
vi.mock('@/lib/accountService', () => ({ clearAccountLifecycleState: mocks.clearLifecycle }));
vi.mock('@/lib/haptics', () => ({ haptic: vi.fn(), haptics: {} }));
vi.mock('@/components/ui/Icon', () => ({ Icon: () => null }));
vi.mock('@/components/ScreenHeader', () => ({ ScreenHeader: () => null }));
vi.mock('@/components/ui', () => ({ ListRow: () => null }));
vi.mock('@/components/KeyboardProviderCompat', () => ({
  KeyboardAvoidingView: ({ children }: { children: React.ReactNode }) => <>{children}</>,
}));
vi.mock('@/components/BrandthreadUI', () => ({
  PressableScale: (props: Record<string, unknown>) => React.createElement('PressableScale', props, props.children as React.ReactNode),
  PrimaryButton: (props: Record<string, unknown>) => React.createElement('PrimaryButton', props),
  SecondaryButton: (props: Record<string, unknown>) => React.createElement('SecondaryButton', props),
}));

import DeleteAccountScreen from '../app/delete-account';

(globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const SIGNED_IN_AT = new Date('2026-10-30T12:00:00Z').getTime();
const TEN_MINUTES = 10 * 60_000;
const RECENT_MESSAGE = 'You just signed in, so it’s confirmed it’s you.';
const REAUTH_MESSAGE = "Confirm it's you to delete your account.";
let renderer: ReactTestRenderer;
const nativeOS = Platform.OS;

function hostWhere(predicate: (node: ReactTestInstance) => boolean) {
  return renderer.root.findAll((node) => typeof node.type === 'string' && predicate(node));
}
const byLabel = (label: string) => hostWhere((node) => node.props.accessibilityLabel === label);
const text = (value: string) => hostWhere((node) => node.props.children === value);
const deleteButton = () => byLabel('Delete account')[0];
async function press(node: ReactTestInstance) {
  expect(node.props.disabled).not.toBe(true);
  await act(async () => { await node.props.onPress(); });
}
async function pressText(value: string) {
  const label = text(value)[0];
  expect(label).toBeDefined();
  let node = label;
  while (typeof node.props.onPress !== 'function' && node.parent) node = node.parent;
  await press(node);
}

async function openConfirmed(options: { apple: boolean; emailCode: boolean }) {
  const check: AccountDeletionCheck = {
    canDelete: true, accountType: 'buyer', reauth: 'email_code',
    reauthOptions: { ...options, recentSignIn: true },
    blockers: [], willDelete: [], willRetain: [],
  };
  // The screen opens one millisecond before proof expires.
  vi.setSystemTime(SIGNED_IN_AT + TEN_MINUTES - 1);
  mocks.deletionCheck.mockResolvedValue(check);
  mocks.deleteAccount.mockImplementation(async (proof) => {
    if (Date.now() - SIGNED_IN_AT > TEN_MINUTES && !proof.appleIdentityToken && !proof.code) {
      throw new ApiError(401, JSON.stringify({ code: 'REAUTH_REQUIRED', error: REAUTH_MESSAGE }));
    }
    return { scheduledFor: '2026-11-29T12:00:00Z' };
  });
  await act(async () => { renderer = create(<DeleteAccountScreen />); });
  await press(hostWhere((node) => node.props.label === 'Continue')[0]);
  await act(async () => { byLabel('Type DELETE to confirm')[0].props.onChangeText('DELETE'); });
  await press(hostWhere((node) => node.props.accessibilityRole === 'checkbox')[0]);
  expect(text(RECENT_MESSAGE)).toHaveLength(1);
  expect(deleteButton().props.disabled).toBe(false);
  expect(byLabel('Continue with Apple')).toHaveLength(0);
  expect(byLabel('Email verification code')).toHaveLength(0);
  expect(text('Sign in again')).toHaveLength(0);
}

async function submitExpired() {
  vi.setSystemTime(SIGNED_IN_AT + TEN_MINUTES + 1);
  await press(deleteButton());
  expect(mocks.deleteAccount).toHaveBeenCalledExactlyOnceWith({});
  expect(text(REAUTH_MESSAGE)).toHaveLength(1);
  expect(text(RECENT_MESSAGE)).toHaveLength(0);
  expect(deleteButton().props.disabled).toBe(true);
  expect(byLabel('Type DELETE to confirm')[0].props.value).toBe('DELETE');
  expect(hostWhere((node) => node.props.accessibilityRole === 'checkbox')[0].props.accessibilityState.checked).toBe(true);
  expect(mocks.signOut).not.toHaveBeenCalled();
  expect(mocks.clearLifecycle).not.toHaveBeenCalled();
  expect(mocks.deleteLogin).not.toHaveBeenCalled();
}

beforeEach(() => {
  vi.resetAllMocks();
  vi.useFakeTimers();
  Platform.OS = 'ios';
  mocks.signOut.mockResolvedValue(undefined);
  mocks.clearLifecycle.mockResolvedValue(undefined);
  mocks.requestDeletionCode.mockResolvedValue({});
  mocks.appleSignIn.mockResolvedValue({ identityToken: 'fresh-apple-proof', authorizationCode: 'apple-code' });
});
afterEach(async () => {
  if (renderer) await act(async () => renderer.unmount());
  Platform.OS = nativeOS;
  vi.useRealTimers();
});

describe('delete-account recent-sign-in expiry', () => {
  it('can submit without extra proof at the ten-minute boundary when the server accepts it', async () => {
    await openConfirmed({ apple: true, emailCode: true });
    vi.setSystemTime(SIGNED_IN_AT + TEN_MINUTES);
    await press(deleteButton());
    expect(mocks.deleteAccount).toHaveBeenCalledExactlyOnceWith({});
    expect(mocks.clearLifecycle).toHaveBeenCalledOnce();
    expect(mocks.signOut).toHaveBeenCalledOnce();
  });

  it('restores Apple even without mail, then submits fresh Apple proof', async () => {
    await openConfirmed({ apple: true, emailCode: false });
    await submitExpired();
    expect(byLabel('Continue with Apple')).toHaveLength(1);
    expect(text('Sign in again')).toHaveLength(1);
    expect(byLabel('Email verification code')).toHaveLength(0);
    await press(byLabel('Continue with Apple')[0]);
    expect(mocks.appleSignIn).toHaveBeenCalledWith({ requestedScopes: [] });
    expect(deleteButton().props.disabled).toBe(false);
    await press(deleteButton());
    expect(mocks.deleteAccount).toHaveBeenLastCalledWith({
      appleIdentityToken: 'fresh-apple-proof', appleAuthorizationCode: 'apple-code',
    });
    expect(mocks.clearLifecycle).toHaveBeenCalledOnce();
    expect(mocks.signOut).toHaveBeenCalledOnce();
  });

  it('restores email for Google accounts and accepts a newly entered six-digit code', async () => {
    await openConfirmed({ apple: false, emailCode: true });
    await submitExpired();
    expect(byLabel('Continue with Apple')).toHaveLength(0);
    expect(text('Sign in again')).toHaveLength(1);
    await pressText('Email me a code');
    expect(mocks.requestDeletionCode).toHaveBeenCalledOnce();
    await act(async () => { byLabel('Email verification code')[0].props.onChangeText('12345'); });
    expect(deleteButton().props.disabled).toBe(true);
    await act(async () => { byLabel('Email verification code')[0].props.onChangeText('123456'); });
    expect(deleteButton().props.disabled).toBe(false);
    await press(deleteButton());
    expect(mocks.deleteAccount).toHaveBeenLastCalledWith({ code: '123456' });
  });

  it('keeps sign-in-again usable on Android when neither Apple nor email is available', async () => {
    Platform.OS = 'android';
    await openConfirmed({ apple: true, emailCode: false });
    await submitExpired();
    expect(byLabel('Continue with Apple')).toHaveLength(0);
    expect(byLabel('Email verification code')).toHaveLength(0);
    await pressText('Sign in again');
    expect(mocks.signOut).toHaveBeenCalledOnce();
    expect(mocks.replace).toHaveBeenCalledWith('/sign-in?returnTo=%2Fdelete-account');
  });

  it('does not invalidate confirmation on an unrelated server failure', async () => {
    await openConfirmed({ apple: true, emailCode: true });
    mocks.deleteAccount.mockRejectedValue(new ApiError(503, JSON.stringify({ code: 'UNAVAILABLE', error: 'Unavailable' })));
    await press(deleteButton());
    expect(text(RECENT_MESSAGE)).toHaveLength(1);
    expect(deleteButton().props.disabled).toBe(false);
    expect(byLabel('Continue with Apple')).toHaveLength(0);
    expect(mocks.clearLifecycle).not.toHaveBeenCalled();
  });
});
