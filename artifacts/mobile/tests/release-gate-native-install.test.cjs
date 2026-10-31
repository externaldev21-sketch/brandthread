'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const { createFixture } = require('./helpers/native-install-fixture.cjs');

const mobileRoot = path.resolve(__dirname, '..');

// Execute the real CLI but replace external boundaries in the child process.
// Never contact Sentry/EAS or recursively invoke test:native-install.
function runGate(status) {
  return spawnSync(process.execPath, ['-e', `
    const assert = require('node:assert/strict');
    const utils = require('./scripts/release-utils.js');
    utils.run = (command, args) => {
      assert.equal(command, 'pnpm');
      assert.deepEqual(args, ['--filter', '@workspace/mobile', 'run', 'test:native-install']);
      console.log('native-check-invoked');
      return ${status};
    };
    utils.sentryUploadConfigured = () => {
      console.log('sentry-check-reached');
      return false;
    };
    global.fetch = () => { throw new Error('No network allowed'); };
    utils.requireEasCli = () => { throw new Error('No EAS allowed'); };
    process.argv = ['node', 'release-gate.js', '--release', 'fixture@1+1',
      '--group', 'fixture-group', '--current', '10', '--advance'];
    // Run the CLI guard with the shared utility boundaries replaced.
    require('node:module').runMain(${JSON.stringify(path.join(mobileRoot, 'scripts/release-gate.js'))});
  `], { cwd: mobileRoot, encoding: 'utf8', timeout: 30_000 });
}

test('a real failed lifecycle fixture blocks the gate before Sentry or rollout advancement', (t) => {
  const fixture = createFixture(t);
  const install = fixture.build(true);
  assert.ifError(install.error);
  assert.notEqual(install.status, 0);
  assert.match(`${install.stdout}\n${install.stderr}`, /Skia installer failed \(exit 23/);
  assert.ok(!fixture.events().some(({ event }) => event === 'cocoapods'));
  fixture.assertUnchanged();

  const gate = runGate(install.status);
  assert.ifError(gate.error);
  assert.equal(gate.status, 1, `${gate.stdout}\n${gate.stderr}`);
  assert.match(gate.stdout, /native-check-invoked/);
  assert.match(gate.stderr, /native install checks failed/);
  assert.doesNotMatch(gate.stdout, /sentry-check-reached/);
});

test('passing native checks preserve the Sentry-not-configured wait result', () => {
  const gate = runGate(0);
  assert.ifError(gate.error);
  assert.equal(gate.status, 2, `${gate.stdout}\n${gate.stderr}`);
  assert.match(gate.stdout, /native-check-invoked[\s\S]*sentry-check-reached/);
  assert.match(gate.stdout, /Sentry is not set up/);
});
