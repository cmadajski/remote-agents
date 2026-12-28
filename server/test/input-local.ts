// Optional Pi 1.9.0 RPC check. Only a fixed loopback script, no inference.
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { isAbsolute, join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { checkPiVersion, privateDir, workerEnv } from '../src/config.ts';
import { scriptedProvider } from '../src/pi-fixture.ts';
import { mock, start, temporary } from './helpers.ts';
import { ask, demo } from './input.ts';

test('Pi confirm: real RPC returns the explicit preview or withholding to the scripted provider', { timeout: 60_000 }, async t => {
  const executable = process.env.RELAY_TEST_PI ?? '';
  assert.ok(isAbsolute(executable), 'Set RELAY_TEST_PI to the absolute path of Pi 1.9.0');
  const root = temporary(t);
  const home = privateDir(join(root, 'home'));
  checkPiVersion(executable, home);
  const received: string[] = [];
  const provider = await scriptedProvider(home, async ({ model, tools, messages }, res) => {
    assert.equal(model, 'stations');
    assert.deepEqual(tools.map(tool => tool.function.name), ['station_preview']);
    assert.ok(!JSON.stringify(messages).includes(demo.prompt));
    assert.equal(messages.filter(m => m.role === 'user').length, received.length + 1);
    const last = messages.at(-1)!;
    const text = JSON.stringify(last.content);
    if (last.role === 'tool') {
      assert.match(text, /Summit|Withheld/);
      received.push(text);
    } else {
      assert.equal(last.role, 'user');
      assert.ok(text.includes('Preview the synthetic station.'));
    }
    res.writeHead(200, { 'Content-Type': 'text/event-stream' });
    function send(delta: object, finish_reason: string | null = null) {
      res.write(`data: ${JSON.stringify({ id: 'local', object: 'chat.completion.chunk', model, created: 1,
        choices: [{ index: 0, delta, finish_reason }] })}\n\n`);
    }
    send({ role: 'assistant' });
    if (last.role === 'tool') {
      send({ content: 'Station test complete.' });
      send({}, 'stop');
    } else {
      send({ tool_calls: [{ index: 0, id: `call_${randomUUID()}`, type: 'function',
        function: { name: 'station_preview', arguments: '{}' } }] });
      send({}, 'tool_calls');
    }
    res.end('data: [DONE]\n\n');
  });
  t.after(provider.close);
  const host = await start(t, mock(root), 10, {
    start: ({ id }) => spawn(executable, [
      '--mode', 'rpc', '--offline', '--agent-dir', provider.dir, '--provider', 'relay-fixture', '--model', 'stations',
      '--session-dir', privateDir(join(home, 'sessions', id)), '--session-id', id,
      '--no-approve', '--no-extensions', '--no-mcp', '--no-skills', '--no-context-files', '--no-prompt-templates',
      '--no-themes', '--no-builtin-tools', '--tools', 'station_preview',
      '--extension', fileURLToPath(new URL('./input-tool.mjs', import.meta.url)),
    ], { cwd: privateDir(join(home, 'empty')), detached: true, stdio: 'pipe', env: workerEnv(home) }),
  });
  const first = await ask(host);
  assert.equal(received.length, 0);
  assert.equal((await host.post(first.path, first.body)).statusCode, 204);
  await host.waitFor(first.agent.id, 'succeeded', 10_000);
  const next = await ask(host, first.agent);
  assert.equal((await host.post(next.path, { ...next.body, decision: 'deny' })).statusCode, 204);
  await host.waitFor(next.agent.id, 'succeeded', 10_000);
  assert.equal(received.length, 2);
  assert.match(received[0]!, /Summit/);
  assert.match(received[1]!, /Withheld/);
  assert.doesNotMatch(received[1]!, /Summit/);
  const stopped = await ask(host, next.agent);
  await host.post(`/${stopped.agent.id}/cancel`);
  await host.waitFor(stopped.agent.id, 'cancelled');
  assert.equal((await host.post(stopped.path, stopped.body)).statusCode, 409);
  assert.equal(received.length, 2);
});
