import React from 'react';
import { act, create, type ReactTestRenderer } from 'react-test-renderer';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

(globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const state = vi.hoisted(() => ({
  user: { id: 'test-user', username: 'public_handle', firstName: 'Private', lastName: 'Name', backupCodeEnabled: false, createBackupCode: vi.fn() },
  profile: { name: '', username: 'public_handle' },
  share: vi.fn(),
  alert: vi.fn(),
}));
vi.mock('react-native', () => ({
  View: (props: any) => React.createElement('View', props, props.children),
  Text: (props: any) => React.createElement('Text', props, props.children),
  TouchableOpacity: (props: any) => React.createElement('TouchableOpacity', props, props.children),
  StyleSheet: { create: (styles: any) => styles },
  Platform: { OS: 'ios' },
  Share: { share: state.share },
}));
vi.mock('@clerk/expo', () => ({ useUser: () => ({ user: state.user }), useReverification: (fn: any) => fn }));
vi.mock('expo-clipboard', () => ({ setStringAsync: vi.fn() }));
vi.mock('expo-haptics', () => ({}));
vi.mock('expo-router', () => ({ useRouter: () => ({ push: vi.fn() }) }));
vi.mock('react-native-safe-area-context', () => ({ useSafeAreaInsets: () => ({ top: 0, bottom: 0 }) }));
vi.mock('react-native-qrcode-svg', () => ({ default: (props: any) => React.createElement('QRCode', props) }));
vi.mock('expo-linear-gradient', () => ({ LinearGradient: (props: any) => React.createElement('Gradient', props, props.children) }));
vi.mock('@/components/ui/Icon', () => ({ Icon: () => null }));
vi.mock('@/components/ScreenHeader', () => ({ ScreenHeader: () => null }));
vi.mock('@/components/ui/Button', () => ({ Button: (props: any) => React.createElement('Button', props) }));
vi.mock('@/components/security/SecurityFormKit', () => ({
  SecurityBody: (props: any) => props.children,
  SecurityIntro: (props: any) => props.children,
  SecurityErrorBox: () => null,
}));
vi.mock('@/hooks/useColors', () => ({ useColors: () => ({ background: '#000', card: '#111', border: '#333' }) }));
vi.mock('@/contexts/AppThemeContext', () => ({
  useAppTheme: () => ({ theme: { accent: '#fff', primaryGradient: ['#000', '#333'], onAccent: '#fff' } }),
  getOnAccentTextStyle: () => ({}),
}));
vi.mock('@/lib/theme', () => ({
  BG: '#000', CARD: '#111', BORDER: '#333', FG: '#fff', MUTED: '#aaa', SUBTLE: '#888', ON_DARK: '#fff',
  FONT: {}, FS: {}, SP: {}, RADIUS: {},
}));
vi.mock('@/lib/actionSheet', () => ({ showAlert: state.alert }));
vi.mock('@/lib/previewBuyerIdentity', () => ({
  PREVIEW_BUYER_IDENTITY: null, previewBuyerIdentity: () => null, profileShareUrl: vi.fn(),
}));
vi.mock('@/lib/devPreview', () => ({ isBuyerDevPreview: () => false }));
vi.mock('@/services/socialService', () => ({ getMyProfile: async () => state.profile }));

import BackupCodes from '@/app/backup-codes';
import BuyerQRCode from '@/app/buyer-qr-code';

let renderer: ReactTestRenderer | undefined;
beforeEach(() => {
  vi.clearAllMocks();
  state.user.backupCodeEnabled = false;
  state.user.createBackupCode.mockResolvedValue({ codes: ['one', 'two'] });
  state.profile = { name: '', username: 'public_handle' };
});
afterEach(() => { if (renderer) act(() => renderer!.unmount()); renderer = undefined; });
async function render(element: React.ReactElement) {
  await act(async () => { renderer = create(element); });
  return renderer!.root;
}

describe('backup code replacement confirmation', () => {
  it('generates the first set without prompting, then waits for confirmation to replace it', async () => {
    const root = await render(<BackupCodes />);
    const generate = () => root.findByProps({ testID: 'generate-backup-codes' }).props.onPress();
    await act(async () => { generate(); });
    expect(state.user.createBackupCode).toHaveBeenCalledTimes(1);
    expect(state.alert).not.toHaveBeenCalled();
    await act(async () => { generate(); });
    expect(state.alert).toHaveBeenCalledWith('Generate new codes?', 'Your current backup codes will stop working.', expect.any(Array));
    expect(state.user.createBackupCode).toHaveBeenCalledTimes(1);
    const buttons = state.alert.mock.calls[0][2];
    expect(buttons[0]).toMatchObject({ text: 'Cancel', style: 'cancel' });
    expect(buttons[0].onPress).toBeUndefined();
    expect(buttons[1].text).toBe('Generate');
    await act(async () => { buttons[1].onPress(); });
    expect(state.user.createBackupCode).toHaveBeenCalledTimes(2);
  });

  it('also protects existing codes after reopening the screen', async () => {
    state.user.backupCodeEnabled = true;
    const root = await render(<BackupCodes />);
    await act(async () => { root.findByProps({ testID: 'generate-backup-codes' }).props.onPress(); });
    expect(state.alert).toHaveBeenCalledTimes(1);
    expect(state.user.createBackupCode).not.toHaveBeenCalled();
  });
});

describe('profile QR card', () => {
  it('renders dark modules on white with a quiet zone and no QR gradient', async () => {
    const root = await render(<BuyerQRCode />);
    const qr = root.findByType('QRCode' as never);
    expect(qr.props).toMatchObject({ color: '#000000', backgroundColor: '#ffffff', quietZone: 16 });
    expect(qr.props.enableLinearGradient).toBeUndefined();
    expect(qr.props.linearGradient).toBeUndefined();
  });

  it('shares a profile link and never falls back to the private Clerk name', async () => {
    const root = await render(<BuyerQRCode />);
    const text = JSON.stringify(renderer!.toJSON());
    expect(text).toContain('Share profile link');
    expect(text).toContain('@public_handle');
    expect(text).not.toContain('Private');
    expect(text).not.toContain('Share QR code');
    await act(async () => { await root.findByType('TouchableOpacity' as never).props.onPress(); });
    expect(state.share).toHaveBeenCalledWith(expect.objectContaining({ message: expect.stringContaining('/u/public_handle') }));
  });

  it('uses the public profile display name when supplied', async () => {
    state.profile.name = 'Public display';
    await render(<BuyerQRCode />);
    expect(JSON.stringify(renderer!.toJSON())).toContain('Public display');
    expect(JSON.stringify(renderer!.toJSON())).not.toContain('Private');
  });
});
