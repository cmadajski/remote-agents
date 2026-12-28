// Loaded explicitly by the synthetic RPC child. No project filesystem, shell,
// service, or connection fallback: the inherited duplex pipe is the only route.
import { Socket } from 'node:net';
import { boundedText, parseRequest, toolNames } from './src/coding.ts';
import { jsonLines } from './src/jsonl.ts';

const maxFrame = 128 * 1024;
const path = { type: 'string', description: 'Relative project file path', minLength: 1, maxLength: 256 };
const tools = {
  project_read: {
    description: 'Read a UTF-8 project file (up to 16 KiB).',
    properties: { path },
  },
  project_write: {
    description: 'Replace or create a whole UTF-8 file (up to 16 KiB) in an existing project directory.',
    properties: { path, content: { type: 'string', maxLength: 16384 } },
  },
  project_test: {
    description: 'Run the fixed Python unittest suite. This must be the last tool of the run. ' +
      'After project_test answer in text or wait for a follow-up.',
    properties: {},
  },
};

export default function coding(pi) {
  const profile = process.env.RELAY_CODING_PROFILE;
  const names = toolNames(profile);
  const seen = new Set();
  let pipe;
  let pending;
  let tested = false;

  function close() {
    pipe?.destroy();
    pending?.reject(new Error('Project tool unavailable.'));
    pending = undefined;
  }
  const read = jsonLines(record => {
    if (!pending || record.type !== 'result' || record.id !== pending.id || Object.keys(record).length !== 4 ||
        typeof record.ok !== 'boolean' || !boundedText(record.text)) throw new Error();
    pending.resolve({ content: [{ type: 'text', text: record.text }], details: {}, isError: !record.ok });
    pending = undefined;
  }, maxFrame - 1);

  pi.on('session_start', (_event, ctx) => {
    const active = pi.getActiveTools();
    if (ctx.mode !== 'rpc' || pipe || active.length !== names.length || names.some(name => !active.includes(name))) {
      throw new Error('Unexpected project tool configuration.');
    }
    pipe = new Socket({ fd: 3, readable: true, writable: true });
    pipe.on('error', close);
    pipe.on('close', close);
    pipe.on('data', chunk => {
      const lf = chunk.indexOf(10);
      if (!pending || (lf !== -1 && lf !== chunk.length - 1)) return close();
      try { read(chunk); } catch { close(); }
    });
  });
  pi.on('session_shutdown', close);

  for (const name of names) {
    const { description, properties } = tools[name];
    pi.registerTool({
      name, label: name, description, promptSnippet: description, executionMode: 'sequential',
      parameters: { type: 'object', properties, required: Object.keys(properties), additionalProperties: false },
      async execute(id, args, signal) {
        try {
          if (!pipe?.writable || pending || tested || signal?.aborted || typeof id !== 'string' ||
              !/^[\w-]{1,256}$/.test(id) || seen.has(id)) throw new Error();
          const request = parseRequest(profile, { name, args });
          const frame = JSON.stringify({ type: 'call', id, request }) + '\n';
          if (Buffer.byteLength(frame) > maxFrame) throw new Error();
          seen.add(id);
          tested = name === 'project_test';
          signal?.addEventListener('abort', close, { once: true });
          return await new Promise((resolve, reject) => {
            pending = { id, resolve, reject };
            pipe.write(frame);
          });
        } catch {
          close();
          throw new Error('Project tool unavailable.');
        } finally {
          signal?.removeEventListener('abort', close);
        }
      },
    });
  }
}
