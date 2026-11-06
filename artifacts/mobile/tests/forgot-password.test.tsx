import React from 'react';
import { act, create, type ReactTestRenderer } from 'react-test-renderer';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ApiError } from '@/lib/networkNotice';
import ForgotPasswordScreen from '../app/forgot-password';

(globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
const api = vi.hoisted(() => ({
  requestPasswordReset: vi.fn(),
  confirmPasswordReset: vi.fn(),
}));
vi.mock('@/lib/api', () => ({ useApi: () => ({ auth: api }) }));
vi.mock('@/lib/networkNotice', () => ({ ApiError: class ApiError extends Error {} }));
vi.mock('react-native', () => ({
  View: 'View', Text: 'Text', TextInput: 'TextInput', TouchableOpacity: 'TouchableOpacity',
  ScrollView: 'ScrollView', StatusBar: 'StatusBar', Platform: { OS: 'ios' },
  StyleSheet: { create: (styles: unknown) => styles },
}));
vi.mock('@/components/KeyboardProviderCompat', () => ({ KeyboardAvoidingView: 'KeyboardAvoidingView' }));
vi.mock('expo-linear-gradient', () => ({ LinearGradient: 'LinearGradient' }));
vi.mock('expo-router', () => ({ useRouter: () => ({}) }));
vi.mock('react-native-safe-area-context', () => ({ useSafeAreaInsets: () => ({ bottom: 0 }) }));
vi.mock('@/hooks/useHeaderTopInset', () => ({ useHeaderTopInset: () => 0 }));
vi.mock('@/lib/navigation/goBackOr', () => ({ goBackOr: vi.fn() }));
vi.mock('@/lib/haptics', () => ({ haptics: { success: vi.fn() } }));
vi.mock('@/lib/theme', () => ({ FONT: { regular: 'Inter', semibold: 'Inter', bold: 'Inter' } }));
vi.mock('@/contexts/AppThemeContext', () => ({ useAppTheme: () => ({ theme: { background: '#000', text: '#fff' } }) }));
vi.mock('@/components/branding/BrandthreadLogo', () => ({ default: 'BrandthreadLogo' }));
vi.mock('@/components/ui/Icon', () => ({ Icon: 'Icon' }));
vi.mock('@/components/ui/IconButton', () => ({ IconButton: 'IconButton' }));
vi.mock('@/components/ui/Button', () => ({ Button: 'Button' }));

let tree: ReactTestRenderer;
const input = (label: string) => tree.root.findByProps({ accessibilityLabel: label });
const button = (label: string) => tree.root.findByProps({ label });
const resend = () => tree.root.find((node) =>
  node.props.accessibilityRole === 'button' && node.props.accessibilityLabel?.startsWith('Resend'));
const text = () => JSON.stringify(tree.toJSON());

async function send() {
  await act(async () => { tree = create(<ForgotPasswordScreen />); });
  act(() => input('Email').props.onChangeText('buyer@example.test'));
  await act(async () => { await button('Send reset code').props.onPress(); });
}

beforeEach(() => {
  vi.useFakeTimers();
  vi.setSystemTime(new Date('2026-10-31T12:00:00Z'));
  api.requestPasswordReset.mockReset().mockResolvedValue({ ok: true });
  api.confirmPasswordReset.mockReset().mockResolvedValue({ ok: true });
});
afterEach(() => {
  if (tree) act(() => tree.unmount());
  vi.useRealTimers();
});

describe('Forgot password resend', () => {
  it('allows sending immediately to a corrected email after going back', async () => {
    await send();
    expect(resend().props.disabled).toBe(true);
    act(() => { input('Go back').props.onPress(); });
    act(() => { input('Email').props.onChangeText('corrected@example.test'); });
    await act(async () => { await button('Send reset code').props.onPress(); });
    expect(api.requestPasswordReset).toHaveBeenCalledTimes(2);
    expect(api.requestPasswordReset.mock.calls[1][0]).toContain('corrected@example.test');
    expect(resend().props.accessibilityLabel).toBe('Resend in 0:30');
  });
  it('counts down for 30 seconds, blocks early resends, and explains that older codes work', async () => {
    await send();
    expect(resend().props.disabled).toBe(true);
    expect(resend().props.accessibilityLabel).toBe('Resend in 0:30');
    await act(async () => { await resend().props.onPress(); });
    expect(api.requestPasswordReset).toHaveBeenCalledTimes(1);
    act(() => { vi.advanceTimersByTime(6_000); });
    expect(resend().props.accessibilityLabel).toBe('Resend in 0:24');
    act(() => { vi.advanceTimersByTime(24_000); });
    expect(resend().props.disabled).toBe(false);
    await act(async () => { await resend().props.onPress(); });
    expect(api.requestPasswordReset).toHaveBeenCalledTimes(2);
    expect(text()).toContain('We sent a new code to buyer@example.test. Any code from the last 15 minutes will work.');
    expect(resend().props.accessibilityLabel).toBe('Resend in 0:30');
  });

  it.each(['CODE_EXPIRED', 'TOO_MANY_ATTEMPTS'])('shows the resend instruction for %s', async (code) => {
    await send();
    api.confirmPasswordReset.mockRejectedValue(Object.assign(Object.create(ApiError.prototype), { code }));
    act(() => {
      input('Reset code').props.onChangeText('123456');
      input('New password').props.onChangeText('a-new-password');
    });
    await act(async () => { await button('Reset password').props.onPress(); });
    expect(text()).toContain(code === 'TOO_MANY_ATTEMPTS' ? 'Too many tries. Tap Resend to get a new code.' : 'That code has expired. Tap Resend to get a new one.');
  });
  it('explains that a successful reset signs out other devices', async () => {
    await send();
    api.confirmPasswordReset.mockResolvedValue({ ok: true });
    act(() => {
      input('Reset code').props.onChangeText('123456');
      input('New password').props.onChangeText('a-new-password');
    });
    await act(async () => { await button('Reset password').props.onPress(); });
    expect(text()).toContain("For your security, you've been signed out on your other devices.");
  });

  it('does not start a cooldown when sending fails', async () => {
    api.requestPasswordReset.mockRejectedValue(new Error('offline'));
    await send();
    expect(button('Send reset code').props.disabled).toBe(false);
    expect(vi.getTimerCount()).toBe(0);
  });

  it.each(['PASSWORD_REJECTED', 'WEAK_PASSWORD'])('shows the server message for %s and permits a different password with the same code', async (code) => {
    await send();
    const message = 'This password has appeared in a data breach. Choose a different one.';
    api.confirmPasswordReset.mockRejectedValueOnce(Object.assign(Object.create(ApiError.prototype), { code, message }));
    act(() => {
      input('Reset code').props.onChangeText('123456');
      input('New password').props.onChangeText('a-common-password');
    });
    await act(async () => { await button('Reset password').props.onPress(); });
    expect(text()).toContain(message);
    expect(text()).not.toContain('Use at least 8 characters.');
    expect(input('Reset code').props.value).toBe('123456');
    expect(api.requestPasswordReset).toHaveBeenCalledTimes(1);
    act(() => { input('New password').props.onChangeText('a-different-password'); });
    await act(async () => { await button('Reset password').props.onPress(); });
    expect(api.confirmPasswordReset).toHaveBeenCalledTimes(2);
  });
});
