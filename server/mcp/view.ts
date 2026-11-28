import { build } from 'esbuild';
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
