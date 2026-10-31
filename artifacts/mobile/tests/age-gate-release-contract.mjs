import assert from 'node:assert/strict';

export const checkpoints = [
  'provider-created', 'interrupted', 'restarted', 'stale-completion',
  'switched-identity', 'returned-identity', 'underage-erased', 'erased-restarted',
];

export function validateConfiguration(env) {
  for (const key of [
    'APPIUM_SERVER_URL', 'NATIVE_AGE_GATE_PLATFORM', 'NATIVE_AGE_GATE_PROVIDER',
    'NATIVE_AGE_GATE_BUILD', 'NATIVE_AGE_GATE_RUN_ID',
    'NATIVE_AGE_GATE_ACCOUNT_ID', 'NATIVE_AGE_GATE_PRIOR_ACCOUNT_ID',
    'NATIVE_AGE_GATE_ACCOUNT_EMAIL', 'NATIVE_AGE_GATE_PRIOR_MARKER', 'NATIVE_AGE_GATE_API_ORIGIN',
    'NATIVE_AGE_GATE_ISOLATED_BACKEND',
  ]) assert.ok(env[key]?.trim(), `${key} is required; native checks cannot be skipped`);
  assert.ok(['ios', 'android'].includes(env.NATIVE_AGE_GATE_PLATFORM), 'Expected ios or android');
  assert.ok(['apple', 'google'].includes(env.NATIVE_AGE_GATE_PROVIDER), 'Expected apple or google');
  assert.notEqual(env.NATIVE_AGE_GATE_ACCOUNT_ID, env.NATIVE_AGE_GATE_PRIOR_ACCOUNT_ID);
  assert.ok(/^[a-zA-Z0-9_-]{8,80}$/.test(env.NATIVE_AGE_GATE_RUN_ID), 'Use a unique, non-personal run ID');
  assert.ok(env.NATIVE_AGE_GATE_PRIOR_MARKER.length >= 12, 'Use a distinctive synthetic prior-user marker');
  assert.equal(new URL(env.NATIVE_AGE_GATE_API_ORIGIN).protocol, 'https:');
  assert.equal(env.NATIVE_AGE_GATE_SYNTHETIC_ONLY, '1', 'Explicit synthetic-account acknowledgement required');
  assert.equal(env.NATIVE_AGE_GATE_ISOLATED_BACKEND, '1', 'An isolated backend is required');
}

// A birthday visible once is not sufficient: inspect every sample during the
// observation window, including immediately after activating/restarting.
/** @param {string} source @param {{birthday?: boolean, priorMarker: string, forbidden?: string[]}} options */
export function assertScreen(source, { birthday = true, priorMarker, forbidden = [] }) {
  assert.ok(source.length > 100, 'Missing native accessibility tree');
  assert.ok(!source.includes(priorMarker), 'Previous identity content is still mounted');
  for (const id of forbidden) assert.ok(!source.includes(id), `Protected UI is mounted: ${id}`);
  if (birthday) assert.ok(source.includes('onboarding-birthday'), 'Mandatory birthday is not visible');
  else assert.ok(source.includes('onboarding-welcome'), 'Erased identity did not return to signed-out Welcome');
  assert.ok(!source.includes('onboarding-username'), 'Profile setup was reached without age verification');
  assert.ok(!source.includes('onboarding-role'), 'Role selection was reached without age verification');
}

export function assertServerWitness(witness, stage) {
  assert.equal(witness.stage, stage);
  assert.equal(witness.passed, true, 'Server witness did not pass');
  assert.equal(witness.syntheticAccounts, true);
  if (stage === 'underage-erased' || stage === 'erased-restarted') {
    for (const key of ['clerkErased', 'databaseErased', 'linkedProfilesErased', 'emailBlocked', 'mailDenied']) {
      assert.equal(witness[key], true, `Missing erasure evidence: ${key}`);
    }
  } else {
    for (const key of ['providerLinked', 'ageUnverified', 'appDenied', 'deletionAccessible', 'mailDenied', 'noWelcome', 'noPushDeliveries']) {
      assert.equal(witness[key], true, `Missing age-gate evidence: ${key}`);
    }
  }
}

export function assertCompleteReport(report) {
  assert.equal(report.status, 'passed');
  assert.ok(report.build);
  assert.ok(['ios', 'android'].includes(report.platform));
  assert.ok(['apple', 'google'].includes(report.provider));
  assert.deepEqual(report.checkpoints.map((point) => point.name), checkpoints);
  for (const point of report.checkpoints) {
    assert.ok(point.samples >= 3, 'A single settled screenshot cannot prove isolation');
    assert.ok(point.screenshot);
    assertServerWitness(point.server, point.name);
  }
  assert.equal(report.outboundReview, true, 'Review synthetic inbox and delivery-provider logs');
}
