import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test, { after } from 'node:test';

const temporary = mkdtempSync(join(tmpdir(), 'hive-skills-rollout-test-'));
process.env.HIVE_AUTO_MIGRATE = 'true';
process.env.HIVE_SKILLS_DATA_DIR = temporary;
process.env.HIVE_SKILLS_SESSION_SECRET = 'obviously-fake-rollout-session-secret-0123456789';
process.env.HIVE_SKILLS_ADMIN_USERS = 'admin';
process.env.HIVE_SKILLS_PUBLIC_URL = 'https://skills.example.com';
process.env.HIVE_SKILLS_TARGETS = 'agent-1=deploy@agent-1.example.com,agent-2=deploy@agent-2.example.com,agent-3=deploy@agent-3.example.com';
process.env.HIVE_SKILLS_CANARY_PROMOTE_AFTER = '2';
process.env.HIVE_SKILLS_CANARY_AUTO_ROLLBACK = 'true';
after(() => rmSync(temporary, { recursive: true, force: true }));

await (await import('./upgrade.js')).skillsMigration([], true);
const { store } = await import('./db.js');
const app = (await import('./app.js')).default;
const { createSession } = await import('./auth.js');
const { parseRolloutPolicyEnv } = await import('./rollout-policy.js');

const release = (slug: string, version: string, fill: string) => {
  store.addRelease({ skillSlug: slug, version, sha256: fill.repeat(64), archivePath: `/tmp/${slug}-${version}.tgz`, notes: null, createdAt: new Date().toISOString() });
  return { version, sha256: fill.repeat(64) };
};
const tokens: Record<string, string> = {};
const receipt = (target: string, status: string, skills: Record<string, { version: string; sha256: string }>, changed?: string[]) => app.request(`https://skills.example.com/v1/agent/receipts/${target}`, {
  method: 'POST', headers: { authorization: `Bearer ${tokens[target]}`, 'content-type': 'application/json' }, body: JSON.stringify({ status, skills, ...(changed ? { changed } : {}) }),
});
/** Run `step` with the registry's clock moved `ms` ahead. */
const later = async <T>(ms: number, step: () => T | Promise<T>): Promise<T> => {
  const real = Date.now;
  Date.now = () => real() + ms;
  try { return await step(); } finally { Date.now = real; }
};
const SOAKED = 11 * 60_000;
const versions = (slug: string) => ({ stable: store.channelRelease('stable', slug)?.version, canary: store.channelRelease('canary', slug)?.version });
const systemAudit = () => (store.listAudit(100, Number.MAX_SAFE_INTEGER) as Array<{ actor: string; action: string; subject: string; details: string }>).filter((row) => row.actor === 'system');

tokens['agent-1'] = store.enrollTarget('agent-1', 'canary', null);
tokens['agent-2'] = store.enrollTarget('agent-2', 'canary', null);
tokens['agent-3'] = store.enrollTarget('agent-3', 'stable', null);

test('the policy settings are validated', () => {
  assert.deepEqual(parseRolloutPolicyEnv({}), { promoteAfter: null, autoRollback: false });
  assert.deepEqual(parseRolloutPolicyEnv({ HIVE_SKILLS_CANARY_PROMOTE_AFTER: '3', HIVE_SKILLS_CANARY_AUTO_ROLLBACK: 'true' }), { promoteAfter: 3, autoRollback: true });
  for (const value of ['0', '-1', '1.5', 'many', '1001']) assert.throws(() => parseRolloutPolicyEnv({ HIVE_SKILLS_CANARY_PROMOTE_AFTER: value }));
  assert.throws(() => parseRolloutPolicyEnv({ HIVE_SKILLS_CANARY_AUTO_ROLLBACK: 'yes' }));
});

test('a canary release is promoted to stable after enough distinct canary targets stayed healthy', async () => {
  store.createSkill({ slug: 'promote-example', name: 'Promote example', description: 'Synthetic fixture', homepage: null, enabled: true });
  const stable = release('promote-example', '1.0.0', 'a');
  const canary = release('promote-example', '1.1.0', 'b');
  store.promoteRelease('promote-example', stable.version, 'stable');
  store.promoteRelease('promote-example', canary.version, 'canary');
  // A stable target and repeated receipts from one canary target do not count.
  assert.equal((await receipt('agent-3', 'activated', { 'promote-example': canary })).status, 200);
  await receipt('agent-1', 'activated', { 'promote-example': canary });
  await receipt('agent-1', 'activated', { 'promote-example': canary });
  // A different digest under the same version is not the canary release.
  await receipt('agent-2', 'activated', { 'promote-example': { ...canary, sha256: 'f'.repeat(64) } });
  assert.deepEqual(versions('promote-example'), { stable: '1.0.0', canary: '1.1.0' });
  // Two targets reporting it once is not enough: each must have kept reporting it for a while.
  await receipt('agent-2', 'activated', { 'promote-example': canary });
  assert.deepEqual(versions('promote-example'), { stable: '1.0.0', canary: '1.1.0' });
  await later(SOAKED, () => receipt('agent-1', 'activated', { 'promote-example': canary }));
  assert.deepEqual(versions('promote-example'), { stable: '1.1.0', canary: '1.1.0' });
  const [promoted] = systemAudit();
  assert.equal(promoted?.action, 'release.promote');
  assert.deepEqual(JSON.parse(promoted!.details), { channel: 'stable', version: '1.1.0', automatic: 'canary_healthy', healthyTargets: 2 });
  // The HiveEvent feed reports it.
  const admin = { cookie: `hive_skills_session=${createSession('admin')}` };
  const feed = await (await app.request('https://skills.example.com/v1/hive/events', { headers: admin })).json() as { data: Array<{ type: string; title: string; summary: string }> };
  const event = feed.data.find((item) => item.type === 'skill.release.promoted' && item.title.includes('automatically'));
  assert.match(event?.summary ?? '', /2 canary targets reported it healthy/);
});

test('an advised canary release is never promoted automatically', async () => {
  store.createSkill({ slug: 'advised-example', name: 'Advised example', description: 'Synthetic fixture', homepage: null, enabled: true });
  const canary = release('advised-example', '2.0.0', 'c');
  store.promoteRelease('advised-example', canary.version, 'canary');
  store.setReleaseAdvisory('advised-example', canary.version, 'deprecated', 'Do not ship', 'admin');
  await receipt('agent-1', 'activated', { 'advised-example': canary });
  await receipt('agent-2', 'activated', { 'advised-example': canary });
  await later(SOAKED, () => receipt('agent-1', 'activated', { 'advised-example': canary }));
  assert.equal(versions('advised-example').stable, undefined);
});

test('a failed restart with the canary release rolls canary back to stable', async () => {
  store.createSkill({ slug: 'rollback-example', name: 'Rollback example', description: 'Synthetic fixture', homepage: null, enabled: true });
  const stable = release('rollback-example', '1.0.0', 'd');
  const canary = release('rollback-example', '1.1.0', 'e');
  store.promoteRelease('rollback-example', stable.version, 'stable');
  store.promoteRelease('rollback-example', canary.version, 'canary');
  // A failure with the stable release installed is not the canary's fault.
  await receipt('agent-1', 'restart_failed', { 'rollback-example': stable }, ['rollback-example']);
  assert.deepEqual(versions('rollback-example'), { stable: '1.0.0', canary: '1.1.0' });
  // Nor is one that does not say the activation installed it (older agents send no `changed`).
  await receipt('agent-1', 'restart_failed', { 'rollback-example': canary });
  await receipt('agent-1', 'restart_failed', { 'rollback-example': canary }, []);
  assert.deepEqual(versions('rollback-example'), { stable: '1.0.0', canary: '1.1.0' });
  await receipt('agent-1', 'restart_failed', { 'rollback-example': canary }, ['rollback-example']);
  assert.deepEqual(versions('rollback-example'), { stable: '1.0.0', canary: '1.0.0' });
  const [rolledBack] = systemAudit();
  assert.deepEqual(JSON.parse(rolledBack!.details), { channel: 'canary', version: '1.0.0', automatic: 'rollback', failedVersion: '1.1.0', target: 'agent-1' });
});

test('without a stable release a failing canary release is withdrawn', async () => {
  store.createSkill({ slug: 'new-example', name: 'New example', description: 'Synthetic fixture', homepage: null, enabled: true });
  const canary = release('new-example', '0.1.0', '9');
  store.promoteRelease('new-example', canary.version, 'canary');
  await receipt('agent-2', 'restart_failed', { 'new-example': canary }, ['new-example']);
  assert.deepEqual(versions('new-example'), { stable: undefined, canary: undefined });
  const [withdrawn] = systemAudit();
  assert.deepEqual([withdrawn?.action, withdrawn?.subject], ['release.withdraw', 'new-example']);
  const admin = { cookie: `hive_skills_session=${createSession('admin')}` };
  const feed = await (await app.request('https://skills.example.com/v1/hive/events', { headers: admin })).json() as { data: Array<{ type: string; title: string }> };
  assert.ok(feed.data.some((item) => item.type === 'skill.release.withdrawn' && item.title === 'Skill new-example withdrawn from canary automatically'));
});

test('a failed restart rolls back only the skills the failing activation installed', async () => {
  store.createSkill({ slug: 'healthy-example', name: 'Healthy example', description: 'Synthetic fixture', homepage: null, enabled: true });
  store.createSkill({ slug: 'changed-example', name: 'Changed example', description: 'Synthetic fixture', homepage: null, enabled: true });
  const healthyStable = release('healthy-example', '1.0.0', '1');
  const healthyCanary = release('healthy-example', '1.1.0', '2');
  const changedStable = release('changed-example', '1.0.0', '3');
  const changedCanary = release('changed-example', '1.1.0', '4');
  for (const [slug, stable, canary] of [['healthy-example', healthyStable, healthyCanary], ['changed-example', changedStable, changedCanary]] as const) {
    store.promoteRelease(slug, stable.version, 'stable');
    store.promoteRelease(slug, canary.version, 'canary');
  }
  const response = await receipt('agent-1', 'restart_failed', { 'healthy-example': healthyCanary, 'changed-example': changedCanary }, ['changed-example']);
  assert.equal(response.status, 200);
  assert.deepEqual(versions('changed-example'), { stable: '1.0.0', canary: '1.0.0' });
  assert.deepEqual(versions('healthy-example'), { stable: '1.0.0', canary: '1.1.0' });
  // The stored receipt keeps the list.
  const stored = (store.listReceipts('agent-1') as Array<{ receipt_json: string }>)[0]!;
  assert.deepEqual(JSON.parse(stored.receipt_json).changed, ['changed-example']);
});

test('a malformed changed list is refused', async () => {
  for (const changed of ['changed-example', [42], ['Not a slug!'], Array.from({ length: 1001 }, (_, index) => `skill-${index}`)]) {
    const response = await app.request('https://skills.example.com/v1/agent/receipts/agent-1', {
      method: 'POST', headers: { authorization: `Bearer ${tokens['agent-1']}`, 'content-type': 'application/json' }, body: JSON.stringify({ status: 'restart_failed', skills: {}, changed }),
    });
    assert.equal(response.status, 400);
  }
});

test('one canary target cannot promote a release, however often or however long it reports', async () => {
  store.createSkill({ slug: 'single-example', name: 'Single example', description: 'Synthetic fixture', homepage: null, enabled: true });
  const stable = release('single-example', '1.0.0', '5');
  const canary = release('single-example', '1.1.0', '6');
  store.promoteRelease('single-example', stable.version, 'stable');
  store.promoteRelease('single-example', canary.version, 'canary');
  const { applyRolloutPolicy } = await import('./rollout.js');
  await receipt('agent-1', 'activated', { 'single-example': canary });
  await later(SOAKED, () => receipt('agent-1', 'activated', { 'single-example': canary }));
  // Even a setting of 1 needs a second target.
  assert.deepEqual(applyRolloutPolicy({ promoteAfter: 1, autoRollback: false }, 'agent-1', { status: 'activated', skills: { 'single-example': canary } }, Date.now() + 2 * SOAKED), []);
  assert.deepEqual(versions('single-example'), { stable: '1.0.0', canary: '1.1.0' });
  // The time a target has been healthy is the registry's record: a value in the request is ignored,
  // and reporting another release in between starts the wait again.
  const forged = await app.request('https://skills.example.com/v1/agent/receipts/agent-2', { method: 'POST', headers: { authorization: `Bearer ${tokens['agent-2']}`, 'content-type': 'application/json' },
    body: JSON.stringify({ status: 'activated', skills: { 'single-example': canary }, receivedAt: '2020-01-01T00:00:00.000Z', healthySince: { 'single-example': { ...canary, since: '2020-01-01T00:00:00.000Z' } } }) });
  assert.equal(forged.status, 200);
  await receipt('agent-1', 'activated', { 'single-example': canary });
  assert.deepEqual(versions('single-example'), { stable: '1.0.0', canary: '1.1.0' });
  await later(SOAKED, () => receipt('agent-2', 'restart_failed', { 'single-example': stable }));
  await later(SOAKED + 1000, () => receipt('agent-2', 'activated', { 'single-example': canary }));
  assert.deepEqual(versions('single-example'), { stable: '1.0.0', canary: '1.1.0' });
  await later(2 * SOAKED + 2000, () => receipt('agent-2', 'activated', { 'single-example': canary }));
  assert.deepEqual(versions('single-example'), { stable: '1.1.0', canary: '1.1.0' });
});

test('a target moves only releases of the skills it is assigned', async () => {
  for (const slug of ['assigned-example', 'foreign-example']) {
    store.createSkill({ slug, name: slug, description: 'Synthetic fixture', homepage: null, enabled: true });
    store.promoteRelease(slug, release(slug, '1.0.0', slug === 'assigned-example' ? '7' : '8').version, 'stable');
  }
  const assigned = release('assigned-example', '1.1.0', 'a');
  const foreign = release('foreign-example', '1.1.0', 'b');
  store.promoteRelease('assigned-example', assigned.version, 'canary');
  store.promoteRelease('foreign-example', foreign.version, 'canary');
  // Both canary targets are limited to one skill and report the other one too.
  tokens['agent-1'] = store.enrollTarget('agent-1', 'canary', ['assigned-example']);
  tokens['agent-2'] = store.enrollTarget('agent-2', 'canary', ['assigned-example']);
  const both = { 'assigned-example': assigned, 'foreign-example': foreign };
  await receipt('agent-1', 'restart_failed', both, ['assigned-example', 'foreign-example']);
  assert.deepEqual(versions('foreign-example'), { stable: '1.0.0', canary: '1.1.0' });
  assert.deepEqual(versions('assigned-example'), { stable: '1.0.0', canary: '1.0.0' });
  store.promoteRelease('assigned-example', assigned.version, 'canary');
  await receipt('agent-1', 'activated', both);
  await receipt('agent-2', 'activated', both);
  await later(SOAKED, () => receipt('agent-1', 'activated', both));
  assert.deepEqual(versions('foreign-example'), { stable: '1.0.0', canary: '1.1.0' });
  assert.deepEqual(versions('assigned-example'), { stable: '1.1.0', canary: '1.1.0' });
  tokens['agent-1'] = store.enrollTarget('agent-1', 'canary', null);
  tokens['agent-2'] = store.enrollTarget('agent-2', 'canary', null);
});
