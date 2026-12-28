import { createServer } from './api.ts';
import { publicationConfig } from './config.ts';

process.umask(0o077);
const app = await createServer(publicationConfig());
const address = await app.listen({ host: '127.0.0.1', port: 8080 });
console.log(`Relay v1 (mock, disposable local Git publication + scratch) listening at ${address}`);
for (const signal of ['SIGINT', 'SIGTERM']) process.once(signal, () => void app.close());
