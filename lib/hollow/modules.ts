/**
 * ES module execution layer.
 *
 * Happy DOM compiles modules with a regex-based transform that
 * breaks on large real-world bundles (a Vite entry bundle fails
 * with a parenthesis-count error, then falls back to classic
 * evaluation, where import.meta is a syntax error and the whole
 * app never boots). Hollow therefore intercepts module scripts
 * itself: a real parser (acorn) rewrites import/export/import.meta
 * into registry calls, and the transformed code runs as a classic
 * async function in the page realm. Static imports, dynamic
 * import(), import maps, JSON/CSS modules, top-level await, and
 * circular imports (partial exports via getters) are supported.
 *
 * Interception points, all general mechanisms:
 * - Static markup: module/importmap/nomodule script tags are made
 *   inert before parsing and executed by this layer in document
 *   order after parsing (module scripts are deferred by spec).
 * - Dynamic insertion: appendChild/insertBefore/replaceChild hooks
 *   dispatch by ownerDocument (prototypes are shared across Happy
 *   DOM windows) and inert-ify module scripts before the parser
 *   runtime can load them, then execute them here.
 *
 * Every module fetch is SSRF-guarded per redirect hop and carries
 * the session cookie jar. External modules obey the same
 * loadExternal policy as classic external scripts.
 */

import { parse } from 'acorn';
import { createHash } from 'crypto';
import { urlBlockReason } from './ssrf';
import { cookieHeaderForUrl, sanitizeJar } from './cookies';
import type { StoredCookie } from './types';

// ─── Transform ───────────────────────────────────────────────────────────────

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type AstNode = any;

export interface TransformedModule {
  code: string;
}

interface Edit { start: number; end: number; text: string }

function bindingNames(pattern: AstNode, out: string[] = []): string[] {
  if (!pattern) return out;
  switch (pattern.type) {
    case 'Identifier': out.push(pattern.name); break;
    case 'ObjectPattern':
      for (const prop of pattern.properties) {
        bindingNames(prop.type === 'RestElement' ? prop.argument : prop.value, out);
      }
      break;
    case 'ArrayPattern':
      for (const el of pattern.elements) bindingNames(el, out);
      break;
    case 'RestElement': bindingNames(pattern.argument, out); break;
    case 'AssignmentPattern': bindingNames(pattern.left, out); break;
  }
  return out;
}

/**
 * Rewrite module source into a classic async function body.
 * The wrapper receives (__hollowImport, __hollowImportMeta,
 * __hollowExports). Export getters are defined first so circular
 * imports observe live bindings; static imports are awaited next,
 * in source order; then the module body runs.
 */
export function transformModule(source: string, moduleUrl: string): TransformedModule {
  const code = source.replace(/^#![^\n]*/, '');
  const ast = parse(code, {
    ecmaVersion: 'latest',
    sourceType: 'module',
    allowAwaitOutsideFunction: true,
  }) as AstNode;

  const edits: Edit[] = [];
  const importPrologue: string[] = [];
  const exportGetters: string[] = [];
  let importIndex = 0;

  const addGetter = (exported: string, localExpr: string) => {
    exportGetters.push(
      `Object.defineProperty(__hollowExports, ${JSON.stringify(exported)}, ` +
      `{ enumerable: true, get: () => (${localExpr}) });`
    );
  };

  const importBinding = (specifier: string, attributes?: AstNode[]): string => {
    const name = `__hollowMod${importIndex++}`;
    const typeAttr = attributes?.find(a => (a.key?.name ?? a.key?.value) === 'type');
    const attrArg = typeAttr
      ? `, ${JSON.stringify({ with: { type: String(typeAttr.value?.value ?? '') } })}` : '';
    importPrologue.push(
      `const ${name} = await __hollowImport(${JSON.stringify(specifier)}, ${JSON.stringify(moduleUrl)}${attrArg});`
    );
    return name;
  };

  for (const stmt of ast.body as AstNode[]) {
    if (stmt.type === 'ImportDeclaration') {
      edits.push({ start: stmt.start, end: stmt.end, text: '' });
      const ns = importBinding(stmt.source.value, stmt.attributes?.length ? stmt.attributes : undefined);
      for (const spec of stmt.specifiers as AstNode[]) {
        if (spec.type === 'ImportDefaultSpecifier') {
          importPrologue.push(`const ${spec.local.name} = __hollowBinding(${ns}, 'default');`);
        } else if (spec.type === 'ImportNamespaceSpecifier') {
          importPrologue.push(`const ${spec.local.name} = ${ns};`);
        } else {
          const imported = spec.imported.type === 'Identifier'
            ? spec.imported.name : String(spec.imported.value);
          importPrologue.push(`const ${spec.local.name} = __hollowBinding(${ns}, ${JSON.stringify(imported)});`);
        }
      }
    } else if (stmt.type === 'ExportNamedDeclaration') {
      if (stmt.declaration) {
        edits.push({ start: stmt.start, end: stmt.declaration.start, text: '' });
        const decl = stmt.declaration;
        const names = decl.type === 'VariableDeclaration'
          ? decl.declarations.flatMap((d: AstNode) => bindingNames(d.id))
          : decl.id ? [decl.id.name] : [];
        for (const name of names) addGetter(name, name);
      } else if (stmt.source) {
        edits.push({ start: stmt.start, end: stmt.end, text: '' });
        const ns = importBinding(stmt.source.value, stmt.attributes?.length ? stmt.attributes : undefined);
        for (const spec of stmt.specifiers as AstNode[]) {
          const local = spec.local.type === 'Identifier'
            ? spec.local.name : String(spec.local.value);
          const exported = spec.exported.type === 'Identifier'
            ? spec.exported.name : String(spec.exported.value);
          addGetter(exported, `${ns}[${JSON.stringify(local)}]`);
        }
      } else {
        edits.push({ start: stmt.start, end: stmt.end, text: '' });
        for (const spec of stmt.specifiers as AstNode[]) {
          const local = spec.local.type === 'Identifier'
            ? spec.local.name : String(spec.local.value);
          const exported = spec.exported.type === 'Identifier'
            ? spec.exported.name : String(spec.exported.value);
          addGetter(exported, local);
        }
      }
    } else if (stmt.type === 'ExportAllDeclaration') {
      edits.push({ start: stmt.start, end: stmt.end, text: '' });
      const ns = importBinding(stmt.source.value, stmt.attributes?.length ? stmt.attributes : undefined);
      if (stmt.exported) {
        const exported = stmt.exported.type === 'Identifier'
          ? stmt.exported.name : String(stmt.exported.value);
        addGetter(exported, ns);
      } else {
        importPrologue.push(
          `for (const __k of Object.keys(${ns})) { if (__k !== 'default' && !(__k in __hollowExports)) ` +
          `Object.defineProperty(__hollowExports, __k, { enumerable: true, get: () => ${ns}[__k] }); }`
        );
      }
    } else if (stmt.type === 'ExportDefaultDeclaration') {
      const decl = stmt.declaration;
      if ((decl.type === 'FunctionDeclaration' || decl.type === 'ClassDeclaration') && decl.id) {
        edits.push({ start: stmt.start, end: decl.start, text: '' });
        addGetter('default', decl.id.name);
      } else {
        edits.push({
          start: stmt.start, end: stmt.end,
          text: `const __hollowDefault = (${code.slice(decl.start, decl.end)});`,
        });
        addGetter('default', '__hollowDefault');
      }
    }
  }

  // import.meta and dynamic import() anywhere in the tree.
  const walk = (node: AstNode): void => {
    if (!node || typeof node.type !== 'string') return;
    if (node.type === 'MetaProperty' && node.meta?.name === 'import' && node.property?.name === 'meta') {
      edits.push({ start: node.start, end: node.end, text: '__hollowImportMeta' });
      return;
    }
    if (node.type === 'ImportExpression') {
      const sourceCode = code.slice(node.source.start, node.source.end);
      const optionsCode = node.options
        ? `, ${code.slice(node.options.start, node.options.end)}` : '';
      edits.push({
        start: node.start, end: node.end,
        text: `__hollowImport((${sourceCode}), ${JSON.stringify(moduleUrl)}${optionsCode})`,
      });
      // Still walk the source expression for nested import.meta.
      walk(node.source);
      if (node.options) walk(node.options);
      return;
    }
    for (const key of Object.keys(node)) {
      if (key === 'start' || key === 'end' || key === 'loc') continue;
      const value = node[key];
      if (Array.isArray(value)) {
        for (const child of value) walk(child);
      } else if (value && typeof value === 'object') {
        walk(value);
      }
    }
  };
  walk(ast);

  edits.sort((a, b) => b.start - a.start);
  let body = code;
  for (const edit of edits) {
    body = body.slice(0, edit.start) + edit.text + body.slice(edit.end);
  }

  const wrapped = [
    '(async function (__hollowImport, __hollowImportMeta, __hollowExports) {',
    '"use strict";',
    // Eager binding reads must not throw on circular TDZ exports
    // the module never actually reads during evaluation.
    'const __hollowBinding = (ns, key) => { try { return ns[key]; } catch { return undefined; } };',
    ...exportGetters,
    ...importPrologue,
    body,
    '\n})',
  ].join('\n');
  return { code: wrapped };
}

// ─── Runtime ─────────────────────────────────────────────────────────────────

export interface ModuleRuntimeOptions {
  pageUrl: string;
  cookies?: StoredCookie[];
  /** False mirrors classic external script policy (SSR-rich/proxy). */
  loadExternal: boolean;
  onError: (message: string, source?: string) => void;
  userAgent?: string;
}

interface ModuleRecord {
  exports: Record<string, unknown>;
  promise: Promise<Record<string, unknown>>;
  settled: boolean;
}

const MAX_MODULE_BYTES = 10 * 1024 * 1024;

// Process-wide transform cache: act re-perception rebuilds the DOM
// and would otherwise re-parse multi-MB bundles on every action.
// Keyed by URL plus content hash, bounded by total bytes.
const transformCache = new Map<string, { code: string; bytes: number }>();
let transformCacheBytes = 0;
const TRANSFORM_CACHE_MAX_BYTES = 32 * 1024 * 1024;

function cachedTransform(code: string, url: string): { code: string } {
  const key = `${url}\n${createHash('sha256').update(code).digest('hex')}`;
  const hit = transformCache.get(key);
  if (hit) {
    transformCache.delete(key);
    transformCache.set(key, hit);
    return hit;
  }
  const transformed = transformModule(code, url);
  const bytes = transformed.code.length;
  if (bytes <= TRANSFORM_CACHE_MAX_BYTES) {
    transformCache.set(key, { ...transformed, bytes });
    transformCacheBytes += bytes;
    while (transformCacheBytes > TRANSFORM_CACHE_MAX_BYTES) {
      const oldest = transformCache.keys().next().value as string;
      transformCacheBytes -= transformCache.get(oldest)!.bytes;
      transformCache.delete(oldest);
    }
  }
  return transformed;
}
const MAX_MODULES = 300;

// Process-wide module code cache: every act rebuilds the page and
// would otherwise re-fetch the same bundles over the network.
// Only responses fetched without cookies are cached (a cookie can
// personalize a bundle), bounded by bytes with a short TTL so a
// redeployed bundle is picked up within minutes on a warm instance.
const moduleCodeCache = new Map<string, { code: string; finalUrl: string; at: number; bytes: number }>();
let moduleCodeCacheBytes = 0;
const MODULE_CODE_CACHE_MAX_BYTES = 32 * 1024 * 1024;
const MODULE_CODE_CACHE_TTL_MS = 5 * 60_000;

function cachedModuleCode(url: string): { code: string; finalUrl: string } | null {
  const hit = moduleCodeCache.get(url);
  if (!hit) return null;
  if (Date.now() - hit.at > MODULE_CODE_CACHE_TTL_MS) {
    moduleCodeCache.delete(url);
    moduleCodeCacheBytes -= hit.bytes;
    return null;
  }
  moduleCodeCache.delete(url);
  moduleCodeCache.set(url, hit);
  return { code: hit.code, finalUrl: hit.finalUrl };
}

const moduleCodeInFlight = new Map<string, Promise<{ code: string; finalUrl: string }>>();

function storeModuleCode(url: string, code: string, finalUrl: string): void {
  const bytes = code.length;
  if (bytes > MODULE_CODE_CACHE_MAX_BYTES) return;
  const prior = moduleCodeCache.get(url);
  if (prior) moduleCodeCacheBytes -= prior.bytes;
  moduleCodeCache.set(url, { code, finalUrl, at: Date.now(), bytes });
  moduleCodeCacheBytes += bytes;
  while (moduleCodeCacheBytes > MODULE_CODE_CACHE_MAX_BYTES) {
    const oldest = moduleCodeCache.keys().next().value as string;
    moduleCodeCacheBytes -= moduleCodeCache.get(oldest)!.bytes;
    moduleCodeCache.delete(oldest);
  }
}

export class ModuleRuntime {
  private registry = new Map<string, ModuleRecord>();
  private pending = new Set<Promise<unknown>>();
  private importMap: { imports?: Record<string, string>; scopes?: Record<string, Record<string, string>> } = {};
  private totalBytes = 0;
  private jar: StoredCookie[];

  constructor(
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    private win: any,
    private opts: ModuleRuntimeOptions,
  ) {
    this.jar = sanitizeJar(opts.cookies);
  }

  setImportMap(json: string): void {
    try {
      const parsed = JSON.parse(json);
      if (parsed && typeof parsed === 'object') this.importMap = parsed;
    } catch (err) {
      this.opts.onError(`Invalid import map: ${err instanceof Error ? err.message : err}`);
    }
  }

  private resolveSpecifier(specifier: string, parentUrl: string): string {
    const scoped = this.importMap.scopes ?? {};
    // Longest matching scope prefix wins, per import map spec.
    const scopes = Object.keys(scoped)
      .filter(scope => {
        try { return parentUrl.startsWith(new URL(scope, this.opts.pageUrl).toString()); }
        catch { return false; }
      })
      .sort((a, b) => b.length - a.length);
    for (const scope of scopes) {
      const mapped = this.applyImportMap(specifier, scoped[scope]);
      if (mapped) return mapped;
    }
    const mapped = this.applyImportMap(specifier, this.importMap.imports ?? {});
    if (mapped) return mapped;
    if (/^[a-z][a-z0-9+.-]*:/i.test(specifier) || specifier.startsWith('/') ||
        specifier.startsWith('./') || specifier.startsWith('../')) {
      return new URL(specifier, parentUrl).toString();
    }
    throw new Error(
      `Failed to resolve bare module specifier "${specifier}" from ${parentUrl}. ` +
      'An import map is required for bare specifiers.'
    );
  }

  private applyImportMap(specifier: string, map: Record<string, string>): string | null {
    if (map[specifier]) return new URL(map[specifier], this.opts.pageUrl).toString();
    let best: string | null = null;
    for (const key of Object.keys(map)) {
      if (key.endsWith('/') && specifier.startsWith(key) &&
          (!best || key.length > best.length)) best = key;
    }
    if (best) {
      return new URL(map[best] + specifier.slice(best.length), this.opts.pageUrl).toString();
    }
    return null;
  }

  /**
   * Warm the code cache for modulepreload URLs the page declared,
   * concurrently, the way a browser does. Without this the import
   * graph is fetched depth-first, one RTT per chunk, and act
   * rebuild pays the whole chain before handlers register.
   * Best effort: failures surface again on real import.
   */
  prefetch(urls: string[]): void {
    if (!this.opts.loadExternal) return;
    const queue = [...new Set(urls)].slice(0, 64);
    let active = 0;
    const pump = () => {
      while (active < 8 && queue.length) {
        const url = queue.shift()!;
        active++;
        this.fetchModuleCode(url)
          .catch(() => undefined)
          .finally(() => { active--; pump(); });
      }
    };
    pump();
  }

  private async fetchModuleCode(url: string): Promise<{ code: string; finalUrl: string }> {
    const cookieForUrl = cookieHeaderForUrl(this.jar, url);
    if (!cookieForUrl && !url.startsWith('data:')) {
      const hit = cachedModuleCode(url);
      if (hit) return hit;
      const inFlight = moduleCodeInFlight.get(url);
      if (inFlight) return inFlight;
      const promise = this.fetchModuleCodeInner(url)
        .finally(() => moduleCodeInFlight.delete(url));
      moduleCodeInFlight.set(url, promise);
      return promise;
    }
    return this.fetchModuleCodeInner(url);
  }

  private async fetchModuleCodeInner(url: string): Promise<{ code: string; finalUrl: string }> {
    if (url.startsWith('data:')) {
      const comma = url.indexOf(',');
      const meta = url.slice(5, comma);
      const data = url.slice(comma + 1);
      const code = /;base64$/i.test(meta)
        ? Buffer.from(data, 'base64').toString('utf8')
        : decodeURIComponent(data);
      return { code, finalUrl: url };
    }
    if (!this.opts.loadExternal) {
      throw new Error(`External module not loaded (external resources skipped): ${url}`);
    }
    const cookieForUrl = cookieHeaderForUrl(this.jar, url);
    if (!cookieForUrl) {
      const hit = cachedModuleCode(url);
      if (hit) return hit;
    }
    let current = url;
    for (let hop = 0; hop <= 5; hop++) {
      const block = await urlBlockReason(current);
      if (block) throw new Error(block === 'Invalid URL' ? block : 'URL not allowed');
      const headers: Record<string, string> = { Accept: '*/*' };
      if (this.opts.userAgent) headers['User-Agent'] = this.opts.userAgent;
      const cookie = cookieHeaderForUrl(this.jar, current);
      if (cookie) headers.Cookie = cookie;
      const response = await fetch(current, {
        headers,
        redirect: 'manual',
        // Bounded: a hung bundle fetch must not outlive the settle
        // cap as zombie work in a warm invocation.
        signal: typeof AbortSignal !== 'undefined' &&
          typeof AbortSignal.timeout === 'function'
          ? AbortSignal.timeout(10_000) : undefined,
      });
      if ([301, 302, 303, 307, 308].includes(response.status)) {
        const location = response.headers.get('location');
        if (!location) throw new Error(`Module redirect without Location: ${current}`);
        current = new URL(location, current).toString();
        continue;
      }
      if (!response.ok) {
        throw new Error(`Failed to fetch module ${current}: HTTP ${response.status}`);
      }
      const buffer = Buffer.from(await response.arrayBuffer());
      if (buffer.length > MAX_MODULE_BYTES) {
        throw new Error(`Module exceeds ${MAX_MODULE_BYTES} byte cap: ${current}`);
      }
      this.totalBytes += buffer.length;
      if (this.totalBytes > MAX_MODULE_BYTES * 4) {
        throw new Error('Module graph exceeds total byte cap');
      }
      const code = buffer.toString('utf8');
      if (!cookieForUrl) storeModuleCode(url, code, current);
      return { code, finalUrl: current };
    }
    throw new Error(`Too many redirects fetching module: ${url}`);
  }

  private verifyIntegrity(code: string, integrity: string, url: string): void {
    const entries = integrity.trim().split(/\s+/).filter(Boolean);
    if (!entries.length) return;
    const ok = entries.some(entry => {
      const [algo, expected] = entry.split('-', 2);
      if (!['sha256', 'sha384', 'sha512'].includes(algo) || !expected) return false;
      const actual = createHash(algo).update(code, 'utf8').digest('base64');
      return actual === expected.split('?')[0];
    });
    if (!ok) throw new Error(`Integrity check failed for module: ${url}`);
  }

  /**
   * Import a module by specifier. `chain` carries ancestor module
   * URLs so circular imports return partial exports instead of
   * deadlocking on each other's completion.
   */
  importModule = async (
    specifier: string,
    parentUrl: string,
    optionsOrAttributes?: unknown,
    chain: string[] = [],
  ): Promise<Record<string, unknown>> => {
    const url = this.resolveSpecifier(String(specifier), parentUrl);
    return this.loadModule(url, optionsOrAttributes, chain);
  };

  private moduleType(optionsOrAttributes: unknown): string | undefined {
    if (!optionsOrAttributes || typeof optionsOrAttributes !== 'object') return undefined;
    const obj = optionsOrAttributes as Record<string, unknown>;
    // Dynamic import options: { with: { type: 'json' } }.
    const withObj = obj.with as Record<string, unknown> | undefined;
    if (typeof withObj?.type === 'string') return withObj.type;
    // Static import attributes node is passed as the statement node
    // shape from transform only when attributes exist; the runtime
    // receives it as an object literal from generated code only for
    // dynamic imports. Static attribute type is embedded below.
    if (typeof obj.type === 'string' && obj.type !== 'ImportDeclaration') return obj.type;
    return undefined;
  }

  async loadModule(
    url: string,
    optionsOrAttributes?: unknown,
    chain: string[] = [],
    integrity?: string,
    inlineCode?: string,
  ): Promise<Record<string, unknown>> {
    const existing = this.registry.get(url);
    if (existing) {
      // Circular import: hand back partial exports (getters resolve
      // live bindings as the ancestor finishes defining them).
      if (!existing.settled && chain.includes(url)) return existing.exports;
      return existing.promise;
    }
    if (this.registry.size >= MAX_MODULES) {
      throw new Error(`Module graph exceeds ${MAX_MODULES} module cap`);
    }
    const exports: Record<string, unknown> = {};
    const record: ModuleRecord = {
      exports,
      settled: false,
      promise: Promise.resolve(exports),
    };
    this.registry.set(url, record);
    record.promise = (async () => {
      try {
        const type = this.moduleType(optionsOrAttributes);
        const { code, finalUrl } = inlineCode !== undefined
          ? { code: inlineCode, finalUrl: url }
          : await this.fetchModuleCode(url);
        if (integrity) this.verifyIntegrity(code, integrity, url);
        if (type === 'json' || /\.json($|\?)/.test(finalUrl)) {
          exports.default = JSON.parse(code);
          return exports;
        }
        if (type === 'css' || /\.css($|\?)/.test(finalUrl)) {
          // CSS modules: apply as a stylesheet, export the sheet text.
          try {
            const style = this.win.document.createElement('style');
            style.textContent = code;
            this.win.document.head?.appendChild(style);
          } catch { /* stylesheet application is best effort */ }
          exports.default = code;
          return exports;
        }
        const { code: transformed } = cachedTransform(code, finalUrl);
        const importMeta = {
          url: finalUrl,
          resolve: (spec: string) => this.resolveSpecifier(String(spec), finalUrl),
        };
        const childChain = [...chain, url];
        const boundImport = (
          spec: string, parent: string, opts?: unknown,
        ) => this.importModule(spec, parent, opts, childChain);
        const factory = this.win.eval(`${transformed}\n//# sourceURL=${finalUrl}`);
        await factory.call(undefined, boundImport, importMeta, exports);
        return exports;
      } finally {
        record.settled = true;
      }
    })();
    this.track(record.promise);
    return record.promise;
  }

  /** Track externally scheduled module work (entry chains, timers). */
  trackPromise(promise: Promise<unknown>): void {
    this.track(promise);
  }

  private track(promise: Promise<unknown>): void {
    this.pending.add(promise);
    promise.catch(() => undefined).finally(() => this.pending.delete(promise));
  }

  /** Execute an entry module script (static or dynamically inserted). */
  runEntry(entry: {
    src?: string | null;
    inlineCode?: string;
    integrity?: string | null;
  }): Promise<void> {
    const promise = (async () => {
      try {
        if (entry.src) {
          const url = new URL(entry.src, this.opts.pageUrl).toString();
          await this.loadModule(url, undefined, [], entry.integrity ?? undefined);
        } else if (entry.inlineCode !== undefined) {
          const url = this.opts.pageUrl;
          // Inline modules are not registry-cached by URL: several
          // inline scripts share the page URL. Execute directly.
          const { code } = transformModule(entry.inlineCode, url);
          const importMeta = {
            url,
            resolve: (spec: string) => this.resolveSpecifier(String(spec), url),
          };
          const boundImport = (spec: string, parent: string, opts?: unknown) =>
            this.importModule(spec, parent, opts, []);
          const factory = this.win.eval(`${code}\n//# sourceURL=${url}`);
          await factory.call(undefined, boundImport, importMeta, {});
        }
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err);
        // External modules skipped by policy are silent, like
        // classic external scripts on SSR-rich pages.
        if (!message.includes('external resources skipped')) {
          this.opts.onError(message, entry.src ?? this.opts.pageUrl);
        }
      }
    })();
    this.track(promise);
    return promise;
  }

  /** Wait for in-flight module execution, bounded. */
  async waitForModules(capMs: number): Promise<void> {
    // Yield once: entry chains register their first promise from a
    // microtask, and checking before that reads an empty set.
    await Promise.resolve();
    const start = Date.now();
    while (this.pending.size > 0 && Date.now() - start < capMs) {
      const remaining = capMs - (Date.now() - start);
      await Promise.race([
        Promise.allSettled([...this.pending]),
        new Promise<void>(resolve => setTimeout(resolve, remaining)),
      ]);
    }
  }

  get pendingCount(): number {
    return this.pending.size;
  }
}

// ─── HTML interception ───────────────────────────────────────────────────────

const SCRIPT_TAG_RE = /<script\b([^>]*)>([\s\S]*?)<\/script\s*>/gi;

function attrValue(attrs: string, name: string): string | null {
  const match = attrs.match(new RegExp(`\\b${name}\\s*=\\s*(?:"([^"]*)"|'([^']*)'|([^\\s>]+))`, 'i'));
  if (!match) return null;
  return match[1] ?? match[2] ?? match[3] ?? '';
}

/**
 * Make module/importmap/nomodule scripts inert before parsing so
 * Happy DOM never loads them; the runtime executes module entries
 * after parsing. The original type rides in a data attribute so a
 * checkpoint re-perceive recognizes them again.
 */
export function inertifyModuleScripts(html: string): string {
  // Static modulepreload hints get the same treatment as dynamic
  // ones: the module runtime fetches bundles itself.
  html = html.replace(/\brel\s*=\s*(["'])modulepreload\1/gi,
    'rel=$1hollow-modulepreload$1');
  return html.replace(SCRIPT_TAG_RE, (whole, attrs: string, body: string) => {
    const type = (attrValue(attrs, 'type') ?? '').trim().toLowerCase();
    const already = attrValue(attrs, 'data-hollow-module');
    const isModule = type === 'module' || already === 'module';
    const isImportMap = type === 'importmap' || already === 'importmap';
    const isNoModule = /\bnomodule\b/i.test(attrs);
    if (!isModule && !isImportMap && !isNoModule) return whole;
    const kind = isModule ? 'module' : isImportMap ? 'importmap' : 'nomodule';
    const cleaned = attrs
      .replace(/\btype\s*=\s*(?:"[^"]*"|'[^']*'|[^\s>]+)/i, '')
      .replace(/\bdata-hollow-module\s*=\s*(?:"[^"]*"|'[^']*'|[^\s>]+)/i, '');
    return `<script${cleaned} type="text/hollow-inert" data-hollow-module="${kind}">${body}</script>`;
  });
}

// ─── Dynamic insertion hooks ─────────────────────────────────────────────────

type InsertionHandler = (node: unknown) => void;
const hookKey = Symbol.for('hollow.moduleInsertionHandlers.v1');

interface HookedPrototype {
  [method: string]: unknown;
  [hookKey]?: WeakMap<object, InsertionHandler>;
}

function documentOf(node: unknown): object | null {
  const el = node as { ownerDocument?: object | null; nodeType?: number };
  if (el?.nodeType === 9) return el as object;
  return el?.ownerDocument ?? null;
}

/**
 * Hook insertion methods once per shared prototype, dispatching by
 * ownerDocument. The handler inert-ifies module scripts before
 * insertion so the DOM runtime never fetches them, and schedules
 * execution through the module runtime. Loaders insert bundles with
 * append()/prepend()/before()/after()/replaceWith()/
 * insertAdjacentElement() as often as appendChild, so every
 * insertion surface is hooked; the handler dedupes an element that
 * reaches it twice when one surface routes through another.
 */
export function installModuleInsertionHooks(
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  win: any,
  handler: InsertionHandler,
): void {
  const surfaces: Array<{
    proto: HookedPrototype | undefined;
    methods: Array<[string, (args: unknown[]) => unknown[]]>;
  }> = [
    {
      proto: win.Node?.prototype as HookedPrototype | undefined,
      methods: [
        ['appendChild', args => [args[0]]],
        ['insertBefore', args => [args[0]]],
        ['replaceChild', args => [args[0]]],
      ],
    },
    {
      proto: win.Element?.prototype as HookedPrototype | undefined,
      methods: [
        ['append', args => args],
        ['prepend', args => args],
        ['before', args => args],
        ['after', args => args],
        ['replaceWith', args => args],
        ['insertAdjacentElement', args => [args[1]]],
      ],
    },
    {
      proto: win.DocumentFragment?.prototype as HookedPrototype | undefined,
      methods: [
        ['append', args => args],
        ['prepend', args => args],
      ],
    },
  ];
  let handlers: WeakMap<object, InsertionHandler> | undefined;
  for (const { proto } of surfaces) {
    if (proto?.[hookKey]) { handlers = proto[hookKey]; break; }
  }
  handlers ??= new WeakMap();
  const dispatch = (parent: unknown, node: unknown) => {
    if (!node || typeof node !== 'object') return;
    const doc = documentOf(parent) ?? documentOf(node);
    if (doc) handlers!.get(doc)?.(node);
  };
  for (const { proto, methods } of surfaces) {
    if (!proto || proto[hookKey]) continue;
    for (const [name, pick] of methods) {
      const original = proto[name];
      if (typeof original !== 'function') continue;
      proto[name] = function (this: unknown, ...args: unknown[]) {
        for (const node of pick(args)) dispatch(this, node);
        return (original as (...a: unknown[]) => unknown).apply(this, args);
      };
    }
    Object.defineProperty(proto, hookKey, { value: handlers });
  }
  handlers.set(win.document, handler);
}

// ─── Per-window runtime registry (act settle) ────────────────────────────────

const runtimesByWindow = new WeakMap<object, ModuleRuntime>();

export function registerModuleRuntime(win: object, runtime: ModuleRuntime): void {
  runtimesByWindow.set(win, runtime);
}

/** Wait for module work a page action kicked off, bounded. */
export async function waitForWindowModules(win: object, capMs: number): Promise<void> {
  const runtime = runtimesByWindow.get(win);
  if (runtime) await runtime.waitForModules(capMs);
}

/** Module entries/dynamic imports still in flight for a window. */
export function windowModulesPending(win: object): number {
  return runtimesByWindow.get(win)?.pendingCount ?? 0;
}
