import { createHash, timingSafeEqual } from 'node:crypto';
import { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js';
import { createMcpServer } from '../mcp/server.js';
import { logger } from '../utils/logger.js';

/**
 * MCP endpoint (Streamable HTTP, stateless) at /twilio/mcp.
 *
 * This endpoint can place real phone calls, so it is closed unless
 * MCP_AUTH_TOKEN is set, and every request must present that token:
 *
 *   - `Authorization: Bearer <token>` on /twilio/mcp, for clients that can
 *     send headers (Claude Code, the Claude and OpenAI APIs, Agentify); or
 *   - as the last path segment, /twilio/mcp/<token>, for connector forms that
 *     only take a URL (Claude and ChatGPT custom connectors with "no auth").
 *
 * The path form puts the secret in a URL, so treat that URL as a password.
 */

const MIN_TOKEN_LENGTH = 24;

function digest(value: string): Buffer {
  return createHash('sha256').update(value).digest();
}

function tokenMatches(presented: string | undefined, expected: string): boolean {
  if (!presented) return false;
  // Compare digests so length differences do not leak through timing.
  return timingSafeEqual(digest(presented), digest(expected));
}

function rpcError(reply: FastifyReply, status: number, message: string) {
  return reply.code(status).send({
    jsonrpc: '2.0',
    error: { code: -32000, message },
    id: null,
  });
}

export async function mcpRoutes(fastify: FastifyInstance) {
  const expected = process.env.MCP_AUTH_TOKEN?.trim();

  if (!expected) {
    logger.warn('MCP endpoint disabled: set MCP_AUTH_TOKEN to enable /twilio/mcp');
  } else if (expected.length < MIN_TOKEN_LENGTH) {
    logger.error(
      `MCP endpoint disabled: MCP_AUTH_TOKEN must be at least ${MIN_TOKEN_LENGTH} characters`
    );
  } else {
    logger.info('MCP endpoint enabled at /twilio/mcp');
  }

  const enabled = Boolean(expected && expected.length >= MIN_TOKEN_LENGTH);

  const handle = async (
    request: FastifyRequest<{ Params: { token?: string } }>,
    reply: FastifyReply
  ) => {
    if (!enabled || !expected) {
      return rpcError(reply, 503, 'The MCP endpoint is not enabled on this server.');
    }

    const header = request.headers.authorization;
    const bearer = header?.startsWith('Bearer ') ? header.slice(7).trim() : undefined;
    if (!tokenMatches(bearer ?? request.params.token, expected)) {
      reply.header('WWW-Authenticate', 'Bearer');
      return rpcError(reply, 401, 'Unauthorized');
    }

    // Stateless: every request is a complete exchange, so there is no stream
    // to open (GET) and no session to close (DELETE).
    if (request.method !== 'POST') {
      reply.header('Allow', 'POST');
      return rpcError(reply, 405, 'Method not allowed.');
    }

    const server = createMcpServer();
    const transport = new StreamableHTTPServerTransport({
      sessionIdGenerator: undefined,
      enableJsonResponse: true,
    });

    // The transport writes to the raw response, so carry over what Fastify
    // plugins (CORS) already set and take the reply out of Fastify's hands.
    for (const [name, value] of Object.entries(reply.getHeaders())) {
      if (value !== undefined) reply.raw.setHeader(name, value);
    }
    reply.hijack();
    reply.raw.on('close', () => {
      void transport.close();
      void server.close();
    });

    try {
      await server.connect(transport);
      await transport.handleRequest(request.raw, reply.raw, request.body);
    } catch (error) {
      logger.error('MCP request failed', {
        error: error instanceof Error ? error.message : String(error),
      });
      if (!reply.raw.headersSent) {
        reply.raw.writeHead(500, { 'Content-Type': 'application/json' });
        reply.raw.end(
          JSON.stringify({
            jsonrpc: '2.0',
            error: { code: -32603, message: 'Internal server error' },
            id: null,
          })
        );
      }
    }
  };

  for (const url of ['/twilio/mcp', '/twilio/mcp/:token']) {
    fastify.route({ method: ['GET', 'POST', 'DELETE'], url, handler: handle });
  }
}
