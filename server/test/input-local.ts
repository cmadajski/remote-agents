import assert from 'node:assert/strict';
import { test } from 'node:test';
import { mock, start, temporary } from './helpers.ts';
import { inputScript } from './input-script.ts';
import { ask } from './input.ts';

test('Pi confirm: real RPC returns the explicit preview or withholding to the scripted provider', { timeout: 60_000 }, async t => {
  const root = temporary(t);
  const fixture = await inputScript(root, process.env.RELAY_TEST_PI ?? '');
  t.after(fixture.close);
  const host = await start(t, mock(root), 10, fixture.script);
  const first = await ask(host);
  assert.equal(fixture.received.length, 0);
  assert.equal((await host.post(first.path, first.body)).statusCode, 204);
  await host.waitFor(first.agent.id, 'succeeded', 10_000);
  const next = await ask(host, first.agent);
  assert.equal((await host.post(next.path, { ...next.body, decision: 'deny' })).statusCode, 204);
  await host.waitFor(next.agent.id, 'succeeded', 10_000);
  fixture.verify();
  const stopped = await ask(host, next.agent);
  await host.post(`/${stopped.agent.id}/cancel`);
  await host.waitFor(stopped.agent.id, 'cancelled');
  assert.equal((await host.post(stopped.path, stopped.body)).statusCode, 409);
  fixture.verify();
});
