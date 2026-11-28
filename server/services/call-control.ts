import { AgentConfig, OutboundTask } from '../types/index.js';
import { callManager } from './call-manager.js';
import { callLog, CallRecord, CallStatus, TERMINAL_STATUSES } from './call-log.js';
import { createCall, endCall, twilioClient } from './twilio-client.js';
import { logger } from '../utils/logger.js';

/**
 * Starting, ending and refreshing calls. Shared by the HTTP routes the
 * management UI uses and by the MCP tools remote agents use.
 */

export class CallRequestError extends Error {
  constructor(
    message: string,
    public readonly code: 'VALIDATION_ERROR' | 'INVALID_PHONE'
  ) {
    super(message);
  }
}

// Basic check kept from the original route: digits, optional leading "+".
const PHONE_REGEX = /^\+?[1-9]\d{1,14}$/;

export async function startOutboundCall(input: {
  to: string;
  task: OutboundTask;
  agentConfig?: AgentConfig;
}): Promise<CallRecord> {
  const { to, task, agentConfig } = input;

  if (!to) {
    throw new CallRequestError('Missing required field: to', 'VALIDATION_ERROR');
  }
  if (!task || !task.type || !task.prompt) {
    throw new CallRequestError(
      'Missing required field: task (must include type and prompt)',
      'VALIDATION_ERROR'
    );
  }
  if (!PHONE_REGEX.test(to)) {
    throw new CallRequestError('Invalid phone number format', 'INVALID_PHONE');
  }

  const publicDomain = process.env.PUBLIC_DOMAIN;
  const protocol = publicDomain?.includes('localhost') ? 'http' : 'https';
  const callbackUrl = `${protocol}://${publicDomain}/twilio/incoming-call`;

  const call = await createCall({ to, url: callbackUrl, method: 'POST' });

  // The media stream reads the task and agent config from callManager.
  callManager.addCall({
    callSid: call.sid,
    to,
    task,
    agentConfig,
    startedAt: new Date(),
    status: 'initiated',
  });

  logger.info('Outbound call initiated', { callSid: call.sid, to, taskType: task.type });

  return callLog.start({ callSid: call.sid, to, task, agentConfig });
}

export async function terminateCall(callSid: string, reason: string): Promise<void> {
  await endCall(callSid);
  callManager.updateCallStatus(callSid, 'completed');
  callManager.removeCall(callSid);
  callLog.setStatus(callSid, 'completed', reason);
}

const TWILIO_STATUS: Record<string, CallStatus> = {
  queued: 'initiated',
  initiated: 'initiated',
  ringing: 'ringing',
  'in-progress': 'in-progress',
  completed: 'completed',
  busy: 'busy',
  'no-answer': 'no-answer',
  failed: 'failed',
  canceled: 'canceled',
};

const REFRESH_INTERVAL_MS = 3000;
const lastRefresh = new Map<string, number>();

/**
 * Ask Twilio for the call's real status. Without this, a call that is never
 * answered (busy, no answer, failed) would stay "initiated" forever, because
 * the media stream — our only other signal — never connects for it.
 */
export async function refreshCallStatus(callSid: string): Promise<void> {
  const record = callLog.get(callSid);
  if (!record || TERMINAL_STATUSES.has(record.status)) {
    lastRefresh.delete(callSid);
    return;
  }

  const now = Date.now();
  if (now - (lastRefresh.get(callSid) ?? 0) < REFRESH_INTERVAL_MS) return;
  lastRefresh.set(callSid, now);

  try {
    const call = await twilioClient().calls(callSid).fetch();
    const status = TWILIO_STATUS[call.status];
    if (status && status !== record.status) {
      callLog.setStatus(callSid, status);
    }
    if (status && TERMINAL_STATUSES.has(status)) lastRefresh.delete(callSid);
  } catch (error) {
    logger.warn('Could not refresh call status from Twilio', {
      callSid,
      error: error instanceof Error ? error.message : String(error),
    });
  }
}
