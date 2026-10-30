import { describe, expect, it, vi } from 'vitest';
import { readFileSync } from 'node:fs';
import path from 'node:path';

const config = JSON.parse(readFileSync(path.resolve(__dirname, '../app.json'), 'utf8')).expo;
const pkg = JSON.parse(readFileSync(path.resolve(__dirname, '../package.json'), 'utf8'));
const { MIN_IOS_VERSION, getIosAuthCompatibilityErrors } = require('./ios-auth-compatibility');

describe('iOS 16 Apple sign-in compatibility', () => {
  it('keeps both minimum-version declarations and iOS-only exclusion aligned', () => {
    expect(MIN_IOS_VERSION).toBe('16.4');
    expect(getIosAuthCompatibilityErrors(config, pkg)).toEqual([]);
    expect(pkg.expo.autolinking.exclude).not.toContain('@clerk/expo');
    expect(config.plugins.at(-1)).toBe('./plugins/with-ios-auth-compatibility');
  });

  it('rejects target drift, Clerk native opt-in, and loss of Apple authentication', () => {
    const changed = structuredClone(config);
    changed.ios.deploymentTarget = '17.0';
    changed.plugins.find((p: any) => Array.isArray(p) && p[0] === 'expo-build-properties')[1].ios.deploymentTarget = '17.0';
    changed.plugins.push('@clerk/expo');
    const changedPkg = structuredClone(pkg);
    changedPkg.expo.autolinking.ios.exclude = ['expo-apple-authentication'];
    expect(getIosAuthCompatibilityErrors(changed, changedPkg)).toHaveLength(5);
  });

  it('updates Podfile properties and every generated target, idempotently', () => {
    const modResults = {
      debug: { buildSettings: { IPHONEOS_DEPLOYMENT_TARGET: '17.0' } },
      release: { buildSettings: { IPHONEOS_DEPLOYMENT_TARGET: '16.4' } },
      extension: { buildSettings: { IPHONEOS_DEPLOYMENT_TARGET: '16.1' } },
      comment: 'Release',
    };
    const properties = { 'ios.deploymentTarget': '17.0', 'expo.jsEngine': 'hermes' };
    const { createRequire } = require('node:module');
    const pluginRequire = createRequire(path.resolve(__dirname, '../plugins/with-ios-auth-compatibility.js'));
    const plugins = pluginRequire('expo/config-plugins');
    const podMod = vi.spyOn(plugins, 'withPodfileProperties').mockImplementation((cfg: any, action: any) => {
      action({ modResults: properties });
      return cfg;
    });
    const xcodeMod = vi.spyOn(plugins, 'withXcodeProject').mockImplementation((cfg: any, action: any) => {
      action({ modResults: { pbxXCBuildConfigurationSection: () => modResults } });
      return cfg;
    });
    try {
      const apply = require('../plugins/with-ios-auth-compatibility');
      apply(config);
      apply(config);
      expect(properties).toEqual({ 'ios.deploymentTarget': '16.4', 'expo.jsEngine': 'hermes' });
      for (const entry of [modResults.debug, modResults.release, modResults.extension]) {
        expect(entry.buildSettings.IPHONEOS_DEPLOYMENT_TARGET).toBe('16.4');
      }
      expect(() => apply({ ...config, ios: { ...config.ios, deploymentTarget: '17.0' } })).toThrow('owner approval');
    } finally {
      podMod.mockRestore();
      xcodeMod.mockRestore();
    }
  });

  it('retains the browser Apple OAuth flow and optional native-module fallback', () => {
    const { createRequire } = require('node:module');
    const projectRequire = createRequire(path.resolve(__dirname, '../package.json'));
    const clerkRoot = path.dirname(projectRequire.resolve('@clerk/expo/package.json'));
    const nativeModule = readFileSync(path.join(clerkRoot, 'dist/specs/NativeClerkModule.js'), 'utf8');
    const sso = readFileSync(path.join(clerkRoot, 'dist/hooks/ssoDependencies.js'), 'utf8');
    expect(nativeModule).toContain('requireOptionalNativeModule');
    expect(sso).toContain('expo-auth-session');
    expect(sso).toContain('expo-web-browser');
    expect(sso).not.toContain('ClerkExpoModule');
    expect(config.plugins).toContain('expo-apple-authentication');
  });

  it('requires compiled module, signed entitlement and compatible minimum for release evidence', () => {
    const { getReleaseErrors } = require('./verify-apple-auth-release');
    const info = { CFBundleIdentifier: 'com.brandthread.mobile', MinimumOSVersion: '16.4' };
    const entitlements = { 'com.apple.developer.applesignin': ['Default'] };
    expect(getReleaseErrors(info, entitlements, '_ExpoAppleAuthentication_AppleAuthenticationModule')).toEqual([]);
    expect(getReleaseErrors({ ...info, MinimumOSVersion: '17.0' }, {}, '_ClerkExpoModule')).toHaveLength(4);
    expect(getReleaseErrors({ ...info, CFBundleIdentifier: 'wrong.app' }, entitlements, '')).toHaveLength(2);
  });
});
