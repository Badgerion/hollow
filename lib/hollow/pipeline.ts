/**
 * Core pipeline — orchestrates the full Hollow perception pass.
 *
 * Step sequence (per spec):
 *   1. Network fetch (Chrome TLS headers)
 *   2. Happy DOM — parse + execute JS
 *   3. CSS resolver — extract computed styles
 *   4. Yoga — Flexbox layout
 *   5. Grid resolver — CSS Grid layout
 *   6. GDG Spatial — structured perception tree
 *   7. Confidence scoring
 *   8. Session persistence (KV)
 *   9. SSE emit → Matrix Mirror
 *  10. Response
 */

import { v4 as uuidv4 } from 'uuid';
import { join } from 'path';
import { Worker, isMainThread } from 'worker_threads';
import { fetchUrl, NetworkFetchError, NETWORK_REASON_HINTS } from './network';
import { tryMobileAPIBypass, tryCacheBypass, isReadOnlyUrl, shouldTryCacheFirst, isConsentWall, isFastRouteCandidate, fetchFastRoute } from './router';
import type { FastRouteRaw } from './router';
import { buildDOM, getVisibleText, getActionType } from './dom';
import { Window } from 'happy-dom';
import { listActionable, fieldLabel } from './actionable';
import { serializeDocument } from './serialize';
import { calculateLayout, applyGridLayout } from './yoga-layout';
import { capGdgMap } from './map-cap';
import { generateGDGSpatial } from './gdg-spatial';
import { findFiberRoots, traverseFiber, generateVDOMMap } from './vdom';
import { scoreConfidence, applyContentCap } from './confidence';
import { detectChallenge } from './challenge';
import { detectErrorState, applyErrorStateCap, htmlToText, type ErrorStateVerdict } from './error-state';
import { loadSession, saveSession, newSession, bumpSession, assertExpectedVersion } from './session';
import { getStateProvider } from './state-provider';
import { appendJournal, buildJournalEntry } from './journal';
import { sanitizeJar, mergeCookies, harvestDocumentCookies } from './cookies';
import type { StoredCookie, StorageHarvest, StorageSnapshot } from './types';
import { harvestStorage, sanitizeStorageSnapshot } from './storage';
import { indexedDBReportOf } from './indexeddb';
import { getEmitter } from './sse-emitter';
import type { HollowPerceiveResult, PerceiveRequest, SessionState, PipelineTimings } from './types';
import type { LayoutBox } from './yoga-layout';
import { stasisEnabled, stasisPerceive } from './stasis-pipeline';

// ─── Text-heavy page detection ───────────────────────────────────────────────

function isTextHeavyPage(html: string, url: string): boolean {
  const isLarge = html.length > 80_000;

  const textDomains = [
    'news.ycombinator.com',
    'reddit.com',
    'old.reddit.com',
    'lobste.rs',
    'tildes.net',
    // News article domains — TEXT tier is faster and more reliable than
    // Happy DOM or cache for these primarily-HTML article sites.
    'arstechnica.com',
    'theverge.com',
    'wired.com',
    'techcrunch.com',
    '9to5mac.com',
    'macrumors.com',
    'venturebeat.com',
    'thenextweb.com',
  ];

  let domain: string;
  try {
    domain = new URL(url).hostname.replace(/^www\./, '');
  } catch {
    return false;
  }

  const isKnownTextSite = textDomains.some(d => domain === d || domain.endsWith('.' + d));

  const scriptCount = (html.match(/<script/gi) ?? []).length;
  const htmlKb = html.length / 1024;
  const isLowJS = scriptCount < 10 && htmlKb > 50;

  // A generic large page carrying a real form must not route to
  // text extraction: form fields vanished from the map and agents
  // could not fill what they could not see. Known text sites keep
  // the fast path, with form fields included in their text map.
  const hasFormFields = /<form[\s>]/i.test(html) &&
    (/<(select|textarea)[\s>]/i.test(html) ||
     /<input\b(?![^>]*\btype\s*=\s*["']?hidden\b)[^>]*>/i.test(html));

  // App shell: large HTML that is mostly inline data/scripts with a
  // near-empty body (spinner + root div) must execute, not text-extract.
  // Text tier on a shell yields a confident empty map.
  const bodyText = html
    .replace(/<script[\s\S]*?<\/script>/gi, ' ')
    .replace(/<style[\s\S]*?<\/style>/gi, ' ')
    .replace(/<[^>]+>/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  const isAppShell = scriptCount >= 1 && bodyText.length < 1000 &&
    /<div[^>]+id=["'](root|app|__next)["']/i.test(html);
  if (isAppShell && !isKnownTextSite) return false;

  return isKnownTextSite || (isLarge && isLowJS && !hasFormFields);
}

// ─── Lightweight text-tier GDG generator ─────────────────────────────────────

function generateTextTierGDG(
  html: string,
  url: string,
): { gdgMap: string; actionableCount: number; tokenEstimate: number } {
  function stripTags(s: string): string {
    return s
      .replace(/<[^>]+>/g, ' ')
      .replace(/&amp;/g, '&')
      .replace(/&lt;/g, '<')
      .replace(/&gt;/g, '>')
      .replace(/&quot;/g, '"')
      .replace(/&#039;/g, "'")
      .replace(/&nbsp;/g, ' ')
      .replace(/\s+/g, ' ')
      .trim();
  }

  // Title
  const titleMatch = html.match(/<title[^>]*>([\s\S]*?)<\/title>/i);
  const title = titleMatch ? stripTags(titleMatch[1]).slice(0, 200) : '(no title)';

  // Headings h1–h3
  const headings: { level: string; text: string }[] = [];
  const headingRe = /<(h[123])[^>]*>([\s\S]*?)<\/h[123]>/gi;
  let hm: RegExpExecArray | null;
  while ((hm = headingRe.exec(html)) !== null) {
    const text = stripTags(hm[2]).slice(0, 150);
    if (text) headings.push({ level: hm[1].toLowerCase(), text });
    if (headings.length >= 30) break;
  }

  // Actionable elements in canonical enumeration: text-map IDs are
  // act elementIds, including form fields. Parsed without script
  // execution so IDs reflect the server-rendered document act
  // rebuilds from the checkpoint.
  const actionableLines: string[] = [];
  let actionableTotal = 0;
  try {
    const win = new Window({
      url,
      settings: {
        enableJavaScriptEvaluation: false,
        suppressInsecureJavaScriptEnvironmentWarning: true,
      },
    });
    win.document.write(html);
    win.document.close();
    const elements = listActionable(win.document as never);
    actionableTotal = elements.length;
    elements.slice(0, 250).forEach((el, i) => {
      const tag = el.tagName.toLowerCase();
      const type = tag === 'input'
        ? `:${(el.getAttribute('type') ?? 'text').toLowerCase()}` : '';
      const text = getVisibleText(el, true);
      const label = fieldLabel(el);
      const parts = [`[${i + 1}] ${tag}${type}`];
      if (text) parts.push(`"${text}"`);
      if (label && label !== text) parts.push(`label:"${label.replace(/"/g, "'")}"`);
      const name = el.getAttribute('name');
      if (name) parts.push(`name:${name}`);
      const placeholder = el.getAttribute('placeholder');
      if (placeholder) parts.push(`(${placeholder})`);
      if ((type === ':checkbox' || type === ':radio') &&
          ((el as unknown as { checked?: boolean }).checked || el.hasAttribute('checked'))) {
        parts.push('checked');
      }
      const href = el.getAttribute('href');
      if (href) parts.push(`href:${href}`);
      actionableLines.push(parts.join(' '));
    });
    win.happyDOM.close();
  } catch { /* regex headings/content below still render */ }

  // Paragraphs
  const paragraphs: string[] = [];
  const paraRe = /<p[^>]*>([\s\S]*?)<\/p>/gi;
  let pm: RegExpExecArray | null;
  while ((pm = paraRe.exec(html)) !== null) {
    const text = stripTags(pm[1]).slice(0, 400);
    if (text.length > 20) paragraphs.push(text);
    if (paragraphs.length >= 60) break;
  }

  let domain: string;
  try {
    domain = new URL(url).hostname.replace(/^www\./, '');
  } catch {
    domain = url;
  }

  const lines: string[] = [
    `[TEXT: ${domain} — direct extraction]`,
    `[Title: ${title}]`,
    `[Mode: fast text extract — no layout engine]`,
    '',
  ];

  if (headings.length > 0) {
    lines.push('[Headings:]');
    for (const h of headings) lines.push(`  ${h.level}: ${h.text}`);
    lines.push('');
  }

  if (actionableLines.length > 0) {
    lines.push('[Actionable:]');
    for (const line of actionableLines) lines.push(`  ${line}`);
    if (actionableTotal > actionableLines.length) {
      lines.push(`  [${actionableTotal - actionableLines.length} more actionable elements not shown]`);
    }
    lines.push('');
  }

  if (paragraphs.length > 0) {
    lines.push('[Content:]');
    for (const p of paragraphs) lines.push(`  p: "${p}"`);
  }

  const gdgMap = lines.join('\n');
  return {
    gdgMap,
    actionableCount: actionableTotal,
    tokenEstimate: Math.ceil(gdgMap.length / 4),
  };
}

/**
 * Frame section appended to spatial/vdom maps. Same-origin frame
 * elements carry their canonical IDs (appended after the main
 * document in listActionable); cross-origin frames are placeholders
 * with status only, their content is never mapped.
 */
function frameMapSection(
  document: { querySelectorAll: (s: string) => ArrayLike<Element> },
  frames: Array<{ src: string; sameOrigin: boolean; status: string; reason?: string }>,
): { section: string; actionableTotal: number } {
  if (!frames.length) return { section: '', actionableTotal: 0 };
  const canonical = listActionable(document as never);
  const lines: string[] = ['', '[Frames:]'];
  for (const frame of frames) {
    lines.push(`  frame ${frame.sameOrigin ? 'same-origin' : 'cross-origin'} ${frame.src} status:${frame.status}` +
      (frame.reason ? ` (${frame.reason})` : '') +
      (frame.sameOrigin ? '' : ' content not accessible'));
  }
  canonical.forEach((el, i) => {
    if ((el as Element).ownerDocument === (document as unknown)) return;
    const tag = el.tagName.toLowerCase();
    const text = getVisibleText(el, true);
    const label = fieldLabel(el);
    const parts = [`  [${i + 1}] ${tag}`];
    if (text) parts.push(`"${text}"`);
    if (label && label !== text) parts.push(`label:"${label.replace(/"/g, "'")}"`);
    lines.push(parts.join(' '));
  });
  return { section: lines.join('\n'), actionableTotal: canonical.length };
}

/** Wraps a step with named entry/exit logs and a rethrowing catch. */
async function step<T>(name: string, fn: () => Promise<T> | T): Promise<T> {
  console.log(`[hollow/pipeline] ${name}: start`);
  try {
    const result = await fn();
    console.log(`[hollow/pipeline] ${name}: done`);
    return result;
  } catch (err) {
    console.error(`[hollow/pipeline] ${name}: FAILED —`, err);
    throw err;
  }
}

function originOf(url: string | undefined): string | null {
  if (!url) return null;
  try {
    const u = new URL(url);
    return u.protocol === 'http:' || u.protocol === 'https:' ? u.origin : null;
  } catch { return null; }
}

// ─── Timing helpers ──────────────────────────────────────────────────────────

/** fetch_failed/waf payload with a coarse reason category and recovery hint. */
function networkErrorPayload(fetchErr: NetworkFetchError) {
  const isWAF = fetchErr.code === 'waf_block';
  const message = isWAF
    ? 'WAF blocked the request'
    : fetchErr.statusCode !== undefined
      ? `Site returned HTTP ${fetchErr.statusCode}`
      : fetchErr.message;
  return {
    error: isWAF ? 'waf_block' : 'fetch_failed',
    ...(fetchErr.statusCode !== undefined ? { status: fetchErr.statusCode } : {}),
    reason: fetchErr.reason,
    message,
    hint: NETWORK_REASON_HINTS[fetchErr.reason],
    tier: 'partial' as const,
    ...(isWAF ? { route: 'pwa_relay_candidate' } : {}),
  };
}

function fmtTimings(t: PipelineTimings): string {
  return `Pipeline: fetch ${t.fetch}ms | dom ${t.happydom}ms (parse ${t.parse ?? 0}ms, jsWait ${t.jsWait ?? 0}ms) | layout ${t.yoga}ms | gdg ${t.gdg}ms | session ${t.session ?? 0}ms | total ${t.total}ms`;
}

// ─── Shared: run DOM+layout+GDG on cached HTML ───────────────────────────────

async function processCachedHtml(
  cacheResult: import('./router').CacheResult,
  finalUrl: string,
  sessionId: string,
  existingSession: import('./types').SessionState | null,
  cookies: StoredCookie[],
  persist: (state: SessionState) => Promise<unknown>,
): Promise<{
  gdgMap: string; html: string; confidence: number; tier: 'cache';
  elementCount: number; actionableCount: number; tokenEstimate: number;
  jsErrors: import('./types').JSError[];
  deductions: import('./types').ConfidenceDeduction[];
  errorState?: { kind?: string; reason?: string; message?: string };
}> {
  const { window: cWin, document: cDoc, vitality: cVit } =
    await buildDOM(cacheResult.html, finalUrl);

  const { layoutMap: cLayoutMap, deductions: cDeductions, pruned: cPruned } =
    await calculateLayout(cDoc.body as unknown as Element, cWin);

  const cGdg = generateGDGSpatial(
    cDoc.body as unknown as Element, cWin, cLayoutMap,
    new Map(), new Map(), new Map(), cPruned
  );

  const source = cacheResult.source === 'bing' ? 'Bing Cache' : 'Wayback Machine';
  const cacheHeader = `[CACHE: ${source} snapshot from ${cacheResult.cacheDate}]\n[Note: content may be out of date]\n\n`;
  // Empty spatial map is never acceptable: fall back to text extraction.
  const cText = cGdg.actionableCount === 0
    ? generateTextTierGDG(cacheResult.html, finalUrl)
    : null;
  const useText = !!cText && cText.actionableCount > 0;
  const rawMap = cacheHeader + (useText
    ? '[Note: spatial map empty, showing text extraction of cached HTML]\n\n' + cText!.gdgMap
    : cGdg.map);
  const cappedContent = applyContentCap(useText ? 0.60 : 0.70, cDeductions, {
    actionableCount: useText ? cText!.actionableCount : cGdg.actionableCount,
    mapChars: rawMap.length,
  });
  const cError = detectErrorState({
    title: cDoc.title ?? '',
    text: cDoc.body?.textContent ?? htmlToText(cacheResult.html),
    actionableCount: useText ? cText!.actionableCount : cGdg.actionableCount,
  });
  const capped = applyErrorStateCap(cappedContent.score, cappedContent.deductions, cError);
  const confidence = capped.score;
  const capReason = capped.capReason ?? cappedContent.capReason;
  const gdgMap = (cError.errorState
    ? `[Error state page: ${cError.reason}. This map is the error, not the requested content.]\n\n`
    : '') + (capReason
    ? `[Confidence capped: ${capReason}.]\n\n` + rawMap
    : rawMap);

  cWin.happyDOM.close();

  // Cached snapshot scripts do not get the session jar injected: the
  // snapshot is not the live origin. The jar is still carried in the
  // session record so the next live fetch presents it.
  const sessionState: import('./types').SessionState = {
    ...(existingSession
      ? bumpSession(existingSession, cacheResult.html)
      : newSession(sessionId, finalUrl, cacheResult.html)),
    gdgMap,
    confidence,
    tier: 'cache',
    tokenEstimate: useText ? cText!.tokenEstimate : cGdg.tokenEstimate,
    cookies,
  };
  await persist(sessionState);

  return {
    gdgMap, html: cacheResult.html, confidence, tier: 'cache',
    elementCount: cLayoutMap.size, actionableCount: useText ? cText!.actionableCount : cGdg.actionableCount,
    tokenEstimate: useText ? cText!.tokenEstimate : cGdg.tokenEstimate, jsErrors: cVit.getErrors(),
    deductions: capped.deductions,
    errorState: cError.errorState
      ? { kind: cError.kind, reason: cError.reason, message: cError.message } : undefined,
  };
}

/**
 * Public entry point.
 *
 * - On Vercel (process.env.VERCEL set): each lambda is an isolated process,
 *   so there is no shared event loop to block — run inline.
 * - In a worker thread (isMainThread === false): already off the main thread,
 *   run inline to avoid infinite recursion.
 * - Locally (main thread, no VERCEL): spawn a worker thread so Happy DOM's
 *   synchronous JS execution doesn't block the HTTP event loop.
 */
export async function perceive(req: PerceiveRequest): Promise<HollowPerceiveResult> {
  if (stasisEnabled(req.runtime) && !req.htmlIsCheckpoint) {
    const sessionId = req.sessionId ? req.sessionId.replace(/^sess:/, '') : uuidv4();
    const prior = req.sessionId ? await loadSession(sessionId) : null;
    if (req.sessionId) assertExpectedVersion(prior, req.expectedVersion);
    const resume = prior?.stasisSnapshot && !req.refresh &&
      (!req.url || req.url === prior.url) && !req.html;
    const run = await stasisPerceive({
      url: req.url ?? prior?.url, html: req.html,
      cookies: prior?.cookies,
      snapshotB64: resume ? prior!.stasisSnapshot : undefined,
    });
    const result = await perceiveCore({
      ...req, sessionId, url: run.finalUrl, html: run.html,
      htmlIsCheckpoint: true, cookies: run.cookies,
    });
    const saved = await loadSession(sessionId);
    if (saved) {
      saved.stasisSnapshot = run.snapshotB64;
      saved.runtime = 'stasis';
      const t = await saveSession(saved);
      result.stateVersion = t.version;
    }
    result.runtime = 'stasis';
    result.stasis = { snapshotBytes: run.snapshotBytes, scriptsRun: run.scriptsRun, scriptsSkipped: run.scriptsSkipped };
    result.jsErrors = [...run.jsErrors, ...result.jsErrors];
    if (result.gdgMap.length > 150_000) {
      result.gdgMap = capGdgMap(result.gdgMap);
      result.tokenEstimate = Math.ceil(result.gdgMap.length / 4);
    }
    return result;
  }
  const result = (process.env.VERCEL || !isMainThread)
    ? await perceiveCore(req)
    : await perceiveInWorker(req);
  if (result.gdgMap && result.gdgMap.length > 150_000) {
    result.gdgMap = capGdgMap(result.gdgMap);
    result.tokenEstimate = Math.ceil(result.gdgMap.length / 4);
  }
  return result;
}

async function perceiveInWorker(req: PerceiveRequest): Promise<HollowPerceiveResult> {
  return new Promise((resolve, reject) => {
    // process.cwd() is the project root — reliable across Next.js webpack transforms
    const workerPath = join(process.cwd(), 'lib', 'hollow', 'pipeline-worker.ts');
    const worker = new Worker(workerPath, {
      workerData: req,
      // tsx v4: --import tsx registers the TypeScript loader for the worker
      execArgv: ['--import', 'tsx'],
    });

    worker.on('message', (msg: { ok: boolean; result?: HollowPerceiveResult; error?: string }) => {
      if (msg.ok) resolve(msg.result!);
      else reject(new Error(msg.error ?? 'Pipeline worker failed'));
    });
    worker.on('error', reject);
    worker.on('exit', code => {
      if (code !== 0) reject(new Error(`Pipeline worker exited with code ${code}`));
    });
  });
}

export async function perceiveCore(req: PerceiveRequest): Promise<HollowPerceiveResult> {
  // domDelta is opt-in: full HTML beside the map is ~5x the tokens and
  // callers who did not ask for it should not pay for it. Internal
  // callers that need it (search parsing, Mirror) pass true explicitly.
  const dd = (h: string) => (req.includeDomDelta === true ? h : '');
  // Strip optional sess: prefix — internal IDs are bare UUIDs; prefix is external-only
  const sessionId = req.sessionId ? req.sessionId.replace(/^sess:/, '') : uuidv4();
  const emit = getEmitter();
  const now = () => new Date().toISOString();

  const pipelineStart = Date.now();
  const timings: PipelineTimings = { fetch: 0, happydom: 0, yoga: 0, gdg: 0, total: 0 };
  // Diagnostic: session-save latency grows per request on a warm instance.
  // Sample event loop lag and heap to tell CPU contention apart from Redis.
  timings.heapUsedMb = Math.round(process.memoryUsage().heapUsed / 1048576);
  await new Promise<void>(resolve => {
    const t = Date.now();
    setTimeout(() => { timings.eventLoopLagMs = Date.now() - t; resolve(); }, 0);
  });

  console.log(`[hollow/pipeline] start sessionId=${sessionId} url=${req.url ?? '(html)'}`);

  // ── Step 1: Load or fetch HTML ───────────────────────────────────────────────
  let html: string;
  let finalUrl: string = req.url ?? 'about:blank';

  const loadedSession = await step('1-load-session', () =>
    req.sessionId ? loadSession(sessionId) : Promise.resolve(null)
  );
  // A session only resumes when no new target was given. If the caller
  // supplied html (act mutation) or a different url (navigate), that input
  // wins over the stored page; the session record is still reused for state.
  const existingSession =
    loadedSession && !req.html && !req.refresh && (!req.url || req.url === loadedSession.url)
      ? loadedSession
      : null;
  const priorSession = loadedSession;
  // Optimistic-concurrency guard: if the caller named the checkpoint it
  // last saw and the stored one has moved on, refuse rather than act on
  // stale state. Throws SessionVersionConflictError, routes map to 409.
  if (req.sessionId) assertExpectedVersion(loadedSession, req.expectedVersion);
  let lastStateVersion = loadedSession?.version ?? 0;

  // ── Session cookie jar ──────────────────────────────────────────────────────
  // Starts from the stored session jar, merges any updates the act route
  // harvested from the live DOM, then merges state-provider (Hydra)
  // cookies. Hydration happens before the fetch so hydrated cookies are
  // sent on the request and injected into document.cookie, not after.
  // Values are credentials and are never logged.
  let jar: StoredCookie[] = sanitizeJar(priorSession?.cookies);
  const jarMergeUrl = req.url ?? priorSession?.url ?? 'https://placeholder.invalid/';
  if (req.cookies && req.cookies.length > 0) {
    jar = mergeCookies(jar, sanitizeJar(req.cookies), jarMergeUrl);
  }
  if (req.stateId) {
    try {
      const hydrated = await getStateProvider().hydrate(sessionId, req.stateId);
      if (hydrated.cookies && hydrated.cookies.length > 0) {
        jar = mergeCookies(jar, sanitizeJar(hydrated.cookies), jarMergeUrl);
      }
      emit.emit(sessionId, 'log_entry', {
        tag: 'SYS',
        message: `[hollow/hydra] State hydrated from stateId: ${req.stateId}`,
        timestamp: now(),
      });
      // TODO: when a real provider is registered, inject
      // hydrated.localStorage into window.localStorage before scripts run.
    } catch (err) {
      console.error('[hollow/hydra] hydrate failed, continuing without it:', err instanceof Error ? err.message : err);
    }
  }

  // Every session save goes through here so the jar is dehydrated back to
  // the state provider (when one is in play) on every exit path.
  // Interaction journal: entries from the act that produced this
  // checkpoint append atomically with the save. A perceive that
  // lands on a different URL than the prior checkpoint is a
  // navigation boundary even without an act entry. Applied once:
  // some paths save twice in one request.
  let journalApplied = false;
  const persistSession = async (state: SessionState) => {
    if (!state.journal && priorSession?.journal) {
      state.journal = priorSession.journal;
    }
    if (!journalApplied) {
      journalApplied = true;
      if (req.journalAppend && req.journalAppend.length > 0) {
        state.journal = appendJournal(state.journal, req.journalAppend);
      } else if (priorSession && state.url !== priorSession.url &&
          priorSession.journal && priorSession.journal.entries.length > 0) {
        state.journal = appendJournal(state.journal, [buildJournalEntry({
          action: { type: 'navigate', url: state.url },
          pageUrl: state.url,
          checkpointVersion: (priorSession.version ?? 0) + 1,
          navigated: true,
          formSubmitted: false,
        })]);
      }
      if (priorSession) priorSession.journal = state.journal;
    }
    const timings = await saveSession(state);
    lastStateVersion = timings.version;
    // Keep the loaded base current: some paths save twice in one request
    // (cache fallback, then pipeline), and the second save must build on
    // the first save's version, not the originally loaded one.
    if (priorSession) priorSession.version = timings.version;
    if (req.stateId) {
      getStateProvider()
        .dehydrate(sessionId, req.stateId, { cookies: state.cookies ?? [] })
        .catch(err => console.error('[hollow/hydra] dehydrate error:', err instanceof Error ? err.message : err));
    }
    return timings;
  };

  // Storage harvest (level C, v2 tab path). Declared early because fast
  // routes return before the main DOM path; those tiers never execute
  // page JS, so they report the supplied snapshot back unchanged.
  let harvestedStorage: StorageHarvest | undefined;
  const storageResult = (
    url: string | undefined,
    snap: StorageSnapshot | undefined = req.storage,
  ): StorageHarvest | undefined => {
    if (!req.storage) return undefined;
    if (harvestedStorage) return harvestedStorage;
    const origin = originOf(url);
    if (!origin) return undefined;
    const clean = snap ? sanitizeStorageSnapshot(snap) : sanitizeStorageSnapshot(undefined);
    return {
      origin, local: clean.local, session: clean.session,
      indexedDB: clean.indexedDB,
      indexedDBReport: indexedDBReportOf(clean.indexedDB ?? { databases: [] }),
    };
  };
  const storageReportResult = (): HollowPerceiveResult['storageReport'] => {
    if (!req.storage) return undefined;
    const report = harvestedStorage?.indexedDBReport
      ?? indexedDBReportOf(sanitizeStorageSnapshot(req.storage).indexedDB ?? { databases: [] });
    return { indexedDB: report };
  };

  // Cookies set on a failed fetch (error response, redirect hop) still
  // belong to the session: persist them against the prior record before
  // surfacing the error, so the next step presents them.
  const preserveJarOnFetchError = async (fetchErr: unknown) => {
    if (fetchErr instanceof NetworkFetchError && fetchErr.cookies) {
      jar = fetchErr.cookies;
    }
    if (priorSession && jar.length > 0) {
      try {
        await persistSession({ ...bumpSession(priorSession, priorSession.html), cookies: jar });
      } catch { /* best effort: the fetch error is the one to surface */ }
    }
  };

  if (existingSession) {
    html = existingSession.html;
    finalUrl = existingSession.url;
    console.log(`[hollow/pipeline] 1-load-session: resuming existing session url=${finalUrl}`);
  } else if (req.html) {
    html = req.html;
    finalUrl = req.url ?? 'about:blank';
    console.log(`[hollow/pipeline] 1-load-session: using provided html length=${html.length}`);
  } else {
    if (!req.url) throw new Error('`url` is required when `html` is not provided');

    // ── Steps 1b/1c: Parallel route race ─────────────────────────────────────────
    // For URLs in MOBILE_API_REGISTRY or CACHE_FIRST_DOMAINS, fire the fast route
    // (mobile-API lookup or Wayback/Bing cache fetch) concurrently with the direct
    // network fetch.  Promise.race() returns whichever wins; if the fast-route
    // result has confidence >= 0.8 we return immediately and discard the pipeline.
    // If it loses or is below threshold the pipeline result is used instead.
    // A cache result that loses the quality race is kept as a WAF fallback.

    const RACE_MIN_CONFIDENCE = 0.8;

    // cachedFallback: a processed cache result below the confidence threshold,
    // kept in case the direct pipeline fails (WAF block etc.).
    let cachedFallback: Awaited<ReturnType<typeof processCachedHtml>> | null = null;
    let cacheResultMeta: import('./router').CacheResult | null = null;

    if (isFastRouteCandidate(req.url!)) {
      const hostname = new URL(req.url!).hostname.replace(/^www\./, '');
      emit.emitLog(sessionId, 'SYS', `Parallel route race: fast-route + pipeline for ${hostname}`);
      console.log(`[hollow/pipeline] 1-race: starting fast-route + direct fetch in parallel for ${hostname}`);

      const raceStart = Date.now();

      // Both start immediately — the race drives the decision, not sequential checks.
      const fastRoutePromise: Promise<FastRouteRaw | null> =
        fetchFastRoute(req.url!).catch(() => null);
      const directFetchPromise = fetchUrl(req.url!, jar, req.settings); // may throw NetworkFetchError

      // Sentinel value: signals that the direct pipeline fetch resolved first.
      const PIPELINE_WON = Symbol('pipeline-won');

      const raceWinner = await Promise.race([
        fastRoutePromise,
        directFetchPromise.then(
          () => PIPELINE_WON as typeof PIPELINE_WON,
          () => PIPELINE_WON as typeof PIPELINE_WON, // errors count as "pipeline settled"
        ),
      ]);

      // ── Fast route won ──────────────────────────────────────────────────────────
      if (raceWinner !== PIPELINE_WON && raceWinner !== null) {
        const raw = raceWinner as FastRouteRaw;
        const raceMs = Date.now() - raceStart;

        // Mobile API: confidence is always 1.0 — use immediately
        if (raw.kind === 'mobile-api') {
          const mr = raw.mobileResult;
          const cappedMobile = applyContentCap(1.0, [], {
            actionableCount: 0, mapChars: mr.gdgMap.length,
          });
          timings.fetch = raceMs;
          timings.total = Date.now() - pipelineStart;
          emit.emitLog(sessionId, 'SYS', `Race winner: mobile-api (${mr.domain}) in ${raceMs}ms`);
          const ts = now();
          const sessionState: SessionState = {
            ...newSession(sessionId, req.url!, ''),
            version: priorSession?.version ?? 0,
            gdgMap: mr.gdgMap,
            confidence: cappedMobile.score,
            tier: 'mobile-api',
            tokenEstimate: mr.tokenEstimate,
            timings,
            cookies: jar,
          };
          await step('8-session-save', () => persistSession(sessionState));
          emit.emit(sessionId, 'dom_delta', { html: '', url: req.url! });
          emit.emit(sessionId, 'gdg_map', { map: mr.gdgMap, confidence: cappedMobile.score, tier: 'mobile-api', actionableCount: 0, tokenEstimate: mr.tokenEstimate, timestamp: ts });
          emit.emit(sessionId, 'confidence', { score: cappedMobile.score, tier: 'mobile-api', deductions: cappedMobile.deductions, timestamp: ts });
          emit.emit(sessionId, 'log_entry', { tag: 'GDG', message: `Mobile API bypass: ${mr.domain}. Tier: mobile-api.`, timestamp: ts });
          emit.emitLog(sessionId, 'SYS', fmtTimings(timings));
          emit.emit(sessionId, 'tier', { tier: 'mobile-api' });
          console.log(`[hollow/pipeline] complete sessionId=sess:${sessionId} tier=mobile-api domain=${mr.domain} raceMs=${raceMs}`);
          return { sessionId: `sess:${sessionId}`, url: finalUrl, gdgMap: mr.gdgMap, domDelta: '', confidence: cappedMobile.score, confidenceDeductions: cappedMobile.deductions, jsErrors: [], tier: 'mobile-api', elementCount: 0, actionableCount: 0, tokenEstimate: mr.tokenEstimate, stateVersion: lastStateVersion, storage: storageResult(req.url), storageReport: storageReportResult(), timings };
        }

        // Cache: confidence 0.70 — use if above threshold; keep as WAF fallback otherwise
        if (raw.kind === 'cache') {
          console.log(`[hollow/pipeline] 1-race: cache fast-route resolved in ${raceMs}ms — processing HTML`);
          const cached = await step('1c-cache-pipeline', () =>
            processCachedHtml(raw.cacheResult, req.url!, sessionId, priorSession, jar, persistSession)
          );

          if (cached.confidence >= RACE_MIN_CONFIDENCE) {
            timings.fetch = Date.now() - raceStart;
            timings.total = Date.now() - pipelineStart;
            const source = raw.cacheResult.source === 'bing' ? 'Bing Cache' : 'Wayback Machine';
            emit.emitLog(sessionId, 'SYS', `Race winner: cache (${source}) in ${timings.fetch}ms`);
            const ts = now();
            emit.emit(sessionId, 'dom_delta', { html: cached.html, url: req.url! });
            emit.emit(sessionId, 'gdg_map', { map: cached.gdgMap, confidence: cached.confidence, tier: 'cache', actionableCount: cached.actionableCount, tokenEstimate: cached.tokenEstimate, timestamp: ts });
            emit.emit(sessionId, 'confidence', { score: cached.confidence, tier: 'cache', deductions: cached.deductions, timestamp: ts });
            emit.emit(sessionId, 'log_entry', { tag: 'GDG', message: `Cache-first hit: ${source} snapshot from ${raw.cacheResult.cacheDate}. ${cached.tokenEstimate} tokens.`, timestamp: ts });
            emit.emitLog(sessionId, 'SYS', fmtTimings(timings));
            emit.emit(sessionId, 'tier', { tier: 'cache' });
            console.log(`[hollow/pipeline] complete sessionId=sess:${sessionId} tier=cache source=${raw.cacheResult.source} raceMs=${raceMs}`);
            return { sessionId: `sess:${sessionId}`, url: finalUrl, gdgMap: cached.gdgMap, domDelta: dd(cached.html), confidence: cached.confidence, confidenceDeductions: cached.deductions, errorState: cached.errorState, jsErrors: cached.jsErrors, tier: 'cache', elementCount: cached.elementCount, actionableCount: cached.actionableCount, tokenEstimate: cached.tokenEstimate, stateVersion: lastStateVersion, storage: storageResult(req.url), storageReport: storageReportResult(), timings };
          }

          // Below confidence threshold — save for WAF fallback, continue to pipeline
          emit.emitLog(sessionId, 'SYS', `Cache route below confidence threshold (${cached.confidence.toFixed(2)}) — using pipeline`);
          console.log(`[hollow/pipeline] 1-race: cache confidence ${cached.confidence} < ${RACE_MIN_CONFIDENCE} — using as fallback only`);
          cachedFallback = cached;
          cacheResultMeta = raw.cacheResult;
        }
      }

      // ── Pipeline path (direct fetch won, or fast route below threshold) ─────────
      const fetchStart = Date.now();
      try {
        emit.emitLog(sessionId, 'SYS', `Direct fetch: ${req.url}`);
        const fetched = await directFetchPromise; // already resolved if PIPELINE_WON
        timings.fetch = Date.now() - fetchStart;
        html = fetched.html;
        finalUrl = fetched.finalUrl;
        jar = fetched.cookies;
        console.log(`[hollow/pipeline] 1-race: direct fetch resolved in ${timings.fetch}ms`);
      } catch (fetchErr) {
        // Direct fetch failed — use cached result as fallback regardless of confidence
        if (cachedFallback && cacheResultMeta) {
          if (fetchErr instanceof NetworkFetchError && fetchErr.cookies) {
            jar = fetchErr.cookies;
            await persistSession({
              ...(priorSession
                ? bumpSession(priorSession, cachedFallback.html, req.url!)
                : newSession(sessionId, req.url!, cachedFallback.html)),
              gdgMap: cachedFallback.gdgMap,
              confidence: cachedFallback.confidence,
              tier: 'cache',
              tokenEstimate: cachedFallback.tokenEstimate,
              cookies: jar,
            });
          }
          timings.fetch = Date.now() - raceStart;
          timings.total = Date.now() - pipelineStart;
          const source = cacheResultMeta.source === 'bing' ? 'Bing Cache' : 'Wayback Machine';
          emit.emitLog(sessionId, 'SYS', `Direct fetch failed — using parallel cache result (${source}) as fallback`);
          const ts = now();
          emit.emit(sessionId, 'dom_delta', { html: cachedFallback.html, url: req.url! });
          emit.emit(sessionId, 'gdg_map', { map: cachedFallback.gdgMap, confidence: cachedFallback.confidence, tier: 'cache', actionableCount: cachedFallback.actionableCount, tokenEstimate: cachedFallback.tokenEstimate, timestamp: ts });
          emit.emit(sessionId, 'confidence', { score: cachedFallback.confidence, tier: 'cache', deductions: cachedFallback.deductions, timestamp: ts });
          emit.emit(sessionId, 'log_entry', { tag: 'GDG', message: `Cache fallback: ${source} snapshot from ${cacheResultMeta.cacheDate}. ${cachedFallback.tokenEstimate} tokens.`, timestamp: ts });
          emit.emitLog(sessionId, 'SYS', fmtTimings(timings));
          emit.emit(sessionId, 'tier', { tier: 'cache' });
          console.log(`[hollow/pipeline] complete sessionId=sess:${sessionId} tier=cache-fallback source=${cacheResultMeta.source}`);
          return { sessionId: `sess:${sessionId}`, url: finalUrl, gdgMap: cachedFallback.gdgMap, domDelta: dd(cachedFallback.html), confidence: cachedFallback.confidence, confidenceDeductions: cachedFallback.deductions, errorState: cachedFallback.errorState, jsErrors: cachedFallback.jsErrors, tier: 'cache', elementCount: cachedFallback.elementCount, actionableCount: cachedFallback.actionableCount, tokenEstimate: cachedFallback.tokenEstimate, stateVersion: lastStateVersion, storage: storageResult(req.url), storageReport: storageReportResult(), timings };
        }

        // No fallback — propagate the error (WAF block, HTTP error, etc.)
        await preserveJarOnFetchError(fetchErr);
        if (fetchErr instanceof NetworkFetchError) {
          const payload = networkErrorPayload(fetchErr);
          emit.emit(sessionId, 'log_entry', { tag: 'ERR', message: payload.message, timestamp: now() });
          emit.emit(sessionId, 'tier', { tier: 'partial' });
          const wrapped = new Error(payload.message) as Error & { hollowNetworkPayload: typeof payload };
          wrapped.hollowNetworkPayload = payload;
          throw wrapped;
        }
        throw fetchErr;
      }

    } else {
      // ── Sequential path (no fast route for this URL) ──────────────────────────
      emit.emitLog(sessionId, 'SYS', `Fetching ${req.url}`);
      const fetchStart = Date.now();
      try {
        const fetched = await step('1-fetch-url', () => fetchUrl(req.url!, jar, req.settings));
        timings.fetch = Date.now() - fetchStart;
        html = fetched.html;
        finalUrl = fetched.finalUrl;
        jar = fetched.cookies;
      } catch (fetchErr) {
        await preserveJarOnFetchError(fetchErr);
        if (fetchErr instanceof NetworkFetchError) {
          const payload = networkErrorPayload(fetchErr);
          emit.emit(sessionId, 'log_entry', { tag: 'ERR', message: payload.message, timestamp: now() });
          emit.emit(sessionId, 'tier', { tier: 'partial' });
          const wrapped = new Error(payload.message) as Error & { hollowNetworkPayload: typeof payload };
          wrapped.hollowNetworkPayload = payload;
          throw wrapped;
        }
        throw fetchErr;
      }
    }
  }

  emit.emit(sessionId, 'log_entry', {
    tag: 'SYS',
    message: `Session initialized. url: ${finalUrl}`,
    timestamp: now(),
  });

  // ── Bot-challenge / JS-wall detection ───────────────────────────────────────
  // Challenge pages parse cleanly and used to score 0.95. Detect them from
  // the fetched HTML so every tier below can cap confidence and name it.
  const challenge = detectChallenge(html, finalUrl);
  if (challenge.challenge) {
    emit.emitLog(sessionId, 'WARN', `Challenge page detected (${challenge.provider}). Content was not served; confidence capped.`);
    console.log(`[hollow/pipeline] challenge detected provider=${challenge.provider} url=${finalUrl}`);
  }
  // Error-state pages (unavailable, closed, not found, denied) get
  // the same honesty treatment. Fetched-HTML verdict first; tiers
  // that execute JS re-detect on rendered text, which catches SPA
  // error banners the raw HTML does not carry.
  const htmlTitle = html.match(/<title[^>]*>([^<]*)<\/title>/i)?.[1] ?? '';
  let errorVerdict: ErrorStateVerdict = challenge.challenge
    ? { errorState: false }
    : detectErrorState({ title: htmlTitle, text: htmlToText(html) });
  const errorField = () => errorVerdict.errorState
    ? { kind: errorVerdict.kind, reason: errorVerdict.reason, message: errorVerdict.message }
    : undefined;
  const noteErrorVerdict = () => {
    if (errorVerdict.errorState) {
      emit.emitLog(sessionId, 'WARN', `Error state page detected (${errorVerdict.kind}). Requested content was not served; confidence capped.`);
      console.log(`[hollow/pipeline] error state detected kind=${errorVerdict.kind} url=${finalUrl}`);
    }
  };
  noteErrorVerdict();

  // Storage (level C, v2 tab path): inject only when the partition the
  // caller chose matches the final origin (redirects can cross origins;
  // the origin wall means one site's storage never seeds another).
  // Harvest is attached to results only when storage was supplied.
  const injectStorage = req.storage && originOf(req.url ?? finalUrl) === originOf(finalUrl)
    ? sanitizeStorageSnapshot(req.storage)
    : undefined;

  // ── Text-tier fast path — skip Happy DOM + Yoga for large text-heavy pages ────
  if (isTextHeavyPage(html, finalUrl)) {
    console.log(`[hollow/pipeline] text-tier fast path: url=${finalUrl} htmlKb=${(html.length / 1024).toFixed(1)}`);
    emit.emitLog(sessionId, 'SYS', 'Text-heavy page detected — using fast text extraction (no layout engine)');

    const textResult = generateTextTierGDG(html, finalUrl);
    const tier = 'text' as const;
    errorVerdict = challenge.challenge ? errorVerdict : detectErrorState({
      title: htmlTitle, text: htmlToText(html),
      actionableCount: textResult.actionableCount,
    });
    const cappedTextContent = applyContentCap(
      challenge.challenge ? 0.15 : 0.95,
      challenge.challenge ? [{ reason: challenge.reason!, amount: 0.80 }] : [],
      { actionableCount: textResult.actionableCount, mapChars: textResult.gdgMap.length }
    );
    const cappedText = applyErrorStateCap(
      cappedTextContent.score, cappedTextContent.deductions, errorVerdict);
    const confidence = cappedText.score;
    const textDeductions = cappedText.deductions;
    const textCapReason = cappedText.capReason ?? cappedTextContent.capReason;
    if (textCapReason) {
      textResult.gdgMap = `[Confidence capped: ${textCapReason}.]\n\n` + textResult.gdgMap;
    }
    if (errorVerdict.errorState) {
      textResult.gdgMap = `[Error state page: ${errorVerdict.reason}. This map is the error, not the requested content.]\n\n` + textResult.gdgMap;
    }
    if (challenge.challenge) {
      textResult.gdgMap = `[Challenge page: ${challenge.reason}. This map is the challenge, not the requested content.]\n\n` + textResult.gdgMap;
    }

    const sessionState: SessionState = {
      ...(priorSession
        ? bumpSession(priorSession, html, finalUrl)
        : newSession(sessionId, finalUrl, html)),
      gdgMap: textResult.gdgMap,
      confidence,
      tier,
      tokenEstimate: textResult.tokenEstimate,
      cookies: jar,
    };

    const saveStart = Date.now();
    timings.sessionDetail = await step('2t-session-save', () => persistSession({ ...sessionState, timings }));
    timings.session = Date.now() - saveStart;
    timings.total = Date.now() - pipelineStart;

    const ts = now();
    emit.emit(sessionId, 'dom_delta', { html, url: finalUrl });
    emit.emit(sessionId, 'gdg_map', {
      map: textResult.gdgMap,
      confidence,
      tier,
      actionableCount: textResult.actionableCount,
      tokenEstimate: textResult.tokenEstimate,
      timestamp: ts,
    });
    emit.emit(sessionId, 'confidence', { score: confidence, tier, deductions: textDeductions, timestamp: ts });
    emit.emit(sessionId, 'log_entry', {
      tag: 'GDG',
      message: `Text extraction complete. ${textResult.actionableCount} links. ${textResult.tokenEstimate} tokens. Confidence: ${confidence}. Tier: text.`,
      timestamp: ts,
    });
    emit.emitLog(sessionId, 'SYS', fmtTimings(timings));
    emit.emit(sessionId, 'tier', { tier });

    console.log(`[hollow/pipeline] complete sessionId=sess:${sessionId} tier=text links=${textResult.actionableCount} tokens=${textResult.tokenEstimate}`);
    return {
      sessionId: `sess:${sessionId}`,
      url: finalUrl,
      gdgMap: textResult.gdgMap,
      domDelta: dd(html),
      confidence,
      confidenceDeductions: textDeductions,
      challenge: challenge.challenge ? { provider: challenge.provider, reason: challenge.reason } : undefined,
      errorState: errorField(),
      jsErrors: [],
      tier,
      elementCount: 0,
      actionableCount: textResult.actionableCount,
      tokenEstimate: textResult.tokenEstimate,
      stateVersion: lastStateVersion,
      storage: storageResult(finalUrl, injectStorage),
      storageReport: storageReportResult(),
      timings,
    };
  }

  // ── Step 2: Happy DOM — parse HTML, execute JS ───────────────────────────────
  const domStart = Date.now();
  const { window, document, vitality, jsExecutionTimedOut, reactDetected, skippedExternalCss, popups, liveConnections, networkRequests, frames, indexedDB: indexedDBController, timings: domTimings } = await step('2-happy-dom', () =>
    buildDOM(html, finalUrl, {
      cookies: jar, storage: injectStorage, settings: req.settings,
      // Checkpoint HTML is already post-JS: re-running its scripts
      // remounts SPAs and wipes action-produced state from the map.
      // A resumed session's stored HTML is the same checkpoint, so it
      // gets the same treatment; otherwise resume recomputes the map
      // (and confidence) under different rules than the act that
      // produced the checkpoint, and the score jumps unexplained.
      disableJavaScriptEvaluation: req.htmlIsCheckpoint === true || !!existingSession,
    })
  );
  // Cookies page scripts set via document.cookie join the jar.
  try {
    jar = harvestDocumentCookies(jar, document.cookie, finalUrl);
  } catch { /* harvesting must never break perception */ }
  if (req.storage) {
    try {
      // Let async IndexedDB work the page started settle before
      // harvesting the partition back to the profile.
      await indexedDBController.drain();
      harvestedStorage = harvestStorage(window, finalUrl, indexedDBController) ?? undefined;
    } catch { /* never break perception */ }
  }
  timings.happydom = Date.now() - domStart;
  timings.parse = domTimings.parseMs;
  timings.jsWait = domTimings.jsWaitMs;

  const jsErrors = vitality.getErrors();
  console.log(`[hollow/pipeline] 2-happy-dom: jsErrors=${jsErrors.length} timedOut=${jsExecutionTimedOut} reactDetected=${reactDetected}`);

  if (jsExecutionTimedOut) {
    emit.emit(sessionId, 'log_entry', {
      tag: 'WARN',
      message: 'JS settle cap reached, proceeding with current DOM.',
      timestamp: now(),
    });
  }

  if (jsErrors.length > 0) {
    for (const err of jsErrors) {
      emit.emit(sessionId, 'log_entry', {
        tag: 'WARN',
        message: `${err.type}: ${err.message}`,
        timestamp: now(),
      });
    }
    emit.emit(sessionId, 'js_errors', { errors: jsErrors });
  }

  const body = document.body;
  if (!body) {
    throw new Error('Happy DOM produced no document.body — HTML may be invalid');
  }
  console.log(`[hollow/pipeline] 2-happy-dom: body children=${body.children.length}`);

  // ── Step 2b: VDOM Hijack — React Fiber tree extraction ───────────────────────
  // If React registered itself on the injected DevTools hook, walk the Fiber
  // tree and emit a state-based GDG map. Skip the full yoga/grid pipeline.
  if (reactDetected) {
    const vdomResult = await step('2b-vdom-hijack', () => {
      const roots = findFiberRoots(window);
      console.log(`[hollow/pipeline] 2b-vdom-hijack: fiberRoots=${roots.length}`);
      if (roots.length === 0) return null;
      const allNodes = roots.flatMap(root => traverseFiber(root));
      if (allNodes.length < 10) return null;
      // Canonical ID remap: vdom map IDs must equal act elementIds.
      const canonical = listActionable(document as never);
      const idByElement = new Map<object, number>();
      canonical.forEach((el, i) => idByElement.set(el as object, i + 1));
      const remap = (nodes: typeof allNodes) => {
        for (const node of nodes) {
          const id = node.element ? idByElement.get(node.element) : undefined;
          node.id = id ?? null;
          node.isActionable = id !== undefined;
          if (id !== undefined && node.element) {
            const at = getActionType(node.element as Element);
            node.actionType = at === 'hover' ? 'click' : at;
          }
          remap(node.children);
        }
      };
      remap(allNodes);
      return generateVDOMMap(allNodes);
    });

    if (vdomResult) {
      console.log(`[hollow/pipeline] 2b-vdom-hijack: nodes=${vdomResult.nodeCount} actionable=${vdomResult.actionableCount}`);

      const tier = 'vdom' as const;
      if (!challenge.challenge) {
        errorVerdict = detectErrorState({
          title: document.title ?? '',
          text: document.body?.textContent ?? '',
          actionableCount: vdomResult.actionableCount,
          formFieldCount: document.querySelectorAll('input, textarea, select').length,
        });
        noteErrorVerdict();
      }
      const cappedVdomContent = applyContentCap(challenge.challenge ? 0.15 : 0.85,
        challenge.challenge ? [{ reason: challenge.reason!, amount: 0.80 }] : [],
        { actionableCount: vdomResult.actionableCount, mapChars: vdomResult.gdgMap.length });
      const cappedVdom = applyErrorStateCap(
        cappedVdomContent.score, cappedVdomContent.deductions, errorVerdict);
      const confidence = cappedVdom.score;
      const deductions = cappedVdom.deductions;
      const vdomCapReason = cappedVdom.capReason ?? cappedVdomContent.capReason;
      if (vdomCapReason) {
        vdomResult.gdgMap = `[Confidence capped: ${vdomCapReason}.]\n\n` + vdomResult.gdgMap;
      }
      if (errorVerdict.errorState) {
        vdomResult.gdgMap = `[Error state page: ${errorVerdict.reason}. This map is the error, not the requested content.]\n\n` + vdomResult.gdgMap;
      }

      const frameSection = frameMapSection(document as never, frames);
      if (frameSection.section) {
        vdomResult.gdgMap += '\n' + frameSection.section;
        vdomResult.actionableCount = Math.max(
          vdomResult.actionableCount, frameSection.actionableTotal);
        vdomResult.tokenEstimate = Math.ceil(vdomResult.gdgMap.length / 4);
      }
      const liveHtml = serializeDocument(document, html);

      const sessionState: SessionState = {
        ...(priorSession
          ? bumpSession(priorSession, liveHtml, finalUrl)
          : newSession(sessionId, finalUrl, liveHtml)),
        gdgMap: vdomResult.gdgMap,
        confidence,
        tier,
        tokenEstimate: vdomResult.tokenEstimate,
        cookies: jar,
      };

      const saveStart = Date.now();
      timings.sessionDetail = await step('8-session-save', () => persistSession({ ...sessionState, timings }));
      timings.session = Date.now() - saveStart;
      timings.total = Date.now() - pipelineStart;
      window.happyDOM.close();

      const ts = now();
      emit.emit(sessionId, 'dom_delta', { html: liveHtml, url: finalUrl });
      emit.emit(sessionId, 'gdg_map', {
        map: vdomResult.gdgMap,
        confidence,
        tier,
        actionableCount: vdomResult.actionableCount,
        tokenEstimate: vdomResult.tokenEstimate,
        timestamp: ts,
      });
      emit.emit(sessionId, 'confidence', { score: confidence, tier, deductions, timestamp: ts });
      emit.emit(sessionId, 'log_entry', {
        tag: 'VDOM',
        message: `React Fiber tree extracted. ${vdomResult.nodeCount} nodes. ${vdomResult.actionableCount} actionable. Confidence: ${confidence}. Tier: vdom.`,
        timestamp: ts,
      });
      emit.emitLog(sessionId, 'SYS', fmtTimings(timings));
      emit.emit(sessionId, 'tier', { tier });

      console.log(
        `[hollow/pipeline] complete sessionId=sess:${sessionId} confidence=${confidence} tier=${tier} elements=${vdomResult.nodeCount} redisWrite=OK`
      );

      return {
        sessionId: `sess:${sessionId}`,
        url: finalUrl,
        gdgMap: vdomResult.gdgMap,
        domDelta: dd(liveHtml),
        confidence,
        confidenceDeductions: deductions,
        challenge: challenge.challenge ? { provider: challenge.provider, reason: challenge.reason } : undefined,
      errorState: errorField(),
        jsErrors,
        tier,
        elementCount: vdomResult.nodeCount,
        actionableCount: vdomResult.actionableCount,
        tokenEstimate: vdomResult.tokenEstimate,
        stateVersion: lastStateVersion,
        storage: storageResult(finalUrl, injectStorage),
        storageReport: storageReportResult(),
        ...(popups.length ? { popups } : {}),
    ...(frames.length ? { frames } : {}),
        ...(liveConnections.length ? { liveConnections } : {}),
        ...(networkRequests.length ? { networkRequests } : {}),
        timings,
      };
    }

    console.log('[hollow/pipeline] 2b-vdom-hijack: insufficient nodes — falling through to spatial pipeline');
  }

  // ── Steps 3–4: CSS + Yoga Flexbox layout ────────────────────────────────────
  const yogaStart = Date.now();
  let layoutMap: Awaited<ReturnType<typeof calculateLayout>>['layoutMap'];
  let layoutDeductions: Awaited<ReturnType<typeof calculateLayout>>['deductions'];
  let prunedInfo: Awaited<ReturnType<typeof calculateLayout>>['pruned'];
  try {
    const layoutResult = await step('3-yoga-layout', () =>
      calculateLayout(body as unknown as Element, window)
    );
    layoutMap = layoutResult.layoutMap;
    layoutDeductions = layoutResult.deductions;
    prunedInfo = layoutResult.pruned;
    console.log(`[hollow/pipeline] 3-yoga-layout: mapped=${layoutMap.size} deductions=${layoutDeductions.length}`);
  } catch (err) {
    console.warn(`[hollow/pipeline] 3-yoga-layout: layout failed, continuing with empty map — ${err instanceof Error ? err.message : err}`);
    layoutMap = new Map();
    layoutDeductions = [{ reason: 'yoga layout failed (CSS parse error)', amount: 0.25 }];
    emit.emit(sessionId, 'log_entry', {
      tag: 'WARN',
      message: 'Layout engine failed — falling back to structure-only map (lower confidence)',
      timestamp: now(),
    });
  }

  // ── Step 5: CSS Grid resolver ─────────────────────────────────────────────────
  // Grid resolution needs Yoga boxes for containers; when layout was
  // skipped for a large page there are none, and walking every element
  // resolving styles is the single most expensive step on big pages.
  // Pruned layout skips it for the same reason: grid containers stack
  // as blocks in the pruned tree and the deduction says approximate.
  let gridLayouts = new Map<Element, LayoutBox>();
  let gridMeta = new Map<Element, { col: number; row: number }>();
  let gridColCounts = new Map<Element, number>();
  if (layoutMap.size > 0 && !prunedInfo) {
    const grid = await step('5-grid-resolver', () =>
      applyGridLayout(body as unknown as Element, window, layoutMap, layoutDeductions)
    );
    gridLayouts = grid.gridLayouts;
    gridMeta = grid.gridMeta;
    gridColCounts = grid.gridColCounts;
    console.log(`[hollow/pipeline] 5-grid-resolver: grid cells=${gridLayouts.size}`);
  }
  timings.yoga = Date.now() - yogaStart;

  // ── Step 6: GDG Spatial ──────────────────────────────────────────────────────
  const gdgStart = Date.now();
  let gdg = await step('6-gdg-spatial', () =>
    Promise.resolve(generateGDGSpatial(
      body as unknown as Element,
      window,
      layoutMap,
      gridLayouts,
      gridMeta,
      gridColCounts,
      prunedInfo
    ))
  );
  timings.gdg = Date.now() - gdgStart;
  console.log(`[hollow/pipeline] 6-gdg-spatial: tokens=${gdg.tokenEstimate} actionable=${gdg.actionableCount}`);

  // ── Step 6b: Empty-map guard ────────────────────────────────────────────────
  // Live JS can destroy a good server-rendered page: BBC's React hydration
  // empties #__next inside Happy DOM, leaving one empty div and a viewport
  // header as the whole map. Locally this never showed because external JS
  // loading is disabled behind a proxy, so SSR content survived. An empty
  // map at any tier is unacceptable, so fall back to text extraction of the
  // originally fetched HTML, which still carries the server-rendered links.
  let usedTextFallback = false;
  if (gdg.actionableCount === 0) {
    const textFallback = generateTextTierGDG(html, finalUrl);
    if (textFallback.actionableCount > 0) {
      usedTextFallback = true;
      gdg = {
        ...gdg,
        map: '[Note: spatial map empty after JS execution, showing text extraction of server-rendered HTML]\n\n' + textFallback.gdgMap,
        actionableCount: textFallback.actionableCount,
        tokenEstimate: textFallback.tokenEstimate,
      };
      layoutDeductions.push({
        reason: 'spatial map empty after JS execution, text extraction fallback used',
        amount: 0.15,
      });
      console.log(`[hollow/pipeline] 6b-empty-map-guard: text fallback links=${textFallback.actionableCount}`);
      emit.emit(sessionId, 'log_entry', {
        tag: 'WARN',
        message: 'Spatial map empty after JS execution. Returning text extraction of server-rendered HTML.',
        timestamp: now(),
      });
    }
  }

  // ── Step 7: Confidence scoring ────────────────────────────────────────────────
  if (skippedExternalCss && layoutMap.size > 0) {
    // Geometry came from inline styles and defaults, not the site's
    // stylesheets. Say so in the score instead of silently approximating.
    layoutDeductions.push({ reason: 'external stylesheets not loaded, layout approximate', amount: 0.05 });
  }
  if (jsExecutionTimedOut) {
    layoutDeductions.push({ reason: 'JS execution timeout, partial DOM', amount: 0.15 });
  }
  if (gdg.actionableCount === 0) {
    layoutDeductions.push({ reason: 'no actionable elements found in map', amount: 0.50 });
  }
  if (challenge.challenge) {
    layoutDeductions.push({ reason: challenge.reason!, amount: 0.80 });
    gdg = {
      ...gdg,
      map: `[Challenge page: ${challenge.reason}. This map is the challenge, not the requested content.]\n\n` + gdg.map,
    };
  }
  if (!challenge.challenge) {
    errorVerdict = detectErrorState({
      title: document.title ?? '',
      text: document.body?.textContent ?? '',
      actionableCount: gdg.actionableCount,
      formFieldCount: document.querySelectorAll('input, textarea, select').length,
    });
    noteErrorVerdict();
    if (errorVerdict.errorState) {
      gdg = {
        ...gdg,
        map: `[Error state page: ${errorVerdict.reason}. This map is the error, not the requested content.]\n\n` + gdg.map,
      };
    }
  }

  const scored = await step('7-confidence', () =>
    Promise.resolve(scoreConfidence(layoutDeductions, jsErrors))
  );
  const cappedSpatialContent = applyContentCap(scored.score, scored.deductions, {
    actionableCount: gdg.actionableCount,
    mapChars: gdg.map.length,
  });
  const cappedSpatial = applyErrorStateCap(
    cappedSpatialContent.score, cappedSpatialContent.deductions, errorVerdict);
  const deductions = cappedSpatial.deductions;
  const spatialCapReason = cappedSpatial.capReason ?? cappedSpatialContent.capReason;
  if (spatialCapReason) {
    gdg = { ...gdg, map: `[Confidence capped: ${spatialCapReason}.]\n\n` + gdg.map };
  }
  const tier = usedTextFallback ? 'text' as const
    : cappedSpatial.score >= 0.8 ? scored.tier : 'partial' as const;
  const confidence = Math.round(cappedSpatial.score * 100) / 100;
  console.log(`[hollow/pipeline] 7-confidence: score=${confidence} tier=${tier}`);

  // ── Step 7b: Cache Bypass ─────────────────────────────────────────────────────
  // Triggers when: (a) confidence < 0.5 on a read-only URL, OR
  //                (b) GDG map looks like a consent/cookie wall.
  const consentWall = !req.html && isConsentWall(gdg.map);
  if (consentWall) {
    emit.emit(sessionId, 'log_entry', { tag: 'WARN', message: 'Consent wall detected — attempting cache bypass.', timestamp: now() });
    console.log('[hollow/pipeline] 7b: consent wall detected, triggering cache bypass');
  }

  if (!req.html && !usedTextFallback && (confidence < 0.5 || (consentWall && gdg.actionableCount < 10)) && isReadOnlyUrl(finalUrl)) {
    const cacheResult = await step('7b-cache-bypass', () => tryCacheBypass(finalUrl, 'Cache fallback'));
    if (cacheResult) {
      window.happyDOM.close();
      const cached = await step('7b-cache-pipeline', () =>
        processCachedHtml(cacheResult, finalUrl, sessionId, priorSession, jar, persistSession)
      );
      const cTs = now();
      const source = cacheResult.source === 'bing' ? 'Bing Cache' : 'Wayback Machine';
      emit.emit(sessionId, 'dom_delta', { html: cached.html, url: finalUrl });
      emit.emit(sessionId, 'gdg_map', { map: cached.gdgMap, confidence: cached.confidence, tier: 'cache', actionableCount: cached.actionableCount, tokenEstimate: cached.tokenEstimate, timestamp: cTs });
      emit.emit(sessionId, 'confidence', { score: cached.confidence, tier: 'cache', deductions: cached.deductions, timestamp: cTs });
      emit.emit(sessionId, 'log_entry', { tag: 'GDG', message: `Cache bypass: ${source} snapshot from ${cacheResult.cacheDate}. ${cached.tokenEstimate} tokens. Confidence: ${cached.confidence}.`, timestamp: cTs });
      timings.total = Date.now() - pipelineStart;
      emit.emitLog(sessionId, 'SYS', fmtTimings(timings));
      emit.emit(sessionId, 'tier', { tier: 'cache' });
      console.log(`[hollow/pipeline] complete sessionId=sess:${sessionId} tier=cache source=${cacheResult.source}`);
      return { sessionId: `sess:${sessionId}`, url: finalUrl, gdgMap: cached.gdgMap, domDelta: dd(cached.html), confidence: cached.confidence, confidenceDeductions: cached.deductions, errorState: cached.errorState, jsErrors: cached.jsErrors, tier: 'cache', elementCount: cached.elementCount, actionableCount: cached.actionableCount, tokenEstimate: cached.tokenEstimate, stateVersion: lastStateVersion, storage: storageResult(req.url), storageReport: storageReportResult(), timings };
    }
  }

  const frameSection = frameMapSection(document as never, frames);
  if (frameSection.section && !usedTextFallback) {
    gdg.map += '\n' + frameSection.section;
    gdg.actionableCount = Math.max(gdg.actionableCount, frameSection.actionableTotal);
    gdg.tokenEstimate = Math.ceil(gdg.map.length / 4);
  }

  // ── Step 8: Session persistence ───────────────────────────────────────────────
  const liveHtml = usedTextFallback ? html : serializeDocument(document, html);

  const sessionState: SessionState = {
    ...(priorSession
      ? bumpSession(priorSession, liveHtml, finalUrl)
      : newSession(sessionId, finalUrl, liveHtml)),
    gdgMap: gdg.map,
    confidence,
    tier,
    tokenEstimate: gdg.tokenEstimate,
    cookies: jar,
  };

  const saveStart = Date.now();
  timings.sessionDetail = await step('8-session-save', () => persistSession({ ...sessionState, timings }));
  timings.session = Date.now() - saveStart;
  timings.total = Date.now() - pipelineStart;
  const scrollState = (window.scrollX || window.scrollY)
    ? { x: window.scrollX || 0, y: window.scrollY || 0 } : undefined;

  window.happyDOM.close();

  // ── Step 9: SSE emit → Matrix Mirror ──────────────────────────────────────────
  const ts = now();

  emit.emit(sessionId, 'dom_delta', { html: liveHtml, url: finalUrl });
  emit.emit(sessionId, 'gdg_map', {
    map: gdg.map,
    confidence,
    tier,
    actionableCount: gdg.actionableCount,
    tokenEstimate: gdg.tokenEstimate,
    timestamp: ts,
  });
  emit.emit(sessionId, 'confidence', { score: confidence, tier, deductions, timestamp: ts });
  emit.emit(sessionId, 'log_entry', {
    tag: 'GDG',
    message: `Perception map generated. ${gdg.tokenEstimate} tokens. Confidence: ${confidence}. Tier: ${tier}.`,
    timestamp: ts,
  });
  emit.emitLog(sessionId, 'SYS', fmtTimings(timings));

  if (deductions.length > 0) {
    for (const d of deductions) {
      emit.emit(sessionId, 'log_entry', {
        tag: 'WARN',
        message: `Confidence deduction -${d.amount.toFixed(2)}: ${d.reason}`,
        timestamp: ts,
      });
    }
  }

  if (tier === 'partial') {
    emit.emit(sessionId, 'log_entry', {
      tag: 'WARN',
      message: `Confidence ${confidence} below threshold. Returning partial map — consider VDOM Hijack or Router upgrade.`,
      timestamp: ts,
    });
  }

  emit.emit(sessionId, 'tier', { tier });

  // ── Step 10: Response ──────────────────────────────────────────────────────────
  console.log(
    `[hollow/pipeline] complete sessionId=sess:${sessionId} confidence=${confidence} tier=${tier} elements=${layoutMap.size} fetch=${timings.fetch}ms dom=${timings.happydom}ms yoga=${timings.yoga}ms gdg=${timings.gdg}ms total=${timings.total}ms`
  );

  return {
    sessionId: `sess:${sessionId}`,
    url: finalUrl,
    gdgMap: gdg.map,
    domDelta: dd(liveHtml),
    confidence,
    confidenceDeductions: deductions,
    challenge: challenge.challenge ? { provider: challenge.provider, reason: challenge.reason } : undefined,
    errorState: errorField(),
    jsErrors,
    tier,
    elementCount: layoutMap.size,
    actionableCount: gdg.actionableCount,
    tokenEstimate: gdg.tokenEstimate,
    stateVersion: lastStateVersion,
    storage: storageResult(finalUrl, injectStorage),
    storageReport: storageReportResult(),
    ...(popups.length ? { popups } : {}),
    ...(frames.length ? { frames } : {}),
    ...(liveConnections.length ? { liveConnections } : {}),
    ...(networkRequests.length ? { networkRequests } : {}),
    ...(scrollState ? { scrollState } : {}),
    timings,
  };
}
