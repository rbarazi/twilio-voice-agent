import { AgentConfig, OutboundTask } from '../types/index.js';

/**
 * In-memory record of recent calls: status, transcript and tool calls.
 *
 * `callManager` only tracks calls while they are live and drops them when the
 * media stream stops. Remote callers (the MCP tools and the MCP App view) need
 * to read a call's outcome after it has ended, so this log keeps the last
 * `MAX_RECORDS` calls. Like `callManager`, it is lost on restart.
 */

export type CallStatus =
  | 'initiated'
  | 'ringing'
  | 'in-progress'
  | 'completed'
  | 'busy'
  | 'no-answer'
  | 'failed'
  | 'canceled';

export const TERMINAL_STATUSES: ReadonlySet<CallStatus> = new Set<CallStatus>([
  'completed',
  'busy',
  'no-answer',
  'failed',
  'canceled',
]);

export interface TranscriptEntry {
  role: 'assistant' | 'callee';
  text: string;
  at: string;
}

export interface ToolCallEntry {
  name: string;
  arguments: Record<string, unknown>;
  at: string;
}

export interface CallRecord {
  callSid: string;
  direction: 'outbound' | 'inbound';
  to?: string;
  task?: OutboundTask;
  agentConfig?: AgentConfig;
  status: CallStatus;
  startedAt: string;
  answeredAt?: string;
  endedAt?: string;
  endReason?: string;
  transcript: TranscriptEntry[];
  toolCalls: ToolCallEntry[];
}

export interface CallEvent {
  type: string;
  callSid?: string | null;
  data: {
    text?: unknown;
    name?: unknown;
    arguments?: Record<string, unknown>;
    reason?: unknown;
    [key: string]: unknown;
  };
}

const MAX_RECORDS = 100;

type Listener = (record: CallRecord) => void;

class CallLog {
  private records = new Map<string, CallRecord>();
  private listeners = new Map<string, Set<Listener>>();

  /** Register a call we just placed. */
  start(input: {
    callSid: string;
    to: string;
    task: OutboundTask;
    agentConfig?: AgentConfig;
  }): CallRecord {
    const record: CallRecord = {
      ...input,
      direction: 'outbound',
      status: 'initiated',
      startedAt: new Date().toISOString(),
      transcript: [],
      toolCalls: [],
    };
    this.put(record);
    return record;
  }

  get(callSid: string): CallRecord | undefined {
    return this.records.get(callSid);
  }

  /** Most recent first. */
  list(limit = 20): CallRecord[] {
    return Array.from(this.records.values()).reverse().slice(0, limit);
  }

  /** Fold one of the events `broadcastEvent` sends to the UI into the log. */
  recordEvent(event: CallEvent): void {
    if (!event.callSid) return;
    const record = this.records.get(event.callSid) ?? this.adopt(event.callSid);
    const at = new Date().toISOString();

    switch (event.type) {
      case 'call.started':
        // Fires again when the stream reconnects after DTMF.
        if (!TERMINAL_STATUSES.has(record.status)) {
          record.status = 'in-progress';
          record.answeredAt ??= at;
        }
        break;
      case 'transcript.ai':
        if (event.data?.text) {
          record.transcript.push({ role: 'assistant', text: String(event.data.text), at });
        }
        break;
      case 'transcript.user':
        if (event.data?.text) {
          record.transcript.push({ role: 'callee', text: String(event.data.text), at });
        }
        break;
      case 'tool.called':
        record.toolCalls.push({
          name: String(event.data?.name ?? 'unknown'),
          arguments: event.data?.arguments ?? {},
          at,
        });
        break;
      case 'call.ending':
        record.endReason = String(event.data?.reason ?? 'Agent ended the call');
        break;
      case 'call.ended':
        this.setStatus(event.callSid, 'completed');
        return;
      default:
        return;
    }
    this.notify(record);
  }

  setStatus(callSid: string, status: CallStatus, endReason?: string): void {
    const record = this.records.get(callSid);
    // A finished call stays finished: late events must not reopen it.
    if (!record || TERMINAL_STATUSES.has(record.status)) return;
    record.status = status;
    if (status === 'in-progress') record.answeredAt ??= new Date().toISOString();
    if (TERMINAL_STATUSES.has(status)) {
      record.endedAt = new Date().toISOString();
      if (endReason) record.endReason ??= endReason;
    }
    this.notify(record);
  }

  /**
   * Resolve when the call reaches a terminal status, or after `timeoutMs`.
   * Resolves with the latest record either way.
   */
  waitForEnd(callSid: string, timeoutMs: number): Promise<CallRecord | undefined> {
    const record = this.records.get(callSid);
    if (!record || TERMINAL_STATUSES.has(record.status) || timeoutMs <= 0) {
      return Promise.resolve(record);
    }
    return new Promise((resolve) => {
      const listeners = this.listeners.get(callSid) ?? new Set<Listener>();
      this.listeners.set(callSid, listeners);
      const finish = () => {
        clearTimeout(timer);
        listeners.delete(listener);
        if (listeners.size === 0) this.listeners.delete(callSid);
        resolve(this.records.get(callSid));
      };
      const listener: Listener = (updated) => {
        if (TERMINAL_STATUSES.has(updated.status)) finish();
      };
      const timer = setTimeout(finish, timeoutMs);
      listeners.add(listener);
    });
  }

  /** A call we did not place through `start` (an inbound call). */
  private adopt(callSid: string): CallRecord {
    const record: CallRecord = {
      callSid,
      direction: 'inbound',
      status: 'in-progress',
      startedAt: new Date().toISOString(),
      transcript: [],
      toolCalls: [],
    };
    this.put(record);
    return record;
  }

  private put(record: CallRecord): void {
    this.records.set(record.callSid, record);
    while (this.records.size > MAX_RECORDS) {
      const oldest = this.records.keys().next().value;
      if (oldest === undefined) break;
      this.records.delete(oldest);
    }
  }

  private notify(record: CallRecord): void {
    this.listeners.get(record.callSid)?.forEach((listener) => listener(record));
  }
}

export const callLog = new CallLog();
