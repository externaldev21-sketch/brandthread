#!/usr/bin/env node
// Run on macOS against the signed release .app, not a generated native project.
const fs = require('node:fs');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const { MIN_IOS_VERSION } = require('./ios-auth-compatibility');

function getReleaseErrors(info, entitlements, symbols) {
  const errors = [];
  if (info.CFBundleIdentifier !== 'com.brandthread.mobile') errors.push('Unexpected app identity');
  if (info.MinimumOSVersion !== MIN_IOS_VERSION) errors.push(`Release minimum iOS must be ${MIN_IOS_VERSION}`);
  if (!entitlements['com.apple.developer.applesignin']?.includes('Default')) {
    errors.push('Signed app is missing the Apple sign-in entitlement');
  }
  if (!symbols.includes('AppleAuthenticationModule')) errors.push('Apple Authentication module not found in the linked executable');
  if (symbols.includes('ClerkExpoModule')) errors.push('The iOS 17-only Clerk native module must not be linked');
  return errors;
}

function run(command, args) {
  const result = spawnSync(command, args, { encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 });
  if (result.error || result.status !== 0) {
    throw new Error(`${command} could not inspect the release app; run on macOS with Xcode tools installed`);
  }
  return result.stdout;
}

function main() {
  const app = process.argv[2];
  if (!app || !app.endsWith('.app') || !fs.existsSync(app)) {
    throw new Error('Usage: node scripts/verify-apple-auth-release.js /path/to/signed/Brandthread.app');
  }
  const info = JSON.parse(run('plutil', ['-convert', 'json', '-o', '-', path.join(app, 'Info.plist')]));
  const executable = info.CFBundleExecutable;
  if (!executable || path.basename(executable) !== executable) throw new Error('Invalid app executable');
  // Codesign writes the entitlement plist to stdout; diagnostics stay on stderr.
  const xml = run('codesign', ['-d', '--entitlements', ':-', app]);
  const parsed = spawnSync('plutil', ['-convert', 'json', '-o', '-', '-'], { input: xml, encoding: 'utf8' });
  if (parsed.status !== 0) throw new Error('Could not read signed app entitlements');
  const symbols = run('xcrun', ['nm', path.join(app, executable)]);
  const errors = getReleaseErrors(info, JSON.parse(parsed.stdout), symbols);
  if (errors.length) throw new Error(errors.join('\n'));
  console.log(`Verified signed release Apple Authentication linkage, entitlement and iOS ${MIN_IOS_VERSION} minimum.`);
}

module.exports = { getReleaseErrors };
if (require.main === module) {
  try { main(); } catch (error) {
    console.error(error.message);
    process.exitCode = 1;
  }
}
