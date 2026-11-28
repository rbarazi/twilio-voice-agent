/**
 * Serves the call monitor inside a minimal MCP Apps host. See
 * scripts/view-harness/host.ts.
 *
 *   npm run mcp:view
 */
import { build } from 'esbuild';
import { readFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import path from 'node:path';
import { renderCallAppHtml } from '../server/mcp/view.js';

const DIR = path.resolve(process.cwd(), 'scripts/view-harness');
const PORT = Number(process.env.VIEW_HARNESS_PORT ?? 5175);

async function main() {
  const host = await build({
    entryPoints: [path.join(DIR, 'host.ts')],
    bundle: true,
    write: false,
    format: 'iife',
    platform: 'browser',
  });

  const routes: Record<string, () => Promise<[string, string]>> = {
    '/': async () => ['text/html; charset=utf-8', await readFile(path.join(DIR, 'index.html'), 'utf8')],
    '/host.js': async () => ['text/javascript; charset=utf-8', host.outputFiles[0].text],
    '/view.html': async () => ['text/html; charset=utf-8', await renderCallAppHtml()],
  };

  createServer(async (request, response) => {
    const route = routes[new URL(request.url ?? '/', 'http://localhost').pathname];
    if (!route) {
      response.writeHead(404).end('Not found');
      return;
    }
    const [type, body] = await route();
    response.writeHead(200, { 'Content-Type': type, 'Cache-Control': 'no-store' }).end(body);
  }).listen(PORT, () => {
    console.log(`Call monitor harness: http://localhost:${PORT}/`);
  });
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});
