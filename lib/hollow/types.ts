// ─── JS Errors ──────────────────────────────────────────────────────────────

export interface JSError {
  type: string;
  message: string;
  source?: string;
  line?: number;
  col?: number;
}

// ─── Confidence ──────────────────────────────────────────────────────────────

export interface ConfidenceDeduction {
  reason: string;
  amount: number;
}

// ─── Element Layout ──────────────────────────────────────────────────────────

export type ActionType = 'click' | 'fill' | 'select' | 'scroll' | 'hover';
export type LayoutContext = 'flex' | 'grid' | 'block' | 'inline';

export interface ElementLayout {
  // Assigned to actionable elements; null for containers
  id: number | null;
  tag: string;
  text: string;
  x: number;
  y: number;
  width: number;
  height: number;

  isActionable: boolean;
  /** False when no layout box was computed (pruned or hidden element). */
  hasLayout?: boolean;
  actionType?: ActionType;
  inputType?: string;
  href?: string;
  placeholder?: string;
  /** Form field name or aria-label, so agents can tell fields apart. */
  name?: string;
  /** Current field value. Never set for password or hidden inputs. */
  value?: string;
  /** Human field label (label/aria/legend/preceding question text). */
  label?: string;
  /** Checkbox/radio checked state. */
  checked?: boolean;
  /** Not rendered (display:none / visibility:hidden) but still ID-addressable. */
  hidden?: boolean;

  // Confidence signals
  isAbsolute: boolean;
  isFixed: boolean;
  hasTransform: boolean;
  hasJsDrivenResize: boolean;

  // Layout context of this element's parent
  layoutContext: LayoutContext;
  flexDirection?: string;
  gridCol?: number;
  gridRow?: number;

  // Container annotations (when this element IS a flex/grid container)
  ownFlexDirection?: string; // e.g. 'row' | 'column' (if element is flex container)
  ownGridCols?: number;      // column count (if element is grid container)

  /**
   * Internal only: the DOM element this layout node came from, for
   * the representation render (screenshot). Never serialized into an
   * API response; the map string is the public form.
   */
  element?: object;

  children: ElementLayout[];
}

// ─── Computed Styles ─────────────────────────────────────────────────────────

export interface ComputedStyles {
  display: string;
  visibility: string;
  opacity: string;

  // Box model
  width: string;
  height: string;
  minWidth: string;
  maxWidth: string;
  minHeight: string;
  maxHeight: string;
  marginTop: number;
  marginRight: number;
  marginBottom: number;
  marginLeft: number;
  paddingTop: number;
  paddingRight: number;
  paddingBottom: number;
  paddingLeft: number;
  borderTopWidth: number;
  borderRightWidth: number;
  borderBottomWidth: number;
  borderLeftWidth: number;
  boxSizing: string;

  // Position
  position: string;
  top: string;
  left: string;
  right: string;
  bottom: string;
  transform: string;
  overflow: string;

  // Flexbox
  flexDirection: string;
  justifyContent: string;
  alignItems: string;
  alignContent: string;
  flexWrap: string;
  flexGrow: number;
  flexShrink: number;
  flexBasis: string;
  order: number;

  // Grid
  gridTemplateColumns: string;
  gridTemplateRows: string;
  gridAutoColumns: string;
  gridAutoRows: string;
  gridColumn: string;
  gridRow: string;
  gap: string;
  columnGap: string;
  rowGap: string;

  // Paint (representation render). Optional so layout-only callers
  // and hand-built style objects stay valid.
  color?: string;
  backgroundColor?: string;
  fontSize?: string;
  fontWeight?: string;
  borderColor?: string;
}

// ─── Pipeline Timings ─────────────────────────────────────────────────────────

export interface PipelineTimings {
  /** Network IO — fetch URL or fast-route lookup (ms) */
  fetch:    number;
  /** Happy DOM parse + JS execution (ms) */
  happydom: number;
  /** Yoga Flexbox + CSS Grid layout (ms) */
  yoga:     number;
  /** GDG Spatial map generation (ms) */
  gdg:      number;
  /** Session persistence: compression + KV write (ms) */
  session?: number;
  sessionDetail?: { compressMs: number; kvMs: number; indexMs: number; version?: number };
  /** Event loop lag sampled at pipeline start (ms) */
  eventLoopLagMs?: number;
  heapUsedMb?: number;
  /** Happy DOM HTML parse, before JS settle wait (ms) */
  parse?:   number;
  /** JS settle wait inside Happy DOM (ms) */
  jsWait?:  number;
  /** Wall-clock from pipeline start to response, session save included (ms) */
  total:    number;
}

// ─── Cookies ─────────────────────────────────────────────────────────────────

/**
 * One cookie in a session's jar. Values are credentials: never log them and
 * never include them in an API response. Stored inside SessionState, so the
 * jar inherits the session's Redis TTL.
 */
export interface StoredCookie {
  name: string;
  value: string;
  /** Lowercase, no leading dot. */
  domain: string;
  /** True when set without a Domain attribute: exact host only. */
  hostOnly: boolean;
  path: string;
  /** Epoch ms, or null for a session cookie (bounded by the session TTL). */
  expiresAt: number | null;
  secure: boolean;
  httpOnly: boolean;
  createdAt: number;
  updatedAt: number;
}

// ─── Browser execution context (v2 profile/tab) ─────────────────────────────

/** Profile settings applied to page execution for tab perceive/act. */
export interface ExecutionSettings {
  userAgent?: string;
  locale?: string;
  timezone?: string;
  viewport?: { width: number; height: number };
}

/** IndexedDB key, structured-clone encoded. */
export type EncodedIDBKey =
  | { t: 's'; v: string }
  | { t: 'n'; v: number }
  | { t: 'd'; v: number }
  | { t: 'a'; v: EncodedIDBKey[] };

/** IndexedDB value, structured-clone encoded as JSON-safe data. */
export type EncodedIDBValue =
  | null | boolean | number | string
  | { t: 'undef' | 'nan' | 'inf' | '-inf' }
  | { t: 'bigint'; v: string }
  | { t: 'date'; v: number }
  | { t: 'regexp'; source: string; flags: string }
  | { t: 'error'; name: string; message: string }
  | { t: 'bytes'; kind: string; v: string }
  | { t: 'array'; v: EncodedIDBValue[] }
  | { t: 'map'; v: [EncodedIDBValue, EncodedIDBValue][] }
  | { t: 'set'; v: EncodedIDBValue[] }
  | { t: 'object'; v: Record<string, EncodedIDBValue> };

export interface IndexedDBIndexSnapshot {
  name: string;
  keyPath: string | string[];
  unique: boolean;
  multiEntry: boolean;
}

export interface IndexedDBStoreSnapshot {
  name: string;
  keyPath: string | string[] | null;
  autoIncrement: boolean;
  indexes: IndexedDBIndexSnapshot[];
  records: { key: EncodedIDBKey; value: EncodedIDBValue }[];
  /** Next auto-increment key to generate. */
  nextKey?: number;
}

export interface IndexedDBDatabaseSnapshot {
  name: string;
  version: number;
  stores: IndexedDBStoreSnapshot[];
}

/** Origin-partitioned IndexedDB snapshot (profile storage continuity). */
export interface IndexedDBSnapshot {
  databases: IndexedDBDatabaseSnapshot[];
}

/** Metadata-only harvest report. Values never appear here. */
export interface IndexedDBReport {
  databases: number;
  stores: number;
  records: number;
  bytes: number;
  skipped: { total: number; reasons: Record<string, number> };
  capped: boolean;
}

/** localStorage/sessionStorage snapshot for one origin (level C). */
export interface StorageSnapshot {
  local: Record<string, string>;
  session: Record<string, string>;
  /** IndexedDB databases for the same origin partition. */
  indexedDB?: IndexedDBSnapshot;
}

export interface StorageHarvest extends StorageSnapshot {
  origin: string;
  /** Counts and skip reasons from the IndexedDB harvest. */
  indexedDBReport?: IndexedDBReport;
}

import type { JournalState, JournalEntry, ReconstructionReport, ReplayClass } from './journal';
export type { JournalState, JournalEntry, ReconstructionReport, ReplayClass };

// ─── Session ─────────────────────────────────────────────────────────────────

export interface SessionState {
  sessionId: string;
  url: string;
  html: string;
  createdAt: number;
  updatedAt: number;
  stepCount: number;
  /**
   * Monotonic checkpoint version, incremented on every save. Responses
   * carry it as stateVersion; callers may pass it back as expectedVersion
   * on the next act/perceive to detect acting on a stale checkpoint.
   * Absent on pre-versioning records (treated as 0).
   */
  version?: number;
  // Snapshot of the last perceive result — used by the polling fallback endpoint
  gdgMap?: string;
  confidence?: number;
  tier?: 'hollow' | 'partial' | 'vdom' | 'mobile-api' | 'cache' | 'text';
  tokenEstimate?: number;
  timings?: PipelineTimings;
  /** Per-session cookie jar, captured from Set-Cookie on pipeline fetches. */
  cookies?: StoredCookie[];
  /** Interaction journal for selective replay reconstruction. Lives
   * inside the checkpoint, same isolation and retention. */
  journal?: JournalState;
  /** Stasis engine snapshot (base64), checkpoint of JS state/handlers. */
  stasisSnapshot?: string;
  runtime?: 'happy-dom' | 'stasis';
}

// ─── Pipeline Result ─────────────────────────────────────────────────────────

export interface NetworkRequestRecord {
  method: string;
  url: string;
  via: 'fetch' | 'xhr' | 'form';
  route: 'multipart' | 'presigned-put' | 'chunked' | 'fetch' | 'xhr' | 'other';
  status?: number;
  ok?: boolean;
  bytesSent?: number;
  fileNames?: string[];
  uploadSessionId?: string;
  responsePreview?: string;
  error?: string;
  at: number;
}

export interface PopupRecord { url: string; name?: string; via: 'window.open' | 'target' | 'form-target'; }
export interface LiveConnectionRecord {
  id: string;
  kind: 'websocket' | 'eventsource';
  url: string;
  protocols?: string[];
  status: 'observed' | 'connecting' | 'live' | 'blipping' | 'reconciling' | 'closed' | 'failed';
  lastEventId?: string;
  /** Server-sent retry: delay for EventSource reconnects, when given. */
  retryMs?: number;
  subscriptions?: string[];
  messageCount?: number;
  lastMessageAt?: number;
  lastMessages?: string[];
  reconnectAttempts?: number;
  createdAt: number;
  updatedAt: number;
}

export interface HollowPerceiveResult {
  sessionId: string;
  /** Final URL after redirects: where the session actually landed.
   * Clients (Mirror address bar) must not guess this from the input. */
  url?: string;
  gdgMap: string;
  domDelta: string;
  confidence: number;
  confidenceDeductions: ConfidenceDeduction[];
  /** Present when the fetched page was a bot challenge / JS wall, not content. */
  challenge?: { provider?: string; reason?: string };
  /** Present when the page is an error state (unavailable, closed,
   * not found, denied), not the requested content. Confidence capped. */
  errorState?: { kind?: string; reason?: string; message?: string };
  jsErrors: JSError[];
  tier: 'hollow' | 'partial' | 'vdom' | 'mobile-api' | 'cache' | 'text';
  /** Version of the session checkpoint this response persisted. Pass back
   * as expectedVersion on the next call to guard against stale state. */
  stateVersion: number;
  /**
   * Harvested browser storage, present only when the request supplied a
   * storage snapshot (v2 tab path). Internal: tab runtime persists it to
   * the profile partition and strips it from API responses.
   */
  storage?: StorageHarvest;
  /** IndexedDB metadata counts for the harvested partition (v2 tab
   * path). Safe to return: counts and skip reasons, never values. */
  storageReport?: { indexedDB: IndexedDBReport };
  /** Pop-ups the page opened during execution (phase 3). V2 spawns tabs. */
  popups?: PopupRecord[];
  /** Live connections the page attempted (phase 3 registry input). */
  liveConnections?: LiveConnectionRecord[];
  /** Window scroll offsets after execution, when non-zero or restored. */
  scrollState?: { x: number; y: number };
  networkRequests?: NetworkRequestRecord[];
  /** Iframes: origin, access, load status. Cross-origin frame
   * content is never included; same-origin frame elements join
   * the map ID enumeration in a frame section. */
  frames?: Array<{
    src: string; origin: string | null; sameOrigin: boolean;
    status: string; reason?: string; depth: number; sandbox?: string;
  }>;
  elementCount: number;
  actionableCount: number;
  tokenEstimate: number;
  timings?: PipelineTimings;
  /** Selective replay reconstruction summary, when it ran. */
  reconstruction?: ReconstructionReport;
  runtime?: 'happy-dom' | 'stasis';
  stasis?: { snapshotBytes: number; scriptsRun: number; scriptsSkipped: number };
}

// ─── API Request / Response ───────────────────────────────────────────────────

export interface PerceiveRequest {
  /** Target URL. Required unless `html` is provided directly. */
  url?: string;
  sessionId?: string;
  /**
   * Optional optimistic-concurrency guard: the stateVersion the caller
   * last saw for this session. Mismatch returns 409 with currentVersion
   * instead of silently acting on a stale checkpoint.
   */
  expectedVersion?: number;
  /** Force a network refetch even when url matches the session checkpoint
   * (Mirror refresh). Without this, perceiving the session's own URL
   * resumes the checkpoint and never touches the network. */
  refresh?: boolean;
  /** Skip network fetch — parse this HTML directly. Useful for testing or pre-fetched content. */
  html?: string;
  /**
   * Internal only: `html` is a serialized post-JS checkpoint (act
   * mutation), not a fresh document. Scripts must not re-run:
   * re-executing a bundle remounts the app and wipes the very state
   * the action just produced (a React uploader's accepted-files
   * list reads empty again), and repeats page side effects. The
   * checkpoint DOM is mapped as-is, same rule as screenshot renders.
   */
  htmlIsCheckpoint?: boolean;
  /** Hydra hook — opaque state ID passed to the registered StateProvider for hydrate/dehydrate. */
  stateId?: string;
  /** Set false to omit the full page HTML from the response (large pages). Default true. */
  includeDomDelta?: boolean;
  /**
   * Internal only: cookie jar updates harvested by the act route from the
   * live DOM, merged into the session jar. The perceive route never passes
   * client-supplied cookies through.
   */
  cookies?: StoredCookie[];
  /** Internal only: profile settings for tab execution (v2). */
  settings?: ExecutionSettings;
  /**
   * Internal only: origin storage snapshot to inject before page scripts
   * (v2 tab path). Presence (even empty) enables harvest in the result.
   */
  storage?: StorageSnapshot;
  /**
   * Internal only: journal entries from the act that produced this
   * checkpoint, appended atomically with the checkpoint save.
   */
  journalAppend?: JournalEntry[];
  /**
   * Reconstruct JS-held state from the interaction journal before
   * perceiving: true forces rebuild plus selective replay, false
   * returns raw checkpoint state. Default perceives do not
   * reconstruct; acts reconstruct on keeper miss by default.
   */
  reconstruct?: boolean;
  runtime?: 'happy-dom' | 'stasis';
}

/**
 * A file chooser the page opened and hollow intercepted. Clicking a
 * file input (directly, through a label, or through a custom button
 * that creates and clicks a hidden input) does not block on an OS
 * picker: the tab records a pending chooser with this descriptor and
 * the agent resolves it with vault file references or cancels, the
 * same event shape automation clients expect from a browser.
 */
export interface FileChooserInfo {
  /** Pending chooser ID on the tab, when one is awaiting resolution. */
  chooserId?: string;
  /** Element ID of the file input, when it is in the document. */
  elementId?: number;
  multiple: boolean;
  accept?: string | null;
  capture?: string | null;
  /** True while the chooser awaits resolve or cancel. */
  pending?: boolean;
  /** Element whose click opened the chooser. */
  triggerElementId?: number;
  /**
   * True when a custom trigger created the input dynamically. Its
   * change listener does not survive checkpoint serialization, so
   * resolve re-clicks the trigger to recreate a wired input first.
   */
  dynamic?: boolean;
}

export interface ActAction {
  type: 'fill' | 'click' | 'navigate' | 'scroll' | 'select' | 'hover' | 'submit' | 'set-file' | 'upload' | 'drop-file'
    // Keyboard press on an element: ArrowDown/Enter commit path for
    // comboboxes whose options cannot be clicked, Escape, Tab, etc.
    | 'key'
    // Tab-layer chooser completion, driven through the chooser endpoint.
    | 'chooser-resolve' | 'chooser-cancel';
  elementId?: number;
  value?: string;
  /** Key name for type 'key': ArrowDown, ArrowUp, Enter, Escape, Tab, Home, End, PageDown, PageUp, or a single character. */
  key?: string;
  url?: string;
  /** Scroll: absolute offsets, or deltas when x/y absent. */
  x?: number;
  y?: number;
  deltaX?: number;
  deltaY?: number;
  /** set-file: profile vault file reference (v2). Bytes never travel here. */
  fileId?: string;
  /**
   * Multiple vault file references for set-file / upload / drop-file.
   * Replaces any prior selection on the input; an empty array clears
   * the selection. Inputs without the multiple attribute reject more
   * than one file with a structured too-many-files failure.
   */
  fileIds?: string[];
  /**
   * Replay class override for selective reconstruction. May only
   * raise caution above the observed class (pure-local or
   * restorative to server-reconcile to never); lowering caution
   * below the observed evidence is rejected.
   */
  replayClass?: ReplayClass;
}

export interface ActRequest {
  sessionId: string;
  /** Optional stateVersion guard, same semantics as PerceiveRequest. */
  expectedVersion?: number;
  action: ActAction;
  /** Atomic sequence alternative to `action` (Mirror form submit:
   * fills + submit in one page execution, IDs stay stable). */
  actions?: ActAction[];
  /** Return post-act page HTML (Mirror Ghost DOM repaint). Default
   * false: agents pay tokens for HTML they did not ask for. */
  includeDomDelta?: boolean;
  intervention?: string;
  /** true forces journal reconstruction before the act, false
   * disables reconstruction on keeper miss. */
  reconstruct?: boolean;
  runtime?: 'happy-dom' | 'stasis';
  idempotencyKey?: string;
}
