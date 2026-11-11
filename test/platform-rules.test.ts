import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test, { after, before } from 'node:test';

const ORIGIN = 'https://gx.example.com';

const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'scrapforai-platform-test-'));
process.env.SCRAPFORAI_API_KEY = 'test-api-key-1234567890';
process.env.SCRAPFORAI_DATA_DIR = dataDir;
process.env.ARTIFACT_DIR = path.join(dataDir, 'artifacts'); // .env may pin it
process.env.ALLOWED_TARGET_ORIGINS = ORIGIN;
process.env.ALLOWED_RESOURCE_ORIGINS = ORIGIN;
process.env.MAX_STEPS_PER_JOB = '50';

const { applyNoiseFilters, GENEXUS_ABORT_REASON, noiseRulesFor, NPDEV_ABORT_REASON } = await import('../src/targets/platformRules.js');
const { saveTarget } = await import('../src/targets/targetStore.js');
const { saveRoutine } = await import('../src/library/routineService.js');
const { saveCredentialSet } = await import('../src/vault/credentials/credentialVault.js');
const { resolveExplorationRequest } = await import('../src/runner/resolveRequest.js');
const { explorationRequestSchema } = await import('../src/schemas/explorationRequest.schema.js');
const { targetProfileSchema } = await import('../src/schemas/targetProfile.schema.js');

after(() => fs.rmSync(dataDir, { recursive: true, force: true }));

const failure = (failureText: string | undefined, status?: number) => ({ origin: ORIGIN, pathname: '/x', method: 'GET', failureText, status });

test('genexus: net::ERR_ABORTED is noise, counted with its reason; a real failure and a 500 stay', () => {
  const rules = noiseRulesFor(targetProfileSchema.parse({ id: 'p', name: 'gx', platform: 'genexus', environment: 'dev', baseUrl: ORIGIN }));
  const out = applyNoiseFilters(
    [failure('net::ERR_ABORTED'), failure('net::ERR_ABORTED'), failure('net::ERR_CONNECTION_RESET'), failure(undefined, 500)],
    rules,
  );
  assert.equal(out.kept.length, 2);
  assert.deepEqual(out.kept.map((item) => item.failureText ?? item.status), ['net::ERR_CONNECTION_RESET', 500]);
  assert.equal(out.filtered.length, 1);
  assert.equal(out.filtered[0]!.count, 2);
  assert.match(out.filtered[0]!.reason, /top\.location/);
});

test('generic profile filters nothing by itself; its own noiseFilters apply (to failures, never to HTTP statuses)', () => {
  const generic = targetProfileSchema.parse({ id: 'p', name: 'g', environment: 'dev', baseUrl: ORIGIN });
  assert.deepEqual(noiseRulesFor(generic), []);
  assert.deepEqual(noiseRulesFor(undefined), []);

  const custom = targetProfileSchema.parse({
    id: 'p',
    name: 'g',
    environment: 'dev',
    baseUrl: ORIGIN,
    noiseFilters: [{ networkFailureTextContains: 'ERR_BLOCKED_BY_CLIENT', reason: 'ad blocker in the lab' }],
  });
  const out = applyNoiseFilters([failure('net::ERR_BLOCKED_BY_CLIENT'), failure('net::ERR_ABORTED'), failure(undefined, 404)], noiseRulesFor(custom));
  assert.equal(out.kept.length, 2, 'ERR_ABORTED is only noise on a genexus profile');
  assert.deepEqual(out.filtered, [{ reason: 'ad blocker in the lab', count: 1 }]);
});

test('loginGate: timeout defaults to 15 s and must be a sane number', () => {
  const profile = targetProfileSchema.parse({ id: 'p', name: 'gx', platform: 'genexus', environment: 'dev', baseUrl: ORIGIN, loginGate: { urlContains: 'hwbwkw01' } });
  assert.equal(profile.loginGate?.timeoutMs, 15_000);
  assert.throws(() => targetProfileSchema.parse({ id: 'p', name: 'gx', environment: 'dev', baseUrl: ORIGIN, loginGate: { urlContains: 'x', timeoutMs: 5 } }));
});

// ---- automatic login ---------------------------------------------------------------------------------------------------------------------

type Body = Parameters<typeof saveRoutine>[1];
const save = (id: string, targetProfile: string, steps: Body['steps']) => saveRoutine(id, { title: id, targetProfile, steps } as Body);
const ids = (steps: Array<{ id?: string }>) => steps.map((step) => step.id);

const loginSteps = [
  { id: 'open', action: 'goto', url: '$targetUrl' },
  { id: 'user', action: 'fill', selector: '#user', valueFromCredential: 'loginUser' },
  { id: 'pass', action: 'fill', selector: '#pass', valueFromCredential: 'loginPassword' },
  { id: 'submit', action: 'click', selector: '#go' },
] as Body['steps'];

const profile = (id: string, extra: Record<string, unknown>) =>
  saveTarget(
    targetProfileSchema.parse({ id, name: id, environment: 'dev', baseUrl: ORIGIN, credentialSets: ['gx-admin'], ...extra }),
  );

before(async () => {
  await profile('gx-app', { platform: 'genexus', loginRoutine: 'gx-login', loginGate: { urlContains: 'hwbwkw01', timeoutMs: 8000 } });
  await profile('gx-nogate', { platform: 'genexus', loginRoutine: 'gx-login-b' });
  await profile('plain-app', { platform: 'generic', loginRoutine: 'gx-login' });
  await save('gx-login', 'gx-app', loginSteps);
  // This profile has no loginGate, so its login routine carries its own (GX001).
  await save('gx-login-b', 'gx-nogate', [...loginSteps, { id: 'gate', action: 'waitForUrlContains', value: 'home', timeoutMs: 5000 }] as Body['steps']);
  await profile('npdev-app', { platform: 'npdev', loginRoutine: 'npdev-login', loginGate: { selector: '#concept-Area', timeoutMs: 12_000 } });
  await profile('npdev-nogate', { platform: 'npdev', loginRoutine: 'npdev-login-b' });
  await save('npdev-login', 'npdev-app', loginSteps);
  await save('npdev-login-b', 'npdev-nogate', loginSteps);
  await saveCredentialSet('gx-admin', { boundOrigins: [ORIGIN], values: { loginUser: 'admin', loginPassword: 'placeholder-password-1' }, tags: [] }, 'create');
});

const request = (extra: Record<string, unknown>) =>
  explorationRequestSchema.parse({ targetProfile: 'gx-app', credentialSet: 'gx-admin', steps: [{ id: 'home', action: 'goto', url: '$targetUrl' }, { id: 'check', action: 'assertVisible', selector: '#menu' }], ...extra });

test('genexus + credential set: the login routine and the gate are included before the steps', async () => {
  const resolved = await resolveExplorationRequest(request({}), { initiator: 'system' });
  assert.deepEqual(ids(resolved.steps), ['autologin.open', 'autologin.user', 'autologin.pass', 'autologin.submit', 'autologin-gate', 'home', 'check']);
  const gate = resolved.steps[4] as { action: string; value: string; timeoutMs: number };
  assert.deepEqual([gate.action, gate.value, gate.timeoutMs], ['waitForUrlContains', 'hwbwkw01', 8000]);
  assert.deepEqual(resolved.autoLogin, { routineId: 'gx-login', version: 1, gate: true });
  // Saving the run as a routine keeps the steps as written: the login belongs to the profile, not to the routine.
  assert.deepEqual(ids(resolved.unexpanded!.steps), ['home', 'check']);
});

test('no gate configured: the login is included without one', async () => {
  const resolved = await resolveExplorationRequest(request({ targetProfile: 'gx-nogate' }), { initiator: 'system' });
  assert.equal(resolved.steps.some((step) => step.id === 'autologin-gate'), false);
  assert.equal(resolved.autoLogin?.gate, false);
});

// ---- NPDev (2026-11-10, measured on the real WmsOffice)

test('npdev: net::ERR_ABORTED is noise with its own reason; an HTTP status (a 401 before sign-in included) and a real failure stay', () => {
  const rules = noiseRulesFor({ platform: 'npdev', noiseFilters: [] });
  const result = applyNoiseFilters([failure('net::ERR_ABORTED'), failure('net::ERR_ABORTED'), failure('net::ERR_CONNECTION_REFUSED'), failure(undefined, 401), failure(undefined, 500)], rules);
  assert.deepEqual(result.filtered, [{ reason: NPDEV_ABORT_REASON, count: 2 }]);
  assert.deepEqual(result.kept.map((item) => item.failureText ?? item.status), ['net::ERR_CONNECTION_REFUSED', 401, 500]);
  assert.notEqual(NPDEV_ABORT_REASON, GENEXUS_ABORT_REASON, 'each platform says why, in its own words');
});

test('loginGate: exactly one of a URL fragment or a selector; either keeps the 15 s default', () => {
  const parse = (loginGate: unknown) => targetProfileSchema.safeParse({ id: 'p', name: 'n', environment: 'dev', baseUrl: ORIGIN, loginGate });
  assert.equal(parse({ selector: '#concept-Area' }).success, true);
  assert.equal(parse({ urlContains: 'hwbwkw01' }).success, true);
  assert.equal(parse({ selector: '#a', urlContains: 'b' }).success, false, 'both');
  assert.equal(parse({ timeoutMs: 5000 }).success, false, 'none');
  assert.equal(parse({ selector: '' }).success, false);
  const gate = (parse({ selector: '#concept-Area' }) as { success: true; data: { loginGate?: { timeoutMs: number } } }).data.loginGate;
  assert.equal(gate?.timeoutMs, 15_000);
});

test('npdev + credential set: the login and a gate on an ELEMENT (not the URL) are included before the steps', async () => {
  const resolved = await resolveExplorationRequest(request({ targetProfile: 'npdev-app' }), { initiator: 'system' });
  assert.deepEqual(ids(resolved.steps), ['autologin.open', 'autologin.user', 'autologin.pass', 'autologin.submit', 'autologin-gate', 'home', 'check']);
  const gate = resolved.steps[4] as { action: string; selector: string; state: string; timeoutMs: number };
  assert.deepEqual([gate.action, gate.selector, gate.state, gate.timeoutMs], ['waitForSelector', '#concept-Area', 'visible', 12_000]);
  assert.deepEqual(resolved.autoLogin, { routineId: 'npdev-login', version: 1, gate: true });
  assert.deepEqual(ids(resolved.unexpanded!.steps), ['home', 'check'], 'a run saved as a routine keeps its own steps, without the profile\'s login');
});

test('npdev without a gate: the login alone; with autoLogin off, an explicit login, or no credential set: nothing is added', async () => {
  const bare = await resolveExplorationRequest(request({ targetProfile: 'npdev-nogate' }), { initiator: 'system' });
  assert.equal(bare.steps.some((step) => step.id === 'autologin-gate'), false);
  assert.equal(bare.autoLogin?.gate, false);

  assert.equal((await resolveExplorationRequest(request({ targetProfile: 'npdev-app', options: { autoLogin: false } }), { initiator: 'system' })).autoLogin, undefined);
  assert.equal((await resolveExplorationRequest(request({ targetProfile: 'npdev-app', credentialSet: undefined }), { initiator: 'system' })).autoLogin, undefined);
  const explicit = await resolveExplorationRequest(
    request({ targetProfile: 'npdev-app', steps: [{ id: 'auth', action: 'include', routineId: 'npdev-login' }, { id: 'check', action: 'assertVisible', selector: '#menu' }] }),
    { initiator: 'system' },
  );
  assert.deepEqual(ids(explicit.steps), ['auth.open', 'auth.user', 'auth.pass', 'auth.submit', 'check'], 'an explicit login is not repeated: a second session ends the first');
  assert.equal(explicit.autoLogin, undefined);
});

test('options.autoLogin=false, no credential set, or a non-genexus profile: nothing is added', async () => {
  const off = await resolveExplorationRequest(request({ options: { autoLogin: false } }), { initiator: 'system' });
  assert.deepEqual(ids(off.steps), ['home', 'check']);
  assert.equal(off.autoLogin, undefined);

  const noSet = await resolveExplorationRequest(request({ credentialSet: undefined }), { initiator: 'system' });
  assert.deepEqual(ids(noSet.steps), ['home', 'check']);

  const generic = await resolveExplorationRequest(request({ targetProfile: 'plain-app' }), { initiator: 'system' });
  assert.deepEqual(ids(generic.steps), ['home', 'check']);
});

test('a run that already types a credential (explicit include, or the login routine itself) is not logged in twice', async () => {
  const explicit = await resolveExplorationRequest(request({ steps: [{ id: 'auth', action: 'include', routineId: 'gx-login' }, { id: 'check', action: 'assertVisible', selector: '#menu' }] }), { initiator: 'system' });
  assert.deepEqual(ids(explicit.steps), ['auth.open', 'auth.user', 'auth.pass', 'auth.submit', 'check']);
  assert.equal(explicit.autoLogin, undefined);

  const own = await resolveExplorationRequest(request({ steps: loginSteps }), { initiator: 'system' });
  assert.equal(own.steps.length, loginSteps.length);
  assert.equal(own.autoLogin, undefined);
});
