// Host policy for the synthetic coding proof. A model can select only a tool
// and its arguments, never an agent, container, mount, profile or command.
import { isRecord } from './jsonl.ts';

export type Profile = 'read-only' | 'project-write';
export type ToolRequest =
  | { name: 'project_read'; args: { path: string } }
  | { name: 'project_write'; args: { path: string; content: string } }
  | { name: 'project_test'; args: Record<string, never> };
export type ToolResult = { ok: boolean; text: string };
export type Dispatch = (request: unknown) => Promise<ToolResult>;

export function toolNames(profile: Profile): string[] {
  if (profile === 'read-only') return ['project_read'];
  if (profile === 'project-write') return ['project_read', 'project_write', 'project_test'];
  throw new Error('Unknown coding profile.');
}

export function boundedText(value: unknown): value is string {
  return typeof value === 'string' && Buffer.byteLength(value) <= 16384 && !value.includes('\0') &&
    Buffer.from(value).toString() === value;
}

export function parseRequest(profile: Profile, value: unknown): ToolRequest {
  if (!isRecord(value) || Object.keys(value).length !== 2 || !isRecord(value.args) ||
      typeof value.name !== 'string' || !toolNames(profile).includes(value.name)) throw new Error('Tool not allowed.');
  const { args, name } = value;
  const count = Object.keys(args).length;
  if (name === 'project_test' && !count) return { name, args: {} };
  const { path, content } = args;
  if (typeof path !== 'string' || path.length > 256) throw new Error('Invalid tool path.');
  const parts = path.split('/');
  if (parts.length > 16 || !parts.every(p => /^[A-Za-z0-9_][A-Za-z0-9_.-]{0,254}$/.test(p))) {
    throw new Error('Invalid tool path.');
  }
  if (name === 'project_read' && count === 1) return { name, args: { path } };
  if (name === 'project_write' && count === 2 && boundedText(content)) return { name, args: { path, content } };
  throw new Error('Invalid tool arguments.');
}
