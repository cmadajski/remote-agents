import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { toolNames, type Profile } from '../src/coding.ts';
import { scriptedProvider } from '../src/pi-fixture.ts';
import { read, write, suite, reopen } from './coding-fixture.ts';

type Step = typeof read | typeof write | typeof suite;

// Only predetermined tool calls, in order. Assert actual responses and the
// expected conversation at the provider boundary, not assistant claims.
export async function codingScript(home: string, profile: Profile, tools: Step[], turn: number,
    firstPrompt: string, lastPrompt: string, tests: 'passed' | 'failed' = 'passed') {
  const expected = new Map([[read, '21'], [write, 'written'], [suite, tests], [reopen, 'answer = 2 * 21']]);
  const calls = [...tools];
  let previous: Step | undefined;
  let done = false;
  const provider = await scriptedProvider(home, async ({ model, messages, tools }, res) => {
    assert.ok(!done);
    assert.equal(model, 'stations');
    assert.deepEqual(tools.map(t => t.function.name).sort(), toolNames(profile).sort());
    const prompts = messages.filter(m => m.role === 'user');
    assert.equal(prompts.length, turn);
    assert.ok(JSON.stringify(prompts[0]!.content).includes(firstPrompt));
    assert.ok(JSON.stringify(prompts.at(-1)!.content).includes(lastPrompt));
    assert.equal(messages.at(-1)?.role, previous ? 'tool' : 'user');
    if (previous) assert.ok(JSON.stringify(messages.at(-1)!.content).includes(expected.get(previous)!));
    const next = calls.shift();
    previous = next;
    res.writeHead(200, { 'Content-Type': 'text/event-stream' });
    function send(delta: object, finish_reason: string | null = null) {
      res.write(`data: ${JSON.stringify({ id: 'local', object: 'chat.completion.chunk', model, created: 1,
        choices: [{ index: 0, delta, finish_reason }] })}\n\n`);
    }
    send({ role: 'assistant' });
    if (next) {
      send({ tool_calls: [{ index: 0, id: `call_${randomUUID()}`, type: 'function',
        function: { name: next.name, arguments: JSON.stringify(next.args) } }] });
      send({}, 'tool_calls');
    } else {
      send({ content: 'Synthetic turn complete.' });
      send({}, 'stop');
      done = true;
    }
    res.end('data: [DONE]\n\n');
  });
  return { ...provider, verify() { assert.ok(done && !calls.length, 'Script did not finish.'); } };
}
