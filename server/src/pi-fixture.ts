// A scripted OpenAI-compatible endpoint for testing *real* Pi RPC without inference.
// Not a proxy: the only operation is to ask for the fixed tool, then report its result.
import { randomBytes, randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { createServer, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import { join } from 'node:path';
import { setTimeout as pause } from 'node:timers/promises';

export const fixtureModel = 'relay-fixture/stations';
export interface Completion {
  model: string;
  messages: { role: string; content: unknown }[];
  tools: { function: { name: string } }[];
}

async function reply(data: Completion, res: ServerResponse) {
  if (data.model !== 'stations' || data.tools?.length !== 1 || data.tools[0]?.function.name !== 'fixture_read') {
    throw new Error('Unexpected model or tools');
  }
  const last = data.messages.at(-1);
  if (last?.role !== 'user' && last?.role !== 'tool') throw new Error('Unexpected turn');
  const result = JSON.stringify(last.content);
  if (last.role === 'tool' && !result.includes('The next stop after River is Summit.')) {
    throw new Error('Missing scratch result');
  }
  res.writeHead(200, { 'Content-Type': 'text/event-stream' });
  const send = (delta: object, finish_reason: string | null = null) => res.write(`data: ${JSON.stringify({
    id: 'local', model: 'stations', object: 'chat.completion.chunk', created: 1,
    choices: [{ index: 0, delta, finish_reason }],
  })}\n\n`);
  send({ role: 'assistant' });
  if (last.role === 'user') {
    if (result.includes('/wait')) {
      send({ content: 'Scripted Pi test: waiting for Stop.' });
      return; // Pi closes the stream on abort.
    }
    send({ tool_calls: [{ index: 0, id: `call_${randomUUID()}`, type: 'function',
      function: { name: 'fixture_read', arguments: '{}' } }] });
    send({}, 'tool_calls');
  } else {
    const turn = data.messages.filter(m => m.role === 'user').length;
    for (const content of [`Scripted Pi test · turn ${turn}. `, 'Orchard → ', 'River → ', 'Summit.']) {
      if (res.destroyed) return;
      send({ content });
      await pause(450);
    }
    send({}, 'stop');
  }
  res.end('data: [DONE]\n\n');
}

export function startFixture(root: string, observe?: (request: Completion) => void) {
  return scriptedProvider(root, (request, response) => {
    observe?.(request);
    return reply(request, response);
  });
}

// Shared loopback transport for explicit, fixed synthetic scripts only. The
// daemon always uses the scratch script above, never a client-selected one.
export async function scriptedProvider(root: string, respond: (request: Completion, response: ServerResponse) => Promise<void>) {
  const apiKey = randomBytes(32).toString('hex');
  const provider = createServer({ requestTimeout: 10000 }, async (req, res) => {
    if (req.method !== 'POST' || req.url !== '/v1/chat/completions' || req.headers.authorization !== `Bearer ${apiKey}`) {
      res.writeHead(401).end();
      return;
    }
    try {
      const chunks: Buffer[] = [];
      let size = 0;
      for await (const chunk of req) {
        size += chunk.length;
        if (size > 1024 * 1024) throw new Error('Oversized request');
        chunks.push(chunk);
      }
      const data: Completion = JSON.parse(Buffer.concat(chunks).toString());
      await respond(data, res);
    } catch {
      if (!res.headersSent) res.writeHead(400).end();
      else res.destroy();
    }
  });
  const dir = mkdtempSync(join(root, 'fixture-config-'));
  function close() {
    provider.close();
    provider.closeAllConnections();
    rmSync(dir, { recursive: true, force: true });
  }
  try {
    provider.listen(0, '127.0.0.1');
    await once(provider, 'listening');
    const { port } = provider.address() as AddressInfo;
    writeFileSync(join(dir, 'models.json'), JSON.stringify({ providers: {
      'relay-fixture': { baseUrl: `http://127.0.0.1:${port}/v1`, api: 'openai-completions', apiKey,
        models: [{ id: 'stations' }] },
    } }), { mode: 0o600, flag: 'wx' });
    return { dir, close };
  } catch (error) {
    close();
    throw error;
  }
}
