'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');

const mobileRoot = path.resolve(__dirname, '../..');
const workspaceRoot = path.resolve(mobileRoot, '../..');
const mobilePackage = require('../../package.json');
const { frameworks } = require('../../scripts/install-native-dependencies.cjs');
const pnpmVersion = '10.26.1';

function write(root, file, contents) {
  const target = path.join(root, file);
  fs.mkdirSync(path.dirname(target), { recursive: true });
  fs.writeFileSync(target, contents);
}

function run(command, args, cwd, env) {
  return spawnSync(command, args, {
    cwd, env, encoding: 'utf8', timeout: 60_000, maxBuffer: 2 * 1024 * 1024,
  });
}

function assertSuccess(result) {
  assert.ifError(result.error);
  assert.equal(result.status, 0, `${result.stdout}\n${result.stderr}`);
}

function createFixture(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'native-lifecycle-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  // Do not inherit npm_config_*, NODE_PATH, EAS flags, credentials, or the real
  // HOME/store. In particular, an outer --ignore-scripts must not mask this test.
  const env = {
    PATH: process.env.PATH,
    HOME: path.join(root, 'home'),
    XDG_CONFIG_HOME: path.join(root, 'config'),
    XDG_CACHE_HOME: path.join(root, 'cache'),
    CI: 'true',
    NATIVE_TEST_EVENTS: path.join(root, 'events.jsonl'),
  };
  fs.mkdirSync(env.HOME, { recursive: true });
  const version = run('pnpm', ['--version'], root, env);
  assertSuccess(version);
  assert.equal(version.stdout.trim(), pnpmVersion, `Run with pnpm ${pnpmVersion}`);
  assert.equal(require('../../eas.json').build.production.pnpm, pnpmVersion);

  // Use the real policy, not a relaxed test allowlist. Local archives avoid
  // registry access and exercise dependency scripts (unlike workspace links).
  const policy = fs.readFileSync(path.join(workspaceRoot, 'pnpm-workspace.yaml'));
  write(root, 'pnpm-workspace.yaml', policy);
  write(root, 'package.json', JSON.stringify({
    name: 'native-lifecycle-fixture', private: true, packageManager: `pnpm@${pnpmVersion}`,
  }));
  write(root, '.npmrc', 'store-dir=./store\n');

  const record = `
const fs = require('node:fs');
const path = require('node:path');
function record(event) {
  fs.appendFileSync(process.env.NATIVE_TEST_EVENTS, JSON.stringify({
    event, lifecycle: process.env.npm_lifecycle_event,
    packageName: process.env.npm_package_name,
  }) + '\\n');
}
`;
  const skiaVersion = mobilePackage.dependencies['@shopify/react-native-skia'];
  write(root, 'archives/skia/package/package.json', JSON.stringify({
    name: '@shopify/react-native-skia', version: skiaVersion,
    scripts: { postinstall: 'node scripts/dependency-postinstall.cjs' },
  }));
  write(root, 'archives/skia/package/scripts/dependency-postinstall.cjs',
    `${record}\nrecord('approved-dependency-postinstall');`);
  // Only the application lifecycle invokes this stub installer. Automatic
  // dependency approval alone cannot produce the payload or make the test pass.
  write(root, 'archives/skia/package/scripts/install-libs.js', `${record}
record('native-installer');
if (process.env.NATIVE_TEST_INSTALLER === 'fails') process.exit(23);
for (const platform of ['ios', 'macos']) {
  for (const name of ${JSON.stringify(frameworks)}) {
    const framework = path.join(__dirname, '..', 'libs', platform, name + '.xcframework');
    fs.mkdirSync(path.join(framework, 'arm64'), { recursive: true });
    fs.writeFileSync(path.join(framework, 'Info.plist'), 'fixture, not a real framework');
    const binary = path.join(framework, 'arm64', name + '.a');
    if (process.env.NATIVE_TEST_INSTALLER === 'missing library'
        && platform === 'macos' && name === 'libskia') {
      fs.rmSync(binary, { force: true });
    } else {
      const empty = process.env.NATIVE_TEST_INSTALLER === 'empty library'
        && platform === 'ios' && name === 'libskia';
      fs.writeFileSync(binary, empty ? '' : 'fixture, not a real binary');
    }
  }
}
// Completion is deliberately not proof of readiness: the real application
// postinstall must reject incomplete payloads even though this exits zero.
record('native-installer-complete');
process.exit(0);
`);
  write(root, 'archives/blocked/package/package.json', JSON.stringify({
    name: 'unapproved-native-fixture', version: '1.0.0',
    scripts: { postinstall: 'node postinstall.cjs' },
  }));
  write(root, 'archives/blocked/package/postinstall.cjs',
    `${record}\nrecord('unapproved-dependency-postinstall');`);
  for (const name of ['skia', 'blocked']) {
    assertSuccess(run('tar', ['-czf', path.join(root, `${name}.tgz`), 'package'],
      path.join(root, 'archives', name), env));
  }
  write(root, 'artifacts/mobile/package.json', JSON.stringify({
    name: mobilePackage.name, private: true,
    scripts: { postinstall: mobilePackage.scripts.postinstall },
    dependencies: {
      '@shopify/react-native-skia': 'file:../../skia.tgz',
      'unapproved-native-fixture': 'file:../../blocked.tgz',
    },
  }));
  write(root, 'artifacts/mobile/scripts/install-native-dependencies.cjs',
    fs.readFileSync(path.join(mobileRoot, 'scripts/install-native-dependencies.cjs')));
  write(root, 'simulate-eas.cjs', `${record}
const { spawnSync } = require('node:child_process');
const install = spawnSync('pnpm', ${JSON.stringify([
    'install', '--offline', '--frozen-lockfile', '--reporter=append-only',
  ])}, { cwd: __dirname, env: process.env, stdio: 'inherit' });
if (install.error) throw install.error;
if (install.status !== 0) process.exit(install.status || 1);
// EAS proceeds to CocoaPods only after a successful package installation.
record('cocoapods');
const mobile = path.join(__dirname, 'artifacts/mobile');
const skia = require.resolve('@shopify/react-native-skia/package.json', { paths: [mobile] });
require('./artifacts/mobile/scripts/install-native-dependencies.cjs')
  .verifyAppleBinaries(path.dirname(skia));
`);

  assertSuccess(run('pnpm', ['install', '--lockfile-only', '--ignore-scripts', '--offline'],
    root, env));
  const frozenFiles = [
    'pnpm-lock.yaml', 'pnpm-workspace.yaml', 'package.json', 'artifacts/mobile/package.json',
  ].map((file) => [file, fs.readFileSync(path.join(root, file))]);

  return {
    root,
    prepareCache() {
      // A prior ordinary workspace install must not substitute for running the
      // application lifecycle later when EAS_BUILD_PLATFORM changes to ios.
      assertSuccess(run('pnpm', ['install', '--offline', '--frozen-lockfile'], root, env));
      assert.ok(!fs.existsSync(env.NATIVE_TEST_EVENTS)
        || !fs.readFileSync(env.NATIVE_TEST_EVENTS, 'utf8').includes('native-installer'));
      fs.rmSync(env.NATIVE_TEST_EVENTS, { force: true });
    },
    removeModules() {
      fs.rmSync(path.join(root, 'node_modules'), { recursive: true, force: true });
      fs.rmSync(path.join(root, 'artifacts/mobile/node_modules'), { recursive: true, force: true });
    },
    build(installer = 'succeeds') {
      assert.ok(['succeeds', 'fails', 'missing library', 'empty library'].includes(installer));
      return run(process.execPath, ['simulate-eas.cjs'], root, {
        ...env, EAS_BUILD_PLATFORM: 'ios', NATIVE_TEST_INSTALLER: installer,
      });
    },
    events() {
      return fs.existsSync(env.NATIVE_TEST_EVENTS)
        ? fs.readFileSync(env.NATIVE_TEST_EVENTS, 'utf8').trim().split('\n').map(JSON.parse)
        : [];
    },
    assertUnchanged() {
      for (const [file, before] of frozenFiles) {
        assert.deepEqual(fs.readFileSync(path.join(root, file)), before, `${file} changed`);
      }
    },
  };
}

module.exports = { createFixture, assertSuccess };
