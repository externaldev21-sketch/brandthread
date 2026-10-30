const MIN_IOS_VERSION = '16.4';

function getIosAuthCompatibilityErrors(config, packageJson) {
  const errors = [];
  if (config.ios?.deploymentTarget !== MIN_IOS_VERSION) {
    errors.push(`ios.deploymentTarget must remain ${MIN_IOS_VERSION}; raising it requires owner approval`);
  }
  const plugins = config.plugins || [];
  const buildProperties = plugins.find((p) => Array.isArray(p) && p[0] === 'expo-build-properties');
  if (buildProperties?.[1]?.ios?.deploymentTarget !== MIN_IOS_VERSION) {
    errors.push(`expo-build-properties must set ios.deploymentTarget to ${MIN_IOS_VERSION}`);
  }
  if (plugins.some((p) => (Array.isArray(p) ? p[0] : p) === '@clerk/expo')) {
    errors.push('Do not enable the Clerk native plugin: it raises the iOS minimum to 17; keep browser OAuth');
  }
  const autolinking = packageJson.expo?.autolinking || {};
  if (!autolinking.ios?.exclude?.includes('@clerk/expo')) {
    errors.push('iOS autolinking must explicitly exclude the optional iOS 17-only @clerk/expo native module');
  }
  if ([...(autolinking.exclude || []), ...(autolinking.ios?.exclude || [])].includes('expo-apple-authentication')) {
    errors.push('expo-apple-authentication must remain linked on iOS');
  }
  return errors;
}

module.exports = { MIN_IOS_VERSION, getIosAuthCompatibilityErrors };
