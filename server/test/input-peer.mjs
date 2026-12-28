// Adversarial offline RPC peer. Reuse Pi's private ID across all processes
// to make accidental cross-run/address-by-Pi-ID handling visible in tests.
import { jsonLines } from '../src/jsonl.ts';
const [, , sessionId, scenario] = process.argv;
const request = { type: 'extension_ui_request', id: 'd7464d59-8475-437f-80b6-d9a0d7e1cf91',
  method: 'confirm', title: 'Relay fixture', message: 'Show the synthetic station name?' };
const tool = { toolName: 'station_preview', toolCallId: 'call_station' };
const send = value => process.stdout.write(JSON.stringify(value) + '\n');
const settle = aborted => send({ type: 'agent_settled', aborted });
process.stdin.on('data', jsonLines(cmd => {
  const ok = data => send({ type: 'response', command: cmd.type, id: cmd.id, success: true, data });
  if (cmd.type === 'get_state') {
    ok({ sessionId, messageCount: 1, model: { provider: 'relay-fixture', id: 'stations' } });
  } else if (cmd.type === 'prompt') {
    if (scenario === 'early') return send(request);
    ok({ disposition: 'started' });
    if (scenario === 'outside') return send(request);
    send({ type: 'tool_execution_start', ...tool, args: scenario === 'args' ? { secret: 'not public' } : {} });
    const overrides = {
      id: { id: 'not public' }, title: { title: 'not public' }, message: { message: 'not public' },
      field: { timeout: 5000 }, method: { method: 'input' }, notification: { method: 'notify' },
      error: { type: 'extension_error' },
    };
    send({ ...request, ...overrides[scenario] });
    if (scenario === 'overlap') send(request);
    if (scenario === 'premature') settle(false);
  } else if (cmd.type === 'abort') {
    settle(true);
  } else if (cmd.type === 'extension_ui_response') {
    // Collect exact frames in the test harness only. Not part of public output.
    process.stderr.write(JSON.stringify(cmd) + '\n');
    if (scenario === 'lost' || cmd.cancelled) return process.stdin.destroy();
    if (scenario === 'again') return send(request);
    send({ type: 'tool_execution_end', ...tool, isError: false, result: 'not public' });
    send({ type: 'message_end', message: { role: 'assistant', stopReason: 'stop', content: [] } });
    settle(false);
  }
}));
