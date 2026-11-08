#!/usr/bin/env node

const fs = require("node:fs");
const path = require("node:path");

const projectRoot = path.resolve(__dirname, "..");
const configPath = path.join(projectRoot, "eas.json");
const REQUIRED_IMAGE = "latest";
const RELEASE_IMAGE = "macos-tahoe-26.5-xcode-26.6";
const PROFILE_IMAGES = {
  development: REQUIRED_IMAGE,
  preview: REQUIRED_IMAGE,
  production: RELEASE_IMAGE,
  testflight: RELEASE_IMAGE,
};
const REQUIRED_PROFILES = Object.keys(PROFILE_IMAGES);

function readConfig() {
  try {
    return JSON.parse(fs.readFileSync(configPath, "utf8"));
  } catch (error) {
    const reason = error instanceof Error ? error.message : String(error);
    throw new Error(`could not read or parse eas.json (${reason})`);
  }
}

function getIosBuildConfigErrors(config) {
  const errors = [];
  const profiles = config?.build ?? {};
  for (const profile of REQUIRED_PROFILES) {
    const image = profiles[profile]?.ios?.image;
    const requiredImage = PROFILE_IMAGES[profile];
    if (image !== requiredImage) {
      errors.push(
        `${profile}.ios.image must be "${requiredImage}"`,
      );
    }
  }
  return errors;
}

function verifyIosBuild() {
  const errors = getIosBuildConfigErrors(readConfig());
  if (errors.length > 0) {
    console.error([
      "iOS build configuration verification failed:",
      ...errors.map((error) => `- ${error}`),
    ].join("\n"));
    process.exitCode = 1;
    return false;
  }
  console.log(
    `Verified development and preview use "${REQUIRED_IMAGE}"; production and testflight use "${RELEASE_IMAGE}".`,
  );
  return true;
}

module.exports = {
  REQUIRED_IMAGE,
  RELEASE_IMAGE,
  REQUIRED_PROFILES,
  getIosBuildConfigErrors,
  verifyIosBuild,
};

if (require.main === module) verifyIosBuild();