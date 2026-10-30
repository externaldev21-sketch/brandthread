#!/usr/bin/env node
'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { spawnSync } = require('node:child_process');

const frameworks = [
  'libskia', 'libsvg', 'libskshaper', 'libskparagraph',
  'libskunicode_core', 'libskunicode_libgrapheme', 'libskottie', 'libsksg',
];

function verifyAppleBinaries(packageDir) {
  // Match the installed Skia podspec, including macOS (checked even on iOS).
  for (const platform of ['ios', 'macos']) {
    for (const name of frameworks) {
      const framework = path.join(packageDir, 'libs', platform, `${name}.xcframework`);
      const plist = path.join(framework, 'Info.plist');
      if (!fs.existsSync(plist) || fs.statSync(plist).size === 0) {
        throw new Error(`Skia binary verification failed: missing ${plist}`);
      }
      const slices = fs.readdirSync(framework, { withFileTypes: true })
        .filter((entry) => entry.isDirectory());
      if (!slices.length || slices.some((slice) => {
        const binary = path.join(framework, slice.name, `${name}.a`);
        return !fs.existsSync(binary) || fs.statSync(binary).size === 0;
      })) {
        throw new Error(`Skia binary verification failed: missing static library in ${framework}`);
      }
    }
  }
}

function installNativeDependencies({
  platform = process.env.EAS_BUILD_PLATFORM,
  resolvePackage = () => require.resolve('@shopify/react-native-skia/package.json'),
  run = spawnSync,
} = {}) {
  if (platform !== 'ios' && platform !== 'android') {
    console.log('[native-deps] Not an EAS native build; skipping explicit Skia installation.');
    return;
  }
  const packageDir = path.dirname(resolvePackage());
  // Execute only the locked, already-installed Skia installer. No npx download,
  // blanket pnpm script approval, or dependency/version changes.
  const installer = path.join(packageDir, 'scripts', 'install-libs.js');
  const result = run(process.execPath, [installer], { cwd: packageDir, stdio: 'inherit' });
  if (result.error) throw result.error;
  if (result.status !== 0) {
    throw new Error(`Skia installer failed (exit ${result.status}, signal ${result.signal || 'none'}).`);
  }
  verifyAppleBinaries(packageDir);
  console.log('[native-deps] Skia Apple binaries verified during package postinstall, before pod install.');
}

if (require.main === module) {
  try {
    installNativeDependencies();
  } catch (error) {
    console.error(`[native-deps] ${error.message}`);
    process.exitCode = 1;
  }
}

module.exports = { installNativeDependencies, verifyAppleBinaries, frameworks };
