/**
 * Offline check of the MCP server: no Twilio or OpenAI calls are made.
 *
 *   npm run mcp:smoke
 *
 * Connects an in-memory MCP client, checks the MCP Apps metadata (spec
 * 2026-01-26), reads the bundled view, and replays a call through the log.
 */
import assert from 'node:assert/strict';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { RESOURCE_MIME_TYPE } from '@modelcontextprotocol/ext-apps/server';
import { CALL_APP_URI, createMcpServer } from '../server/mcp/server.js';
import { callLog } from '../server/services/call-log.js';
import { callBudget } from '../server/mcp/call-budget.js';
import type { CallSnapshot } from '../server/mcp/server.js';

async function main() {
  const server = createMcpServer();
  const client = new Client({ name: 'smoke', version: '0.0.0' });
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  await Promise.all([server.connect(serverTransport), client.connect(clientTransport)]);

  // Tools and their UI link.
  const { tools } = await client.listTools();
  assert.deepEqual(tools.map((tool) => tool.name).sort(), [
    'end_call',
    'get_call',
    'list_calls',
    'place_call',
  ]);
  const placeCall = tools.find((tool) => tool.name === 'place_call')!;
  const ui = placeCall._meta?.ui as { resourceUri?: string; visibility?: string[] };
  assert.equal(ui.resourceUri, CALL_APP_URI);
  assert.deepEqual(ui.visibility, ['model', 'app']);
  assert.equal(placeCall._meta?.['openai/outputTemplate'], CALL_APP_URI);
  assert.ok(placeCall.outputSchema, 'place_call declares an output schema');
  assert.match(CALL_APP_URI, /^ui:\/\/twilio-voice\/call-monitor-[0-9a-f]{10}\.html$/, 'view URI is versioned');
  // The view calls these itself, which ChatGPT only allows when marked.
  for (const name of ['place_call', 'get_call', 'end_call']) {
    const tool = tools.find((candidate) => candidate.name === name)!;
    assert.equal(tool._meta?.['openai/widgetAccessible'], true, `${name} is widget-accessible`);
  }

  // The view resource.
  const { resources } = await client.listResources();
  const listed = resources.find((resource) => resource.uri === CALL_APP_URI);
  assert.equal(listed?.mimeType, RESOURCE_MIME_TYPE);
  const { contents } = await client.readResource({ uri: CALL_APP_URI });
  const view = contents[0] as { mimeType?: string; text?: string };
  assert.equal(view.mimeType, RESOURCE_MIME_TYPE);
  assert.ok(view.text?.includes('ui/initialize'), 'view bundles the MCP Apps client');
  assert.ok(!/<script[^>]+src=/.test(view.text!), 'view loads no external scripts');
  assert.ok(!view.text!.includes('__CALL_APP_'), 'view placeholders were filled');
  // A host holding an older tool list still gets the view.
  for (const earlier of ['ui://twilio-voice/call-monitor.html', 'ui://twilio-voice/call-monitor-0000000000.html']) {
    const legacy = (await client.readResource({ uri: earlier })).contents[0] as { mimeType?: string; text?: string };
    assert.equal(legacy.mimeType, RESOURCE_MIME_TYPE);
    assert.equal(legacy.text, view.text);
  }

  // Input validation happens before anything reaches Twilio.
  const bad = await client.callTool({
    name: 'place_call',
    arguments: { to: '4165551234', prompt: 'Confirm the Tuesday appointment.' },
  });
  assert.equal(bad.isError, true);

  // The daily limit refuses before Twilio is reached, and failed calls do not
  // use it up (Twilio is unreachable here, so every attempt fails).
  const attempt = () =>
    client.callTool({
      name: 'place_call',
      arguments: { to: '+14165551234', prompt: 'Confirm the Tuesday appointment.' },
    });
  const textOf = (result: Awaited<ReturnType<typeof attempt>>) =>
    (result.content as { text: string }[])[0].text;
  process.env.MCP_DAILY_CALL_LIMIT = '2';
  callBudget.reset();
  for (let i = 0; i < 3; i++) assert.match(textOf(await attempt()), /could not be started/);
  callBudget.take();
  callBudget.take();
  assert.match(textOf(await attempt()), /daily limit of 2 calls/);
  callBudget.reset();
  delete process.env.MCP_DAILY_CALL_LIMIT;

  // Replay a call through the log, as the media stream would.
  const callSid = 'CA00000000000000000000000000000000';
  callLog.start({
    callSid,
    to: '+14165551234',
    task: { type: 'custom', prompt: 'Confirm the Tuesday appointment.' },
  });
  callLog.recordEvent({ type: 'call.started', callSid, data: {} });
  callLog.recordEvent({ type: 'transcript.ai', callSid, data: { text: 'Hello, this is an AI assistant.' } });
  callLog.recordEvent({ type: 'transcript.user', callSid, data: { text: 'Yes, Tuesday works.' } });

  const waiting = client.callTool({ name: 'get_call', arguments: { call_sid: callSid, wait_seconds: 5 } });
  setTimeout(() => {
    callLog.recordEvent({ type: 'call.ending', callSid, data: { reason: 'Confirmed' } });
    callLog.recordEvent({ type: 'call.ended', callSid, data: {} });
  }, 200);
  const started = Date.now();
  const ended = await waiting;
  assert.ok(Date.now() - started < 4000, 'get_call returns as soon as the call ends');
  const snapshot = ended.structuredContent as CallSnapshot;
  assert.equal(snapshot.status, 'completed');
  assert.equal(snapshot.active, false);
  assert.equal(snapshot.endReason, 'Confirmed');
  assert.equal(snapshot.transcript.length, 2);
  assert.equal(snapshot.transcript[1].role, 'callee');

  // A finished call is not hung up again, and late events do not reopen it.
  const hungUp = await client.callTool({ name: 'end_call', arguments: { call_sid: callSid } });
  assert.equal(hungUp.isError, undefined);
  callLog.recordEvent({ type: 'call.started', callSid, data: {} });
  assert.equal(callLog.get(callSid)?.status, 'completed');

  const list = await client.callTool({ name: 'list_calls', arguments: {} });
  assert.equal((list.structuredContent as { calls: { callSid: string }[] }).calls[0].callSid, callSid);

  const missing = await client.callTool({ name: 'get_call', arguments: { call_sid: 'CAmissing' } });
  assert.equal(missing.isError, true);

  await client.close();
  console.log('MCP smoke test passed');
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});
