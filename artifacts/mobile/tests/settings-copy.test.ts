import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, expect, it } from 'vitest';
import { BUYER_SETTINGS_CATALOG, SELLER_SETTINGS_CATALOG } from '../services/settingsCatalog';
const source = (file: string) => readFileSync(resolve(__dirname, '..', file), 'utf8');

describe('settings and support copy regression coverage', () => {
  it('shows any requested buyer row description and a readable muted version', () => {
    const buyer = source('app/buyer-settings.tsx');
    expect(buyer).toContain('{item.showDescription ? (');
    expect(buyer).not.toContain("item.showDescription && item.action === 'delete-account'");
    expect(buyer).toMatch(/version: \{[^}]*color: theme.muted/);
  });
  it('uses neutral plan badges rather than the destructive color', () => {
    expect(source('app/seller-settings.tsx')).toMatch(/rowBadge: \{[^}]*backgroundColor: colors.border/);
    expect(source('app/seller-settings.tsx')).toMatch(/rowBadgeText: \{[^}]*color: colors.foreground/);
  });
  it.each([
    { role: 'buyer', catalog: BUYER_SETTINGS_CATALOG },
    { role: 'seller', catalog: SELLER_SETTINGS_CATALOG },
  ])('uses Log out and displays sign-out failures for $role', ({ catalog }) => {
    expect(catalog.flatMap(group => group.items).find(item => item.action === 'sign-out')?.label).toBe('Log out');
    for (const file of ['buyer-settings.tsx', 'seller-settings.tsx']) {
      const screen = source(`app/${file}`);
      expect(screen).toMatch(/import \{[^}]*showAlert[^}]*\} from '@\/lib\/actionSheet'/);
      expect(screen).toMatch(/catch \(err\) \{[\s\S]*showAlert\('Couldn’t log out', friendlyError\(err,/);
      expect(screen).toContain('confirmLabel="Log out"');
    }
  });
  it('labels buyer language honestly and reserves Default for English', () => {
    const languages = source('app/languages.tsx');
    expect(languages).toContain("title={isBuyer ? 'App language' : 'Store language'}");
    expect(languages).toContain('does not translate the app yet');
    expect(languages).toContain("{lang.code === 'en' && (");
    expect(languages).not.toContain('backgroundColor: SUCCESS_DIM');
  });
  it('gives both roles the same accurate referral conditions', () => {
    const rows = [BUYER_SETTINGS_CATALOG, SELLER_SETTINGS_CATALOG]
      .map(catalog => catalog.flatMap(group => group.items).find(item => item.label === 'Invite friends'));
    expect(rows[0]?.description).toBe('Your friend gets $5 Thread Cash when they join; you get $5 when their first order of $10 or more is paid.');
    expect(rows[1]?.description).toBe(rows[0]?.description);
  });
  it('shows account management and accurate Rewards copy in the buyer catalog', () => {
    const account = BUYER_SETTINGS_CATALOG.find(group => group.title === 'Your account')!;
    for (const label of ['Delete account', 'Download my data']) {
      expect(account.items.find(item => item.label === label)?.searchOnly).not.toBe(true);
    }
    expect(BUYER_SETTINGS_CATALOG.flatMap(group => group.items).find(item => item.label === 'Rewards')?.description)
      .toBe('Points you earn on Brandthread purchases and referrals.');
  });
  it('hides icon controls behind the native plugin gate without enabling it', () => {
    const appearance = source('app/appearance.tsx');
    expect(appearance).toContain('Constants.expoConfig?.extra?.nativeSurfacesBuildEnabled === true');
    const picker = appearance.slice(appearance.indexOf('{iconsEnabled && <>'), appearance.indexOf('</>}'));
    for (const label of ['Follow app theme', '>App icon<', '>Unlockable<']) expect(picker).toContain(label);
    for (const catalog of [BUYER_SETTINGS_CATALOG, SELLER_SETTINGS_CATALOG]) {
      expect(catalog.flatMap(group => group.items).find(item => item.label === 'Appearance')?.description).toBe('App theme');
    }
    const config = JSON.parse(source('app.json'));
    expect(config.expo.plugins.find((plugin: unknown) => Array.isArray(plugin) && plugin[0] === './plugins/with-native-surfaces')[1].enabled).toBe(false);
  });
  it('keeps the vacation header while loading and starts dates tomorrow', () => {
    const vacation = source('app/vacation-mode.tsx');
    const loading = vacation.slice(vacation.indexOf('if (loading)'), vacation.indexOf('if (loadError)'));
    expect(loading).toContain('<ScreenHeader title="Vacation mode"');
    expect(vacation).toContain('minimumDate={startOfTomorrow()}');
  });
  it('matches the real order and account menu labels', () => {
    const help = source('app/help.tsx');
    for (const path of [
      'Settings and activity → Accounts Center → Delete account',
      'Settings → Delete account or store',
      'Settings and activity → Orders and returns', 'Settings → Your purchases',
    ]) expect(help).toContain(path);
    for (const label of ['Request return', 'Report a problem']) {
      expect(help).toContain(label);
      expect(source('app/buyer-order-detail.tsx')).toContain(`label="${label}"`);
    }
    expect(help).not.toMatch(/My Orders|Get Help|Return \/ Exchange|Settings → Account → Delete Account/);
    expect(BUYER_SETTINGS_CATALOG.flatMap(group => group.items).find(item => item.label === 'Orders and returns')?.route).toBe('/(buyer)/orders');
    expect(SELLER_SETTINGS_CATALOG.flatMap(group => group.items).find(item => item.label === 'Your purchases')?.route).toBe('/purchases');
  });
  it('uses plain payment language, identifies AI and avoids two-hour reply promises', () => {
    const help = source('app/help.tsx');
    const chat = source('components/SupportChatBubble.tsx');
    expect(help).not.toMatch(/escrow/i);
    expect(help).toContain('we hold your payment until your order ships');
    expect(help).toContain('Chat with our assistant');
    expect(chat).toContain('Brandthread Support AI');
    expect(chat).toContain('tap Human and I can hand your question to our support team');
    expect(help).toContain('We usually reply within 1 business day.');
    expect(help + chat).not.toMatch(/within 2 (business )?hours|>Live Chat</);
  });
});
