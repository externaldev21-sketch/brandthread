const { withPodfileProperties, withXcodeProject } = require('expo/config-plugins');
const packageJson = require('../package.json');
const { MIN_IOS_VERSION, getIosAuthCompatibilityErrors } = require('../scripts/ios-auth-compatibility');

// Validate direct `expo prebuild` as well as the package/EAS wrappers.
module.exports = function withIosAuthCompatibility(config) {
  const errors = getIosAuthCompatibilityErrors(config, packageJson);
  if (errors.length) throw new Error(`iOS auth compatibility:\n${errors.join('\n')}`);
  config = withPodfileProperties(config, (cfg) => {
    cfg.modResults['ios.deploymentTarget'] = MIN_IOS_VERSION;
    return cfg;
  });
  return withXcodeProject(config, (cfg) => {
    for (const entry of Object.values(cfg.modResults.pbxXCBuildConfigurationSection())) {
      if (entry && typeof entry === 'object' && entry.buildSettings) {
        entry.buildSettings.IPHONEOS_DEPLOYMENT_TARGET = MIN_IOS_VERSION;
      }
    }
    return cfg;
  });
};
