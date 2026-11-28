import { build } from 'esbuild';
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import path from 'node:path';

/**
 * Builds the MCP App view into one self-contained HTML document.
 *
 * Hosts render `ui://` resources in a sandboxed iframe whose default CSP blocks
 * external scripts and styles, so the view's script is bundled and inlined.
 * The bundle is built on first use and cached; there is no separate build step.
 */

// Resolved from the working directory, like the npm scripts that start the server.
const APP_DIR = path.resolve(process.cwd(), 'server/mcp/app');

const SOURCES = ['call-app.html', 'call-app.css', 'call-app.ts'];

/**
 * Fingerprint of the view's source, used in its `ui://` URI. Hosts cache a view
 * by URI, so editing the view must change the URI or they keep the old one.
 * The ext-apps version is included because it is bundled into the view.
 */
export const CALL_APP_VERSION = fingerprint();

function fingerprint(): string {
  const hash = createHash('sha256');
  for (const name of SOURCES) hash.update(readFileSync(path.join(APP_DIR, name)));
  hash.update(
    readFileSync(
      path.resolve(process.cwd(), 'node_modules/@modelcontextprotocol/ext-apps/package.json')
    )
  );
  return hash.digest('hex').slice(0, 10);
}

let cached: Promise<string> | null = null;

export function renderCallAppHtml(): Promise<string> {
  cached ??= bundle().catch((error) => {
    cached = null; // Let the next request retry.
    throw error;
  });
  return cached;
}

async function bundle(): Promise<string> {
  const [template, css, result] = await Promise.all([
    readFile(path.join(APP_DIR, 'call-app.html'), 'utf8'),
    readFile(path.join(APP_DIR, 'call-app.css'), 'utf8'),
    build({
      entryPoints: [path.join(APP_DIR, 'call-app.ts')],
      bundle: true,
      write: false,
      format: 'iife',
      platform: 'browser',
      target: 'es2020',
      minify: true,
      legalComments: 'none',
    }),
  ]);

  // "</script" inside the bundle would end the inline script early.
  const script = result.outputFiles[0].text.replace(/<\/script/gi, '<\\/script');

  // Function replacements: "$&" and friends in the bundle must stay literal.
  return template
    .replace('/*__CALL_APP_CSS__*/', () => css)
    .replace('/*__CALL_APP_JS__*/', () => script);
}
