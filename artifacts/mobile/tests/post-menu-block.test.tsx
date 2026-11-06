/**
 * App Store 1.2: every post "⋯" menu offers Block alongside Report.
 * Renders the shared Discover/Search menu and the feed long-press menu, and
 * guards the feed share sheet + Discover/Search wiring at the source level.
 */
import React from 'react';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { act, create, type ReactTestRenderer } from 'react-test-renderer';
import { afterEach, describe, expect, it, vi } from 'vitest';

(globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

vi.mock('@/contexts/AppThemeContext', () => ({
  useAppTheme: () => ({ theme: new Proxy({}, { get: () => '#000000' }) }),
}));
vi.mock('@/components/ui/Icon', () => ({ Icon: () => null }));
vi.mock('@/lib/haptics', () => ({ haptic: vi.fn(), hapticLight: vi.fn() }));
vi.mock('@/lib/contextMenu', () => ({ hasMenuHost: () => false }));
vi.mock('@/components/ui/BottomSheet', () => ({
  Sheet: ({ visible, children, ...props }: { visible: boolean; children: React.ReactNode; onDismissed?: () => void }) =>
    visible ? React.createElement('Sheet', props, children) : null,
}));

import { DiscoverSafetyMenu } from '@/components/discover/DiscoverSafetyMenu';
import { LongPressMenu } from '@/components/buyer-feed/LongPressMenu';

const read = (path: string) => readFileSync(resolve(__dirname, '..', path), 'utf8');

let tree: ReactTestRenderer;
const buttons = () => tree.root.findAll((n) =>
  typeof n.type === 'string' && n.props.accessibilityRole === 'button' && typeof n.props.onPress === 'function');
const labels = () => buttons().map((n) => n.props.accessibilityLabel as string);
const press = (label: string) => act(() => {
  buttons().find((n) => n.props.accessibilityLabel === label)!.props.onPress();
});

describe('post menus offer Block', () => {
  afterEach(() => { act(() => tree?.unmount()); });

  it('Discover/Search menu closes before blocking and blocks once dismissal completes', () => {
    const onBlock = vi.fn();
    const onClose = vi.fn();
    act(() => {
      tree = create(
        <DiscoverSafetyMenu visible authorName="Maya" onNotInterested={vi.fn()} onMute={vi.fn()} onReport={vi.fn()} onBlock={onBlock} onClose={onClose} />,
      );
    });
    expect(labels()).toEqual(['Block Maya', 'Not interested', 'Mute Maya', 'Report']);
    press('Block Maya');
    expect(onClose).toHaveBeenCalledTimes(1);
    expect(onBlock).not.toHaveBeenCalled();
    act(() => { tree.root.findByType('Sheet' as never).props.onDismissed(); });
    expect(onBlock).toHaveBeenCalledTimes(1);
    act(() => { tree.root.findByType('Sheet' as never).props.onDismissed(); });
    expect(onBlock).toHaveBeenCalledTimes(1);
  });

  it('Discover/Search menu hides Block when the author cannot be blocked', () => {
    act(() => {
      tree = create(
        <DiscoverSafetyMenu visible authorName="Maya" onNotInterested={vi.fn()} onMute={vi.fn()} onReport={vi.fn()} onClose={vi.fn()} />,
      );
    });
    expect(labels()).not.toContain('Block Maya');
  });

  it('feed long-press menu offers Block with Report and closes when blocking', () => {
    const onBlock = vi.fn();
    const onClose = vi.fn();
    act(() => {
      tree = create(
        <LongPressMenu
          visible creator="Maya" isVideo speedActive={false} onToggleSpeed={vi.fn()}
          saved={false} onToggleSave={vi.fn()} reposted={false} onToggleRepost={vi.fn()} onShare={vi.fn()}
          onNotInterested={vi.fn()} onReport={vi.fn()} onBlock={onBlock} blockLabel="Block Maya" onClose={onClose}
        />,
      );
    });
    expect(labels()).toEqual(['Block Maya', 'Report', 'Not interested', 'Playback speed', 'Share', 'Save', 'Repost']);
    press('Block Maya');
    expect(onBlock).toHaveBeenCalledTimes(1);
    expect(onClose).toHaveBeenCalledTimes(1);
  });

  it('feed share sheet, Discover and Search wire Block through the shared confirm flow', () => {
    expect(read('components/ThreadShareSheet.tsx')).toContain('<ShareAction label="Block"');
    const feed = read('app/(tabs)/feed.tsx');
    expect(feed).toContain('useBlockAction()');
    expect(feed).toMatch(/onBlock=\{onBlockCreator \?/);
    // Blocked authors disappear from the loaded feed immediately.
    expect(feed).toContain('prev.filter(post => post.sellerId !== blockedId)');
    for (const file of ['app/(buyer)/discover.tsx', 'app/buyer-search.tsx']) {
      const source = read(file);
      expect(source, file).toContain('useBlockAction()');
      expect(source, file).toContain('blockUser({ userId: ');
    }
  });

  // The post viewer now exposes Report through ThreadShareSheet, but does not
  // pass onBlock. Track this product gap separately from the menu contract.
  it.todo('post viewer offers Block alongside Report through the shared confirm flow');
});
