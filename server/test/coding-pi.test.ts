// Stub only the Pi CLI. Exercise the actual extension and Node's inherited
// duplex fd; no HTTP provider, workspace, container or installed Pi required.
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { existsSync, mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { test, type TestContext } from 'node:test';
import { setTimeout as pause } from 'node:timers/promises';
import { codingPi } from '../src/coding-pi.ts';
import type { Dispatch, Profile } from '../src/coding.ts';
import type { Activity } from '../src/domain.ts';
import { fixtureModel } from '../src/pi-fixture.ts';
import { temporary } from './helpers.ts';

const peer = String.raw`
import assert from 'node:assert/strict';
import { readdirSync, writeSync } from 'node:fs';
import { createInterface } from 'node:readline';
const arg = key => process.argv[process.argv.indexOf(key) + 1];
const send = value => process.stdout.write(JSON.stringify(value) + '\n');
const tools = {}, hooks = {};
const { default: coding } = await import(arg('--extension'));
coding({ registerTool: tool => { tools[tool.name] = tool; }, on: (key, fn) => { hooks[key] = fn; },
  getActiveTools: () => arg('--tools').split(',') });
assert.deepEqual(Object.keys(tools), arg('--tools').split(','));
assert.deepEqual(readdirSync('.'), []);
for (const tool of Object.values(tools)) assert.equal(tool.executionMode, 'sequential');
const call = { name: 'project_read', args: { path: 'private.py' } };
async function run(toolCallId, {name: toolName, args}) {
  send({ type: 'tool_execution_start', toolName, toolCallId, args });
  const result = await tools[toolName].execute(toolCallId, args);
  assert.equal(result.content[0].text, 'private result\u2028🌍');
  send({ type: 'tool_execution_end', toolName, toolCallId, result, isError: result.isError });
}
for await (const line of createInterface({ input: process.stdin })) {
  const { type, id, message } = JSON.parse(line);
  const ok = data => send({type:'response', command:type, id, success:true, data});
  if (type === 'get_state') {
    ok({ sessionId: arg('--session-id'), model: {provider:arg('--provider'), id:arg('--model')} });
  } else if (type === 'abort') {
    send({type:'agent_settled',aborted:true});
  } else {
    ok({disposition:'started'});
    if (message.startsWith('wire:')) {
      const frame = JSON.stringify({type:'call',id:'a',request:call}) + '\n';
      const bad = {'wire:large':'x'.repeat(128*1024), 'wire:overlap':frame+frame, 'wire:invalid':'{}\n'}[message];
      writeSync(3, bad ?? frame);
      if (bad) continue;
      send({type:'tool_execution_start', toolCallId:'a', toolName:call.name,
        args:message === 'wire:mismatch' ? {path:'other.py'} : call.args});
      if (message === 'wire:exit') setTimeout(() => process.exit(1), 50);
      continue;
    }
    hooks.session_start({}, {mode:'rpc'});
    await run('a', message === 'after-test' ? {name:'project_test',args:{}} : call);
    if (message !== 'read') await run(message === 'repeat' ? 'a' : 'b', call);
    send({type:'message_end',message:{role:'assistant',stopReason:'stop',content:[]}});
    send({type:'agent_settled',aborted:false});
  }
}
hooks.session_shutdown();
`;

function setup(t: TestContext, dispatch: Dispatch, profile: Profile = 'read-only') {
  const root = temporary(t);
  const cli = join(root, 'peer.mjs');
  const config = join(root, 'config');
  mkdirSync(config, { mode: 0o700 });
  writeFileSync(cli, `#!${process.execPath}\n${peer}`, { mode: 0o700 });
  const worker = codingPi(root, cli, config, profile, dispatch);
  const controller = new AbortController();
  const events: Activity[] = [];
  const run = (prompt: string) => worker({ id: randomUUID(), modelId: fixtureModel, prompt, requireHistory: false,
    signal: controller.signal, running() {}, emit: event => events.push(event) });
  return { root, run, controller, events };
}
const result = { ok: false, text: 'private result\u2028🌍' };

test('private Pi tool errors only publish status; no scratch workspace or tool data', async t => {
  const { root, run, events } = setup(t, async () => result);
  assert.equal((await run('read')).state, 'succeeded');
  assert.equal(existsSync(join(root, 'workspaces')), false);
  assert.ok(events.some(e => e.type === 'tool.finished' && e.payload.status === 'error'));
  assert.doesNotMatch(JSON.stringify(events), /private/);
});

test('private Pi wire rejects malformed, mismatched, overlapping and oversized calls before dispatch', async t => {
  let calls = 0;
  const { run } = setup(t, async () => { calls++; return result; });
  for (const name of ['invalid', 'mismatch', 'overlap', 'large']) {
    assert.equal((await run('wire:' + name)).state, 'failed');
  }
  assert.equal(calls, 0);
});

test('private Pi refuses duplicate IDs and attempts after project_test', async t => {
  let calls = 0;
  const { run } = setup(t, async () => { calls++; return result; }, 'project-write');
  for (const name of ['repeat', 'after-test']) assert.equal((await run(name)).state, 'failed');
  assert.equal(calls, 2);
});

for (const reason of ['exit', 'abort']) {
  test(`private Pi waits for in-flight dispatch on child ${reason}`, { timeout: 5000 }, async t => {
    const started = Promise.withResolvers<void>();
    const finish = Promise.withResolvers<void>();
    const { run, controller } = setup(t, async () => { started.resolve(); await finish.promise; return result; });
    let settled = false;
    const outcome = run('wire:' + reason).finally(() => { settled = true; });
    await started.promise;
    if (reason === 'abort') controller.abort();
    await pause(150);
    assert.equal(settled, false);
    finish.resolve();
    const { state } = await outcome;
    if (reason === 'abort') assert.equal(state, 'cancelled');
    else assert.notEqual(state, 'succeeded');
  });
}
