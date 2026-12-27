/**
 * V2 tab runtime: perceive and act for a tab, reusing the v1 pipeline.
 *
 * Before each action the profile cookie jar is merged into the tab's
 * backing session; after, the session jar merges back into the profile.
 * That is what makes the jar profile-scoped in v2 while v1 sessions keep
 * their isolated per-session jars. Tab navigation stack, history, form
 * values, chosen IDs, and stateVersion are updated from the outcome.
 */

import { perceive } from './pipeline';
import { performAct } from './act';
import { loadSession } from './session';
import {
  type Profile, type Tab, assertCapability, capabilityForAction,
  recordNavigation, appendHistory, saveTab, syncJarIntoProfile,
  CapabilityDeniedError,
} from './browser';
import type { ActAction, HollowPerceiveResult } from './types';

function titleFromHtml(html: string | undefined): string | undefined {
  if (!html) return undefined;
  const m = /<title[^>]*>([^<]{1,300})<\/title>/i.exec(html);
  return m ? m[1].trim() : undefined;
}

async function afterAction(
  profile: Profile,
  tab: Tab,
  finalUrl: string,
  stateVersion: number,
  transitionHint: 'navigate' | 'act',
): Promise<void> {
  const session = await loadSession(tab.sessionId);
  const url = session?.url ?? finalUrl;
  const title = titleFromHtml(session?.html);
  const transition = recordNavigation(tab, url, title);
  tab.stateVersion = stateVersion;
  if (tab.status === 'reconciling') tab.status = 'live';
  appendHistory(profile, {
    tabId: tab.tabId,
    url,
    title,
    transition: transition === 'reload' && transitionHint === 'act' ? 'act' : transition,
    at: Date.now(),
  });
  await syncJarIntoProfile(profile, session?.cookies, url);
  await saveTab(tab);
}

export async function tabPerceive(
  profile: Profile,
  tab: Tab,
  opts: { url?: string; expectedVersion?: number; includeDomDelta?: boolean },
): Promise<HollowPerceiveResult> {
  const url = opts.url ?? tab.currentUrl ?? undefined;
  if (!url) {
    throw Object.assign(new Error('Tab has no current URL. Pass `url` to navigate.'), { status: 400 });
  }
  if (opts.url && opts.url !== tab.currentUrl) assertCapability(tab, 'navigate');
  const result = await perceive({
    url,
    sessionId: tab.sessionId,
    cookies: profile.cookies,
    expectedVersion: opts.expectedVersion,
    includeDomDelta: opts.includeDomDelta,
  });
  await afterAction(profile, tab, url, result.stateVersion, 'navigate');
  return result;
}

export interface TabActOutcome {
  status: number;
  payload: Record<string, unknown>;
}

export async function tabAct(
  profile: Profile,
  tab: Tab,
  action: Omit<ActAction, 'type'> & { type: string },
  expectedVersion?: number,
): Promise<TabActOutcome> {
  const capability = capabilityForAction(action.type);
  if (!capability) {
    return { status: 400, payload: { error: `Unknown action type: ${action.type}` } };
  }
  try {
    assertCapability(tab, capability);
  } catch (err) {
    if (err instanceof CapabilityDeniedError) {
      tab.events.push({ type: 'capability-denied', detail: capability, at: Date.now() });
      await saveTab(tab);
    }
    throw err;
  }

  if (action.type === 'back' || action.type === 'forward') {
    const nextIndex = tab.stackIndex + (action.type === 'back' ? -1 : 1);
    const url = tab.stack[nextIndex];
    if (!url) {
      return { status: 400, payload: { error: `No ${action.type} entry in tab history` } };
    }
    const result = await tabPerceive(profile, tab, { url, expectedVersion });
    return { status: 200, payload: { ...result, contentTrust: 'untrusted-page-content' } };
  }

  if (action.type === 'download' || action.type === 'script' || action.type === 'evaluate') {
    return {
      status: 501,
      payload: {
        error: `${action.type} is granted on this tab but not implemented in rebuild phase 1. ` +
          'Downloads shelf capture and script execution land in later phases.',
        code: 'not_implemented_phase_1',
      },
    };
  }

  const outcome = await performAct(tab.sessionId, action as ActAction, expectedVersion);
  if (outcome.status !== 200) return { status: outcome.status, payload: outcome.payload };

  if (action.type === 'fill' && action.elementId !== undefined && action.value !== undefined) {
    // Password values are never stored in tab state.
    if (outcome.meta.inputType !== 'password') {
      tab.formValues[String(action.elementId)] = { value: action.value, at: Date.now() };
    }
  }
  if ((action.type === 'click' || action.type === 'select') && action.elementId !== undefined) {
    tab.chosenIds.push({
      elementId: action.elementId,
      action: action.type,
      url: tab.currentUrl,
      at: Date.now(),
    });
  }

  const stateVersion = typeof outcome.payload.stateVersion === 'number'
    ? outcome.payload.stateVersion
    : tab.stateVersion;
  await afterAction(profile, tab, outcome.meta.finalUrl ?? tab.currentUrl ?? '', stateVersion, 'act');
  return { status: 200, payload: outcome.payload };
}
