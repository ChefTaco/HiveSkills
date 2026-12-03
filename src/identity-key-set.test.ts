// The key set fetched from OATHWEAVE_JWKS_URL is read with a size bound and checked to be a key
// set. An oversized or malformed answer never verifies a token: the request is refused as any
// other unverifiable identity. This file has its own process, so the registry's verifier holds
// no keys when the first request arrives.
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test, { after } from 'node:test';
import { exportJWK, generateKeyPair, SignJWT } from 'jose';
import { OATHWEAVE_JWKS_MAX_BYTES, isOathweaveError } from '@hivemagnus/hive-common/oathweave';

const temporary = mkdtempSync(join(tmpdir(), 'skills-key-set-test-'));
process.env.HIVE_AUTO_MIGRATE = 'true';
process.env.HIVE_SKILLS_DATA_DIR = temporary;
process.env.HIVE_SKILLS_SESSION_SECRET = 'obviously-fake-test-session-secret-0123456789';
process.env.HIVE_SKILLS_ADMIN_USERS = 'admin';
process.env.HIVESKILLS_OATHWEAVE_IDENTITIES_JSON = JSON.stringify([
  { issuer: 'https://identity.example.com', subject: 'fake-user', localId: 'admin' },
]);
process.env.OATHWEAVE_ISSUER = 'https://identity.example.com';
process.env.OATHWEAVE_JWKS_URL = 'https://identity.example.com/jwks';
process.env.OATHWEAVE_USERINFO_URL = 'https://identity.example.com/userinfo';

const keys = await generateKeyPair('RS256');
const jwks = { keys: [{ ...(await exportJWK(keys.publicKey)), kid: 'test', alg: 'RS256', use: 'sig' }] };
// A valid key set that is larger than the verifier reads, then three answers that are no key set.
const oversized = JSON.stringify({ ...jwks, padding: 'x'.repeat(OATHWEAVE_JWKS_MAX_BYTES) });
const refused: Array<[string, () => Response]> = [
  ['oversized', () => new Response(oversized, { headers: { 'content-type': 'application/json' } })],
  ['not JSON', () => new Response('<html>Bad gateway</html>', { headers: { 'content-type': 'text/html' } })],
  ['keys that are no list', () => Response.json({ keys: 'none' })],
  ['a list of non-keys', () => Response.json({ keys: ['not-a-key'] })],
];
let answer: () => Response = () => Response.json(jwks);
const requests: string[] = [];
/** The identity service: the key set as `answer` gives it, and a userinfo that confirms the session. */
const identityService: typeof fetch = async (input) => {
  const url = input instanceof Request ? input.url : String(input);
  requests.push(url);
  if (url === process.env.OATHWEAVE_JWKS_URL) return answer();
  if (url === process.env.OATHWEAVE_USERINFO_URL) return Response.json({ sub: 'fake-user' });
  throw new Error('Unexpected outbound request to ' + url);
};
const originalFetch = globalThis.fetch;
globalThis.fetch = identityService;
await (await import('./upgrade.js')).skillsMigration([], true);
const app = (await import('./app.js')).default;
const { createIdentityVerifier } = await import('./identity.js');
after(() => {
  globalThis.fetch = originalFetch;
  rmSync(temporary, { recursive: true, force: true });
});

const sign = (subject: string, claims: Record<string, unknown>) =>
  new SignJWT(claims).setProtectedHeader({ alg: 'RS256', kid: 'test' }).setSubject(subject).setIssuer(process.env.OATHWEAVE_ISSUER!)
    .setAudience('hiveskills').setJti('fake-jti').setIssuedAt().setExpirationTime('5m').sign(keys.privateKey);
const userToken = () => sign('fake-user', { actorType: 'USER', sessionId: 'fake-session', clientId: 'hivexui-hiveskills', roles: ['SUPER_ADMIN'], permissions: ['hiveskills:read'] });
const serviceToken = () => sign('cindertrace', { actorType: 'SERVICE_ACCOUNT', token_type: 'access', clientId: 'cindertrace', roles: [], permissions: ['hiveskills:audit:read'] });
const get = async (path: string, token: string) => {
  const response = await app.request('https://registry.test' + path, { headers: { Authorization: 'Bearer ' + token } });
  return { status: response.status, text: await response.text() };
};

test('the registry answers 401 to user and service tokens while the key set is refused, and serves them once it is valid', async () => {
  for (const [name, response] of refused) {
    answer = response;
    const user = await get('/admin/skills', await userToken());
    assert.equal(user.status, 401, name);
    assert.match(user.text, /Invalid or revoked identity session/, name);
    const service = await get('/v1/audit/export', await serviceToken());
    assert.equal(service.status, 401, name);
    assert.match(service.text, /Invalid identity token/, name);
    for (const text of [user.text, service.text]) assert.doesNotMatch(text, /jwks|stack|\bat .*\.js/i, name);
  }
  // Only the key set was asked for: no bearer was sent on to the session check.
  assert.deepEqual([...new Set(requests)], [process.env.OATHWEAVE_JWKS_URL]);
  answer = () => Response.json(jwks);
  assert.equal((await get('/admin/skills', await userToken())).status, 200);
  assert.equal((await get('/v1/audit/export', await serviceToken())).status, 200);
});

test('the verifier reports a refused key set as keys unavailable, for user and service tokens', async () => {
  const options = { issuer: process.env.OATHWEAVE_ISSUER!, jwksUrl: process.env.OATHWEAVE_JWKS_URL!, userinfoUrl: process.env.OATHWEAVE_USERINFO_URL!, audience: 'hiveskills' };
  for (const [name, response] of refused) {
    answer = response;
    // A verifier of its own for each answer, so none holds keys from an earlier fetch.
    const verify = createIdentityVerifier(options, { fetch: identityService });
    for (const attempt of [async () => verify(await userToken()), async () => verify.verifyService(await serviceToken())]) {
      await assert.rejects(attempt, (error: unknown) => {
        assert(isOathweaveError(error), name);
        assert.equal(error.reason, 'jwks_unavailable', name);
        assert.equal(error.status, 503, name);
        return true;
      });
    }
  }
  answer = () => Response.json(jwks);
  const verify = createIdentityVerifier(options, { fetch: identityService });
  assert.equal((await verify(await userToken())).subject, 'fake-user');
  assert.equal((await verify.verifyService(await serviceToken())).clientId, 'cindertrace');
});
