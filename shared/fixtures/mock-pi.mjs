// An offline Pi RPC peer for the app and tests. Never loads Pi or forwards a prompt.
import { jsonLines } from '../../server/src/jsonl.ts';
const [, , id, modelId, delayText] = process.argv;
const delay = Number(delayText);
const send = record => process.stdout.write(JSON.stringify(record) + '\n');
const tool = { toolName: 'fixture_read', toolCallId: 'fixture-1' };
const timers = [];
const later = (n, fn) => timers.push(setTimeout(fn, delay * n));
process.stderr.write('fixture diagnostic (not protocol output)\n');
process.stdin.on('data', jsonLines(cmd => {
  const ok = data => send({ type: 'response', id: cmd.id, command: cmd.type, success: true, data });
  if (cmd.type === 'get_state') {
    ok({ sessionId: id, model: { provider: 'mock', id: modelId } });
  } else if (cmd.type === 'abort') {
    timers.forEach(clearTimeout);
    send({ type: 'agent_settled', aborted: true });
    ok();
  } else if (cmd.type === 'prompt') {
    if (cmd.message === '/wrong-id') return send({ type: 'response', id: 'other', command: 'prompt', success: true });
    if (cmd.message === '/handled') return ok({ disposition: 'handled' });
    if (cmd.message !== '/fast') ok({ disposition: 'started' });
    send({ type: 'agent_start' });
    if (cmd.message === '/exit') process.exit(1);
    if (cmd.message === '/wait') return;
    if (cmd.message === '/invalid') return process.stdout.write('{bad json}\n');
    if (cmd.message === '/input') return send({ type: 'extension_ui_request', id: 'dialog', method: 'confirm' });
    send({ type: 'message_update', assistantMessageEvent: { type: 'thinking_delta', delta: 'not public' } });
    later(1, () => send({ type: 'tool_execution_start', ...tool, args: { secret: 'not public' } }));
    later(2, () => send({ type: 'tool_execution_end', ...tool, isError: false }));
    const parts = ['Mock agent: ', 'next after River ', 'is Summit.'];
    parts.forEach((delta, i) => later(3 + i, () => send({
      type: 'message_update', assistantMessageEvent: { type: 'text_delta', delta },
    })));
    later(6, () => {
      send({ type: 'message_end', message: {
        role: 'assistant', stopReason: cmd.message === '/error' ? 'error' : 'stop',
        content: [{ type: 'thinking', thinking: 'not public' }, { type: 'text', text: parts.join('') }],
      } });
      send({ type: 'agent_end', willRetry: false });
    });
    later(7, () => {
      send({ type: 'agent_settled', aborted: false });
      if (cmd.message === '/fast') ok({ disposition: 'started' });
    });
  }
}));
