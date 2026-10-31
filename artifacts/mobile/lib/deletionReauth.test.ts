import { describe, expect, it } from 'vitest';
import { deletionReauthPlan, deletionReauthSatisfied } from './deletionReauth';

const none = { password: '', code: '', appleIdentityToken: null };

describe('delete-account re-authentication (QA-0074)', () => {
  it('keeps the password for password accounts', () => {
    const plan = deletionReauthPlan({ reauth: 'password', reauthOptions: null, os: 'ios' });
    expect(plan.mode).toBe('password');
    expect(deletionReauthSatisfied(plan, none)).toBe(false);
    expect(deletionReauthSatisfied(plan, { ...none, password: 'x' })).toBe(true);
  });

  it('never leaves an Apple user stuck on email when mail is down', () => {
    const plan = deletionReauthPlan({ reauth: 'email_code', reauthOptions: { apple: true, recentSignIn: false, emailCode: false }, os: 'ios' });
    expect(plan).toMatchObject({ showApple: true, showSignInAgain: true, showEmailCode: false });
    expect(deletionReauthSatisfied(plan, { ...none, appleIdentityToken: 'tok' })).toBe(true);
  });

  it('offers sign-in-again to Google users and on Android', () => {
    const plan = deletionReauthPlan({ reauth: 'email_code', reauthOptions: { apple: true, recentSignIn: false, emailCode: true }, os: 'android' });
    expect(plan).toMatchObject({ showApple: false, showSignInAgain: true, showEmailCode: true });
    expect(deletionReauthSatisfied(plan, { ...none, code: '123456' })).toBe(true);
    expect(deletionReauthSatisfied(plan, none)).toBe(false);
  });

  it('needs nothing more right after signing in again', () => {
    const plan = deletionReauthPlan({ reauth: 'email_code', reauthOptions: { apple: false, recentSignIn: true, emailCode: false }, os: 'ios' });
    expect(plan.alreadyConfirmed).toBe(true);
    expect(deletionReauthSatisfied(plan, none)).toBe(true);
  });

  it('falls back to the emailed code against an older server', () => {
    const plan = deletionReauthPlan({ reauth: 'email_code', reauthOptions: undefined, os: 'ios' });
    expect(plan).toMatchObject({ showApple: false, showSignInAgain: false, showEmailCode: true });
  });

  it.each([
    { os: 'ios', apple: true, emailCode: true, showApple: true },
    { os: 'ios', apple: true, emailCode: false, showApple: true },
    { os: 'android', apple: true, emailCode: true, showApple: false },
    { os: 'ios', apple: false, emailCode: true, showApple: false },
    { os: 'android', apple: false, emailCode: false, showApple: false },
  ])('restores available SSO options after recent-sign-in rejection: %j', ({ os, apple, emailCode, showApple }) => {
    const reauthOptions = { apple, emailCode, recentSignIn: true };
    const confirmed = deletionReauthPlan({ reauth: 'email_code', reauthOptions, os });
    expect(confirmed.alreadyConfirmed).toBe(true);
    expect(deletionReauthSatisfied(confirmed, none)).toBe(true);

    const expired = deletionReauthPlan({
      reauth: 'email_code', reauthOptions: { ...reauthOptions, recentSignIn: false }, os,
    });
    expect(expired).toEqual({
      mode: 'sso', alreadyConfirmed: false, showApple, showSignInAgain: true, showEmailCode: emailCode,
    });
    expect(deletionReauthSatisfied(expired, none)).toBe(false);
    expect(deletionReauthSatisfied(expired, { ...none, code: '12345' })).toBe(false);
    expect(deletionReauthSatisfied(expired, { ...none, code: '123456' })).toBe(true);
    expect(deletionReauthSatisfied(expired, { ...none, appleIdentityToken: 'fresh-token' })).toBe(true);
  });
});
