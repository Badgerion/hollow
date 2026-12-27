/**
 * Shared act implementation for v1 POST /api/act and v2 tab act.
 * Extracted verbatim from the v1 route in rebuild phase 1 so both
 * surfaces run identical pipeline behavior. Routes own rate limiting,
 * body parsing, and response wrapping; this owns the action itself.
 * Throws SessionVersionConflictError on expectedVersion mismatch.
 */

import { loadSession, assertExpectedVersion } from './session';
import { buildDOM } from './dom';
import { perceive } from './pipeline';
import { getEmitter } from './sse-emitter';
import { findFiberRoots, findFiberById } from './vdom';
import type { ActAction } from './types';
import { harvestDocumentCookies, sanitizeJar } from './cookies';

export interface ActMeta {
  actionType: string;
  elementId?: number;
  /** Input type of a filled element, so callers never persist passwords. */
  inputType?: string;
  finalUrl?: string;
}

export interface ActOutcome {
  status: number;
  payload: Record<string, unknown>;
  meta: ActMeta;
}

export async function performAct(
  sessionIdRaw: string,
  action: ActAction,
  expectedVersion?: number,
  intervention?: string,
): Promise<ActOutcome> {
  const meta: ActMeta = { actionType: action.type };
  // Strip sess: prefix — internal KV keys use bare UUIDs
  const sessionId = sessionIdRaw.replace(/^sess:/, '');

  const session = await loadSession(sessionId);
  if (!session) {
    return { status: 404, payload: { error: `Session ${sessionIdRaw} not found or expired` }, meta };
  }

  try {
    // Refuse to act on a stale checkpoint when the caller named the
    // version it last saw. 409 carries currentVersion for reconcile.
    assertExpectedVersion(session, expectedVersion);
    // Load the persisted DOM and apply the action
    // Act needs real click handlers, so external bundles load here even on
    // SSR-rich pages where perceive skips them for speed.
    const { window, document, vitality } = await buildDOM(session.html, session.url, { externalResources: 'full', cookies: session.cookies });
    const jsErrors = vitality.getErrors();

  

    // ── Apply the action to the DOM ─────────────────────────────────────────
    if (action.type === 'navigate' && action.url) {
      // Navigate: treat as a new perceive with the new URL. Cookies the
      // current page's scripts set ride along into the session jar.
      const jar = harvestDocumentCookies(sanitizeJar(session.cookies), document.cookie, session.url);
      window.happyDOM.close();
      const result = await perceive({ url: action.url, sessionId: sessionIdRaw, cookies: jar, expectedVersion });
      return { status: 200, payload: { ...result, contentTrust: 'untrusted-page-content' }, meta: { ...meta, finalUrl: action.url } };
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
        return { status: 404, payload: { error: `Element ID ${action.elementId} not found` }, meta };
      }

      if (action.elementId !== undefined) meta.elementId = action.elementId;
      if (action.type === 'fill' && action.value !== undefined) {
        (target as unknown as HTMLInputElement).value = action.value;
        // The mutated DOM is persisted via outerHTML, which serializes
        // attributes, not the value property. Mirror the fill into the
        // attribute (or textarea text) so it survives re-perception and
        // session storage. Password values are never written to markup.
        const targetTag = target.tagName?.toLowerCase();
        const targetType = (target.getAttribute?.('type') ?? 'text').toLowerCase();
        meta.inputType = targetType;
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
          const result = await perceive({ url: targetUrl, sessionId, cookies: jar, expectedVersion });
          return { status: 200, payload: { ...result, contentTrust: 'untrusted-page-content' }, meta: { ...meta, finalUrl: targetUrl } };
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

  
    const result = await perceive({
      html: mutatedHtml,
      url: session.url,
      sessionId,
      cookies: jar,
      expectedVersion,
    });

    // Surface any intervention in the response for Matrix Mirror
    return {
      status: 200,
      payload: { ...result, contentTrust: 'untrusted-page-content', intervention: intervention ?? null, jsErrors },
      meta: { ...meta, finalUrl: session.url },
    };
  } catch (err) {
    throw err;
  }
}
