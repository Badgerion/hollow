/**
 * Stasis pipeline: perceive/act executed in the Stasis X5 WASM
 * runtime instead of Happy DOM reconstruction. Behind
 * HOLLOW_RUNTIME=stasis or per-request runtime:'stasis'.
 *
 * Flow: host fetches (SSRF-guarded fetchUrl), guest parses the
 * document and runs classic scripts (inline + external, document
 * order, error-isolated), host serializes guest DOM for the GDG
 * map pipeline and stores engine.snapshot() in the session
 * checkpoint. Act restores the snapshot cold: JS closures and
 * event handlers are the originals, not re-registered by
 * re-running page scripts.
 *
 * Known gaps: no guest fetch/XHR (host functions are sync JSON),
 * module scripts not executed, form POST not submitted, timers
 * only ticked, no layout geometry from guest (map layout still
 * computed host-side from serialized DOM).
 */
import { fetchUrl } from './network';
import type { ActAction, JSError, StoredCookie } from './types';

export function stasisEnabled(runtime?: string): boolean {
  return runtime === 'stasis' || process.env.HOLLOW_RUNTIME === 'stasis';
}

const MAX_SCRIPTS = 40;
const MAX_SCRIPT_BYTES = 2_000_000;
const SCRIPT_BUDGET_MS = 25_000;

interface ScriptRef { src?: string; code?: string; type: string }

function extractScripts(html: string): { stripped: string; scripts: ScriptRef[] } {
  const scripts: ScriptRef[] = [];
  const stripped = html.replace(/<script\b([^>]*)>([\s\S]*?)<\/script\s*>/gi, (_m, attrs: string, code: string) => {
    const type = (/type\s*=\s*["']?([^"'\s>]+)/i.exec(attrs)?.[1] ?? '').toLowerCase();
    const src = /src\s*=\s*["']([^"']+)["']/i.exec(attrs)?.[1];
    scripts.push({ src, code: src ? undefined : code, type });
    return '';
  });
  return { stripped, scripts };
}

const GUEST_BOOT = `
globalThis.__hollowErrors = [];
globalThis.__hollowNav = null;
try { Object.defineProperty(window, 'innerWidth', { value: 1280 }); } catch(e) {}
try { Object.defineProperty(window, 'innerHeight', { value: 800 }); } catch(e) {}
if (typeof fetch === 'undefined') {
  globalThis.fetch = function(){ return Promise.reject(new Error('fetch unavailable in stasis guest')); };
}
globalThis.__hollowActionable = function(){
  var roles = {button:1,link:1,checkbox:1,radio:1,textbox:1,searchbox:1,combobox:1,listbox:1,menuitem:1,menuitemcheckbox:1,menuitemradio:1,tab:1,switch:1,option:1,treeitem:1,slider:1,spinbutton:1};
  var inert = {head:1,template:1,noscript:1,svg:1,math:1};
  var out = [];
  var els = document.querySelectorAll('a,button,input,select,textarea,[role],[onclick],[tabindex],[contenteditable],[aria-selected]');
  for (var i=0;i<els.length;i++){
    var el = els[i], tag = el.tagName.toLowerCase(), ok = false;
    if (tag==='input') ok = (el.getAttribute('type')||'text').toLowerCase() !== 'hidden';
    else if (tag==='button'||tag==='select'||tag==='textarea') ok = true;
    else if (tag==='a' && el.hasAttribute('href')) ok = true;
    else {
      var rs = (el.getAttribute('role')||'').toLowerCase().split(/\\s+/);
      for (var j=0;j<rs.length;j++) if (roles[rs[j]]) ok = true;
      if (el.hasAttribute('aria-selected')) ok = true;
      if (el.hasAttribute('onclick')) ok = true;
      var ti = el.getAttribute('tabindex');
      if (ti !== null && ti.trim() !== '-1') ok = true;
      var ce = el.getAttribute('contenteditable');
      if (ce !== null && ce.toLowerCase() !== 'false') ok = true;
    }
    if (!ok) continue;
    var p = el.parentElement, bad = false;
    while (p) { if (inert[p.tagName.toLowerCase()]) { bad = true; break; } p = p.parentElement; }
    if (!bad) out.push(el);
  }
  return out;
};
`;

export interface StasisRunResult {
  html: string;
  snapshotB64: string;
  snapshotBytes: number;
  jsErrors: JSError[];
  scriptsRun: number;
  scriptsSkipped: number;
  navigateTo?: string;
  finalUrl: string;
  cookies: StoredCookie[];
}

async function runScripts(
  engine: { eval: (c: string) => unknown; tick: () => unknown },
  scripts: ScriptRef[], baseUrl: string, jar: StoredCookie[],
): Promise<{ errors: JSError[]; run: number; skipped: number; cookies: StoredCookie[] }> {
  const errors: JSError[] = [];
  let run = 0, skipped = 0, cookies = jar;
  const deadline = Date.now() + SCRIPT_BUDGET_MS;
  for (const s of scripts.slice(0, MAX_SCRIPTS)) {
    if (Date.now() > deadline) { skipped++; continue; }
    if (s.type && !/^(text|application)\/(java|ecma)script$/.test(s.type)) { skipped++; continue; }
    let code = s.code;
    if (s.src) {
      try {
        const abs = new URL(s.src, baseUrl).href;
        const fetched = await fetchUrl(abs, cookies);
        cookies = fetched.cookies;
        code = fetched.html;
        if (code.length > MAX_SCRIPT_BYTES) { skipped++; continue; }
      } catch (err) {
        errors.push({ type: 'script-fetch', message: `external script failed: ${s.src.slice(0, 120)}` });
        skipped++; continue;
      }
    }
    if (!code || !code.trim()) continue;
    try {
      engine.eval(code);
      engine.tick();
      run++;
    } catch (err) {
      errors.push({ type: 'script', message: String((err as Error)?.message ?? err).slice(0, 300) });
    }
  }
  if (scripts.length > MAX_SCRIPTS) skipped += scripts.length - MAX_SCRIPTS;
  return { errors, run, skipped, cookies };
}

function guestHtml(engine: { eval: (c: string) => unknown }): string {
  // document.head/body references go stale after innerHTML replacement
  // in the guest; documentElement.outerHTML is authoritative.
  return '<!DOCTYPE html>' + String(engine.eval('document.documentElement.outerHTML'));
}

/** Perceive in Stasis: fetch (or use html), guest parse + scripts, snapshot. */
export async function stasisPerceive(input: {
  url?: string; html?: string; cookies?: StoredCookie[];
  snapshotB64?: string;
}): Promise<StasisRunResult> {
  const { createEngine, restoreEngine } = await import('stasis-x5-engine');
  let jar = input.cookies ?? [];
  let finalUrl = input.url ?? 'about:blank';
  let html = input.html;
  if (!html) {
    if (!input.url) throw new Error('url required');
    const fetched = await fetchUrl(input.url, jar);
    html = fetched.html; finalUrl = fetched.finalUrl; jar = fetched.cookies;
  }
  const engine = input.snapshotB64
    ? await restoreEngine(Buffer.from(input.snapshotB64, 'base64'))
    : await createEngine();
  try {
    let errors: JSError[] = [], run = 0, skipped = 0;
    if (!input.snapshotB64) {
      const { stripped, scripts } = extractScripts(html);
      engine.eval(GUEST_BOOT);
      // Do not assign location.href: guest treats it as navigation and blanks the document.
      const headInner = /<head[^>]*>([\s\S]*?)<\/head>/i.exec(stripped)?.[1] ?? '';
      const bodyInner = /<body[^>]*>([\s\S]*?)<\/body>/i.exec(stripped)?.[1]
        ?? stripped.replace(/<!DOCTYPE[^>]*>/i, '').replace(/<\/?html[^>]*>/gi, '')
          .replace(/<head[\s\S]*?<\/head>/i, '');
      const bodyAttrs = /<body([^>]*)>/i.exec(stripped)?.[1] ?? '';
      engine.eval(
        `document.documentElement.innerHTML = ` +
        JSON.stringify(`<head>${headInner}</head><body${bodyAttrs}>${bodyInner}</body>`) + ';',
      );
      const r = await runScripts(engine, scripts, finalUrl, jar);
      errors = r.errors; run = r.run; skipped = r.skipped; jar = r.cookies;
      try { engine.tick(); } catch { /* timers best effort */ }
    }
    const snapshot = engine.snapshot();
    return {
      html: guestHtml(engine),
      snapshotB64: snapshot.toString('base64'),
      snapshotBytes: snapshot.length,
      jsErrors: errors, scriptsRun: run, scriptsSkipped: skipped,
      finalUrl, cookies: jar,
    };
  } finally { engine.dispose(); }
}

/** Act in Stasis: cold-restore snapshot, dispatch, re-snapshot. */
export async function stasisAct(input: {
  snapshotB64: string; url: string; actions: ActAction[]; cookies?: StoredCookie[];
}): Promise<StasisRunResult & { committed: boolean; targetLabel?: string; error?: string }> {
  const { restoreEngine } = await import('stasis-x5-engine');
  const engine = await restoreEngine(Buffer.from(input.snapshotB64, 'base64'));
  let jar = input.cookies ?? [];
  try {
    let navigateTo: string | undefined;
    let targetLabel: string | undefined;
    for (const action of input.actions) {
      if (action.type === 'navigate' && action.url) { navigateTo = action.url; break; }
      if (action.type === 'scroll') {
        try { engine.eval(`window.scrollTo(${action.x ?? 0}, ${action.y ?? 0})`); } catch { /* noop */ }
        continue;
      }
      if (action.elementId === undefined) {
        return { html: guestHtml(engine), snapshotB64: input.snapshotB64, snapshotBytes: 0,
          jsErrors: [], scriptsRun: 0, scriptsSkipped: 0, finalUrl: input.url, cookies: jar,
          committed: false, error: `action ${action.type} requires elementId` };
      }
      const probe = engine.eval(`
        (function(){
          var els = __hollowActionable();
          var el = els[${action.elementId - 1}];
          if (!el) return JSON.stringify({missing:true,count:els.length});
          return JSON.stringify({tag:el.tagName.toLowerCase(),
            text:(el.textContent||'').trim().slice(0,80),
            href:el.getAttribute('href'), type:(el.getAttribute('type')||'').toLowerCase(),
            formAction: el.form ? (el.form.getAttribute('action')||'') : null,
            formMethod: el.form ? (el.form.getAttribute('method')||'get').toLowerCase() : null});
        })()
      `);
      const info = JSON.parse(String(probe)) as {
        missing?: boolean; count?: number; tag?: string; text?: string;
        href?: string | null; type?: string; formAction?: string | null; formMethod?: string | null;
      };
      if (info.missing) {
        return { html: guestHtml(engine), snapshotB64: input.snapshotB64, snapshotBytes: 0,
          jsErrors: [], scriptsRun: 0, scriptsSkipped: 0, finalUrl: input.url, cookies: jar,
          committed: false, error: `stale target: elementId ${action.elementId} not in restored page (${info.count} actionable)` };
      }
      targetLabel = info.text || info.tag;
      const idx = action.elementId - 1;
      if (action.type === 'fill' || action.type === 'select') {
        engine.eval(`
          (function(){ var el = __hollowActionable()[${idx}];
            el.focus && el.focus();
            el.value = ${JSON.stringify(action.value ?? '')};
            el.dispatchEvent(new Event('input', {bubbles:true}));
            el.dispatchEvent(new Event('change', {bubbles:true}));
          })()
        `);
      } else if (action.type === 'key') {
        engine.eval(`
          (function(){ var el = __hollowActionable()[${idx}];
            el.focus && el.focus();
            var k = ${JSON.stringify(action.key ?? 'Enter')};
            el.dispatchEvent(new KeyboardEvent('keydown', {key:k, bubbles:true}));
            el.dispatchEvent(new KeyboardEvent('keyup', {key:k, bubbles:true}));
            if (k === 'Enter' && el.form) el.form.dispatchEvent(new Event('submit', {bubbles:true, cancelable:true}));
          })()
        `);
      } else if (action.type === 'hover') {
        engine.eval(`__hollowActionable()[${idx}].dispatchEvent(new MouseEvent('mouseover', {bubbles:true}))`);
      } else {
        // click / submit
        engine.eval(`
          (function(){ var el = __hollowActionable()[${idx}];
            if (el.click) el.click();
            else el.dispatchEvent(new MouseEvent('click', {bubbles:true, cancelable:true}));
          })()
        `);
        try { engine.tick(); } catch { /* noop */ }
        if (info.tag === 'a' && info.href && !info.href.startsWith('#') &&
            !/^javascript:/i.test(info.href)) {
          navigateTo = new URL(info.href, input.url).href;
          break;
        }
        if ((action.type === 'submit' || info.type === 'submit') && info.formAction !== null) {
          if (info.formMethod === 'get') {
            const qs = engine.eval(`
              (function(){ var el = __hollowActionable()[${idx}]; var f = el.form; if(!f) return '';
                var parts=[]; var fields=f.querySelectorAll('input,select,textarea');
                for (var i=0;i<fields.length;i++){ var n=fields[i].getAttribute('name');
                  if(n) parts.push(encodeURIComponent(n)+'='+encodeURIComponent(fields[i].value||'')); }
                return parts.join('&'); })()
            `);
            const dest = new URL(info.formAction || input.url, input.url);
            if (qs) dest.search = String(qs);
            navigateTo = dest.href;
            break;
          }
          // POST forms: not submitted in stasis pipeline yet (gap).
        }
      }
      try { engine.tick(); } catch { /* noop */ }
    }
    if (navigateTo) {
      const next = await stasisPerceive({ url: navigateTo, cookies: jar });
      return { ...next, committed: true, targetLabel, navigateTo };
    }
    const snapshot = engine.snapshot();
    return {
      html: guestHtml(engine), snapshotB64: snapshot.toString('base64'),
      snapshotBytes: snapshot.length, jsErrors: [], scriptsRun: 0, scriptsSkipped: 0,
      finalUrl: input.url, cookies: jar, committed: true, targetLabel,
    };
  } finally { engine.dispose(); }
}
