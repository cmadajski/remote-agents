import assert from 'node:assert/strict';
import { setTimeout as pause } from 'node:timers/promises';
import type { Agent } from '../src/domain.ts';
import { spec, type start } from './helpers.ts';

export const demo = { ...spec, projectId: 'input-demo', executionProfileId: 'fixture-confirm', prompt: 'API prompt only' };
export type Host = Awaited<ReturnType<typeof start>>;

export async function ask(host: Host, previous?: Agent) {
  const res = previous ? await host.post(`/${previous.id}/messages`, { prompt: demo.prompt }) : await host.post('', demo);
  assert.equal(res.statusCode, 202, res.payload);
  const agent = res.json<Agent>();
  const until = Date.now() + 15_000;
  let after = agent.latestSeq;
  while (Date.now() < until) {
    const events = await host.events(agent.id, after);
    for (const event of events) {
      assert.equal(event.runId, agent.runId);
      assert.equal(event.seq, ++after);
      if (event.type === 'input.requested') {
        const { requestId } = event.payload;
        const path = `/${agent.id}/inputs/${requestId}`;
        return { agent, event, path, body: { runId: agent.runId, decision: 'approve' as const } };
      }
      assert.notEqual(event.type, 'run.settled', JSON.stringify(events));
    }
    await pause(100);
  }
  throw new Error('Missing confirmation request.');
}
