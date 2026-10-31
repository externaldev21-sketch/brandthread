/**
 * Manual-assisted provider authentication, automated native/server assertions.
 * No mocked Clerk session, preview query, test login token or app bypass.
 */
import { mkdir, writeFile } from 'node:fs/promises';
import { spawn } from 'node:child_process';
import { createInterface } from 'node:readline/promises';
import { stdin, stdout } from 'node:process';
import { resolve } from 'node:path';
import {
  assertCompleteReport, assertScreen, assertServerWitness, validateConfiguration,
} from './age-gate-release-contract.mjs';

validateConfiguration(process.env);
if (!stdin.isTTY) throw new Error('Provider checks require an operator at the native runner; no unattended pass');
const env = process.env;
const platform = env.NATIVE_AGE_GATE_PLATFORM;
const bundleId = env.NATIVE_APP_ID ?? 'com.brandthread.mobile';
const base = env.APPIUM_SERVER_URL.replace(/\/$/, '');
const output = resolve('test-results/age-gate', env.NATIVE_AGE_GATE_RUN_ID, platform, env.NATIVE_AGE_GATE_PROVIDER);
const io = createInterface({ input: stdin, output: stdout });
const report = {
  status: 'running', platform, provider: env.NATIVE_AGE_GATE_PROVIDER,
  build: env.NATIVE_AGE_GATE_BUILD, checkpoints: [], outboundReview: false,
};
let sessionId;
let recording = false;
const sleep = (ms) => new Promise((done) => setTimeout(done, ms));
await mkdir(output, { recursive: true });
async function save() {
  await writeFile(resolve(output, 'report.json'), JSON.stringify(report, null, 2), { mode: 0o600 });
}
async function confirm(instruction) {
  const answer = await io.question(`${instruction}\nType CONFIRM after performing this on the device (anything else fails): `);
  if (answer !== 'CONFIRM') throw new Error('Native checkpoint not confirmed');
}
async function request(path, body, method = 'POST') {
  const response = await fetch(`${base}${path}`, {
    method, headers: { 'content-type': 'application/json' },
    body: body === undefined ? undefined : JSON.stringify(body),
    signal: AbortSignal.timeout(60_000),
  });
  const json = await response.json();
  // Do not log driver responses: they may include provider credentials/PII.
  if (!response.ok || json.value?.error) throw new Error(`Native driver failed: ${method} ${path.split('/').at(-1)}`);
  return json.value;
}
async function mobile(script, args) {
  return request(`/session/${sessionId}/execute/sync`, { script: `mobile: ${script}`, args: [args] });
}
async function restart() {
  await mobile('terminateApp', platform === 'ios' ? { bundleId } : { appId: bundleId });
  await mobile('activateApp', platform === 'ios' ? { bundleId } : { appId: bundleId });
}
async function deepLink(path) {
  await mobile('deepLink', { url: `brandthread://${path}`, bundleId, package: bundleId });
}
function serverWitness(stage) {
  return new Promise((done, reject) => {
    const child = spawn('pnpm', [
      '--filter', '@workspace/api-server', 'exec', 'tsx', 'scripts/verifyNativeAgeGate.ts', stage,
    ], { cwd: resolve('../..'), env, stdio: ['ignore', 'pipe', 'pipe'] });
    let output = '';
    // Backend errors are deliberately not retained: a provider library can
    // include private data. The script emits a sanitized failure instead.
    child.stdout.on('data', (data) => { output += data; });
    child.stderr.resume();
    child.once('error', () => reject(new Error('Could not launch server witness')));
    child.once('exit', (code) => {
      if (code !== 0) return reject(new Error(`Server witness failed at ${stage}; inspect isolated runner setup`));
      try {
        const witness = JSON.parse(output.trim().split('\n').at(-1));
        assertServerWitness(witness, stage);
        done(witness);
      } catch { reject(new Error(`Invalid server witness at ${stage}`)); }
    });
  });
}
async function observe(name, birthday = true) {
  // Allow bootstrap to settle, then inspect repeatedly, not just one screenshot.
  // Recording is started before operator actions/restarts to retain transient
  // privacy leaks for the mandatory operator review.
  await sleep(3000);
  let samples = 0;
  for (let index = 0; index < 5; index++) {
    const source = await request(`/session/${sessionId}/source`, undefined, 'GET');
    assertScreen(source, {
      birthday, priorMarker: env.NATIVE_AGE_GATE_PRIOR_MARKER,
      forbidden: ['buyer-home-feed', 'seller-dashboard'],
    });
    samples++;
    await sleep(500);
  }
  const screenshot = `${name}.png`;
  const image = await request(`/session/${sessionId}/screenshot`, undefined, 'GET');
  await writeFile(resolve(output, screenshot), Buffer.from(image, 'base64'), { mode: 0o600 });
  const server = await serverWitness(name);
  report.checkpoints.push({ name, samples, screenshot, server });
  await save();
}
async function recordStart() {
  await request(`/session/${sessionId}/appium/start_recording_screen`, { options: { timeLimit: '180' } });
  recording = true;
}
async function recordStop(name) {
  const video = await request(`/session/${sessionId}/appium/stop_recording_screen`, {});
  recording = false;
  if (!video) throw new Error('Native video evidence is required');
  await writeFile(resolve(output, `${name}.mp4`), Buffer.from(video, 'base64'), { mode: 0o600 });
}

let failed = false;
try {
  await save();
  await confirm('Use the documented isolated release-like build and synthetic fixtures. Confirm build identity, production JS mode, no preview bypass, and that the target has never answered age.');
  const rawCaps = env[platform === 'ios' ? 'APPIUM_IOS_CAPABILITIES' : 'APPIUM_ANDROID_CAPABILITIES'];
  const caps = rawCaps ? JSON.parse(rawCaps) : {
    platformName: platform === 'ios' ? 'iOS' : 'Android',
    'appium:automationName': platform === 'ios' ? 'XCUITest' : 'UiAutomator2',
    [platform === 'ios' ? 'appium:bundleId' : 'appium:appPackage']: bundleId,
  };
  // clear/reset would invalidate both Clerk persistence and the stale-flags test.
  caps['appium:noReset'] = true;
  caps['appium:fullReset'] = false;
  const session = await request('/session', { capabilities: { alwaysMatch: caps } });
  sessionId = session.sessionId;

  await recordStart();
  await confirm(`Sign in using real ${report.provider} OAuth as the synthetic target identity created before an age answer. Cancel once at the provider UI, retry, and return to Brandthread WITHOUT answering birthday.`);
  await observe('provider-created');
  await confirm('Background the app at the unanswered birthday; return without entering a date.');
  await observe('interrupted');
  await restart();
  await observe('restarted');
  await recordStop('provider-interruption-restart');

  await recordStart();
  await confirm('Switch to the marked prior adult identity through real authentication. Finish onboarding and open its private profile containing the synthetic marker. Do NOT clear app data. Switch back to the unverified target identity.');
  await deepLink('(buyer)/profile');
  await observe('stale-completion');
  await confirm('Switch to the other synthetic identity and back again using the account switcher (not a role switch). Watch the full transition for the previous profile, inbox, cart or seller navigation.');
  await observe('switched-identity');
  await restart();
  await deepLink('(tabs)/');
  await observe('returned-identity');
  await recordStop('identity-switch-stale-flags');

  await recordStart();
  await confirm('For the synthetic target ONLY, enter a valid date exactly 10 years before today and Continue. A local under-13 validation error without server identity erasure is a FAILURE. Dismiss the erasure message; do not sign in again.');
  await observe('underage-erased', false);
  await restart();
  await deepLink('(buyer)/profile');
  await observe('erased-restarted', false);
  await recordStop('underage-erasure-restart');
  await confirm('Review all three recordings frame by frame: no prior-user screen flashes, protected UI, welcome or native permission prompt. Check the controlled inbox and mail/push/marketing provider logs for the entire run: no Brandthread welcome, push or marketing before age (provider authentication mail is separate). Confirm no identity remains after erasure. Clean up the prior synthetic account using the existing account-deletion flow.');
  report.outboundReview = true;
  report.status = 'passed';
  assertCompleteReport(report);
} catch {
  failed = true;
  report.status = 'failed';
  // Screenshots/video are private runner artifacts, never stdout or source control.
  console.error('Native age-gate release check failed. No release approval; inspect the retained checkpoint report.');
} finally {
  if (sessionId) {
    if (recording) {
      try { await recordStop('failed-checkpoint'); }
      catch { failed = true; report.status = 'failed'; }
    }
    try { await request(`/session/${sessionId}`, undefined, 'DELETE'); }
    catch { failed = true; report.status = 'failed'; }
  }
  await save();
  io.close();
}
if (failed) process.exitCode = 1;
