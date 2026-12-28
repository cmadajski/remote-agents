export type Terminal = 'succeeded' | 'failed' | 'cancelled' | 'interrupted';
export type State = 'queued' | 'starting' | 'running' | 'cancel_requested' | Terminal;
export interface Agent {
  id: string;
  projectId: string;
  executionProfileId: string;
  environmentId: string | null;
  modelId: string;
  title: string;
  runId: string;
  state: State;
  latestSeq: number;
  createdAt: string;
  updatedAt: string;
}
export interface Launch {
  projectId: string;
  modelId: string;
  prompt: string;
  executionProfileId: string;
  environmentId?: string;
}
export const reviewDecisions = ['approve', 'reject', 'request_changes', 'keep_working'] as const;
export interface ReviewRequest {
  runId: string;
  revision: string;
  decision: typeof reviewDecisions[number];
  commitMessage: string;
}
export interface ReviewReceipt extends ReviewRequest {
  agentId: string;
  recordedAt: string;
}
export type Activity =
  | { type: 'message.delta'; payload: { text: string } }
  | { type: 'message.completed'; payload: { role: 'assistant' | 'user'; text: string } }
  | { type: 'tool.started'; payload: { name: string; toolCallId: string } }
  | { type: 'tool.finished'; payload: { name: string; toolCallId: string; status: 'success' | 'error' } };
export const inputDecisions = ['approve', 'deny'] as const;
export interface InputAnswer { runId: string; decision: typeof inputDecisions[number] }
export type Entry = Activity
  | { type: 'input.requested'; payload: { requestId: string; action: 'preview_station'; expiresAt: string } }
  | { type: 'input.resolved'; payload: { requestId: string; resolution: InputAnswer['decision'] | 'expired' | 'cancelled' | 'interrupted' } }
  | { type: 'error'; payload: { message: string } }
  | { type: 'state.changed'; payload: { state: State } }
  | { type: 'run.settled'; payload: { state: Terminal } };
export type RelayEvent = Entry & {
  schemaVersion: 1; agentId: string; runId: string; seq: number; timestamp: string;
};
export interface Outcome { state: Terminal; message?: string }

export class ApiError extends Error {
  status: number;
  code: string;
  constructor(status: number, code: string, message: string) {
    super(message);
    this.status = status;
    this.code = code;
  }
}
export const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
