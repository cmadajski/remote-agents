import assert from 'node:assert/strict';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { userInfo } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { allowedModelId, config, digest, isTaggedOllamaModel } from '../src/config.ts';
import { startFixture } from '../src/pi-fixture.ts';
import { temporary, token } from './helpers.ts';

test('exact Ollama tags do not permit thinking suffixes, other providers or model lists', () => {
  assert.ok(allowedModelId('example/chat-v1'));
  assert.ok(allowedModelId('ollama/llama3.1:latest'));
  assert.ok(isTaggedOllamaModel('ollama/test:8b-instruct-q4_0'));
  assert.equal(isTaggedOllamaModel('ollama/untagged'), false);
  for (const id of ['ollama/model:high', 'ollama/model:latest:low', 'ollama/model:cloud', 'ollama/m:8b-cloud',
    'ollama/*:latest', 'ollama/../x:tag', 'ollama/m:tag,ollama/n:tag', 'other/model:latest', 'mock/model',
    'relay-fixture/stations', 'ollama/!cmd:tag']) assert.equal(allowedModelId(id), false, id);
});

test('scripted and live Pi both require the dedicated account', t => {
  if (userInfo().username === 'relay' && process.getuid!() !== 0) return t.skip('already the service account');
  const root = temporary(t);
  writeFileSync(join(root, 'token.sha256'), digest(token));
  const saved = process.env;
  try {
    process.env = { RELAY_STATE_DIR: root };
    assert.equal(config().backend.adapter, 'mock');
    for (const mode of ['pi', 'pi-fixture']) {
      process.env.RELAY_ADAPTER = mode;
      assert.throws(config, /dedicated non-root relay/);
    }
    assert.ok(!existsSync(join(root, 'pi-fixture')));
  } finally { process.env = saved; }
});

test('scripted model is private, loopback-only and rejects unexpected inputs', async t => {
  const fixture = await startFixture(temporary(t));
  t.after(() => fixture.close());
  const { baseUrl, apiKey } = JSON.parse(readFileSync(join(fixture.dir, 'models.json'), 'utf8')).providers['relay-fixture'];
  assert.match(baseUrl, /^http:\/\/127\.0\.0\.1:\d+\/v1$/);
  const url = baseUrl + '/chat/completions';
  const post = (body: string, key = apiKey) => fetch(url, { method: 'POST', headers: { authorization: `Bearer ${key}` }, body });
  assert.equal((await post('{}', 'wrong')).status, 401);
  assert.equal((await post('{')).status, 400);
  const request = { model: 'stations', messages: [{ role: 'user', content: 'test' }], tools: [{ function: { name: 'bash' } }] };
  assert.equal((await post(JSON.stringify(request))).status, 400);
  request.tools = [{ function: { name: 'fixture_read' } }];
  assert.equal((await post(JSON.stringify(request))).status, 200);
  request.messages = [{ role: 'tool', content: 'not the fixture' }];
  assert.equal((await post(JSON.stringify(request))).status, 400);
});
