/**
 * Offline check of the MCP endpoint's authentication, including the full
 * OAuth flow a host such as Claude or ChatGPT performs. No network calls.
 *
 *   npm run mcp:smoke
 */
import assert from 'node:assert/strict';
import { createHash, randomBytes } from 'node:crypto';
import Fastify from 'fastify';
import formbody from '@fastify/formbody';

const SECRET = 'smoke-secret-0123456789abcdef0123456789';
process.env.MCP_AUTH_TOKEN = SECRET;
process.env.PUBLIC_DOMAIN = 'voice.example.test';
process.env.LOG_LEVEL = 'error';

const ORIGIN = 'https://voice.example.test';
const RESOURCE = `${ORIGIN}/twilio/mcp`;
const REDIRECT = 'https://claude.ai/api/mcp/auth_callback';
const JSON_HEADERS = { 'content-type': 'application/json', accept: 'application/json, text/event-stream' };
const TOOLS_LIST = { jsonrpc: '2.0', id: 1, method: 'tools/list' };

const form = (fields: Record<string, string>) => ({
  headers: { 'content-type': 'application/x-www-form-urlencoded' },
  payload: new URLSearchParams(fields).toString(),
});

async function main() {
  const { mcpRoutes } = await import('../server/routes/mcp.js');
  const app = Fastify();
  await app.register(formbody);
  await app.register(mcpRoutes);

  const mcp = (headers: Record<string, string>, url = '/twilio/mcp') =>
    app.inject({ method: 'POST', url, headers: { ...JSON_HEADERS, ...headers }, payload: TOOLS_LIST });

  // 1. Unauthenticated request: 401 pointing at the resource metadata.
  const anonymous = await mcp({});
  assert.equal(anonymous.statusCode, 401);
  const challenge = String(anonymous.headers['www-authenticate']);
  const metadataUrl = /resource_metadata="([^"]+)"/.exec(challenge)?.[1];
  assert.equal(metadataUrl, `${ORIGIN}/twilio/oauth/protected-resource`);

  // 2. Discovery.
  for (const url of ['/twilio/oauth/protected-resource', '/.well-known/oauth-protected-resource/twilio/mcp']) {
    const prm = (await app.inject({ url })).json();
    assert.equal(prm.resource, RESOURCE);
    assert.deepEqual(prm.authorization_servers, [`${ORIGIN}/twilio`]);
  }
  let metadata: Record<string, string> = {};
  for (const url of [
    '/.well-known/oauth-authorization-server/twilio',
    '/.well-known/openid-configuration/twilio',
    '/twilio/.well-known/oauth-authorization-server',
    '/twilio/.well-known/openid-configuration',
  ]) {
    metadata = (await app.inject({ url })).json();
    assert.equal(metadata.issuer, `${ORIGIN}/twilio`);
  }
  assert.deepEqual(metadata.code_challenge_methods_supported, ['S256']);
  assert.deepEqual(metadata.token_endpoint_auth_methods_supported, ['none']);
  const path = (url: string) => new URL(url).pathname;

  // 3. Registration.
  const badRegistration = await app.inject({
    method: 'POST',
    url: path(metadata.registration_endpoint),
    payload: { redirect_uris: ['http://evil.example/cb'] },
  });
  assert.equal(badRegistration.statusCode, 400);
  const registration = await app.inject({
    method: 'POST',
    url: path(metadata.registration_endpoint),
    payload: { client_name: 'Claude <script>', redirect_uris: [REDIRECT], token_endpoint_auth_method: 'none' },
  });
  assert.equal(registration.statusCode, 201);
  const clientId: string = registration.json().client_id;

  // 4. Authorization request.
  const verifier = randomBytes(32).toString('base64url');
  const codeChallenge = createHash('sha256').update(verifier).digest('base64url');
  const authorizeUrl = (overrides: Record<string, string> = {}) =>
    `${path(metadata.authorization_endpoint)}?` +
    new URLSearchParams({
      response_type: 'code',
      client_id: clientId,
      redirect_uri: REDIRECT,
      code_challenge: codeChallenge,
      code_challenge_method: 'S256',
      state: 'state-123',
      resource: RESOURCE,
      scope: 'calls',
      ...overrides,
    });

  // A bad client or return address is never redirected to.
  const untrusted: Record<string, string>[] = [
    { redirect_uri: 'https://evil.example/cb' },
    { client_id: `${clientId}x` },
  ];
  for (const overrides of untrusted) {
    const refused = await app.inject({ url: authorizeUrl(overrides) });
    assert.equal(refused.statusCode, 400);
    assert.equal(refused.headers.location, undefined);
  }
  // Missing PKCE and a wrong resource are reported back to the client.
  for (const [overrides, error] of [
    [{ code_challenge_method: 'plain' }, 'invalid_request'],
    [{ resource: 'https://other.example/mcp' }, 'invalid_target'],
  ] as const) {
    const refused = await app.inject({ url: authorizeUrl(overrides) });
    assert.equal(refused.statusCode, 302);
    assert.equal(new URL(String(refused.headers.location)).searchParams.get('error'), error);
  }

  const page = await app.inject({ url: authorizeUrl() });
  assert.equal(page.statusCode, 200);
  assert.match(String(page.headers['content-security-policy']), /frame-ancestors 'none'/);
  assert.ok(page.body.includes('Claude &#60;script&#62;'), 'client name is escaped');
  assert.ok(!page.body.includes('<script>'));
  assert.ok(!page.body.includes(SECRET));
  const pending = /name="request" value="([^"]+)"/.exec(page.body)![1];

  // 5. Approval needs the owner's access token.
  const approve = (secret: string, action = 'approve') =>
    app.inject({ method: 'POST', url: path(metadata.authorization_endpoint), ...form({ request: pending, secret, action }) });

  const wrong = await approve('not-the-token');
  assert.equal(wrong.statusCode, 401);
  assert.equal(wrong.headers.location, undefined);

  const denied = await approve('', 'deny');
  assert.equal(new URL(String(denied.headers.location)).searchParams.get('error'), 'access_denied');

  const approved = await approve(SECRET);
  assert.equal(approved.statusCode, 302);
  const back = new URL(String(approved.headers.location));
  assert.equal(back.origin + back.pathname, REDIRECT);
  assert.equal(back.searchParams.get('state'), 'state-123');
  assert.equal(back.searchParams.get('iss'), `${ORIGIN}/twilio`);
  const code = back.searchParams.get('code')!;

  // 6. Token exchange.
  const token = (fields: Record<string, string>) =>
    app.inject({ method: 'POST', url: path(metadata.token_endpoint), ...form(fields) });
  const exchange = { grant_type: 'authorization_code', code, client_id: clientId, redirect_uri: REDIRECT, resource: RESOURCE };

  assert.equal((await token({ ...exchange, code_verifier: 'wrong-verifier' })).json().error, 'invalid_grant');
  assert.equal((await token({ ...exchange, code_verifier: verifier, redirect_uri: `${REDIRECT}/x` })).json().error, 'invalid_grant');

  const issued = await token({ ...exchange, code_verifier: verifier });
  assert.equal(issued.statusCode, 200);
  assert.equal(issued.headers['cache-control'], 'no-store');
  const tokens = issued.json();
  assert.equal(tokens.token_type, 'Bearer');

  assert.equal((await token({ ...exchange, code_verifier: verifier })).json().error, 'invalid_grant', 'code is one-time');

  // 7. The access token opens the MCP endpoint; nothing else of ours does.
  const authed = await mcp({ authorization: `Bearer ${tokens.access_token}` });
  assert.equal(authed.statusCode, 200);
  assert.equal(authed.json().result.tools.length, 4);
  for (const notAnAccessToken of [tokens.refresh_token, code, clientId, pending, `${tokens.access_token}x`]) {
    assert.equal((await mcp({ authorization: `Bearer ${notAnAccessToken}` })).statusCode, 401);
  }

  // 8. Refresh rotates; a used refresh token is refused.
  const refresh = { grant_type: 'refresh_token', refresh_token: tokens.refresh_token, client_id: clientId };
  const refreshed = (await token(refresh)).json();
  assert.equal((await mcp({ authorization: `Bearer ${refreshed.access_token}` })).statusCode, 200);
  assert.equal((await token(refresh)).json().error, 'invalid_grant');

  // 9. The static token still works, as a header and as a path segment.
  assert.equal((await mcp({ authorization: `Bearer ${SECRET}` })).statusCode, 200);
  assert.equal((await mcp({}, `/twilio/mcp/${SECRET}`)).statusCode, 200);
  assert.equal((await mcp({}, '/twilio/mcp/wrong')).statusCode, 401);

  // 10. A different MCP_AUTH_TOKEN invalidates everything issued before.
  process.env.MCP_AUTH_TOKEN = 'rotated-secret-0123456789abcdef0123456789';
  const rotated = Fastify();
  await rotated.register(formbody);
  await rotated.register(mcpRoutes);
  const stale = await rotated.inject({
    method: 'POST',
    url: '/twilio/mcp',
    headers: { ...JSON_HEADERS, authorization: `Bearer ${refreshed.access_token}` },
    payload: TOOLS_LIST,
  });
  assert.equal(stale.statusCode, 401);

  // 11. Repeated wrong tokens on the approval page are locked out.
  let last = 0;
  for (let attempt = 0; attempt < 11; attempt++) last = (await approve('guess')).statusCode;
  assert.equal(last, 429);
  assert.equal((await approve(SECRET)).statusCode, 429, 'lockout also applies to the right token');

  await app.close();
  await rotated.close();
  console.log('MCP OAuth smoke test passed');
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});
