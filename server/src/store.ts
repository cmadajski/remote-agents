import { randomUUID } from 'node:crypto';
import { EventEmitter } from 'node:events';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { inputProject } from './config.ts';
import {
  ApiError, type Agent, type Entry, type InputAnswer, type Launch, type Outcome, type RelayEvent, type ReviewReceipt, type State, type Terminal,
} from './domain.ts';

const snapshot = 'SELECT a.*, r.state FROM agents a JOIN runs r ON a.runId = r.id';
const now = () => new Date().toISOString();

export interface HistoryRun {
  id: string;
  agentId: string;
  projectId: string;
  modelId: string;
  title: string;
  state: Terminal;
  createdAt: string;
  startedAt: string | null;
  endedAt: string;
}
const maxRowId = 9223372036854775807n;

function runTitle(message: string | null) {
  const text = message && JSON.parse(message).text;
  if (typeof text !== 'string') return 'Untitled run';
  const line = text.trim().split(/[\r\n\u0085\u2028\u2029]/u, 1)[0]!;
  const clean = line.replace(/[\s\p{Cc}\p{Cf}\p{Cs}]+/gu, ' ').trim();
  return Array.from(clean).slice(0, 80).join('').trimEnd() || 'Untitled run';
}

export class Store {
  private db: DatabaseSync;
  readonly changes = new EventEmitter();

  constructor(root: string) {
    const db = this.db = new DatabaseSync(join(root, 'relay.sqlite'));
    try {
      // Single supervisor only: acquire the database before reconciling previous runs.
      db.exec('PRAGMA locking_mode=EXCLUSIVE; PRAGMA journal_mode=WAL; PRAGMA foreign_keys=ON; BEGIN EXCLUSIVE; COMMIT');
      const version = db.prepare('PRAGMA user_version').get()!.user_version;
      const migrations = ['001.sql', '002.sql'];
      if (typeof version !== 'number' || version < 0 || version > migrations.length) {
        throw new Error('Unsupported database version.');
      }
      for (const name of migrations.slice(version)) db.exec(readFileSync(new URL(name, import.meta.url), 'utf8'));
      const lost = db.prepare('SELECT agentId FROM runs WHERE endedAt IS NULL').all();
      for (const { agentId } of lost) this.settle(String(agentId), {
        state: 'interrupted', message: 'Host restarted. Check prior work before starting another task.',
      });
    } catch (error) {
      db.close();
      throw error;
    }
  }

  close() { this.db.close(); }

  agent(id: string): Agent {
    const row = this.db.prepare(`${snapshot} WHERE a.id = ?`).get(id);
    if (!row) throw new ApiError(404, 'not_found', 'Agent not found.');
    return row as unknown as Agent;
  }

  hasSucceeded(id: string) {
    return !!this.db.prepare("SELECT 1 FROM runs WHERE agentId=? AND state='succeeded' LIMIT 1").get(id);
  }

  list(limit: number, offset: number) {
    return this.db.prepare(`${snapshot} ORDER BY a.createdAt DESC, a.rowid DESC LIMIT ? OFFSET ?`).all(limit, offset);
  }

  history(limit: number, before?: bigint, state?: Terminal, projectId?: string) {
    if (before !== undefined && (before < 1n || before > maxRowId)) {
      throw new ApiError(400, 'invalid', 'Invalid history cursor.');
    }
    // Run insertion order, not mutable agent state or potentially tied wall-clock times.
    // Keep rowids exact even beyond Number.MAX_SAFE_INTEGER. Fetch one extra to detect EOF.
    const through = before === undefined ? maxRowId : before - 1n;
    const rows = this.db.prepare(`SELECT CAST(r.rowid AS TEXT) AS cursor, r.id, r.agentId,
        a.projectId, a.modelId, r.state, r.createdAt, r.startedAt, r.endedAt,
        (SELECT e.payload FROM events e WHERE e.agentId=r.agentId AND e.runId=r.id
          AND e.type='message.completed' AND json_extract(e.payload,'$.role')='user'
          ORDER BY e.seq LIMIT 1) AS message
      FROM runs r JOIN agents a ON a.id=r.agentId
      WHERE r.rowid <= ? AND r.endedAt IS NOT NULL
        AND r.state IN ('succeeded','failed','cancelled','interrupted')
        AND (? IS NULL OR r.state=?) AND (? IS NULL OR a.projectId=?)
      ORDER BY r.rowid DESC LIMIT ?`)
      .all(through, state ?? null, state ?? null, projectId ?? null, projectId ?? null, limit + 1) as unknown as
        (Omit<HistoryRun, 'title'> & { cursor: string; message: string | null })[];
    const runs = rows.slice(0, limit).map(({ cursor, message, ...run }) => ({ ...run, title: runTitle(message) }));
    return { runs, nextBefore: rows.length > limit ? rows[limit - 1]!.cursor : null };
  }

  workerCounts() {
    return this.db.prepare(`SELECT
      count(*) FILTER (WHERE state IN ('starting','running','cancel_requested')) AS active,
      count(*) FILTER (WHERE state='queued') AS queued
      FROM runs WHERE endedAt IS NULL`).get() as { active: number; queued: number };
  }

  events(id: string, after: number, limit = 50): RelayEvent[] {
    const rows = this.db.prepare('SELECT * FROM events WHERE agentId = ? AND seq > ? ORDER BY seq LIMIT ?')
      .all(id, after, limit);
    return rows.map(row => ({ schemaVersion: 1, ...row, payload: JSON.parse(String(row.payload)) } as RelayEvent));
  }

  private transaction(id: string | null, mutate: () => void) {
    this.db.exec('BEGIN IMMEDIATE');
    try {
      mutate();
      this.db.exec('COMMIT');
    } catch (error) {
      this.db.exec('ROLLBACK');
      throw error;
    }
    // Wake readers only after the complete state transition is visible.
    if (id !== null) this.changes.emit(id);
  }

  private append(id: string, event: Entry) {
    this.db.prepare('UPDATE agents SET latestSeq=latestSeq+1, updatedAt=? WHERE id=?').run(now(), id);
    this.db.prepare(`INSERT INTO events SELECT id, latestSeq, runId, updatedAt, ?, ? FROM agents WHERE id=?`)
      .run(event.type, JSON.stringify(event.payload), id);
  }

  repeat(key: string, request: string) {
    const row = this.db.prepare('SELECT * FROM idempotency_keys WHERE key=?').get(key);
    if (!row) return;
    if (request !== row.request) throw new ApiError(409, 'key_conflict', 'Key already used for a different request.');
    return this.agent(String(row.agentId));
  }

  // Reserve before dispatch to the isolated publication worker. A duplicate
  // may only look up an existing receipt, never restart an uncertain action.
  reservePublication(key: string, request: string, agentId: string) {
    this.db.prepare('INSERT INTO idempotency_keys VALUES(?,?,?)').run(key, request, agentId);
  }

  review(agentId: string, revision: string): ReviewReceipt | null {
    const row = this.db.prepare('SELECT * FROM reviews WHERE agentId=? AND revision=?').get(agentId, revision);
    return row ? row as unknown as ReviewReceipt : null;
  }

  // Record the decision and its retry key together. Don't change the agent's settlement
  // timestamp, append to the run stream or wake sockets for a review-only action.
  recordReview(key: string, request: string, receipt: ReviewReceipt) {
    const { agentId, runId, revision, decision, commitMessage, recordedAt } = receipt;
    this.transaction(null, () => {
      this.db.prepare('INSERT INTO idempotency_keys VALUES(?,?,?)').run(key, request, agentId);
      this.db.prepare(`INSERT INTO reviews(agentId,runId,revision,decision,commitMessage,recordedAt)
        VALUES(?,?,?,?,?,?)`).run(agentId, runId, revision, decision, commitMessage, recordedAt);
    });
  }

  enqueue(key: string, request: string, spec: Launch, existing?: string) {
    const id = existing ?? randomUUID(); // also the stable Pi session and workspace identifier
    const runId = randomUUID();
    const time = now();
    this.transaction(id, () => {
      if (!existing) {
        const title = Array.from(spec.prompt.trim().replace(/\s+/g, ' ')).slice(0, 80).join('');
        this.db.prepare(`INSERT INTO agents(id,projectId,modelId,title,runId,createdAt,updatedAt,
          executionProfileId,environmentId) VALUES(?,?,?,?,?,?,?,?,?)`)
          .run(id, spec.projectId, spec.modelId, title, runId, time, time, spec.executionProfileId, spec.environmentId ?? null);
      } else this.db.prepare('UPDATE agents SET runId=? WHERE id=?').run(runId, id);
      this.db.prepare("INSERT INTO runs(id,agentId,state,createdAt) VALUES(?,?,'queued',?)").run(runId, id, time);
      this.db.prepare('INSERT INTO idempotency_keys VALUES(?,?,?)').run(key, request, id);
      this.append(id, { type: 'state.changed', payload: { state: 'queued' } });
      this.append(id, { type: 'message.completed', payload: { role: 'user', text: spec.prompt } });
    });
    return this.agent(id);
  }

  record(id: string, event: Entry) {
    this.transaction(id, () => this.append(id, event));
  }

  // The event is the durable decision, not a delivery acknowledgement from Pi.
  answerInput(id: string, key: string, request: string, requestId: string, decision: InputAnswer['decision']) {
    this.transaction(id, () => {
      this.db.prepare('INSERT INTO idempotency_keys VALUES(?,?,?)').run(key, request, id);
      this.append(id, { type: 'input.resolved', payload: { requestId, resolution: decision } });
    });
  }

  private transition(id: string, state: State) {
    const changed = this.db.prepare(`UPDATE runs SET state=?, startedAt=COALESCE(startedAt, ?)
      WHERE agentId=? AND endedAt IS NULL`).run(state, state === 'starting' ? now() : null, id);
    if (!changed.changes) throw new Error('Agent is not active.');
    this.append(id, { type: 'state.changed', payload: { state } });
  }

  progress(id: string, state: 'starting' | 'running' | 'cancel_requested') {
    this.transaction(id, () => this.transition(id, state));
  }

  settle(id: string, { state, message }: Outcome) {
    this.transaction(id, () => {
      // One dialog per fixture turn. Also close an orphaned request on cold start,
      // in the same transaction as settlement. Never reconstruct a live responder.
      const agent = this.agent(id);
      if (agent.projectId === inputProject.id) {
        const last = this.db.prepare(`SELECT type, payload FROM events WHERE agentId=? AND runId=?
          AND type IN ('input.requested','input.resolved') ORDER BY seq DESC LIMIT 1`).get(id, agent.runId);
        if (last?.type === 'input.requested') {
          this.append(id, { type: 'input.resolved', payload: {
            requestId: JSON.parse(String(last.payload)).requestId, resolution: state === 'cancelled' ? 'cancelled' : 'interrupted',
          } });
        }
      }
      if (message) this.append(id, { type: 'error', payload: { message } });
      this.transition(id, state);
      this.db.prepare('UPDATE runs SET endedAt=?, failure=? WHERE agentId=? AND endedAt IS NULL')
        .run(now(), message ?? null, id);
      this.append(id, { type: 'run.settled', payload: { state } });
    });
  }
}
