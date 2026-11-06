/**
 * Full-screen behavioral test for the seller Orders tab: loading, success,
 * empty and error states, driven by mocking api.orders.list() directly and
 * mounting the real screen component.
 */
import React from 'react';
vi.mock('@/components/first-run-tips/FirstRunTip', () => ({ FirstRunTip: () => null }));
import { act, create, type ReactTestRenderer } from 'react-test-renderer';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { Alert } from 'react-native';
import { File } from 'expo-file-system';
import { isAvailableAsync, shareAsync } from 'expo-sharing';
import { openPullDownMenu } from '@/lib/contextMenu';

vi.mock('expo-sharing', () => ({
  isAvailableAsync: vi.fn(async () => true),
  shareAsync: vi.fn(async (_uri: string, _options?: unknown) => {}),
}));
vi.mock('@/lib/contextMenu', () => ({ openPullDownMenu: vi.fn() }));
// These cases exercise API-backed state, not persisted snapshots. Keep one
// export's successful list from changing a later test's cold-loading state.
vi.mock('@/lib/sellerOrdersCache', () => ({
  readSellerOrdersCache: async () => undefined,
  saveSellerOrdersCache: vi.fn(),
}));
vi.mock('@/lib/tabDataCache', async importOriginal => ({
  ...await importOriginal<typeof import('@/lib/tabDataCache')>(),
  getCachedTabData: () => undefined,
  setCachedTabData: vi.fn(),
}));

function nativeComponent(name: string) {
    function MockNativeComponent(props: Record<string, unknown>) {
      return React.createElement(name, props, props.children as React.ReactNode);
    }
    MockNativeComponent.displayName = name;
    return MockNativeComponent;
}

vi.mock('react-native', async (importOriginal) => ({
  ...await importOriginal<typeof import('react-native')>(),
  Alert: { alert: vi.fn() },
  FlatList: nativeComponent('FlatList'),
  Modal: nativeComponent('Modal'),
  RefreshControl: nativeComponent('RefreshControl'),
  ScrollView: nativeComponent('ScrollView'),
  Share: { share: vi.fn() },
  StyleSheet: { create: (styles: unknown) => styles, hairlineWidth: 1 },
  Text: nativeComponent('Text'),
  TextInput: nativeComponent('TextInput'),
  TouchableOpacity: nativeComponent('TouchableOpacity'),
  Pressable: nativeComponent('Pressable'),
  View: nativeComponent('View'),
  Animated: {
    Value: class { constructor(_v?: number) {} setValue() {} interpolate() { return 0; } },
    View: nativeComponent('Animated.View'),
    event: () => () => {},
    timing: () => ({ start: (cb?: () => void) => cb?.() }),
    sequence: () => ({ start: (cb?: () => void) => cb?.() }),
    loop: () => ({ start: () => {}, stop: () => {} }),
  },
  Platform: { OS: 'ios', select: (obj: Record<string, unknown>) => obj.ios ?? obj.default },
}));

vi.mock('@expo/vector-icons', () => ({
  Feather: ({ name }: { name: string }) => React.createElement('Feather', { name }),
}));

vi.mock('expo-haptics', () => ({
  impactAsync: vi.fn(),
  selectionAsync: vi.fn(),
  ImpactFeedbackStyle: { Light: 'light', Medium: 'medium', Heavy: 'heavy' },
}));

vi.mock('expo-linear-gradient', () => ({
  LinearGradient: nativeComponent('LinearGradient'),
}));

let routerPush = vi.fn();
vi.mock('expo-router', async (importOriginal) => ({
  ...(await importOriginal<typeof import('expo-router')>()),
  usePathname: () => '/orders',
  // Real useFocusEffect only fires on focus, not every render. A test always
  // has exactly one screen "focused" once on mount, so useEffect(..., [])
  // models that without re-running (and looping) on every re-render.
  useFocusEffect: (cb: () => void | (() => void)) => {
    React.useEffect(() => cb(), []); // eslint-disable-line react-hooks/exhaustive-deps
  },
  useRouter: () => ({ push: routerPush, back: vi.fn(), replace: vi.fn() }),
  useScrollToTop: () => {},
  useLocalSearchParams: () => ({}),
  // Screens are focused in these tests (usePreloadedSceneEffect only acts on hidden pre-mounts).
  useNavigation: () => ({ isFocused: () => true }),
}));

vi.mock('react-native-safe-area-context', () => ({
  SafeAreaProvider: ({ children }: { children: React.ReactNode }) => children,
  useSafeAreaInsets: () => ({ top: 0, bottom: 0, left: 0, right: 0 }),
}));

let mockUserId: string | null = 'seller-1';
let mockAuthLoaded = true;
vi.mock('@clerk/expo', () => ({
  useAuth: () => ({ userId: mockUserId, isLoaded: mockAuthLoaded, isSignedIn: !!mockUserId }),
}));

let mockPreviewMode = false;
vi.mock('@/lib/devPreview', () => ({
  isSellerDevPreview: () => mockPreviewMode,
  isPreviewDemoMode: () => false,
}));

vi.mock('@/components/BrandthreadUI', () => ({
  FilterChip: nativeComponent('FilterChip'),
  SearchBar: nativeComponent('SearchBar'),
  PressableScale: nativeComponent('PressableScale'),
}));

vi.mock('@/components/layout', () => ({
  SkeletonBlock: nativeComponent('SkeletonBlock'),
  EmptyState: (props: { message: string; variant?: string }) =>
    React.createElement('EmptyState', props, props.message),
  useCenteredContentPadding: () => 16,
}));

vi.mock('@/components/orders/OrderStatusTimeline', () => ({
  OrderStatusTimeline: nativeComponent('OrderStatusTimeline'),
}));

vi.mock('@/components/buyer-nav/buyerTabBarMetrics', () => ({
  useTabBarMetrics: () => ({ occupiedHeight: 0 }),
  useTabBarClearance: () => 0,
}));

vi.mock('@/components/ui/SwipeRow', () => ({
  default: nativeComponent('SwipeRow'),
}));

vi.mock('@/components/motion/SheetRise', () => ({
  SheetRise: nativeComponent('SheetRise'),
}));

vi.mock('@shopify/flash-list', () => ({
  FlashList: (props: any) => {
    const Header = props.ListHeaderComponent;
    const Empty = props.ListEmptyComponent;
    const data = props.data ?? [];
    return React.createElement(
      'FlashList',
      null,
      Header ? React.createElement(Header) : null,
      data.length === 0
        ? (Empty ? React.createElement(Empty) : null)
        : data.map((item: any, index: number) =>
            React.createElement(
              React.Fragment,
              { key: props.keyExtractor ? props.keyExtractor(item, index) : index },
              props.renderItem({ item, index }),
            ),
          ),
    );
  },
}));

vi.mock('@/services/orderService', () => ({
  filterOrders: (orders: unknown[]) => orders,
  sortOrders: (orders: unknown[]) => orders,
}));

vi.mock('@/lib/orderBadgeStore', () => ({
  clearBadge: vi.fn(),
}));

vi.mock('@/lib/money', () => ({
  formatCents: (cents: number) => `$${(cents / 100).toFixed(2)}`,
}));

vi.mock('@/contexts/AppThemeContext', () => ({
  useAppTheme: () => ({
    theme: {
      background: '#000', surface: '#111', text: '#fff', muted: '#888', subtle: '#666',
      error: '#f00', success: '#0f0', warning: '#fa0', accent: '#90f', accentLight: '#a9f',
      accentDim: '#502090', secondary: '#0ff', secondaryDim: '#044', border: '#333',
      card: '#181818', cardGlass: '#1818188', cardElevatedGlass: '#222', heroGradient: ['#111', '#222'],
      primaryGradient: ['#111', '#222'], onAccent: '#fff',
    },
  }),
  getOnAccentTextStyle: () => ({ color: '#000' }),
}));

vi.mock('@/lib/theme', async (importOriginal) => ({
  ...await importOriginal<typeof import('@/lib/theme')>(),
  FONT: { regular: 'System', medium: 'System', semibold: 'System', bold: 'System' },
  FS: { xs: 12, sm: 14, md: 16, base: 15, lg: 20, xl: 24, xxl: 32 },
  SP: { xs: 4, sm: 8, md: 16, lg: 24, xl: 32, xxl: 40 },
  RADIUS: { sm: 8, md: 12, lg: 16, pill: 999 },
  COMP: { iconBtn: 36, buttonH: 52, buttonHSm: 44 },
  ICON: { xs: 12, sm: 16, md: 20, lg: 24, xl: 32 },
  ANIM: {},
  GRAD_DARK_FADE: ['rgba(10,10,11,0)', 'rgba(10,10,11,1)'],
  BG: '#09090b',
  CARD: '#18181b',
  CARD_GLASS: 'rgba(18, 18, 31, 0.45)',
  FG: '#fafafa',
  ACCENT: '#f8fafc',
  MUTED: '#a1a1aa',
  SUBTLE: '#71717a',
  BORDER: '#3f3f46',
  RED: '#ef4444',
  SUCCESS: '#22c55e',
  ORANGE: '#f59e0b',
  GOLD: '#facc15',
}));

let mockOrdersList: () => Promise<any[]>;
vi.mock('@/hooks/useApi', () => ({
  useApi: () => ({
    orders: {
      list: () => mockOrdersList(),
      updateStatus: vi.fn(),
    },
  }),
}));

import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import OrdersScreen from '@/app/(tabs)/orders';

// The screen now calls useQueryClient() (order-detail cache seeding for
// stale-while-revalidate — see app/(tabs)/orders.tsx), so every mount needs
// a real provider in the tree, same as the seller Products tab's own test.
function renderOrdersScreen() {
  return React.createElement(
    QueryClientProvider,
    { client: new QueryClient() },
    React.createElement(OrdersScreen),
  );
}

function textContent(renderer: ReactTestRenderer): string {
  return renderer.root
    .findAll((node: any) => typeof node.type === 'string')
    .map(node => (Array.isArray(node.children) ? node.children.filter((c: any) => typeof c === 'string').join('') : ''))
    .join('\n');
}

async function flush() {
  await act(async () => {
    await Promise.resolve();
    await Promise.resolve();
  });
}

function apiOrderRow(overrides: Record<string, unknown> = {}) {
  return {
    id: 'order-1',
    orderNumber: 'BT-1001',
    status: 'pending',
    totalCents: 4999,
    customerName: 'Buyer Name',
    customerEmail: 'buyer@example.com',
    itemCount: 2,
    createdAt: new Date().toISOString(),
    updatedAt: new Date().toISOString(),
    ...overrides,
  };
}

describe('seller Orders screen states', () => {
  beforeEach(() => {
    vi.mocked(Alert.alert).mockReset();
    vi.mocked(isAvailableAsync).mockReset().mockResolvedValue(true);
    vi.mocked(shareAsync).mockReset().mockResolvedValue(undefined);
    vi.mocked(openPullDownMenu).mockClear();
  });

  afterEach(() => {
    vi.restoreAllMocks();
    mockUserId = 'seller-1';
    mockAuthLoaded = true;
    mockPreviewMode = false;
  });

  async function pressExport(renderer: ReactTestRenderer, selected = false) {
    await act(async () => {
      if (selected) {
        const button = renderer.root.findAll(node =>
          typeof node.type === 'string' && node.props.accessibilityLabel === 'Export selected orders',
        )[0];
        expect(button).toBeDefined();
        await button.props.onPress();
      } else {
        const more = renderer.root.findAll(node =>
          typeof node.type === 'string' && node.props.accessibilityLabel === 'More order actions',
        )[0];
        more.props.onPress();
        const options = vi.mocked(openPullDownMenu).mock.calls.at(-1)![1];
        const action = options.find(option => option.label === 'Export CSV');
        expect(action).toBeDefined();
        await action!.onPress!();
      }
    });
  }

  it('reports Nothing to export on repeated empty header exports without writing or sharing', async () => {
    mockOrdersList = async () => [];
    const write = vi.spyOn(File.prototype, 'write');
    const createFile = vi.spyOn(File.prototype, 'create');
    let renderer!: ReactTestRenderer;
    try {
      await act(async () => { renderer = create(renderOrdersScreen()); });
      await flush();
      for (let attempt = 1; attempt <= 2; attempt += 1) {
        await pressExport(renderer);
        expect(Alert.alert).toHaveBeenCalledTimes(attempt);
        expect(Alert.alert).toHaveBeenLastCalledWith('Nothing to export', 'There are no orders to export yet.');
      }
      expect(createFile).not.toHaveBeenCalled();
      expect(write).not.toHaveBeenCalled();
      expect(isAvailableAsync).not.toHaveBeenCalled();
      expect(shareAsync).not.toHaveBeenCalled();
    } finally {
      if (renderer) await act(async () => { renderer.unmount(); });
    }
  });

  describe.each(['header', 'selected'] as const)('%s export recovery', route => {
    it.each(['write failure', 'sharing unavailable', 'availability rejection', 'sharing rejection'] as const)(
      'reports %s and allows a fresh successful attempt',
      async failure => {
        mockOrdersList = async () => [apiOrderRow({ createdAt: '2026-01-15T12:00:00Z' })];
        const write = vi.spyOn(File.prototype, 'write');
        const deleteFile = vi.spyOn(File.prototype, 'delete');
        if (failure === 'write failure') write.mockImplementationOnce(() => { throw new Error('disk full'); });
        if (failure === 'sharing unavailable') vi.mocked(isAvailableAsync).mockResolvedValueOnce(false);
        if (failure === 'availability rejection') vi.mocked(isAvailableAsync).mockRejectedValueOnce(new Error('availability failed'));
        if (failure === 'sharing rejection') vi.mocked(shareAsync).mockRejectedValueOnce(new Error('share failed'));
        let renderer!: ReactTestRenderer;
        try {
          await act(async () => { renderer = create(renderOrdersScreen()); });
          await flush();
          if (route === 'selected') {
            const row = renderer.root.findAll(node =>
              typeof node.type === 'string' &&
              node.props.accessibilityLabel?.startsWith('Order BT-1001,') &&
              typeof node.props.onLongPress === 'function',
            )[0];
            await act(async () => { row.props.onLongPress(); });
          }
          await pressExport(renderer, route === 'selected');
          expect(Alert.alert).toHaveBeenCalledExactlyOnceWith(
            failure === 'sharing unavailable' ? 'Export saved' : 'Export failed',
            failure === 'sharing unavailable'
              ? 'Sharing is not available on this device.'
              : 'Could not export orders. Please try again.',
          );
          expect(write).toHaveBeenCalledTimes(1);
          expect(isAvailableAsync).toHaveBeenCalledTimes(failure === 'write failure' ? 0 : 1);
          expect(shareAsync).toHaveBeenCalledTimes(failure === 'sharing rejection' ? 1 : 0);
          if (failure !== 'write failure') {
            const uri = (write.mock.instances[0] as File).uri;
            expect(await new File(uri).text()).toMatch(/^\uFEFFOrder #,Customer,/);
          }

          // Retry through the still-mounted screen, reusing today's filename.
          deleteFile.mockClear();
          await pressExport(renderer, route === 'selected');
          expect(deleteFile).toHaveBeenCalledTimes(1);
          expect(write).toHaveBeenCalledTimes(2);
          expect(shareAsync).toHaveBeenCalledTimes(failure === 'sharing rejection' ? 2 : 1);
          const [uri, options] = vi.mocked(shareAsync).mock.calls.at(-1)!;
          expect(uri).toBe((write.mock.instances[1] as File).uri);
          expect(options).toEqual({ mimeType: 'text/csv', dialogTitle: 'Export orders' });
          expect(await new File(uri).text()).toBe(
            '\uFEFFOrder #,Customer,Email,Date,Status,Payment,Fulfillment,Items,Total,Carrier,Tracking\r\n' +
            'BT-1001,Buyer Name,buyer@example.com,1/15/2026,new,pending,unfulfilled,2,$49.99,,\r\n',
          );
          expect(Alert.alert).toHaveBeenCalledTimes(1);
        } finally {
          if (renderer) await act(async () => { renderer.unmount(); });
        }
      },
    );
  });

  it.each(['=', '+', '-', '@', '\t', '\r'])('exports only selected orders as safe CSV through the bulk bar with prefix %j', async prefix => {
    vi.mocked(shareAsync).mockClear();
    mockOrdersList = async () => [
      apiOrderRow({ id: 'excluded', orderNumber: 'DO-NOT-EXPORT', customerName: 'Unselected buyer' }),
      apiOrderRow({
        id: 'selected', orderNumber: 'BT-SELECTED',
        customerName: `${prefix}Buyer, "name"\nnext\rline`,
        customerEmail: `${prefix}email,"quoted"\nnext\rline`,
        trackingNumber: `${prefix}tracking,"quoted"\nnext\rline`,
        carrier: 'UPS', totalCents: 1250,
        createdAt: '2026-01-15T12:00:00Z',
      }),
    ];
    let renderer!: ReactTestRenderer;
    try {
      await act(async () => { renderer = create(renderOrdersScreen()); });
      await flush();
      const selectedRow = renderer.root.findAll(node =>
        typeof node.type === 'string' &&
        node.props.accessibilityLabel?.startsWith('Order BT-SELECTED,') &&
        typeof node.props.onLongPress === 'function',
      )[0];
      expect(selectedRow).toBeDefined();
      await act(async () => { selectedRow.props.onLongPress(); });
      const exportButton = renderer.root.findAll(node =>
        typeof node.type === 'string' && node.props.accessibilityLabel === 'Export selected orders',
      )[0];
      expect(exportButton).toBeDefined();
      await act(async () => { await exportButton.props.onPress(); });

      expect(shareAsync).toHaveBeenCalledTimes(1);
      const [uri, options] = vi.mocked(shareAsync).mock.calls[0];
      expect(uri).toMatch(/\/orders-\d{4}-\d{2}-\d{2}\.csv$/);
      expect(options).toEqual({ mimeType: 'text/csv', dialogTitle: 'Export orders' });
      expect(await new File(uri).text()).toBe(
        '\uFEFFOrder #,Customer,Email,Date,Status,Payment,Fulfillment,Items,Total,Carrier,Tracking\r\n' +
        `BT-SELECTED,"'${prefix}Buyer, ""name""\nnext\rline","'${prefix}email,""quoted""\nnext\rline",` +
        `1/15/2026,new,pending,unfulfilled,2,$12.50,UPS,"'${prefix}tracking,""quoted""\nnext\rline"\r\n`,
      );
    } finally {
      if (renderer) await act(async () => { renderer.unmount(); });
    }
  });

  it('exports every order from the header menu when nothing is selected', async () => {
    vi.mocked(shareAsync).mockClear();
    vi.mocked(openPullDownMenu).mockClear();
    mockOrdersList = async () => [
      apiOrderRow({ id: 'one', orderNumber: 'BT-ONE', createdAt: '2026-01-15T12:00:00Z' }),
      apiOrderRow({ id: 'two', orderNumber: 'BT-TWO', createdAt: '2026-01-15T12:00:00Z' }),
    ];
    let renderer!: ReactTestRenderer;
    try {
      await act(async () => { renderer = create(renderOrdersScreen()); });
      await flush();
      const more = renderer.root.findAll(node =>
        typeof node.type === 'string' && node.props.accessibilityLabel === 'More order actions',
      )[0];
      await act(async () => { more.props.onPress(); });
      const options = vi.mocked(openPullDownMenu).mock.calls.at(-1)![1];
      const exportAction = options.find(option => option.label === 'Export CSV');
      expect(exportAction).toBeDefined();
      await act(async () => { await exportAction!.onPress!(); });
      expect(shareAsync).toHaveBeenCalledTimes(1);
      const [uri] = vi.mocked(shareAsync).mock.calls[0];
      expect(await new File(uri).text()).toBe(
        '\uFEFFOrder #,Customer,Email,Date,Status,Payment,Fulfillment,Items,Total,Carrier,Tracking\r\n' +
        'BT-ONE,Buyer Name,buyer@example.com,1/15/2026,new,pending,unfulfilled,2,$49.99,,\r\n' +
        'BT-TWO,Buyer Name,buyer@example.com,1/15/2026,new,pending,unfulfilled,2,$49.99,,\r\n',
      );
    } finally {
      if (renderer) await act(async () => { renderer.unmount(); });
    }
  });

  it('shows skeleton rows while the initial request is in flight', async () => {
    let resolveList!: (rows: any[]) => void;
    mockOrdersList = () => new Promise(resolve => { resolveList = resolve; });

    let renderer!: ReactTestRenderer;
    await act(async () => {
      renderer = create(renderOrdersScreen());
      await flush();
    });

    const skeletons = renderer.root.findAll((node: any) => node.type === 'SkeletonBlock');
    expect(skeletons.length).toBeGreaterThan(0);
    expect(renderer.root.findAll((node: any) => node.type === 'EmptyState').length).toBe(0);

    // Resolve so the pending promise doesn't leak into the next test.
    await act(async () => { resolveList([]); await flush(); });
  });

  it('renders real order data once the request resolves', async () => {
    mockOrdersList = async () => [apiOrderRow({ orderNumber: 'BT-2002', customerName: 'Jordan Lee', totalCents: 12000 })];

    let renderer!: ReactTestRenderer;
    await act(async () => {
      renderer = create(renderOrdersScreen());
    });
    await flush();

    const skeletons = renderer.root.findAll((node: any) => node.type === 'SkeletonBlock');
    expect(skeletons.length).toBe(0);

    const text = textContent(renderer);
    expect(text).toContain('BT-2002');
    expect(text).toContain('Jordan Lee');
    expect(text).toContain('$120.00');
  });

  it('shows the empty state for a seller with zero orders', async () => {
    mockOrdersList = async () => [];

    let renderer!: ReactTestRenderer;
    await act(async () => {
      renderer = create(renderOrdersScreen());
    });
    await flush();

    const empty = renderer.root.findAll((node: any) => node.type === 'EmptyState');
    expect(empty.length).toBe(1);
    expect(empty[0].props.testID).toBe('orders-empty');
    expect(empty[0].props.title).toBe('No orders yet');
    expect(empty[0].props.variant).not.toBe('error');
  });

  it('shows a retry banner and error empty state when the request fails', async () => {
    mockOrdersList = async () => { throw new Error('network down'); };

    let renderer!: ReactTestRenderer;
    await act(async () => {
      renderer = create(renderOrdersScreen());
    });
    await flush();

    const text = textContent(renderer);
    expect(text).toMatch(/refresh orders/i);

    const empty = renderer.root.findAll((node: any) => node.type === 'EmptyState');
    expect(empty.length).toBe(1);
    expect(empty[0].props.variant).toBe('error');
  });

  // Item 127: the Orders tab spun its loading skeleton forever when Clerk's
  // async auth finished loading AFTER this tab was already focused (a real
  // race on cold start / a deep link straight into Orders) — useFocusEffect
  // only re-runs its callback on an actual focus event, not when a
  // dependency changes while already focused, so the request never fired.
  // This mock's useFocusEffect deliberately mirrors that real limitation
  // (see the comment on the mock above): it only runs its callback once, on
  // mount — exactly the failure condition — so this test only passes with
  // the safety-net effect in place.
  it('recovers once auth finishes loading, even though the tab was already "focused" first (item 127)', async () => {
    mockAuthLoaded = false;
    mockOrdersList = async () => [apiOrderRow({ orderNumber: 'BT-3003' })];

    let renderer!: ReactTestRenderer;
    await act(async () => {
      renderer = create(renderOrdersScreen());
    });
    await flush();

    // Still waiting on auth: skeleton up, nothing fetched yet.
    expect(renderer.root.findAll((node: any) => node.type === 'SkeletonBlock').length).toBeGreaterThan(0);

    // Auth finishes loading — no re-focus event follows, only a re-render.
    mockAuthLoaded = true;
    await act(async () => {
      renderer.update(renderOrdersScreen());
    });
    await flush();

    expect(renderer.root.findAll((node: any) => node.type === 'SkeletonBlock').length).toBe(0);
    expect(textContent(renderer)).toContain('BT-3003');
  });

  // The infinite-skeleton bug reported live on the Replit design-preview
  // deployment (?bt_preview=seller): app/_layout.tsx's PREVIEW_ROLE bypass
  // renders straight through without ever waiting on ClerkLoaded, so real
  // auth can legitimately stay unresolved (isLoaded false, isSignedIn
  // false, userId null) for the entire session — not a race that later
  // corrects itself, an intentional, permanent no-account state. #254's fix
  // only covered auth that eventually loads; it did not cover this. Unlike
  // the item-127 test above, auth here never becomes ready at any point.
  it('resolves to the real empty state — never an infinite skeleton — in preview mode with no real account', async () => {
    mockPreviewMode = true;
    mockAuthLoaded = false;
    mockUserId = null;
    // If the screen ever tried a real fetch here it would be a bug (there
    // is no token to authenticate it with) — so any call is itself a
    // failure, not just an empty result.
    mockOrdersList = async () => { throw new Error('should never be called with no real account'); };

    let renderer!: ReactTestRenderer;
    await act(async () => {
      renderer = create(renderOrdersScreen());
    });
    await flush();

    expect(renderer.root.findAll((node: any) => node.type === 'SkeletonBlock').length).toBe(0);
    const empty = renderer.root.findAll((node: any) => node.type === 'EmptyState');
    expect(empty.length).toBe(1);
    // The real empty state, not the "couldn't load" error/retry one — a
    // deliberate no-account preview isn't a connectivity failure.
    expect(empty[0].props.variant).not.toBe('error');
    expect(empty[0].props.testID).toBe('orders-empty');
    expect(empty[0].props.title).toBe('No orders yet');
  });

  // Backstop: even if some future edge case defeats both guards above, the
  // skeleton must still resolve on its own within a bounded time.
  it('never spins past ~1.5s under any circumstance, as a last-resort backstop', async () => {
    vi.useFakeTimers();
    try {
      let resolveList!: (rows: any[]) => void;
      mockOrdersList = () => new Promise((resolve) => { resolveList = resolve; });

      let renderer!: ReactTestRenderer;
      act(() => {
        renderer = create(renderOrdersScreen());
      });
      expect(renderer.root.findAll((node: any) => node.type === 'SkeletonBlock').length).toBeGreaterThan(0);

      await act(async () => {
        await vi.advanceTimersByTimeAsync(1600);
      });

      expect(renderer.root.findAll((node: any) => node.type === 'SkeletonBlock').length).toBe(0);

      // Clean up the still-pending fetch so it can't leak into another test.
      await act(async () => { resolveList([]); });
    } finally {
      vi.useRealTimers();
    }
  });
});
