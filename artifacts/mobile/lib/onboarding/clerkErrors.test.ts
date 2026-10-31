import { readFileSync } from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { isClerkKeyInvalid, mapClerkError } from './clerkErrors';

describe('sign-up password policy feedback', () => {
  it.each([
    ['form_password_pwned', 'data breach'],
    ['form_password_strength_insufficient', 'stronger password'],
    ['form_password_not_strong_enough', 'stronger password'],
    ['form_password_validation_failed', 'stronger password'],
    ['form_password_length_too_short', '8 characters'],
    ['form_password_size_in_bytes_exceeded', 'too long'],
  ])('explains %s without a generic outage message', (code, expected) => {
    expect(mapClerkError({ errors: [{ code }] })).toContain(expected);
  });
});

describe('clerk errors', () => {
  it('recognises clerk_key_invalid from our API and from Clerk', () => {
    expect(isClerkKeyInvalid({ code: 'clerk_key_invalid' })).toBe(true);
    expect(isClerkKeyInvalid({ errors: [{ code: 'clerk_key_invalid' }] })).toBe(true);
    expect(isClerkKeyInvalid({ message: '401 clerk_key_invalid' })).toBe(true);
    expect(isClerkKeyInvalid({ code: 'form_code_incorrect' })).toBe(false);
    expect(isClerkKeyInvalid(null)).toBe(false);
  });

  it('gives users a real reason, never the key', () => {
    expect(mapClerkError({ errors: [{ code: 'clerk_key_invalid' }] })).toMatch(/server setup problem/);
    expect(mapClerkError({ errors: [{ code: 'form_code_incorrect' }] })).toBe('That code isn’t right. Check your email and try again.');
    expect(mapClerkError({ errors: [{ code: 'form_identifier_exists' }] })).toMatch(/Log in instead/);
    expect(mapClerkError({ errors: [{ code: 'something_new', longMessage: 'Clerk says why.' }] })).toBe('Clerk says why.');
  });

  it('the Clerk key banner is development-only and reads the server status', () => {
    const banner = readFileSync(path.resolve(__dirname, '../../components/onboarding/launch/ClerkKeyBanner.tsx'), 'utf8');
    expect(banner).toContain("if (!__DEV__ || !(invalid || forceInvalid)) return null;");
    expect(banner).toContain("serviceRequest<ClerkStatus>('/api/public/clerk-status'");
    expect(banner).not.toMatch(/sk_(test|live)_[A-Za-z0-9]{6,}/);
  });
});
