import { mkdtempSync, rmSync } from 'node:fs';
import { randomUUID } from 'node:crypto';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { TestContext } from 'node:test';
import { setTimeout as pause } from 'node:timers/promises';
import { createServer } from '../src/api.ts';
import { type Config, digest } from '../src/config.ts';
import type { Agent, Launch, RelayEvent, State } from '../src/domain.ts';
import type { ScriptedInput } from '../src/input-fixture.ts';

export function temporary(t: TestContext) {
  const root = mkdtempSync(join(tmpdir(), 'relay-test-'));
  t.after(() => rmSync(root, { force: true, recursive: true }));
  return root;
}
export const token = randomUUID();
export const headers = { authorization: `Bearer ${token}` };
export const spec: Launch = { projectId: 'scratch', executionProfileId: 'scratch', modelId: 'mock/fixture', prompt: 'Read stations' };
export function mock(root: string): Config {
  return { root, backend: { adapter: 'mock' }, verifier: digest(token), models: [spec.modelId], concurrency: 2 };
}
export async function start(t: TestContext, config = mock(temporary(t)), delay = 10, input?: ScriptedInput) {
  const app = await createServer(config, delay, input);
  t.after(async () => { await app.close(); });
  const post = (path: string, payload?: object, key: string = randomUUID()) => app.inject({
    method: 'POST', url: '/api/v1/agents' + path, headers: { ...headers, 'idempotency-key': key }, payload,
  });
  const get = (path: string) => app.inject({ method: 'GET', url: '/api/v1' + path, headers });
  async function launch(prompt = spec.prompt) {
    const r = await post('', { ...spec, modelId: config.models[0], prompt });
    if (r.statusCode !== 202) throw new Error(r.payload);
    return r.json<Agent>();
  }
  async function events(id: string, after = 0) {
    return (await get(`/agents/${id}/events?after=${after}`)).json<{ events: RelayEvent[]; latestSeq: number }>().events;
  }
  async function waitFor(id: string, state: State, timeout = 5000) {
    const until = Date.now() + timeout;
    do {
      const agent = (await get(`/agents/${id}`)).json<Agent>();
      if (agent.state === state) return agent;
      if (['succeeded', 'cancelled', 'failed', 'interrupted'].includes(agent.state)) break;
      await pause(40);
    } while (Date.now() < until);
    throw new Error(`Expected ${state}: ${JSON.stringify(await events(id))}`);
  }
  return { app, launch, events, get, post, waitFor, config };
}
