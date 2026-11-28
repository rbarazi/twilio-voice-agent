import { createHash, createHmac, hkdfSync, randomBytes, timingSafeEqual } from 'node:crypto';
import { FastifyInstance, FastifyReply } from 'fastify';
import { logger } from '../utils/logger.js';

/**
 * Single-owner OAuth 2.1 for the MCP endpoint.
 *
 * Claude and ChatGPT connect to a remote MCP server by OAuth: they discover
 * the authorization server from the 401 (RFC 9728), register themselves
 * (RFC 7591), send the owner to an approval page, and exchange a code for
 * tokens (authorization code + PKCE S256, public client, no client secret).
 *
 * There is one owner and no accounts. The owner approves a connection by
 * entering MCP_AUTH_TOKEN on the approval page; nothing else is a password.
 *
 * Nothing is stored. Client ids, authorization requests, codes and tokens are
 * all self-contained values signed with a key derived from MCP_AUTH_TOKEN, so:
 *   - restarts and redeploys do not disconnect anyone;
 *   - changing MCP_AUTH_TOKEN revokes every client and token at once, and is
 *     the only way to revoke one.
 * One-time use of codes and refresh tokens is tracked in memory, so it is not
 * enforced across a restart inside their lifetime.
 */

export const SCOPE = 'calls';

const ACCESS_TTL = 60 * 60; // 1 hour
const REFRESH_TTL = 30 * 24 * 60 * 60; // 30 days
const CODE_TTL = 5 * 60;
const REQUEST_TTL = 10 * 60; // how long the approval page stays valid
const MAX_REDIRECT_URIS = 5;
const MAX_FAILED_APPROVALS = 10;
const FAILED_APPROVAL_WINDOW_MS = 5 * 60 * 1000;

type Kind = 'client' | 'request' | 'code' | 'access' | 'refresh';

interface ClientClaims {
  redirectUris: string[];
  name: string;
}

interface RequestClaims {
  clientId: string;
  redirectUri: string;
  codeChallenge: string;
  state?: string;
  exp: number;
}

interface GrantClaims {
  /** Hash of the client id the grant was issued to. */
  client: string;
  jti: string;
  exp: number;
  redirectUri?: string;
  codeChallenge?: string;
}

export interface OAuthConfig {
  /** The owner secret (MCP_AUTH_TOKEN). */
  secret: string;
  /** Public origin, for example https://voice.example.com. */
  origin: string;
}

export interface OAuth {
  /** URL of the protected MCP resource; the audience of every token. */
  resource: string;
  /** Value for the WWW-Authenticate header on a 401. */
  challenge: string;
  /** True when `token` is an unexpired access token issued by this server. */
  verifyAccessToken(token: string): boolean;
  register(fastify: FastifyInstance): void;
}

function b64url(input: Buffer | string): string {
  return Buffer.from(input).toString('base64url');
}

function sha256(value: string): string {
  return createHash('sha256').update(value).digest('base64url');
}

function now(): number {
  return Math.floor(Date.now() / 1000);
}

function escapeHtml(value: string): string {
  return value.replace(/[&<>"']/g, (char) => `&#${char.charCodeAt(0)};`);
}

function isLoopback(url: URL): boolean {
  return ['localhost', '127.0.0.1', '[::1]'].includes(url.hostname);
}

/** Redirect URIs must be https, or http on loopback (native clients, RFC 8252). */
function validRedirectUri(value: unknown): value is string {
  if (typeof value !== 'string' || value.length > 2000) return false;
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    return false;
  }
  if (url.hash || url.username || url.password) return false;
  return url.protocol === 'https:' || (url.protocol === 'http:' && isLoopback(url));
}

/** Exact match, except that a loopback redirect may use any port (RFC 8252 §7.3). */
function redirectAllowed(registered: string[], presented: string): boolean {
  if (registered.includes(presented)) return true;
  if (!validRedirectUri(presented)) return false;
  const url = new URL(presented);
  if (!isLoopback(url)) return false;
  return registered.some((candidate) => {
    const allowed = new URL(candidate);
    return (
      isLoopback(allowed) &&
      allowed.protocol === url.protocol &&
      allowed.hostname === url.hostname &&
      allowed.pathname === url.pathname &&
      allowed.search === url.search
    );
  });
}

export function createOAuth(config: OAuthConfig): OAuth {
  const issuer = `${config.origin}/twilio`;
  const resource = `${config.origin}/twilio/mcp`;
  const endpoints = {
    authorize: `${issuer}/oauth/authorize`,
    token: `${issuer}/oauth/token`,
    register: `${issuer}/oauth/register`,
    resourceMetadata: `${issuer}/oauth/protected-resource`,
  };

  const key = Buffer.from(
    hkdfSync('sha256', config.secret, 'twilio-voice-agent', 'mcp-oauth-v1', 32)
  );

  // Signed values: "<kind-specific payload>.<mac>". The kind is part of what
  // is signed, so one kind can never be presented as another.
  function seal(kind: Kind, claims: object): string {
    const payload = b64url(JSON.stringify(claims));
    const mac = createHmac('sha256', key).update(`${kind}.${payload}`).digest('base64url');
    return `${payload}.${mac}`;
  }

  function unseal<T>(kind: Kind, value: unknown): T | null {
    if (typeof value !== 'string' || value.length > 8000) return null;
    const dot = value.lastIndexOf('.');
    if (dot <= 0) return null;
    const payload = value.slice(0, dot);
    const mac = Buffer.from(value.slice(dot + 1), 'base64url');
    const expected = createHmac('sha256', key).update(`${kind}.${payload}`).digest();
    if (mac.length !== expected.length || !timingSafeEqual(mac, expected)) return null;
    try {
      const claims = JSON.parse(Buffer.from(payload, 'base64url').toString('utf8'));
      if (typeof claims.exp === 'number' && claims.exp < now()) return null;
      return claims as T;
    } catch {
      return null;
    }
  }

  function ownerSecretMatches(presented: unknown): boolean {
    if (typeof presented !== 'string') return false;
    const a = createHash('sha256').update(presented.trim()).digest();
    const b = createHash('sha256').update(config.secret).digest();
    return timingSafeEqual(a, b);
  }

  // One-time use of codes and refresh tokens (until they would expire anyway).
  const spent = new Map<string, number>();
  function spend(jti: string, exp: number): boolean {
    const current = now();
    spent.forEach((expiry, id) => {
      if (expiry < current) spent.delete(id);
    });
    if (spent.has(jti)) return false;
    spent.set(jti, exp);
    return true;
  }

  // Wrong secrets on the approval page, per client address.
  const failures = new Map<string, number[]>();
  function recentFailures(ip: string): number[] {
    const cutoff = Date.now() - FAILED_APPROVAL_WINDOW_MS;
    const recent = (failures.get(ip) ?? []).filter((at) => at > cutoff);
    if (recent.length > 0) failures.set(ip, recent);
    else failures.delete(ip);
    return recent;
  }

  function issueTokens(clientHash: string) {
    const issued = now();
    return {
      access_token: seal('access', {
        client: clientHash,
        jti: b64url(randomBytes(12)),
        exp: issued + ACCESS_TTL,
      } satisfies GrantClaims),
      token_type: 'Bearer',
      expires_in: ACCESS_TTL,
      refresh_token: seal('refresh', {
        client: clientHash,
        jti: b64url(randomBytes(12)),
        exp: issued + REFRESH_TTL,
      } satisfies GrantClaims),
      scope: SCOPE,
    };
  }

  const authorizationServerMetadata = {
    issuer,
    authorization_endpoint: endpoints.authorize,
    token_endpoint: endpoints.token,
    registration_endpoint: endpoints.register,
    response_types_supported: ['code'],
    response_modes_supported: ['query'],
    grant_types_supported: ['authorization_code', 'refresh_token'],
    code_challenge_methods_supported: ['S256'],
    token_endpoint_auth_methods_supported: ['none'],
    scopes_supported: [SCOPE],
    authorization_response_iss_parameter_supported: true,
  };

  const protectedResourceMetadata = {
    resource,
    authorization_servers: [issuer],
    scopes_supported: [SCOPE],
    bearer_methods_supported: ['header'],
    resource_name: 'Twilio Voice Agent',
  };

  function approvalPage(input: {
    request: string;
    clientName: string;
    redirectHost: string;
    error?: string;
  }): string {
    return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="robots" content="noindex">
<title>Connect to Twilio Voice Agent</title>
<style>
  :root { color-scheme: light dark; --bg:#f5f4f1; --card:#fff; --text:#1f1e1c; --soft:#66635c; --border:#dedbd3; --accent:#1f1e1c; --on-accent:#fff; --danger:#a3261b; }
  @media (prefers-color-scheme: dark) { :root { --bg:#141413; --card:#1f1e1c; --text:#f1efea; --soft:#aaa69c; --border:#45433e; --accent:#f1efea; --on-accent:#1f1e1c; --danger:#f3aaa2; } }
  * { box-sizing: border-box; }
  body { margin:0; min-height:100vh; display:grid; place-items:center; padding:16px; background:var(--bg); color:var(--text); font:15px/1.5 system-ui,-apple-system,"Segoe UI",sans-serif; }
  main { width:100%; max-width:420px; background:var(--card); border:1px solid var(--border); border-radius:14px; padding:24px; }
  h1 { margin:0 0 8px; font-size:20px; }
  p { margin:0 0 12px; color:var(--soft); }
  strong { color:var(--text); overflow-wrap:anywhere; }
  label { display:block; margin:16px 0 6px; font-weight:600; }
  input { width:100%; font:inherit; padding:9px 11px; border-radius:8px; border:1px solid var(--border); background:var(--bg); color:var(--text); }
  .error { color:var(--danger); margin:8px 0 0; }
  .actions { display:flex; gap:10px; margin-top:20px; }
  button { flex:1; font:inherit; font-weight:600; padding:9px 12px; border-radius:8px; border:1px solid var(--border); background:var(--card); color:var(--text); cursor:pointer; }
  button.primary { background:var(--accent); color:var(--on-accent); border-color:var(--accent); }
  input:focus-visible, button:focus-visible { outline:2px solid #3b6fd4; outline-offset:2px; }
</style>
</head>
<body>
<main>
  <h1>Allow this app to place phone calls?</h1>
  <p><strong>${escapeHtml(input.clientName)}</strong> wants to connect to your Twilio Voice Agent. It will be able to place real phone calls from your number, hang them up and read their transcripts.</p>
  <p>After you approve, you will be sent to <strong>${escapeHtml(input.redirectHost)}</strong>.</p>
  <form method="post" action="${escapeHtml(endpoints.authorize)}">
    <input type="hidden" name="request" value="${escapeHtml(input.request)}">
    <label for="secret">Access token</label>
    <input id="secret" name="secret" type="password" autocomplete="current-password" autofocus${input.error ? ' aria-describedby="error" aria-invalid="true"' : ''}>
    ${input.error ? `<p class="error" id="error" role="alert">${escapeHtml(input.error)}</p>` : ''}
    <p style="margin-top:8px">This is the MCP_AUTH_TOKEN value set on the server.</p>
    <div class="actions">
      <button type="submit" name="action" value="deny" formnovalidate>Cancel</button>
      <button type="submit" name="action" value="approve" class="primary">Approve</button>
    </div>
  </form>
</main>
</body>
</html>`;
  }

  function sendPage(reply: FastifyReply, status: number, html: string, redirectUri?: string) {
    // The form posts back here, then the browser follows a redirect to the
    // client; form-action must allow both.
    const formAction = redirectUri ? `'self' ${new URL(redirectUri).origin}` : `'self'`;
    return reply
      .code(status)
      .header('Content-Type', 'text/html; charset=utf-8')
      .header('Cache-Control', 'no-store')
      .header('X-Frame-Options', 'DENY')
      .header('Referrer-Policy', 'no-referrer')
      .header(
        'Content-Security-Policy',
        `default-src 'none'; style-src 'unsafe-inline'; form-action ${formAction}; frame-ancestors 'none'; base-uri 'none'`
      )
      .send(html);
  }

  function errorPage(reply: FastifyReply, message: string) {
    return sendPage(
      reply,
      400,
      `<!doctype html><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><title>Cannot connect</title><body style="font:15px/1.5 system-ui;max-width:420px;margin:15vh auto;padding:16px"><h1 style="font-size:20px">This connection request is not valid</h1><p>${escapeHtml(message)}</p><p>Start again from the app you were connecting.</p></body>`
    );
  }

  function redirectBack(
    reply: FastifyReply,
    redirectUri: string,
    params: Record<string, string | undefined>
  ) {
    const url = new URL(redirectUri);
    for (const [name, value] of Object.entries(params)) {
      if (value !== undefined) url.searchParams.set(name, value);
    }
    url.searchParams.set('iss', issuer); // RFC 9207
    return reply.code(302).header('Cache-Control', 'no-store').header('Location', url.href).send();
  }

  function tokenError(reply: FastifyReply, error: string, description: string, status = 400) {
    return reply
      .code(status)
      .header('Cache-Control', 'no-store')
      .send({ error, error_description: description });
  }

  function register(fastify: FastifyInstance) {
    // Discovery. Clients look for RFC 8414 / OIDC metadata at several
    // locations for an issuer with a path, and for RFC 9728 metadata either
    // where the 401 says or at the well-known path. Serve them all; the ones
    // outside /twilio need the tunnel to route /.well-known/oauth-* here.
    const metadataHeaders = { 'Cache-Control': 'public, max-age=300' };
    for (const url of [
      '/.well-known/oauth-authorization-server/twilio',
      '/.well-known/openid-configuration/twilio',
      '/twilio/.well-known/oauth-authorization-server',
      '/twilio/.well-known/openid-configuration',
    ]) {
      fastify.get(url, async (_request, reply) =>
        reply.headers(metadataHeaders).send(authorizationServerMetadata)
      );
    }
    for (const url of [
      '/.well-known/oauth-protected-resource/twilio/mcp',
      '/twilio/oauth/protected-resource',
    ]) {
      fastify.get(url, async (_request, reply) =>
        reply.headers(metadataHeaders).send(protectedResourceMetadata)
      );
    }

    // Dynamic client registration (RFC 7591). Open by design: registering
    // grants nothing until the owner approves on the page below.
    fastify.post('/twilio/oauth/register', async (request, reply) => {
      const body = (request.body ?? {}) as Record<string, unknown>;
      const redirectUris = body.redirect_uris;
      if (
        !Array.isArray(redirectUris) ||
        redirectUris.length === 0 ||
        redirectUris.length > MAX_REDIRECT_URIS ||
        !redirectUris.every(validRedirectUri)
      ) {
        return tokenError(
          reply,
          'invalid_redirect_uri',
          `redirect_uris must be 1 to ${MAX_REDIRECT_URIS} https URLs (http is allowed for loopback).`
        );
      }
      const method = body.token_endpoint_auth_method;
      if (method !== undefined && method !== 'none') {
        return tokenError(
          reply,
          'invalid_client_metadata',
          'Only public clients are supported: token_endpoint_auth_method must be "none".'
        );
      }
      const name =
        typeof body.client_name === 'string' && body.client_name.trim()
          ? body.client_name.trim().slice(0, 80)
          : 'An app';

      const clientId = seal('client', { redirectUris, name } satisfies ClientClaims);
      return reply.code(201).header('Cache-Control', 'no-store').send({
        client_id: clientId,
        client_id_issued_at: now(),
        client_name: name,
        redirect_uris: redirectUris,
        token_endpoint_auth_method: 'none',
        grant_types: ['authorization_code', 'refresh_token'],
        response_types: ['code'],
        scope: SCOPE,
      });
    });

    // Step 1: the client sends the owner here.
    fastify.get('/twilio/oauth/authorize', async (request, reply) => {
      const query = request.query as Record<string, string | undefined>;

      // Until the client and redirect URI are proven, never redirect.
      const client = unseal<ClientClaims>('client', query.client_id);
      if (!client) return errorPage(reply, 'The app is not registered with this server.');
      const redirectUri = query.redirect_uri;
      if (!redirectUri || !redirectAllowed(client.redirectUris, redirectUri)) {
        return errorPage(reply, 'The return address does not match the one the app registered.');
      }

      const state = query.state;
      const refuse = (error: string, description: string) =>
        redirectBack(reply, redirectUri, { error, error_description: description, state });

      if (query.response_type !== 'code') {
        return refuse('unsupported_response_type', 'Only response_type=code is supported.');
      }
      if (!query.code_challenge || query.code_challenge_method !== 'S256') {
        return refuse('invalid_request', 'PKCE with code_challenge_method=S256 is required.');
      }
      if (!/^[A-Za-z0-9_-]{43,128}$/.test(query.code_challenge)) {
        return refuse('invalid_request', 'code_challenge is malformed.');
      }
      if (query.resource !== undefined && query.resource !== resource) {
        return refuse('invalid_target', `resource must be ${resource}.`);
      }
      if (state !== undefined && state.length > 1000) {
        return refuse('invalid_request', 'state is too long.');
      }

      const pending = seal('request', {
        clientId: query.client_id as string,
        redirectUri,
        codeChallenge: query.code_challenge,
        state,
        exp: now() + REQUEST_TTL,
      } satisfies RequestClaims);

      return sendPage(
        reply,
        200,
        approvalPage({
          request: pending,
          clientName: client.name,
          redirectHost: new URL(redirectUri).host,
        }),
        redirectUri
      );
    });

    // Step 2: the owner approves by entering the server's access token. A
    // forged cross-site post cannot succeed, because it would need that token.
    fastify.post('/twilio/oauth/authorize', async (request, reply) => {
      const body = (request.body ?? {}) as Record<string, unknown>;
      const pending = unseal<RequestClaims>('request', body.request);
      const client = pending ? unseal<ClientClaims>('client', pending.clientId) : null;
      if (!pending || !client) {
        return errorPage(reply, 'This approval page has expired.');
      }

      if (body.action !== 'approve') {
        return redirectBack(reply, pending.redirectUri, {
          error: 'access_denied',
          error_description: 'The owner did not approve the connection.',
          state: pending.state,
        });
      }

      const page = (status: number, error: string) =>
        sendPage(
          reply,
          status,
          approvalPage({
            request: body.request as string,
            clientName: client.name,
            redirectHost: new URL(pending.redirectUri).host,
            error,
          }),
          pending.redirectUri
        );

      const recent = recentFailures(request.ip);
      if (recent.length >= MAX_FAILED_APPROVALS) {
        return page(429, 'Too many wrong attempts. Wait a few minutes and try again.');
      }
      if (!ownerSecretMatches(body.secret)) {
        failures.set(request.ip, [...recent, Date.now()]);
        logger.warn('MCP OAuth approval refused: wrong access token', { ip: request.ip });
        return page(401, 'That access token is not correct.');
      }

      const exp = now() + CODE_TTL;
      const code = seal('code', {
        client: sha256(pending.clientId),
        jti: b64url(randomBytes(12)),
        exp,
        redirectUri: pending.redirectUri,
        codeChallenge: pending.codeChallenge,
      } satisfies GrantClaims);

      logger.info('MCP OAuth connection approved', {
        client: client.name,
        redirectHost: new URL(pending.redirectUri).host,
      });
      return redirectBack(reply, pending.redirectUri, { code, state: pending.state });
    });

    // Step 3: the client exchanges the code, and later refreshes.
    fastify.post('/twilio/oauth/token', async (request, reply) => {
      const body = (request.body ?? {}) as Record<string, unknown>;
      const clientId = body.client_id;
      if (typeof clientId !== 'string' || !unseal<ClientClaims>('client', clientId)) {
        return tokenError(reply, 'invalid_client', 'Unknown client_id.', 401);
      }
      const clientHash = sha256(clientId);
      if (body.resource !== undefined && body.resource !== resource) {
        return tokenError(reply, 'invalid_target', `resource must be ${resource}.`);
      }

      if (body.grant_type === 'authorization_code') {
        const grant = unseal<GrantClaims>('code', body.code);
        if (
          !grant ||
          grant.client !== clientHash ||
          grant.redirectUri !== body.redirect_uri ||
          typeof body.code_verifier !== 'string' ||
          sha256(body.code_verifier) !== grant.codeChallenge
        ) {
          return tokenError(reply, 'invalid_grant', 'The authorization code is not valid.');
        }
        if (!spend(grant.jti, grant.exp)) {
          return tokenError(reply, 'invalid_grant', 'The authorization code was already used.');
        }
        return reply.header('Cache-Control', 'no-store').send(issueTokens(clientHash));
      }

      if (body.grant_type === 'refresh_token') {
        const grant = unseal<GrantClaims>('refresh', body.refresh_token);
        if (!grant || grant.client !== clientHash) {
          return tokenError(reply, 'invalid_grant', 'The refresh token is not valid.');
        }
        if (!spend(grant.jti, grant.exp)) {
          return tokenError(reply, 'invalid_grant', 'The refresh token was already used.');
        }
        return reply.header('Cache-Control', 'no-store').send(issueTokens(clientHash));
      }

      return tokenError(reply, 'unsupported_grant_type', 'Use authorization_code or refresh_token.');
    });
  }

  return {
    resource,
    challenge: `Bearer resource_metadata="${endpoints.resourceMetadata}", scope="${SCOPE}"`,
    verifyAccessToken: (token) => unseal<GrantClaims>('access', token) !== null,
    register,
  };
}

/** Public origin of this server, from PUBLIC_DOMAIN (as the Twilio webhooks use). */
export function publicOrigin(): string {
  const domain = (process.env.PUBLIC_DOMAIN ?? '').replace(/^https?:\/\//, '').replace(/\/+$/, '');
  const protocol = domain.includes('localhost') ? 'http' : 'https';
  return `${protocol}://${domain}`;
}
