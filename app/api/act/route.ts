/**
 * POST /api/act
 *
 * Performs an action (click, fill, navigate, scroll, select, hover) against
 * the session DOM state, then re-runs the full perception pipeline.
 */

export const runtime = 'nodejs';
export const maxDuration = 60;

import { NextRequest, NextResponse } from 'next/server';
import { loadSession, assertExpectedVersion, SessionVersionConflictError } from '@/lib/hollow/session';
import { buildDOM } from '@/lib/hollow/dom';
import { perceive } from '@/lib/hollow/pipeline';
import { getEmitter } from '@/lib/hollow/sse-emitter';
import { findFiberRoots, findFiberById } from '@/lib/hollow/vdom';
import type { ActRequest } from '@/lib/hollow/types';
import { checkRateLimit, rateLimitResponse } from '@/lib/hollow/rate-limit';
import { harvestDocumentCookies, sanitizeJar } from '@/lib/hollow/cookies';

export async function POST(req: NextRequest): Promise<NextResponse> {
  // Act was previously unlimited. Same three-layer design as perceive,
  // with a little more headroom for fill-click pairs in an agent loop.
  const verdict = await checkRateLimit(req, 'act');
  if (!verdict.allowed) return rateLimitResponse('act', verdict);
  let body: Partial<ActRequest>;

  try {
    body = await req.json();
  } catch {
    return NextResponse.json({ error: 'Invalid JSON body' }, { status: 400 });
  }

  if (!body.sessionId) {
    return NextResponse.json({ error: '`sessionId` is required' }, { status: 400 });
  }

  if (!body.action || !body.action.type) {
    return NextResponse.json({ error: '`action.type` is required' }, { status: 400 });
  }

  // Strip sess: prefix — internal KV keys use bare UUIDs
  const sessionId = body.sessionId.replace(/^sess:/, '');

  const session = await loadSession(sessionId);
  if (!session) {
    return NextResponse.json(
      { error: `Session ${body.sessionId} not found or expired` },
      { status: 404 }
    );
  }

  try {
    // Refuse to act on a stale checkpoint when the caller named the
    // version it last saw. 409 carries currentVersion for reconcile.
    assertExpectedVersion(session, body.expectedVersion);
    // Load the persisted DOM and apply the action
    // Act needs real click handlers, so external bundles load here even on
    // SSR-rich pages where perceive skips them for speed.
    const { window, document, vitality } = await buildDOM(session.html, session.url, { externalResources: 'full', cookies: session.cookies });
    const jsErrors = vitality.getErrors();

    const action = body.action;

    // ── Apply the action to the DOM ─────────────────────────────────────────
    if (action.type === 'navigate' && action.url) {
      // Navigate: treat as a new perceive with the new URL. Cookies the
      // current page's scripts set ride along into the session jar.
      const jar = harvestDocumentCookies(sanitizeJar(session.cookies), document.cookie, session.url);
      window.happyDOM.close();
      return NextResponse.json(
        { ...(await perceive({ url: action.url, sessionId: body.sessionId, cookies: jar, expectedVersion: body.expectedVersion })), contentTrust: 'untrusted-page-content' },
        { status: 200, headers: verdict.headers }
      );
    }

    if (action.elementId !== undefined) {
      let target: HTMLElement | undefined;

      if (session.tier === 'vdom') {
        // VDOM session: resolve element ID via the Fiber tree.
        // React re-registers on the hook during buildDOM, so findFiberRoots
        // returns the committed Fiber tree. The stateNode of a HostComponent
        // (tag=5) is the actual Happy DOM element.
        const roots = findFiberRoots(window as unknown as Record<string, unknown>);
        const fiber = roots.length > 0 ? findFiberById(roots, action.elementId) : null;
        if (fiber?.stateNode) {
          target = fiber.stateNode as HTMLElement;
        }
      } else {
        // Spatial session: resolve by position in interactive element list.
        const allInteractive = Array.from(
          document.querySelectorAll('a, button, input, select, textarea, [role], [onclick], [tabindex]')
        );
        target = allInteractive[action.elementId - 1] as unknown as HTMLElement | undefined;
      }

      if (!target) {
        window.happyDOM.close();
        return NextResponse.json(
          { error: `Element ID ${action.elementId} not found` },
          { status: 404 }
        );
      }

      if (action.type === 'fill' && action.value !== undefined) {
        (target as unknown as HTMLInputElement).value = action.value;
        // The mutated DOM is persisted via outerHTML, which serializes
        // attributes, not the value property. Mirror the fill into the
        // attribute (or textarea text) so it survives re-perception and
        // session storage. Password values are never written to markup.
        const targetTag = target.tagName?.toLowerCase();
        const targetType = (target.getAttribute?.('type') ?? 'text').toLowerCase();
        if (targetTag === 'textarea') {
          target.textContent = action.value;
        } else if (targetTag === 'input' && targetType !== 'password') {
          target.setAttribute('value', action.value);
        }
        target.dispatchEvent(new (window.Event as unknown as typeof Event)('input', { bubbles: true }));
        target.dispatchEvent(new (window.Event as unknown as typeof Event)('change', { bubbles: true }));
      } else if (action.type === 'click') {
        target.click();
      } else if (action.type === 'select' && action.value !== undefined) {
        (target as unknown as HTMLSelectElement).value = action.value;
        target.dispatchEvent(new (window.Event as unknown as typeof Event)('change', { bubbles: true }));
      }

      // Wait for any JS reactions, capped so a page with pending timers
      // or long-polling cannot hang the action indefinitely.
      try {
        await Promise.race([
          window.happyDOM.waitUntilComplete(),
          new Promise<void>(resolve => setTimeout(resolve, 2500)),
        ]);
      } catch { /* ignore */ }

      // Clicking a link navigates: Happy DOM does not perform navigation
      // itself, so resolve the href and perceive the target page.
      if (action.type === 'click') {
        const href = target.getAttribute?.('href');
        if (href && !href.startsWith('#') && !href.startsWith('javascript:')) {
          const targetUrl = new URL(href, session.url).toString();
          const jar = harvestDocumentCookies(sanitizeJar(session.cookies), document.cookie, session.url);
          window.happyDOM.close();
          return NextResponse.json(
            { ...(await perceive({ url: targetUrl, sessionId, cookies: jar, expectedVersion: body.expectedVersion })), contentTrust: 'untrusted-page-content' },
            { status: 200, headers: verdict.headers }
          );
        }
      }
    }

    // Emit ACT event for Matrix Mirror highlight before re-perception
    if (action.elementId !== undefined) {
      getEmitter().emit(sessionId, 'log_entry', {
        tag: 'ACT',
        message: `${action.type} element #${action.elementId}`,
        timestamp: new Date().toISOString(),
        elementId: action.elementId,
      });
    }

    // Capture the mutated DOM before closing. Re-perceiving by URL alone
    // would refetch the original page and discard fill/click state.
    const mutatedHtml = document.documentElement?.outerHTML ?? session.html;
    const jar = harvestDocumentCookies(sanitizeJar(session.cookies), document.cookie, session.url);
    window.happyDOM.close();

    const intervention = body.intervention;
    const result = await perceive({
      html: mutatedHtml,
      url: session.url,
      sessionId,
      cookies: jar,
      expectedVersion: body.expectedVersion,
    });

    // Surface any intervention in the response for Matrix Mirror
    return NextResponse.json(
      { ...result, contentTrust: 'untrusted-page-content', intervention: intervention ?? null, jsErrors },
      { status: 200, headers: verdict.headers }
    );
  } catch (err) {
    if (err instanceof SessionVersionConflictError) {
      return NextResponse.json(
        { error: err.message, code: err.code, currentVersion: err.currentVersion, expectedVersion: err.expectedVersion },
        { status: 409 }
      );
    }
    console.error('[hollow/act]', err);
    // Generic message: internal error detail stays in server logs.
    return NextResponse.json({ error: 'Action failed' }, { status: 500 });
  }
}
