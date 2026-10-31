'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const { createFixture, assertSuccess } = require('./helpers/native-install-fixture.cjs');
const mobilePackage = require('../package.json');

// Real pinned pnpm installs, but fake local Skia payloads: this verifies package
// lifecycle ordering and script policy, not Apple binaries or a cloud build.
for (const cache of ['fresh', 'unchanged dependencies', 'restored dependency cache']) {
  for (const installer of ['succeeds', 'fails', 'missing library', 'empty library']) {
    test(`pnpm iOS lifecycle: ${cache}, installer ${installer}`,
      { timeout: 120_000 }, (t) => {
        const fixture = createFixture(t);
        if (cache !== 'fresh') fixture.prepareCache();
        if (cache === 'restored dependency cache') fixture.removeModules();

        const result = fixture.build(installer);
        assert.ifError(result.error);
        const events = fixture.events();
        const names = events.map(({ event }) => event);
        assert.ok(!names.includes('unapproved-dependency-postinstall'),
          'workspace dependency-script restrictions must remain enforced');
        if (cache === 'fresh') {
          assert.equal(names[0], 'approved-dependency-postinstall',
            'approved dependency scripts must run during a real clean install');
        }
        const installers = events.filter(({ event }) => event === 'native-installer');
        assert.equal(installers.length, 1, `${result.stdout}\n${result.stderr}`);
        assert.equal(installers[0].lifecycle, 'postinstall');
        assert.equal(installers[0].packageName, mobilePackage.name,
          'the mobile lifecycle, not an automatic dependency script, must run the installer');
        const output = `${result.stdout}\n${result.stderr}`;
        if (installer !== 'succeeds') {
          assert.notEqual(result.status, null, 'pnpm must exit rather than be terminated');
          assert.notEqual(result.status, 0, 'unusable frameworks must fail pnpm install');
          if (installer === 'fails') {
            assert.match(output, /Skia installer failed \(exit 23/);
            assert.ok(!names.includes('native-installer-complete'));
          } else {
            assert.equal(names.filter((name) => name === 'native-installer-complete').length, 1,
              'the stub installer must complete successfully before verification fails');
            const platform = installer === 'missing library' ? 'macos' : 'ios';
            assert.match(output, new RegExp(
              `Skia binary verification failed: missing static library in .*libs/${platform}/libskia\\.xcframework`));
            assert.doesNotMatch(output, /Skia installer failed/);
          }
          assert.doesNotMatch(output, /Skia Apple binaries verified during package postinstall/);
          assert.ok(!names.includes('cocoapods'), 'failed installation must stop before CocoaPods');
        } else {
          assertSuccess(result);
          assert.deepEqual(names.filter((name) => name !== 'approved-dependency-postinstall'),
            ['native-installer', 'native-installer-complete', 'cocoapods']);
          assert.match(result.stdout, /Skia Apple binaries verified during package postinstall/);
        }
        fixture.assertUnchanged();
      });
  }
}
