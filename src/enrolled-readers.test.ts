import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test, { after } from 'node:test';

const temporary = mkdtempSync(join(tmpdir(), 'hive-skills-enrolled-readers-test-'));
process.env.HIVE_AUTO_MIGRATE = 'true';
process.env.HIVE_SKILLS_DATA_DIR = temporary;
process.env.HIVE_SKILLS_SESSION_SECRET = 'obviously-fake-enrolled-session-secret-0123456789';
process.env.HIVE_SKILLS_ADMIN_USERS = 'admin';
process.env.HIVE_SKILLS_PUBLIC_URL = 'https://skills.example.com';
process.env.HIVE_SKILLS_TARGETS = 'agent-1=deploy@agent-1.example.com,agent-2=deploy@agent-2.example.com';
process.env.HIVE_SKILLS_REQUIRE_ENROLLED_TARGET = 'true';

await (await import('./upgrade.js')).skillsMigration([], true);
const { store } = await import('./db.js');
const { createSession } = await import('./auth.js');
const { parseRequireEnrolledTarget } = await import('./config.js');
const app = (await import('./app.js')).default;
after(() => rmSync(temporary, { recursive: true, force: true }));

const release = (slug: string, version: string) => {
  const bytes = Buffer.from(`synthetic ${slug} ${version} archive`);
  const archivePath = join(temporary, `${slug}-${version}.tgz`);
  writeFileSync(archivePath, bytes);
  store.createSkill({ slug, name: slug, description: 'Synthetic fixture', homepage: null, enabled: true });
  store.addRelease({ skillSlug: slug, version, sha256: createHash('sha256').update(bytes).digest('hex'), archivePath, notes: null, createdAt: new Date().toISOString() });
  store.promoteRelease(slug, version, 'stable');
  return bytes;
};
const assigned = release('assigned-example', '1.0.0');
release('other-example', '1.0.0');
const scopedToken = store.enrollTarget('agent-1', 'stable', ['assigned-example']);
const openToken = store.enrollTarget('agent-2', 'stable', null);
const bearer = (token: string) => ({ authorization: `Bearer ${token}` });
const get = (path: string, headers: Record<string, string> = {}) => app.request(`https://skills.example.com${path}`, { headers });
const archive = (slug: string, query = '', headers: Record<string, string> = {}) => get(`/v1/skills/${slug}/releases/1.0.0/archive${query}`, headers);

test('the setting is true or false and off unless set', () => {
  assert.equal(parseRequireEnrolledTarget(undefined), false);
  assert.equal(parseRequireEnrolledTarget(''), false);
  assert.equal(parseRequireEnrolledTarget('false'), false);
  assert.equal(parseRequireEnrolledTarget('true'), true);
  assert.throws(() => parseRequireEnrolledTarget('yes'), /HIVE_SKILLS_REQUIRE_ENROLLED_TARGET/);
});

test('with the setting on, the manifest is served only to an enrolled target', async () => {
  assert.equal((await get('/v1/agent/manifest')).status, 401);
  assert.equal((await get('/v1/agent/manifest?hermes_version=2.0.0')).status, 401);
  assert.equal((await get('/v1/agent/manifest?target=agent-1', bearer('not-the-token'))).status, 401);
  const served = await get('/v1/agent/manifest?target=agent-1', bearer(scopedToken));
  assert.equal(served.status, 200);
  assert.deepEqual((await served.json() as { skills: Array<{ slug: string }> }).skills.map((skill) => skill.slug), ['assigned-example']);
});

test('with the setting on, a promoted archive goes only to a target assigned the skill or an administrator', async () => {
  // Anonymous readers, and credentials that are not an enrollment, get nothing.
  assert.equal((await archive('assigned-example')).status, 401);
  assert.equal((await archive('assigned-example', '?target=agent-1', bearer('not-the-token'))).status, 401);
  assert.equal((await archive('assigned-example', '', { cookie: `hive_skills_session=${createSession('member')}` })).status, 403);
  // The target's skill list is enforced.
  assert.equal((await archive('other-example', '?target=agent-1', bearer(scopedToken))).status, 403);
  const own = await archive('assigned-example', '?target=agent-1', bearer(scopedToken));
  assert.equal(own.status, 200);
  assert.deepEqual(Buffer.from(await own.arrayBuffer()), assigned);
  // A target without a skill list reads every skill; so does an administrator.
  assert.equal((await archive('other-example', '?target=agent-2', bearer(openToken))).status, 200);
  assert.equal((await archive('other-example', '', { cookie: `hive_skills_session=${createSession('admin')}` })).status, 200);
});
