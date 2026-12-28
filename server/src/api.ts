import { timingSafeEqual } from 'node:crypto';
import Fastify, { type FastifyRequest } from 'fastify';
import websocket from '@fastify/websocket';
import rateLimit from '@fastify/rate-limit';
import { type Config, digest, project, reviewProject } from './config.ts';
import type { ScriptedCoding } from './publication-demo.ts';
import type { Confirmation, Proposal } from './publication.ts';
import { dashboard } from './dashboard.ts';
import { ApiError, inputDecisions, reviewDecisions, uuid, type InputAnswer, type Launch, type ReviewRequest } from './domain.ts';
import type { ScriptedInput } from './input-fixture.ts';
import { changes, decide, demoEnabled } from './review-demo.ts';
import { rpcWorker } from './rpc.ts';
import { Store } from './store.ts';
import { subscribe } from './stream.ts';
import { Supervisor } from './supervisor.ts';

const base = '/api/v1';
const agentPath = base + '/agents/:id';
type Params = { id: string };
type Cursor = { after?: string };
type Subscription = { Querystring: Cursor & { agentId: string } };
const prompt = { type: 'string', minLength: 1, maxLength: 8000, pattern: '\\S' };
const field = { type: 'string', minLength: 1, maxLength: 256 };
const object = (properties: Record<string, unknown>, required = Object.keys(properties)) =>
  ({ type: 'object', properties, required, additionalProperties: false });
const number = { type: 'string', pattern: '^(0|[1-9][0-9]{0,8})$' };
const params = object({ id: field });
function key(req: FastifyRequest) {
  const value = req.headers['idempotency-key'];
  if (typeof value !== 'string' || !uuid.test(value)) throw new ApiError(400, 'invalid_key', 'UUID key required.');
  return value.toLowerCase();
}

export async function createServer(config: Config, mockDelay?: number, script?: ScriptedCoding | ScriptedInput) {
  const app = Fastify({
    bodyLimit: 64 * 1024, requestTimeout: 15_000, connectionTimeout: 30_000,
    ajv: { customOptions: { coerceTypes: false, removeAdditional: false } },
  });
  const batch = config.backend.adapter === 'mock' && config.backend.publicationFixture === true;
  const coding = script && 'registry' in script ? script : undefined;
  const input = script && 'start' in script ? script : undefined;
  if ((batch || script) && (config.backend.adapter !== 'mock' || (batch && script) || (coding && input) ||
      demoEnabled(config) || config.models.length !== 1 || config.models[0] !== 'mock/fixture')) {
    throw new Error('Incompatible fixture configuration.');
  }
  const store = new Store(config.root);
  const dialogs = input ? await import('./input-fixture.ts')
    .then(module => module.inputFixture(store, input))
    .catch(error => { store.close(); throw error; }) : undefined;
  const publication = batch || coding ? await import('./publication-demo.ts')
    .then(module => module.openPublicationDemo(config.root, store, mockDelay, coding))
    .catch(error => { store.close(); throw error; }) : undefined;
  const fixture = config.backend.adapter === 'pi' ? await config.backend.fixture?.(config.root)
    .catch(error => { store.close(); throw error; }) : undefined;
  const extra = publication ?? dialogs;
  const supervisor = new Supervisor(store, config, rpcWorker(config, mockDelay, fixture?.dir), mockDelay, extra);
  const demo = demoEnabled(config);
  await app.register(websocket, { options: { maxPayload: 1024, perMessageDeflate: false } });
  await app.register(rateLimit, { global: false });
  // Single owner behind a loopback proxy. Never take a rate-limit identity from forwarded headers.
  app.addHook('onRequest', app.rateLimit({ max: 240, timeWindow: '1 minute', keyGenerator: () => 'relay' }));
  app.addHook('onClose', async () => {
    try { await supervisor.shutdown(); }
    finally {
      try { await publication?.close(); }
      finally { store.close(); fixture?.close(); }
    }
  });
  app.addHook('onRequest', async (req, reply) => {
    reply.header('Cache-Control', 'no-store');
    const auth = req.headers.authorization ?? '';
    if (!auth.startsWith('Bearer ') || !timingSafeEqual(config.verifier, digest(auth.slice(7)))) {
      console.warn('Relay: authentication rejected');
      throw new ApiError(401, 'unauthorized', 'Invalid or missing credential.');
    }
    if (req.ws && req.routeOptions.url !== base + '/events') throw new ApiError(400, 'invalid', 'Invalid upgrade.');
  });
  app.setNotFoundHandler(() => { throw new ApiError(404, 'not_found', 'Route not found.'); });
  app.setErrorHandler((error, _req, reply) => {
    if (error instanceof ApiError) return reply.code(error.status).send({ code: error.code, message: error.message });
    const status = (error as { statusCode?: number }).statusCode;
    if (status === 429) return reply.code(429).send({ code: 'limited', message: 'Try again later.' });
    if (status && status >= 400 && status < 500) {
      return reply.code(status).send({ code: 'invalid', message: 'Invalid request.' });
    }
    console.error('Relay: internal request failure');
    return reply.code(500).send({ code: 'internal', message: 'Host error.' });
  });

  dashboard(app, store, config);
  app.get(base + '/health', async () => ({
    version: 1, adapter: config.backend.adapter,
    capabilities: ['scratch', 'replay', 'follow_up', 'cancel', 'history', 'host_metrics', ...(demo ? ['review_fixture'] : []),
      ...(extra ? [extra.capability] : [])],
  }));
  app.get(base + '/projects', async () => ({
    projects: demo ? [project, reviewProject] : extra ? [project, extra.project] : [project],
  }));
  app.get(base + '/models', async () => ({
    models: config.models.map(id => ({ id, name: config.backend.adapter === 'mock' ? 'Mock • test only'
      : fixture ? 'Pi • scripted test only' : id })),
  }));
  app.get<{ Querystring: { limit?: string; offset?: string } }>(base + '/agents', {
    schema: { querystring: object({ limit: { type: 'string', pattern: '^([1-9]|[1-4][0-9]|50)$' }, offset: number }, []) },
  }, async req => ({ agents: store.list(Number(req.query.limit ?? 50), Number(req.query.offset ?? 0)) }));
  app.post<{ Body: Launch }>(base + '/agents', {
    schema: { body: object({ projectId: field, modelId: field, executionProfileId: field, prompt,
      ...(demo || publication ? { environmentId: field } : {}) }, ['projectId', 'modelId', 'executionProfileId', 'prompt']) },
  }, async (req, reply) => reply.code(202).send(supervisor.submit(key(req), req.body)));
  app.get<{ Params: Params }>(agentPath, { schema: { params } }, async req => store.agent(req.params.id));
  app.post<{ Params: Params; Body: { prompt: string } }>(agentPath + '/messages', {
    schema: { params, body: object({ prompt }) },
  }, async (req, reply) => {
    const agent = store.agent(req.params.id);
    return reply.code(202).send(supervisor.submit(key(req), {
      projectId: agent.projectId, modelId: agent.modelId, executionProfileId: agent.executionProfileId,
      environmentId: agent.environmentId ?? undefined, prompt: req.body.prompt,
    }, agent));
  });
  app.post<{ Params: Params }>(agentPath + '/cancel', { schema: { params } }, async req => {
    if (req.body !== undefined) throw new ApiError(400, 'invalid', 'Unexpected request body.');
    const confirmed = req.headers['x-relay-run-id'];
    if (confirmed !== undefined && confirmed !== store.agent(req.params.id).runId) {
      throw new ApiError(409, 'stale_run', 'Run has changed. Refresh before stopping.');
    }
    return supervisor.cancel(req.params.id);
  });

  if (dialogs) {
    const identifier = { type: 'string', pattern: uuid.source };
    app.post<{ Params: Params & { requestId: string }; Body: InputAnswer }>(agentPath + '/inputs/:requestId', {
      schema: { params: object({ id: identifier, requestId: identifier }), querystring: object({}),
        body: object({ runId: identifier, decision: { enum: inputDecisions } }) },
    }, async (req, reply) => {
      dialogs.answer(req.params.id, req.params.requestId, key(req), req.body);
      return reply.code(204).send();
    });
  }

  if (demo) {
    const revision = { type: 'string', pattern: '^[0-9a-f]{64}$' };
    app.get<{ Params: Params; Querystring: { offset?: string; revision?: string } }>(agentPath + '/changes', {
      schema: { params, querystring: object({ offset: number, revision }, []) },
    }, async req => changes(store, req.params.id, Number(req.query.offset ?? 0), req.query.revision));
    app.post<{ Params: Params; Body: ReviewRequest }>(agentPath + '/review', {
      schema: { params, querystring: object({}), body: object({
        runId: { type: 'string', pattern: uuid.source }, revision, decision: { enum: reviewDecisions },
        commitMessage: { type: 'string', maxLength: 1024 },
      }) },
    }, async req => decide(store, req.params.id, key(req), req.body));
  }

  if (publication) {
    const path = agentPath + '/publication';
    const proposal = {
      runId: { type: 'string', pattern: uuid.source },
      action: { enum: ['keep_working', 'commit_only', 'commit_and_push', 'push_existing'] },
      message: { type: 'string', maxLength: 1024 },
    };
    const schema = { params, querystring: object({}) };
    app.get<{ Params: Params }>(path, { schema }, async req => publication.status(req.params.id));
    app.post<{ Params: Params; Body: Proposal & { runId: string } }>(path + '/preview', {
      schema: { ...schema, body: object(proposal) },
    }, async req => publication.preview(req.params.id, req.body));
    app.post<{ Params: Params; Body: Confirmation & { runId: string } }>(path + '/confirm', {
      schema: { ...schema, body: object({ ...proposal, revision: { type: 'string', pattern: '^[0-9a-f]{64}$' } }) },
    }, async req => publication.confirm(req.params.id, key(req), req.body));
  }

  function cursor(id: string, query: Cursor) {
    const after = Number(query.after ?? 0);
    const { latestSeq } = store.agent(id);
    if (after > latestSeq) throw new ApiError(409, 'reset', 'Cursor ahead of host. Reload from zero.');
    return { latestSeq, after };
  }
  app.get<{ Params: Params; Querystring: Cursor }>(agentPath + '/events', {
    schema: { params, querystring: object({ after: number }, []) },
  }, async req => {
    const { latestSeq, after } = cursor(req.params.id, req.query);
    return { latestSeq, events: store.events(req.params.id, after) };
  });
  app.get<Subscription>(base + '/events', {
    websocket: true,
    schema: { querystring: object({ agentId: field, after: number }, ['agentId']) },
    preValidation: async req => {
      if (!req.ws) throw new ApiError(400, 'invalid', 'Expected WebSocket upgrade.');
      if (app.websocketServer.clients.size >= 8) throw new ApiError(429, 'limited', 'Too many streams.');
    },
    preHandler: async req => { cursor(req.query.agentId, req.query); },
  }, (socket, req) => subscribe(socket, store, req.query.agentId, Number(req.query.after ?? 0)));
  return app;
}
