import { createServer } from './api.ts';
import { config } from './config.ts';

process.umask(0o077);
const demo = process.argv[2] === '--review-fixture';
const settings = config(demo);
const app = await createServer(settings);
const address = await app.listen({ host: '127.0.0.1', port: 8080 });
const mode = settings.backend.adapter === 'pi' && settings.backend.fixture ? 'pi-fixture' : settings.backend.adapter;
console.log(`Relay v1 (${mode}, ${demo ? 'synthetic review fixture + scratch' : 'scratch only'}) listening at ${address}`);
for (const signal of ['SIGINT', 'SIGTERM']) process.once(signal, () => void app.close());
