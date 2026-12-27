/**
 * Connection keeper (rebuild phase 3, continuity level F).
 *
 * A serverless function cannot hold a socket open: it dies after the
 * response. The keeper is the small always-on piece that holds wires,
 * not browsers. It owns WebSocket client connections for tabs that
 * register one, detects drops, and drives the tab blip lifecycle:
 * live -> blipping -> reconciling -> live. On reconnect it sends a
 * resume payload carrying lastEventId and subscriptions, tracks
 * message IDs, and reports one recovered event instead of a raw
 * socket error.
 *
 * Deployment honesty: in a long-lived process (self-host, a small
 * relay service, Durable Objects style host) this holds connections
 * for as long as the tab needs them. On Vercel serverless the keeper
 * lives only inside a warm function instance; registration and the
 * registry persist on the tab, but the wire dies with the instance
 * and the next registration reconnects with resume data. That is the
 * blip model working as designed, not a held connection, and the API
 * says so in the connection record status.
 */

import type { LiveConnectionRecord } from './types';
import { urlBlockReason } from './ssrf';

export type KeeperStatus = 'connecting' | 'live' | 'blipping' | 'reconciling' | 'closed' | 'failed';

export interface KeeperHooks {
  onStatus: (record: LiveConnectionRecord, detail: string) => void | Promise<void>;
  onMessage?: (record: LiveConnectionRecord, data: string) => void | Promise<void>;
}

interface HeldConnection {
  record: LiveConnectionRecord;
  socket: WebSocket | null;
  hooks: KeeperHooks;
  closedByAgent: boolean;
  reconnectTimer: ReturnType<typeof setTimeout> | null;
  maxReconnects: number;
}

const MAX_LAST_MESSAGES = 20;
const MAX_MESSAGE_PREVIEW = 500;

function resumePayload(record: LiveConnectionRecord): string {
  return JSON.stringify({
    type: 'resume',
    lastEventId: record.lastEventId ?? null,
    subscriptions: record.subscriptions ?? [],
  });
}

function extractEventId(data: string): string | undefined {
  try {
    const parsed = JSON.parse(data) as Record<string, unknown>;
    for (const key of ['lastEventId', 'eventId', 'id', 'seq', 'sequence']) {
      const v = parsed[key];
      if (typeof v === 'string' && v) return v;
      if (typeof v === 'number' && Number.isFinite(v)) return String(v);
    }
  } catch { /* non-JSON message: no resumable ID */ }
  return undefined;
}

export class ConnectionKeeper {
  private held = new Map<string, HeldConnection>();

  /** Validate a ws/wss URL with the same SSRF rules as http fetches. */
  static async validateUrl(rawUrl: string): Promise<string | null> {
    let u: URL;
    try { u = new URL(rawUrl); } catch { return 'Invalid URL'; }
    if (u.protocol !== 'ws:' && u.protocol !== 'wss:') {
      return 'Live connection URL must use ws: or wss:';
    }
    const httpEquivalent = `${u.protocol === 'wss:' ? 'https:' : 'http:'}//${u.host}${u.pathname}`;
    const block = await urlBlockReason(httpEquivalent);
    return block ? (block === 'Invalid URL' ? block : 'URL not allowed') : null;
  }

  isHeld(connectionId: string): boolean {
    return this.held.has(connectionId);
  }

  heldCount(): number {
    return this.held.size;
  }

  /**
   * Connect (or reconnect) a registered connection. The record is
   * mutated in place; hooks persist it and drive tab status.
   */
  connect(record: LiveConnectionRecord, hooks: KeeperHooks, maxReconnects = 10): LiveConnectionRecord {
    const existing = this.held.get(record.id);
    if (existing && existing.socket &&
        (existing.socket.readyState === 0 || existing.socket.readyState === 1)) {
      return existing.record;
    }
    const held: HeldConnection = existing ?? {
      record, socket: null, hooks, closedByAgent: false,
      reconnectTimer: null, maxReconnects,
    };
    held.record = record;
    held.hooks = hooks;
    held.closedByAgent = false;
    held.maxReconnects = maxReconnects;
    this.held.set(record.id, held);
    this.openSocket(held, false);
    return record;
  }

  private setStatus(held: HeldConnection, status: KeeperStatus, detail: string): void {
    held.record.status = status;
    held.record.updatedAt = Date.now();
    void Promise.resolve(held.hooks.onStatus(held.record, detail)).catch(() => undefined);
  }

  private openSocket(held: HeldConnection, isReconnect: boolean): void {
    const { record } = held;
    this.setStatus(held, isReconnect ? 'reconciling' : 'connecting',
      isReconnect ? `reconnecting to ${record.url}` : `connecting to ${record.url}`);
    let socket: WebSocket;
    try {
      socket = record.protocols?.length
        ? new WebSocket(record.url, record.protocols)
        : new WebSocket(record.url);
    } catch {
      this.scheduleReconnect(held, 'socket construction failed');
      return;
    }
    held.socket = socket;

    socket.addEventListener('open', () => {
      const wasBlip = (record.reconnectAttempts ?? 0) > 0;
      // Resume first, then declare live: subscriptions and the last
      // seen event ID are how the server replays what the blip ate.
      try { socket.send(resumePayload(record)); } catch { /* server may not want it */ }
      record.reconnectAttempts = 0;
      this.setStatus(held, 'live',
        wasBlip ? `recovered ${record.url} after blip, resume sent` : `live ${record.url}`);
    });

    socket.addEventListener('message', (ev: MessageEvent) => {
      const data = typeof ev.data === 'string' ? ev.data : '[binary message]';
      record.messageCount = (record.messageCount ?? 0) + 1;
      record.lastMessageAt = Date.now();
      record.lastMessages = [
        ...(record.lastMessages ?? []),
        data.slice(0, MAX_MESSAGE_PREVIEW),
      ].slice(-MAX_LAST_MESSAGES);
      const eventId = extractEventId(data);
      if (eventId) record.lastEventId = eventId;
      record.updatedAt = Date.now();
      void Promise.resolve(held.hooks.onMessage?.(record, data)).catch(() => undefined);
    });

    socket.addEventListener('close', () => {
      held.socket = null;
      if (held.closedByAgent) {
        this.setStatus(held, 'closed', `closed ${record.url}`);
        this.held.delete(record.id);
        return;
      }
      this.scheduleReconnect(held, 'connection dropped');
    });

    socket.addEventListener('error', () => {
      // The close event follows and drives reconnect; error alone
      // carries no resumable detail worth surfacing to the agent.
    });
  }

  private scheduleReconnect(held: HeldConnection, reason: string): void {
    const { record } = held;
    const attempts = (record.reconnectAttempts ?? 0) + 1;
    record.reconnectAttempts = attempts;
    if (attempts > held.maxReconnects) {
      this.setStatus(held, 'failed',
        `${reason}; gave up after ${held.maxReconnects} reconnect attempts`);
      this.held.delete(record.id);
      return;
    }
    // Blip, not failure: tab status moves, intent freezes, wire retries.
    this.setStatus(held, 'blipping',
      `${reason}; blip ${attempts}, reconnecting with resume data`);
    const delay = Math.min(250 * 2 ** (attempts - 1), 5000);
    held.reconnectTimer = setTimeout(() => {
      if (!held.closedByAgent) this.openSocket(held, true);
    }, delay);
    if (typeof held.reconnectTimer === 'object' && 'unref' in held.reconnectTimer) {
      (held.reconnectTimer as { unref: () => void }).unref();
    }
  }

  /** Send a message on a held connection. False when not live. */
  send(connectionId: string, data: string): boolean {
    const held = this.held.get(connectionId);
    if (!held?.socket || held.socket.readyState !== 1) return false;
    held.socket.send(data);
    return true;
  }

  disconnect(connectionId: string): boolean {
    const held = this.held.get(connectionId);
    if (!held) return false;
    held.closedByAgent = true;
    if (held.reconnectTimer) clearTimeout(held.reconnectTimer);
    try { held.socket?.close(); } catch { /* already gone */ }
    held.record.status = 'closed';
    held.record.updatedAt = Date.now();
    this.held.delete(connectionId);
    return true;
  }
}

const g = global as typeof globalThis & { __hollowKeeper?: ConnectionKeeper };
export function getKeeper(): ConnectionKeeper {
  if (!g.__hollowKeeper) g.__hollowKeeper = new ConnectionKeeper();
  return g.__hollowKeeper;
}
