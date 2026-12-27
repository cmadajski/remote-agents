// Provision the transient unit's fresh Pi directory, never the operator's configuration.
import { mkdirSync, writeFileSync } from 'node:fs';
import { request } from 'node:http';
import { join } from 'node:path';
import { isTaggedOllamaModel, privateDir } from '../server/src/config.ts';
import { isRecord } from '../server/src/jsonl.ts';

const endpoint = 'http://127.0.0.1:11434';

// Only read metadata. No redirects, model pulls, chat/completion requests or inherited client credentials.
async function metadata(path: '/api/tags' | '/api/show', model?: string) {
  const body = model ? JSON.stringify({ model }) : undefined;
  const response = await new Promise<import('node:http').IncomingMessage>((resolve, reject) => {
    const req = request(endpoint + path, {
      method: body ? 'POST' : 'GET', agent: false, signal: AbortSignal.timeout(5000),
      headers: body ? { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(body) } : {},
    }, resolve);
    req.on('error', reject);
    req.end(body);
  });
  if (response.statusCode !== 200) {
    response.destroy();
    throw new Error('Ollama metadata unavailable.');
  }
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of response) {
    size += chunk.length;
    if (size > 4 * 1024 * 1024) throw new Error('Oversized Ollama metadata.');
    chunks.push(chunk);
  }
  const data: unknown = JSON.parse(Buffer.concat(chunks).toString());
  if (!isRecord(data)) throw new Error('Invalid Ollama metadata.');
  return data;
}

export async function prepareOllama(root: string, id: string) {
  if (!isTaggedOllamaModel(id)) throw new Error('Expected one explicit local Ollama model:tag.');
  const model = id.slice('ollama/'.length);
  const { models } = await metadata('/api/tags');
  const matches = Array.isArray(models) ? models.filter(isRecord).filter(m => m.name === model) : [];
  const tag = matches[0];
  if (matches.length !== 1 || !tag || tag.model !== model || typeof tag.size !== 'number' || tag.size <= 0 ||
      tag.remote_host || tag.remote_model) throw new Error('Expected one installed, local model.');
  const info = await metadata('/api/show', model);
  const caps = info.capabilities;
  if (info.remote_host || info.remote_model || !Array.isArray(caps) || !caps.includes('completion') ||
      !caps.includes('tools') || caps.includes('thinking')) throw new Error('Expected local non-thinking tool support.');

  const pi = join(privateDir(root), 'pi');
  mkdirSync(pi, { mode: 0o700 }); // fail rather than reuse existing settings, hooks or credentials
  const write = (file: string, value: object) => writeFileSync(join(pi, file), JSON.stringify(value), { flag: 'wx', mode: 0o600 });
  write('models.json', { providers: { ollama: {
    baseUrl: `${endpoint}/v1`, api: 'openai-completions', apiKey: 'ollama', // Ollama ignores this fixed placeholder
    models: [{ id: model, reasoning: false, maxTokens: 512, compat: { maxTokensField: 'max_tokens' } }],
  } } });
  write('settings.json', { compaction: { enabled: false }, retry: { enabled: false } });
}

if (import.meta.main) {
  const root = '/run/relay-pi-smoke';
  if (process.env.RELAY_STATE_DIR !== root || process.env.RELAY_ADAPTER !== 'pi' || process.env.HOME !== root) {
    throw new Error('Only for the transient Relay smoke unit.');
  }
  try {
    await prepareOllama(root, process.env.RELAY_MODELS ?? '');
    console.log('Relay: local Ollama metadata verified, waiting for an explicit launch.');
  } catch {
    console.error('Relay: Ollama preflight failed. Check local tag, tool support, loopback listener and fresh state.');
    process.exitCode = 1;
  }
}
