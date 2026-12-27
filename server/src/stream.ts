import { WebSocket } from 'ws';
import type { Store } from './store.ts';

// History and live delivery share one SQLite cursor. A slow reader only holds one in-flight
// record, never an unbounded in-memory queue, and cannot backpressure the worker.
export function subscribe(socket: WebSocket, store: Store, id: string, after: number) {
  let cursor = after;
  let sending = false;
  let alive = true;
  const heartbeat = setInterval(() => {
    if (!alive || socket.readyState !== WebSocket.OPEN) return socket.terminate();
    alive = false;
    socket.ping();
  }, 20_000);
  socket.on('pong', () => { alive = true; });
  socket.on('message', () => socket.close(1008, 'Read-only stream'));
  socket.on('close', () => {
    clearInterval(heartbeat);
    store.changes.off(id, pump);
  });
  function pump() {
    if (sending || socket.readyState !== WebSocket.OPEN) return;
    const event = store.events(id, cursor, 1)[0];
    if (!event) return;
    sending = true;
    socket.send(JSON.stringify(event), error => {
      if (error) return socket.terminate();
      cursor = event.seq;
      sending = false;
      setImmediate(pump);
    });
  }
  store.changes.on(id, pump);
  pump();
}
