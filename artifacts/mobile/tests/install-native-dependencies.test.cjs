const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const {
  installNativeDependencies, frameworks,
} = require('../scripts/install-native-dependencies.cjs');

function fixture(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'skia-install-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  return root;
}

function populate(root) {
  for (const platform of ['ios', 'macos']) {
    for (const name of frameworks) {
      const framework = path.join(root, 'libs', platform, `${name}.xcframework`);
      fs.mkdirSync(path.join(framework, 'arm64'), { recursive: true });
      fs.writeFileSync(path.join(framework, 'Info.plist'), 'fixture');
      fs.writeFileSync(path.join(framework, 'arm64', `${name}.a`), 'fixture');
    }
  }
}

test('normal workspace/web installs do not resolve or execute native scripts', () => {
  for (const platform of ['', 'web']) {
    installNativeDependencies({
      platform,
      resolvePackage: () => assert.fail('must not resolve Skia'),
      run: () => assert.fail('must not run installer'),
    });
  }
});

test('native package postinstall executes only the resolved Skia installer before verification', (t) => {
  const root = fixture(t);
  for (const platform of ['ios', 'android']) {
    let calls = 0;
    installNativeDependencies({
      platform,
      resolvePackage: () => path.join(root, 'package.json'),
      run: (command, args, options) => {
        calls++;
        assert.equal(command, process.execPath);
        assert.deepEqual(args, [path.join(root, 'scripts', 'install-libs.js')]);
        assert.equal(options.cwd, root);
        populate(root);
        return { status: 0 };
      },
    });
    assert.equal(calls, 1);
  }
});

test('installer errors, nonzero exits and signals fail the package installation', (t) => {
  const root = fixture(t);
  for (const result of [{ status: 1 }, { status: null, signal: 'SIGTERM' }, { error: new Error('spawn failed') }]) {
    assert.throws(() => installNativeDependencies({
      platform: 'ios', resolvePackage: () => path.join(root, 'package.json'),
      run: () => result,
    }), /failed/);
  }
});

test('an installer reporting success without binaries fails before CocoaPods', (t) => {
  const root = fixture(t);
  assert.throws(() => installNativeDependencies({
    platform: 'ios', resolvePackage: () => path.join(root, 'package.json'),
    run: () => ({ status: 0 }),
  }), /binary verification failed/);
});

test('empty static libraries cannot pass the native readiness check', (t) => {
  const root = fixture(t);
  populate(root);
  fs.truncateSync(path.join(root, 'libs', 'ios', 'libskia.xcframework', 'arm64', 'libskia.a'));
  assert.throws(() => installNativeDependencies({
    platform: 'ios', resolvePackage: () => path.join(root, 'package.json'),
    run: () => ({ status: 0 }),
  }), /missing static library/);
});

test('missing macOS frameworks also fail because the iOS podspec requires them', (t) => {
  const root = fixture(t);
  populate(root);
  fs.rmSync(path.join(root, 'libs', 'macos'), { recursive: true });
  assert.throws(() => installNativeDependencies({
    platform: 'ios', resolvePackage: () => path.join(root, 'package.json'),
    run: () => ({ status: 0 }),
  }), /binary verification failed/);
});

test('a missing locked Skia package fails rather than downloading a replacement', () => {
  assert.throws(() => installNativeDependencies({
    platform: 'ios',
    resolvePackage: () => { throw new Error('Skia package missing'); },
    run: () => assert.fail('must not run another installer'),
  }), /Skia package missing/);
});

test('the installer is wired to package installation, not the EAS hook after CocoaPods', () => {
  const pkg = require('../package.json');
  assert.equal(pkg.scripts.postinstall, 'node scripts/install-native-dependencies.cjs');
  assert.equal(pkg.scripts['eas-build-post-install'], undefined);
  const eas = require('../eas.json');
  assert.equal(eas.build.production.pnpm, '10.26.1');
  assert.equal(eas.build.testflight.extends, 'production');
});
