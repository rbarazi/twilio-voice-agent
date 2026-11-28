/**
 * Interoperability check: the MCP SDK's own OAuth client connects to this
 * server over real HTTP on localhost. It performs discovery, registration,
 * PKCE and token exchange by its own rules, as a host would; this script only
 * plays the owner on the approval page.
 *
 *   npm run mcp:smoke
 */
import assert from 'node:assert/strict';
import Fastify from 'fastify';
import formbody from '@fastify/formbody';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { UnauthorizedError, type OAuthClientProvider } from '@modelcontextprotocol/sdk/client/auth.js';
import type {
  OAuthClientInformationFull,
  OAuthClientMetadata,
  OAuthTokens,
} from '@modelcontextprotocol/sdk/shared/auth.js';

const PORT = 58231;
const SECRET = 'smoke-secret-0123456789abcdef0123456789';
process.env.MCP_AUTH_TOKEN = SECRET;
process.env.PUBLIC_DOMAIN = `localhost:${PORT}`;

const MCP_URL = new URL(`http://localhost:${PORT}/twilio/mcp`);

class MemoryProvider implements OAuthClientProvider {
  authorizationUrl?: URL;
  private client?: OAuthClientInformationFull;
  private stored?: OAuthTokens;
  private verifier = '';

  redirectUrl = 'http://localhost:58232/callback';
  clientMetadata: OAuthClientMetadata = {
    client_name: 'SDK smoke client',
    redirect_uris: [this.redirectUrl],
    grant_types: ['authorization_code', 'refresh_token'],
    response_types: ['code'],
    token_endpoint_auth_method: 'none',
  };
  clientInformation = () => this.client;
  saveClientInformation = (info: OAuthClientInformationFull) => void (this.client = info);
  tokens = () => this.stored;
  saveTokens = (tokens: OAuthTokens) => void (this.stored = tokens);
  redirectToAuthorization = (url: URL) => void (this.authorizationUrl = url);
  saveCodeVerifier = (verifier: string) => void (this.verifier = verifier);
  codeVerifier = () => this.verifier;
}

async function main() {
  const { mcpRoutes } = await import('../server/routes/mcp.js');
  const app = Fastify();
  await app.register(formbody);
  await app.register(mcpRoutes);
  await app.listen({ port: PORT, host: '127.0.0.1' });

  try {
    const provider = new MemoryProvider();
    const connect = async () => {
      const transport = new StreamableHTTPClientTransport(MCP_URL, { authProvider: provider });
      const client = new Client({ name: 'sdk-smoke', version: '0.0.0' });
      await client.connect(transport);
      return { client, transport };
    };

    // First attempt: the SDK discovers the server, registers, and asks for
    // the owner to be sent to the approval page.
    const first = new StreamableHTTPClientTransport(MCP_URL, { authProvider: provider });
    await assert.rejects(
      new Client({ name: 'sdk-smoke', version: '0.0.0' }).connect(first),
      UnauthorizedError
    );
    assert.ok(provider.authorizationUrl, 'SDK built an authorization URL');
    assert.equal(provider.authorizationUrl.searchParams.get('code_challenge_method'), 'S256');
    assert.equal(provider.authorizationUrl.searchParams.get('resource'), MCP_URL.href);

    // The owner approves.
    const page = await fetch(provider.authorizationUrl);
    assert.equal(page.status, 200);
    const pending = /name="request" value="([^"]+)"/.exec(await page.text())![1];
    const approved = await fetch(`http://localhost:${PORT}/twilio/oauth/authorize`, {
      method: 'POST',
      redirect: 'manual',
      body: new URLSearchParams({ request: pending, secret: SECRET, action: 'approve' }),
    });
    assert.equal(approved.status, 302);
    const code = new URL(approved.headers.get('location')!).searchParams.get('code')!;

    // The SDK exchanges the code and connects.
    await first.finishAuth(code);
    assert.ok(provider.tokens()?.access_token);
    const { client } = await connect();
    const { tools } = await client.listTools();
    assert.equal(tools.length, 4);
    await client.close();

    // With an expired access token, the SDK refreshes on its own.
    const before = provider.tokens()!;
    provider.saveTokens({ ...before, access_token: 'expired' });
    const again = await connect();
    assert.equal((await again.client.listTools()).tools.length, 4);
    assert.notEqual(provider.tokens()!.access_token, 'expired');
    assert.notEqual(provider.tokens()!.refresh_token, before.refresh_token);
    await again.client.close();

    console.log('MCP OAuth SDK-client smoke test passed');
  } finally {
    await app.close();
  }
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});
