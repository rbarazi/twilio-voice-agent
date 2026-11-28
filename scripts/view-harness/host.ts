/**
 * A minimal MCP Apps host for the call monitor, for working on the view
 * without Claude or ChatGPT. It speaks the real protocol through the SDK's
 * AppBridge and answers the view's tool calls with a scripted call.
 *
 *   npm run mcp:view     then open the printed URL
 *
 * Query parameters: scenario = answered | noanswer | frozen | error,
 * theme = light | dark.
 *
 * For automated checks the page exposes `window.harness`: which tools the
 * view called, how often it hung up, and what it told the model.
 */
import { AppBridge, PostMessageTransport } from '@modelcontextprotocol/ext-apps/app-bridge';
import type { CallToolResult } from '@modelcontextprotocol/sdk/types.js';
import type { CallSnapshot } from '../../server/mcp/server.js';

const params = new URLSearchParams(location.search);
const theme = params.get('theme') === 'dark' ? 'dark' : 'light';
const scenario = params.get('scenario') ?? 'answered';

const harness = {
  ready: false,
  toolCalls: [] as string[],
  endCalls: 0,
  modelContext: null as unknown,
};
(window as unknown as { harness: typeof harness }).harness = harness;

const started = Date.now();
const at = (ms: number) => new Date(started + ms).toISOString();

const call = {
  callSid: 'CA3f9c1e7a52b04d6e8f10a2b3c4d5e6f7',
  direction: 'outbound',
  to: '+14165550142',
  taskType: 'custom',
  prompt:
    'You are calling Bayview Dental on behalf of Sam Okafor to move a cleaning from ' +
    'Tuesday 3pm to any afternoon next week. Confirm the new date and time.',
  startedAt: at(0),
  toolCalls: [],
} satisfies Partial<CallSnapshot>;

// The fourth line carries markup on purpose: the view must show it as text.
const script: [CallSnapshot['transcript'][number]['role'], string][] = [
  ['assistant', 'Hello, this is an AI assistant calling on behalf of Sam Okafor about a cleaning appointment.'],
  ['callee', 'Sure, what can I do for you?'],
  ['assistant', 'Sam has a cleaning on Tuesday at 3pm and would like to move it to an afternoon next week.'],
  ['callee', 'We have Thursday the 10th at 2:30. <b>Does that work?</b>'],
  ['assistant', 'Thursday the 10th at 2:30 works. Thank you, goodbye.'],
];

// Each poll from the view advances the scripted call by one step.
let step = scenario === 'frozen' ? 3 : 0;
let hungUp = false;

function snapshot(): CallSnapshot {
  if (scenario === 'noanswer') {
    return step < 2
      ? { ...call, status: 'ringing', active: true, transcript: [] }
      : { ...call, status: 'no-answer', active: false, endedAt: at(9000), transcript: [] };
  }

  const spoken = Math.min(script.length, step);
  const done = hungUp || step > script.length;
  return {
    ...call,
    status: step === 0 ? 'ringing' : done ? 'completed' : 'in-progress',
    active: !done,
    answeredAt: step > 0 ? at(1000) : undefined,
    endedAt: done ? at(38000) : undefined,
    durationSeconds: step > 0 ? 37 : undefined,
    endReason: done ? (hungUp ? 'Ended on request' : 'Appointment moved') : undefined,
    transcript: script
      .slice(0, spoken)
      .map(([role, text], index) => ({ role, text, at: at(2000 + index * 3000) })),
  };
}

function result(data: CallSnapshot): CallToolResult {
  return { content: [{ type: 'text', text: `Call ${data.callSid}: ${data.status}` }], structuredContent: data };
}

async function main() {
  const html = await (await fetch('view.html')).text();
  const iframe = document.getElementById('app') as HTMLIFrameElement;
  if (theme === 'dark') document.body.classList.add('dark');

  const bridge = new AppBridge(
    null,
    { name: 'call-monitor-harness', version: '0.0.0' },
    { serverTools: {}, updateModelContext: { text: {} } },
    { hostContext: { theme } }
  );

  bridge.onsizechange = ({ height }) => {
    if (height) iframe.style.height = `${height}px`;
  };

  bridge.oncalltool = async ({ name }) => {
    harness.toolCalls.push(name);
    if (name === 'end_call') {
      harness.endCalls++;
      hungUp = true;
    } else if (scenario !== 'frozen') {
      step++;
    }
    return result(snapshot());
  };

  bridge.onupdatemodelcontext = async (context) => {
    harness.modelContext = context;
    return {};
  };

  bridge.oninitialized = async () => {
    await bridge.sendToolInput({ arguments: { to: call.to, prompt: call.prompt } });
    if (scenario === 'error') {
      await bridge.sendToolResult({
        content: [{ type: 'text', text: 'The call could not be started: Twilio rejected the number.' }],
        isError: true,
      });
    } else {
      await bridge.sendToolResult(result(snapshot()));
    }
    harness.ready = true;
  };

  // Listen before the view loads, or its ui/initialize request is missed.
  const view = iframe.contentWindow as Window;
  await bridge.connect(new PostMessageTransport(view, view));
  iframe.srcdoc = html;
}

void main();
