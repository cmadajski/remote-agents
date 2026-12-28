// Only for the offline station pipe. Each OPEN owns both halves of one
// Fastify-injected duplex. DRAIN consumes WebSocket messages, never REST rows.
import type { FastifyInstance } from 'fastify';
import type { WebSocket } from 'ws';

export function inputStreams(app: FastifyInstance, maxFrames = 32) {
  const active = new Map<number, { frames: string[]; close: () => void }>();
  let last = 0;

  async function open(id: number, path: string, authorization: string) {
    if (!Number.isSafeInteger(id) || id <= last || !path.startsWith('/api/v1/events?')) {
      throw new Error('Invalid stream request.');
    }
    last = id;
    if (active.size >= 8) return 429;
    const frames: string[] = [];
    let bytes = 0;
    let client: WebSocket | undefined;
    let server: WebSocket | undefined;
    let closed = false;
    function close() {
      if (closed) return;
      closed = true;
      active.delete(id);
      frames.length = 0;
      client?.terminate();
      server?.terminate();
    }
    // The test process has no listener and handles exactly one command at a
    // time. Capture only this upgrade's peer, never terminate another socket.
    const connected = (peer: WebSocket) => { server = peer; };
    app.websocketServer.once('connection', connected);
    try {
      await app.injectWS(path, { headers: { authorization } }, {
        onInit(socket) {
          socket.on('error', close);
          socket.on('close', close);
          // Install before upgrade: SQLite backfill can start immediately.
          socket.on('message', (data, binary) => {
            if (closed) return;
            const text = data.toString();
            if (!frames.length) bytes = 0;
            bytes += Buffer.byteLength(text);
            if (binary || frames.length >= maxFrames || bytes > 512 * 1024) return close();
            frames.push(text);
          });
        },
        onOpen(socket) { client = socket; },
      });
      if (!client || !server || closed) {
        close();
        return 503;
      }
      active.set(id, { frames, close });
      return 101;
    } catch (error) {
      close();
      const status = error instanceof Error && /^Unexpected server response: (\d{3})$/.exec(error.message);
      if (status) return Number(status[1]);
      throw error;
    } finally {
      app.websocketServer.off('connection', connected);
    }
  }

  return {
    open,
    drain(id: number) { return active.get(id)?.frames.splice(0); },
    close(id: number) { active.get(id)?.close(); },
    shutdown() { for (const stream of active.values()) stream.close(); },
  };
}
