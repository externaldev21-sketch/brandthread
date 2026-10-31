import React, { act } from 'react';
import { create, type ReactTestRenderer } from 'react-test-renderer';
import { afterEach, describe, expect, it, vi } from 'vitest';
const state = vi.hoisted(() => ({ scrollTo: vi.fn() }));
vi.mock('react-native', async () => {
  const React = await import('react');
  return {
    View: 'View', Text: 'Text', TouchableOpacity: 'TouchableOpacity', Modal: 'Modal',
    ActivityIndicator: 'ActivityIndicator', Linking: { openURL: vi.fn() }, Alert: { alert: vi.fn() },
    StyleSheet: { create: (styles: unknown) => styles, absoluteFill: {} },
    ScrollView: React.forwardRef((props: any, ref: any) => {
      React.useImperativeHandle(ref, () => ({ scrollTo: state.scrollTo }));
      return React.createElement('ScrollView', props, props.children);
    }),
  };
});
vi.mock('expo-haptics', () => ({}));
vi.mock('@expo/vector-icons', () => ({ Feather: 'Feather' }));
vi.mock('@/lib/haptics', () => ({ haptic: vi.fn() }));
vi.mock('@/lib/theme', () => ({
  FONT: { regular: 'System', medium: 'System', semibold: 'System', bold: 'System' },
  FS: { xs: 11, sm: 13, md: 15 }, SP: { xs: 4, sm: 8, md: 16, lg: 24, xl: 32 },
  RADIUS: { pill: 100, sm: 6, md: 12 }, ICON: { sm: 16, md: 20 },
}));
vi.mock('@/lib/api', () => ({ useApi: () => ({}) }));
vi.mock('@clerk/expo', () => ({ useUser: () => ({ user: null, isSignedIn: false }) }));
vi.mock('@/components/SupportChatBubble', () => ({ SupportChatModal: 'SupportChatModal' }));
vi.mock('@/contexts/AppThemeContext', () => ({
  useAppTheme: () => ({ theme: { accent: '#FFFFFF', background: '#0A0A0B', text: '#FFFFFF', muted: '#999999', border: '#333333', card: '#161616', success: '#00AA00' } }),
}));
vi.mock('@/components/ScreenHeader', () => ({ ScreenHeader: 'ScreenHeader' }));
vi.mock('@/hooks/useSellerTabBarInset', () => ({ useSellerTabBarInset: () => 0 }));
vi.mock('react-native-safe-area-context', () => ({ useSafeAreaInsets: () => ({ top: 0, bottom: 0 }) }));
vi.mock('@/hooks/useAfterModalDismiss', () => ({ useAfterModalDismiss: () => ({ onDismiss: vi.fn() }) }));
vi.mock('@/components/ui/Icon', () => ({ Icon: 'Icon' }));
vi.mock('@/components/BrandthreadUI', () => Object.fromEntries([
  'BrandthreadCard', 'SearchBar', 'SectionHeader', 'FilterChip', 'FormInput', 'PrimaryButton',
  'EmptyState', 'SheetHandle', 'NavigationCard',
].map(name => [name, name])));
vi.mock('expo-router', () => ({ useLocalSearchParams: () => ({}) }));
vi.mock('@/contexts/RoleContext', () => ({ useRole: () => ({ role: 'buyer' }) }));
vi.mock('@/components/help/HelpArticleSheet', () => ({ HelpArticleSheet: 'HelpArticleSheet' }));
import HelpScreen from '../app/help';

let renderer: ReactTestRenderer | undefined;
afterEach(() => {
  act(() => renderer?.unmount());
  state.scrollTo.mockClear();
});
describe('help category interactions', () => {
  it.each(['Bug', 'Feature'])('%s selects the contact form category and scrolls there, without empty results', category => {
    act(() => { renderer = create(<HelpScreen />); });
    const root = renderer!.root;
    const form = root.findAll(node => node.type === ('View' as any) && typeof node.props.onLayout === 'function')
      .find(node => node.findAllByType('BrandthreadCard' as any).length > 0)!;
    act(() => form.props.onLayout({ nativeEvent: { layout: { y: 900 } } }));
    act(() => root.findByProps({ testID: `help-category-${category.toLowerCase()}` }).props.onPress());
    expect(state.scrollTo).toHaveBeenLastCalledWith({ y: 900, animated: true });
    expect(root.findAllByType('FilterChip' as any).find(node => node.props.label === category)?.props.active).toBe(true);
    expect(root.findAllByType('EmptyState' as any)).toHaveLength(0);
  });
  it('still opens articles for categories that have them', () => {
    act(() => { renderer = create(<HelpScreen />); });
    act(() => renderer!.root.findByProps({ testID: 'help-category-billing' }).props.onPress());
    expect(renderer!.root.findAllByType('NavigationCard' as any).map(node => node.props.label)).toEqual([
      'When does my payment get charged?', 'How does secure checkout work?',
    ]);
    expect(state.scrollTo).not.toHaveBeenCalled();
  });
});
