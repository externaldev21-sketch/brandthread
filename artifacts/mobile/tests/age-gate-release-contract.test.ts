import { describe, expect, it } from 'vitest';
import {
  assertCompleteReport, assertScreen, assertServerWitness, checkpoints, validateConfiguration,
} from './age-gate-release-contract.mjs';

const env = {
  APPIUM_SERVER_URL: 'http://127.0.0.1:4723',
  NATIVE_AGE_GATE_PLATFORM: 'ios', NATIVE_AGE_GATE_PROVIDER: 'apple',
  NATIVE_AGE_GATE_BUILD: 'staging-build-digest',
  NATIVE_AGE_GATE_RUN_ID: 'synthetic-run',
  NATIVE_AGE_GATE_ACCOUNT_ID: 'synthetic-target',
  NATIVE_AGE_GATE_PRIOR_ACCOUNT_ID: 'synthetic-prior',
  NATIVE_AGE_GATE_ACCOUNT_EMAIL: 'synthetic@example.invalid',
  NATIVE_AGE_GATE_PRIOR_MARKER: 'prior-private-profile-marker',
  NATIVE_AGE_GATE_API_ORIGIN: 'https://staging.example.invalid',
  NATIVE_AGE_GATE_SYNTHETIC_ONLY: '1',
  NATIVE_AGE_GATE_ISOLATED_BACKEND: '1',
};
function witness(stage = 'restarted') {
  return {
    stage, passed: true, syntheticAccounts: true, providerLinked: true,
    ageUnverified: true, appDenied: true, deletionAccessible: true, mailDenied: true,
    noWelcome: true, noPushDeliveries: true,
    clerkErased: true, databaseErased: true, linkedProfilesErased: true, emailBlocked: true,
  };
}
const source = `<App>${' '.repeat(110)}<View name="onboarding-birthday" /></App>`;

describe('native age-gate release evidence fails closed', () => {
  it.each(['ios', 'android'])('supports both %s providers without preview identities', (platform) => {
    for (const provider of ['apple', 'google']) {
      expect(() => validateConfiguration({
        ...env, NATIVE_AGE_GATE_PLATFORM: platform, NATIVE_AGE_GATE_PROVIDER: provider,
      })).not.toThrow();
    }
  });
  it.each(Object.keys(env))('refuses a missing %s rather than recording a skip', (key) => {
    expect(() => validateConfiguration({ ...env, [key]: '' })).toThrow();
  });
  it('rejects a role switch disguised as an identity switch', () => {
    expect(() => validateConfiguration({
      ...env, NATIVE_AGE_GATE_PRIOR_ACCOUNT_ID: env.NATIVE_AGE_GATE_ACCOUNT_ID,
    })).toThrow();
  });
  it('rejects prior-user content even when birthday is also visible', () => {
    expect(() => assertScreen(source + env.NATIVE_AGE_GATE_PRIOR_MARKER, {
      priorMarker: env.NATIVE_AGE_GATE_PRIOR_MARKER,
    })).toThrow(/Previous identity/);
  });
  it.each(['onboarding-username', 'onboarding-role', 'seller-dashboard'])('rejects mounted %s behind the gate', (id) => {
    expect(() => assertScreen(source + id, {
      priorMarker: env.NATIVE_AGE_GATE_PRIOR_MARKER, forbidden: ['seller-dashboard'],
    })).toThrow();
  });
  it('does not accept a blank screen after erasure as signed out', () => {
    expect(() => assertScreen(' '.repeat(120), {
      birthday: false, priorMarker: env.NATIVE_AGE_GATE_PRIOR_MARKER,
    })).toThrow(/Welcome/);
  });
  it.each(['appDenied', 'deletionAccessible', 'noWelcome', 'noPushDeliveries', 'mailDenied', 'providerLinked', 'ageUnverified'])(
    'requires affirmative server evidence for %s', (key) => {
      expect(() => assertServerWitness({ ...witness(), [key]: false }, 'restarted')).toThrow();
    },
  );
  it('does not confuse pending erasure with actual Clerk deletion', () => {
    expect(() => assertServerWitness({
      ...witness('underage-erased'), clerkErased: false,
    }, 'underage-erased')).toThrow();
  });
  it('requires all checkpoints in order and the outbound/recording review', () => {
    const report = {
      status: 'passed', platform: 'android', provider: 'google', build: 'digest',
      checkpoints: checkpoints.map((name) => ({ name, samples: 5, screenshot: `${name}.png`, server: witness(name) })),
      outboundReview: true,
    };
    expect(() => assertCompleteReport(report)).not.toThrow();
    expect(() => assertCompleteReport({ ...report, checkpoints: report.checkpoints.slice(1) })).toThrow();
    expect(() => assertCompleteReport({ ...report, outboundReview: false })).toThrow();
    expect(() => assertCompleteReport({
      ...report, checkpoints: report.checkpoints.map((p) => ({ ...p, samples: 1 })),
    })).toThrow();
  });
});
