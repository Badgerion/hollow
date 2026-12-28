/**
 * Connection keeper (rebuild phase 3, continuity level F).
 *
 * A serverless function cannot hold a socket open: it dies after the
 * response. The keeper is the small always-on piece that holds wires,
 * not browsers. It owns WebSocket and EventSource (server-sent
 * events) client connections for tabs that register one, detects
 * drops, and drives the tab blip lifecycle:
 * live -> blipping -> reconciling -> live. On reconnect a WebSocket
 * gets a resume payload carrying lastEventId and subscriptions; an
 * EventSource reconnects with the standard Last-Event-ID header, so
 * the server replays what the blip ate. Either way the agent sees
 * one recovered event instead of a raw socket error.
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
  /** Set-Cookie headers from an EventSource response, for the profile jar. */
  onSetCookie?: (record: LiveConnectionRecord, setCookieHeaders: string[], url: string) => void | Promise<void>;
}

export interface KeeperConnectOptions {
  /** Cookie header from the profile jar, applied to EventSource requests. */
  cookieHeader?: string;
}

interface HeldConnection {
  record: LiveConnectionRecord;
  socket: WebSocket | null;
  abort: AbortController | null;
  cookieHeader?: string;
  hooks: KeeperHooks;
  closedByAgent: boolean;
  reconnectTimer: ReturnType<typeof setTimeout> | null;
  maxReconnects: number;
}

const MAX_LAST_MESSAGES = 20;
const MAX_MESSAGE_PREVIEW = 500;
const MAX_SSE_REDIRECTS = 5;
const MAX_SSE_LINE_BYTES = 1024 * 1024;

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

// ─── Server-sent events parsing ─────────────────────────────────────

export interface SseEvent {
  /** Event type; 'message' when the stream sent no event: field. */
  type: string;
  data: string;
  lastEventId?: string;
}

/**
 * Incremental text/event-stream parser (WHATWG SSE line rules).
 * Feed decoded chunks of any size; complete events come back.
 * Comment lines (heartbeat) are ignored, id updates the resumable
 * lastEventId even on blocks that dispatch nothing, retry updates
 * the server-requested reconnection delay.
 */
export class SseParser {
  lastEventId: string | undefined;
  retryMs: number | undefined;
  private buffer = '';
  private dataLines: string[] = [];
  private eventType = '';

  constructor(lastEventId?: string) {
    this.lastEventId = lastEventId;
  }

  push(chunk: string): SseEvent[] {
    this.buffer += chunk;
    const events: SseEvent[] = [];
    for (;;) {
      const nl = this.buffer.search(/\r\n|\r|\n/);
      if (nl < 0) break;
      const line = this.buffer.slice(0, nl);
      const sepLen = this.buffer.startsWith('\r\n', nl) ? 2 : 1;
      // A trailing \r at the very end of the buffer might be half of
      // a \r\n split across chunks; wait for the next chunk.
      if (this.buffer[nl] === '\r' && nl === this.buffer.length - 1) break;
      this.buffer = this.buffer.slice(nl + sepLen);
      const ev = this.processLine(line);
      if (ev) events.push(ev);
    }
    if (this.buffer.length > MAX_SSE_LINE_BYTES) {
      // One unterminated line past the cap: drop it rather than grow
      // without bound on a hostile or broken stream.
      this.buffer = '';
    }
    return events;
  }

  private processLine(line: string): SseEvent | null {
    if (line === '') return this.dispatch();
    if (line.startsWith(':')) return null; // comment / heartbeat
    const colon = line.indexOf(':');
    const field = colon < 0 ? line : line.slice(0, colon);
    let value = colon < 0 ? '' : line.slice(colon + 1);
    if (value.startsWith(' ')) value = value.slice(1);
    switch (field) {
      case 'data':
        this.dataLines.push(value);
        break;
      case 'event':
        this.eventType = value;
        break;
      case 'id':
        // Spec: an id containing NUL is ignored.
        if (!value.includes('\0')) this.lastEventId = value;
        break;
      case 'retry':
        if (/^\d+$/.test(value)) this.retryMs = Number(value);
        break;
      default:
        break; // unknown fields are ignored
    }
    return null;
  }

  private dispatch(): SseEvent | null {
    const type = this.eventType || 'message';
    this.eventType = '';
    if (this.dataLines.length === 0) return null;
    const data = this.dataLines.join('\n');
    this.dataLines = [];
    return { type, data, lastEventId: this.lastEventId };
  }
}

export class ConnectionKeeper {
  private held = new Map<string, HeldConnection>();
  private settleWaiters = new Map<string, (() => void)[]>();

  /**
   * Resolves when the wire is released (closed, failed, or given
   * up). Serverless hosts pass this to waitUntil so the instance
   * stays alive holding the wire instead of freezing at response
   * end; the hold is still capped by the function maxDuration.
   */
  whenSettled(connectionId: string): Promise<void> {
    if (!this.held.has(connectionId)) return Promise.resolve();
    return new Promise(resolve => {
      const list = this.settleWaiters.get(connectionId) ?? [];
      list.push(resolve);
      this.settleWaiters.set(connectionId, list);
    });
  }

  private release(connectionId: string): void {
    this.held.delete(connectionId);
    const list = this.settleWaiters.get(connectionId) ?? [];
    this.settleWaiters.delete(connectionId);
    for (const resolve of list) resolve();
  }

  /**
   * Validate a connection URL with the same SSRF rules as http
   * fetches. WebSocket wires must use ws:/wss:, EventSource wires
   * http:/https:.
   */
  static async validateUrl(
    rawUrl: string,
    kind: LiveConnectionRecord['kind'] = 'websocket',
  ): Promise<string | null> {
    let u: URL;
    try { u = new URL(rawUrl); } catch { return 'Invalid URL'; }
    if (kind === 'eventsource') {
      if (u.protocol !== 'http:' && u.protocol !== 'https:') {
        return 'EventSource URL must use http: or https:';
      }
      const block = await urlBlockReason(u.toString());
      return block ? (block === 'Invalid URL' ? block : 'URL not allowed') : null;
    }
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
  connect(
    record: LiveConnectionRecord,
    hooks: KeeperHooks,
    maxReconnects = 10,
    options: KeeperConnectOptions = {},
  ): LiveConnectionRecord {
    const existing = this.held.get(record.id);
    if (existing && existing.socket &&
        (existing.socket.readyState === 0 || existing.socket.readyState === 1)) {
      return existing.record;
    }
    if (existing && existing.abort && !existing.abort.signal.aborted) {
      return existing.record;
    }
    const held: HeldConnection = existing ?? {
      record, socket: null, abort: null, hooks, closedByAgent: false,
      reconnectTimer: null, maxReconnects,
    };
    held.record = record;
    held.hooks = hooks;
    held.closedByAgent = false;
    held.maxReconnects = maxReconnects;
    if (options.cookieHeader !== undefined) held.cookieHeader = options.cookieHeader;
    this.held.set(record.id, held);
    this.open(held, false);
    return record;
  }

  private open(held: HeldConnection, isReconnect: boolean): void {
    if (held.record.kind === 'eventsource') void this.openEventSource(held, isReconnect);
    else this.openSocket(held, isReconnect);
  }

  private setStatus(held: HeldConnection, status: KeeperStatus, detail: string): void {
    held.record.status = status;
    held.record.updatedAt = Date.now();
    void Promise.resolve(held.hooks.onStatus(held.record, detail)).catch(() => undefined);
  }

  private recordMessage(held: HeldConnection, data: string, eventId?: string): void {
    const { record } = held;
    record.messageCount = (record.messageCount ?? 0) + 1;
    record.lastMessageAt = Date.now();
    record.lastMessages = [
      ...(record.lastMessages ?? []),
      data.slice(0, MAX_MESSAGE_PREVIEW),
    ].slice(-MAX_LAST_MESSAGES);
    if (eventId) record.lastEventId = eventId;
    record.updatedAt = Date.now();
    void Promise.resolve(held.hooks.onMessage?.(record, data)).catch(() => undefined);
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
      this.recordMessage(held, data, extractEventId(data));
    });

    socket.addEventListener('close', () => {
      held.socket = null;
      if (held.closedByAgent) {
        this.setStatus(held, 'closed', `closed ${record.url}`);
        this.release(record.id);
        return;
      }
      this.scheduleReconnect(held, 'connection dropped');
    });

    socket.addEventListener('error', () => {
      // The close event follows and drives reconnect; error alone
      // carries no resumable detail worth surfacing to the agent.
    });
  }

  /**
   * Hold an EventSource wire: a streaming GET with Accept:
   * text/event-stream, the profile jar's cookies, and Last-Event-ID
   * on reconnect. Redirects are followed manually so every hop gets
   * the SSRF check, and cookies drop on a cross-origin hop.
   */
  private async openEventSource(held: HeldConnection, isReconnect: boolean): Promise<void> {
    const { record } = held;
    this.setStatus(held, isReconnect ? 'reconciling' : 'connecting',
      isReconnect ? `reconnecting to ${record.url}` : `connecting to ${record.url}`);
    const abort = new AbortController();
    held.abort = abort;
    let url = record.url;
    let cookieHeader = held.cookieHeader;
    try {
      for (let hop = 0; ; hop++) {
        const block = await ConnectionKeeper.validateUrl(url, 'eventsource');
        if (block) {
          held.abort = null;
          this.setStatus(held, 'failed', `${block}: ${url}`);
          this.release(record.id);
          return;
        }
        const headers: Record<string, string> = {
          accept: 'text/event-stream',
          'cache-control': 'no-cache',
          'user-agent': 'hollow/0.1 (+https://github.com/Badgerion/hollow)',
        };
        if (cookieHeader) headers.cookie = cookieHeader;
        if (record.lastEventId) headers['last-event-id'] = record.lastEventId;
        const res = await fetch(url, {
          headers, redirect: 'manual', signal: abort.signal,
        });
        const setCookies = typeof res.headers.getSetCookie === 'function'
          ? res.headers.getSetCookie() : [];
        if (setCookies.length > 0) {
          void Promise.resolve(
            held.hooks.onSetCookie?.(record, setCookies, url),
          ).catch(() => undefined);
        }
        if (res.status >= 300 && res.status < 400) {
          const location = res.headers.get('location');
          await res.body?.cancel().catch(() => undefined);
          if (!location || hop >= MAX_SSE_REDIRECTS) {
            throw new Error(`redirect limit at ${url}`);
          }
          const next = new URL(location, url);
          // Origin wall: jar cookies never ride a cross-origin hop.
          if (next.origin !== new URL(url).origin) cookieHeader = undefined;
          url = next.toString();
          continue;
        }
        if (res.status === 204) {
          // Spec: 204 tells the client to stop reconnecting.
          held.abort = null;
          this.setStatus(held, 'closed', `server closed ${record.url} (204)`);
          this.release(record.id);
          return;
        }
        const contentType = res.headers.get('content-type') ?? '';
        if (!res.ok || !contentType.includes('text/event-stream') || !res.body) {
          await res.body?.cancel().catch(() => undefined);
          throw new Error(`event stream refused: HTTP ${res.status} ${contentType || 'no content type'}`);
        }
        const wasBlip = (record.reconnectAttempts ?? 0) > 0;
        record.reconnectAttempts = 0;
        this.setStatus(held, 'live',
          wasBlip
            ? `recovered ${record.url} after blip, Last-Event-ID ${record.lastEventId ?? 'none'}`
            : `live ${record.url}`);
        await this.pumpEventStream(held, res.body);
        // Clean end of stream is still a blip for a live wire: the
        // server closed, reconnect resumes from lastEventId.
        held.abort = null;
        if (held.closedByAgent) {
          this.setStatus(held, 'closed', `closed ${record.url}`);
          this.release(record.id);
          return;
        }
        this.scheduleReconnect(held, 'event stream ended');
        return;
      }
    } catch (err) {
      held.abort = null;
      if (held.closedByAgent || abort.signal.aborted) {
        this.setStatus(held, 'closed', `closed ${record.url}`);
        this.release(record.id);
        return;
      }
      const reason = err instanceof Error ? err.message : 'event stream failed';
      this.scheduleReconnect(held, reason);
    }
  }

  private async pumpEventStream(
    held: HeldConnection,
    body: ReadableStream<Uint8Array>,
  ): Promise<void> {
    const { record } = held;
    const parser = new SseParser(record.lastEventId);
    const decoder = new TextDecoder();
    const reader = body.getReader();
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      const events = parser.push(decoder.decode(value, { stream: true }));
      if (parser.lastEventId) record.lastEventId = parser.lastEventId;
      if (parser.retryMs !== undefined) record.retryMs = parser.retryMs;
      for (const ev of events) {
        const preview = ev.type === 'message' ? ev.data : `${ev.type}: ${ev.data}`;
        this.recordMessage(held, preview, ev.lastEventId);
      }
    }
    const tail = parser.push(decoder.decode());
    if (parser.lastEventId) record.lastEventId = parser.lastEventId;
    for (const ev of tail) {
      const preview = ev.type === 'message' ? ev.data : `${ev.type}: ${ev.data}`;
      this.recordMessage(held, preview, ev.lastEventId);
    }
  }

  private scheduleReconnect(held: HeldConnection, reason: string): void {
    const { record } = held;
    const attempts = (record.reconnectAttempts ?? 0) + 1;
    record.reconnectAttempts = attempts;
    if (attempts > held.maxReconnects) {
      this.setStatus(held, 'failed',
        `${reason}; gave up after ${held.maxReconnects} reconnect attempts`);
      this.release(record.id);
      return;
    }
    // Blip, not failure: tab status moves, intent freezes, wire retries.
    this.setStatus(held, 'blipping',
      `${reason}; blip ${attempts}, reconnecting with resume data`);
    const backoff = Math.min(250 * 2 ** (attempts - 1), 5000);
    // A server-sent retry: field sets the floor for SSE reconnects.
    const delay = record.kind === 'eventsource' && record.retryMs !== undefined
      ? Math.min(Math.max(record.retryMs, 0), 60000)
      : backoff;
    held.reconnectTimer = setTimeout(() => {
      if (!held.closedByAgent) this.open(held, true);
    }, delay);
    if (typeof held.reconnectTimer === 'object' && 'unref' in held.reconnectTimer) {
      (held.reconnectTimer as { unref: () => void }).unref();
    }
  }

  /** Send a message on a held connection. False when not live, and
   * always false for EventSource: the wire is server to client only. */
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
    try { held.abort?.abort(); } catch { /* already gone */ }
    held.record.status = 'closed';
    held.record.updatedAt = Date.now();
    this.release(connectionId);
    return true;
  }
}

const g = global as typeof globalThis & { __hollowKeeper?: ConnectionKeeper };
export function getKeeper(): ConnectionKeeper {
  if (!g.__hollowKeeper) g.__hollowKeeper = new ConnectionKeeper();
  return g.__hollowKeeper;
}
