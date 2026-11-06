import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, expect, it } from 'vitest';

const read = (file: string) => readFileSync(resolve(__dirname, '..', file), 'utf8');

describe('review copy and platform availability', () => {
  it('documents the visible buyer and seller deletion and export paths', () => {
    for (const file of ['terms', 'privacy']) {
      const text = read(`content/legal/${file}.md`);
      expect(text).toContain('Settings and activity → Delete account');
      expect(text).toContain('Settings → Delete account or store');
      expect(text).not.toMatch(/Settings → Delete account(?! or store)/);
    }
    const privacy = read('content/legal/privacy.md');
    expect(privacy).toContain('Settings and activity → Download my data');
    expect(privacy).toContain('Settings → Download my data');
  });

  it('states the platform fee base and US card processing deduction', () => {
    for (const file of ['content/legal/terms.md', 'components/FinanceMoneyFlow.tsx']) {
      const text = read(file);
      expect(text).toContain('after discounts plus shipping, never tax');
      expect(text).toContain('2.9% + 30¢ for US cards');
      expect(text).toContain('deducted from');
    }
  });

  it('describes return choices and the prepaid-label scan trigger', () => {
    const text = read('content/legal/refund-policy.md');
    expect(text).not.toContain('Refunds always go back');
    expect(text).toContain('original payment method, Thread Cash or store credit');
    expect(text).toContain('automatically when the carrier confirms the return package was delivered to the seller');
    expect(text).toContain('without a prepaid label, the seller issues');
  });

  it('keeps the listing paragraphs, account wording and theme count accurate', () => {
    const config = JSON.parse(read('store.config.json'));
    const text: string = config.apple.info['en-US'].description;
    expect(text).not.toMatch(/Apple\/Google|one tap away|[^\n]\n[^\n]/);
    expect(text).toContain('managed through your App Store account');
    expect(text).toContain('you can delete your account anytime in Settings');
    const presets = read('contexts/AppThemeContext.tsx')
      .split('export const APP_THEME_PRESETS:')[1].split('] as const;')[0];
    expect(presets.match(/makePreset\('/g)).toHaveLength(12);
    expect(text).toContain('twelve built-in app themes');
  });

  it('does not offer contact matching on Android, including direct navigation', () => {
    expect(read('app/buyer-friend-requests.tsx'))
      .toContain("CONTACT_SYNC_ENABLED && Platform.OS !== 'android'");
    expect(read('app/find-friends-contacts.tsx'))
      .toContain("Platform.OS === 'android' || (!CONTACT_SYNC_ENABLED && !demo)");
  });

  it('pins only the release iOS build images', () => {
    const { build } = JSON.parse(read('eas.json'));
    for (const profile of ['production', 'testflight']) {
      expect(build[profile].ios.image).toBe('macos-tahoe-26.5-xcode-26.6');
    }
    expect(build.development.ios.image).toBe('latest');
    expect(build.preview.ios.image).toBe('latest');
    expect(build['preview-ios-simulator'].ios.image).toBe('latest');
  });

  it('explains contacts, sign-in history and text-message opt-out', () => {
    const text = read('content/legal/privacy.md');
    expect(text).toContain('only when you choose Find friends');
    expect(text).toContain('SHA-256 codes with a fixed public prefix');
    expect(text).toContain('uploaded matching codes are not kept afterward');
    expect(text).toContain('its own sign-in history');
    expect(text).toContain('Reply STOP to opt out');
  });
});
