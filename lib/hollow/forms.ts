/**
 * Native form submission (rebuild phase 3).
 *
 * Classic HTML forms submit without JavaScript: the browser gathers
 * successful controls, encodes them (GET query, urlencoded POST, or
 * multipart with files), follows redirects, and lands on the response
 * page. Hollow previously only navigated on anchor href, so a JS-free
 * form (login, search, checkout, application) silently did nothing
 * when its submit button was clicked.
 *
 * This module is the pure part: given a live form element it validates
 * controls, gathers entries, and builds the request. Transport (SSRF
 * guard per hop, cookie capture) lives in network.fetchFormSubmission.
 * File bytes come from the profile vault via the act layer; they are
 * never logged.
 */

export interface FormFileEntry {
  filename: string;
  contentType: string;
  bytes: Buffer;
}

export type FormEntry =
  | { name: string; value: string }
  | { name: string; file: FormFileEntry };

export interface ValidationError {
  name?: string;
  message: string;
}

export interface FormSubmissionPlan {
  method: 'GET' | 'POST';
  actionUrl: string;
  enctype: 'application/x-www-form-urlencoded' | 'multipart/form-data' | 'text/plain';
  target?: string;
  entries: FormEntry[];
  validationErrors: ValidationError[];
}

type AnyEl = {
  tagName?: string;
  getAttribute?: (n: string) => string | null;
  hasAttribute?: (n: string) => boolean;
  querySelectorAll?: (s: string) => Iterable<unknown>;
  [key: string]: unknown;
};

function str(v: unknown): string {
  return typeof v === 'string' ? v : v == null ? '' : String(v);
}

/**
 * Validate a form the way a browser would before native submission:
 * required, type=email/url/number, pattern, min/max, minlength/maxlength.
 * novalidate on the form or formnovalidate on the submitter skips it.
 * Uses the element's own validity API when Happy DOM provides it, and
 * falls back to attribute checks.
 */
export function validateForm(form: AnyEl, submitter?: AnyEl | null): ValidationError[] {
  if (form.hasAttribute?.('novalidate') || submitter?.hasAttribute?.('formnovalidate')) return [];
  const errors: ValidationError[] = [];
  const controls = form.querySelectorAll?.('input, select, textarea') ?? [];
  for (const node of controls) {
    const el = node as AnyEl;
    const type = str(el.getAttribute?.('type') ?? 'text').toLowerCase();
    if (['submit', 'button', 'reset', 'image', 'hidden', 'file'].includes(type)) {
      if (type === 'file' && el.hasAttribute?.('required')) {
        const files = el.files as { length?: number } | undefined;
        if (!files || !files.length) {
          errors.push({ name: el.getAttribute?.('name') ?? undefined, message: 'Please select a file.' });
        }
      }
      continue;
    }
    if (el.disabled === true) continue;
    const name = el.getAttribute?.('name') ?? undefined;
    const value = str(el.value);
    const checkValidity = el.checkValidity as (() => boolean) | undefined;
    const validationMessage = str(el.validationMessage);
    if (typeof checkValidity === 'function') {
      let valid = true;
      try { valid = checkValidity.call(el); } catch { valid = true; }
      if (!valid) {
        errors.push({ name, message: validationMessage || 'Invalid value.' });
        continue;
      }
      // Happy DOM validity may not cover pattern/min/max: check below too
      // only when it reported valid but attributes say otherwise.
    }
    if (el.hasAttribute?.('required') && value.trim() === '' &&
        !(type === 'checkbox' || type === 'radio')) {
      if (!errors.some(e => e.name === name)) {
        errors.push({ name, message: 'Please fill out this field.' });
      }
      continue;
    }
    if ((type === 'checkbox' || type === 'radio') && el.hasAttribute?.('required') && el.checked !== true) {
      // Radio groups: any checked member satisfies; checked per element
      // is approximate, browser group semantics need the whole form.
      if (type === 'checkbox') errors.push({ name, message: 'Please check this box.' });
      continue;
    }
    if (value === '') continue;
    if (type === 'email' && !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(value)) {
      errors.push({ name, message: 'Please enter a valid email address.' });
    } else if (type === 'url') {
      try { new URL(value); } catch { errors.push({ name, message: 'Please enter a valid URL.' }); }
    } else if (type === 'number') {
      const n = Number(value);
      if (!Number.isFinite(n)) errors.push({ name, message: 'Please enter a number.' });
      else {
        const min = el.getAttribute?.('min'); const max = el.getAttribute?.('max');
        if (min !== null && min !== undefined && n < Number(min)) errors.push({ name, message: `Value must be at least ${min}.` });
        if (max !== null && max !== undefined && n > Number(max)) errors.push({ name, message: `Value must be at most ${max}.` });
      }
    }
    const pattern = el.getAttribute?.('pattern');
    if (pattern) {
      try {
        if (!new RegExp(`^(?:${pattern})$`).test(value)) {
          errors.push({ name, message: el.getAttribute?.('title') || 'Please match the requested format.' });
        }
      } catch { /* invalid pattern attribute is ignored by browsers */ }
    }
    const minLength = el.getAttribute?.('minlength');
    if (minLength && value.length < Number(minLength)) {
      errors.push({ name, message: `Please lengthen this text to ${minLength} characters or more.` });
    }
    const maxLength = el.getAttribute?.('maxlength');
    if (maxLength && value.length > Number(maxLength)) {
      errors.push({ name, message: `Please shorten this text to ${maxLength} characters or less.` });
    }
  }
  return errors;
}

/**
 * Gather successful controls per HTML spec: named, not disabled,
 * checkbox/radio only when checked, submitter included when named,
 * file inputs carry their selected files (vault bytes attached by the
 * act layer through `filesByInputName` when the DOM File has no bytes
 * accessible), select contributes selected options.
 */
export function gatherFormEntries(
  form: AnyEl,
  submitter?: AnyEl | null,
  filesByInputName?: Map<string, FormFileEntry[]>,
): FormEntry[] {
  const entries: FormEntry[] = [];
  const controls = form.querySelectorAll?.('input, select, textarea, button') ?? [];
  for (const node of controls) {
    const el = node as AnyEl;
    const tag = str(el.tagName).toLowerCase();
    const name = el.getAttribute?.('name');
    if (!name || el.disabled === true) continue;
    const type = str(el.getAttribute?.('type') ?? (tag === 'button' ? 'submit' : 'text')).toLowerCase();

    if (tag === 'button' || type === 'submit' || type === 'image') {
      if (submitter && el === submitter) {
        entries.push({ name, value: str(el.value ?? el.getAttribute?.('value') ?? '') });
      }
      continue;
    }
    if (type === 'button' || type === 'reset') continue;
    if ((type === 'checkbox' || type === 'radio')) {
      if (el.checked === true) entries.push({ name, value: str(el.value ?? 'on') || 'on' });
      continue;
    }
    if (type === 'file') {
      const vault = filesByInputName?.get(name);
      if (vault && vault.length > 0) {
        for (const file of vault) entries.push({ name, file });
        continue;
      }
      const files = el.files as ArrayLike<{ name?: string; type?: string }> | undefined;
      if (files && files.length > 0) {
        // DOM files without vault bytes: filename only entries, as a
        // browser sends an empty file part when bytes are unavailable.
        for (let i = 0; i < files.length; i++) {
          entries.push({
            name,
            file: {
              filename: files[i].name ?? 'file',
              contentType: files[i].type || 'application/octet-stream',
              bytes: Buffer.alloc(0),
            },
          });
        }
      } else {
        entries.push({
          name,
          file: { filename: '', contentType: 'application/octet-stream', bytes: Buffer.alloc(0) },
        });
      }
      continue;
    }
    if (tag === 'select') {
      const options = el.querySelectorAll?.('option') ?? [];
      let any = false;
      for (const optNode of options) {
        const opt = optNode as AnyEl;
        if (opt.selected === true && opt.disabled !== true) {
          entries.push({ name, value: str(opt.value ?? opt.getAttribute?.('value') ?? opt.textContent ?? '') });
          any = true;
        }
      }
      if (!any && typeof el.value === 'string') entries.push({ name, value: el.value });
      continue;
    }
    entries.push({ name, value: str(el.value) });
  }
  return entries;
}

export function planFormSubmission(
  form: AnyEl,
  pageUrl: string,
  submitter?: AnyEl | null,
  filesByInputName?: Map<string, FormFileEntry[]>,
): FormSubmissionPlan {
  const methodRaw = str(
    submitter?.getAttribute?.('formmethod') ?? form.getAttribute?.('method') ?? 'get',
  ).toLowerCase();
  const method = methodRaw === 'post' ? 'POST' : 'GET';
  const actionRaw = submitter?.getAttribute?.('formaction') ?? form.getAttribute?.('action') ?? '';
  let actionUrl: string;
  try {
    actionUrl = new URL(actionRaw || pageUrl, pageUrl).toString();
  } catch {
    actionUrl = pageUrl;
  }
  const enctypeRaw = str(
    submitter?.getAttribute?.('formenctype') ?? form.getAttribute?.('enctype') ??
    'application/x-www-form-urlencoded',
  ).toLowerCase();
  const enctype = enctypeRaw.includes('multipart')
    ? 'multipart/form-data' as const
    : enctypeRaw.includes('text/plain')
      ? 'text/plain' as const
      : 'application/x-www-form-urlencoded' as const;
  const target = submitter?.getAttribute?.('formtarget') ?? form.getAttribute?.('target') ?? undefined;
  return {
    method,
    actionUrl,
    enctype,
    target: target || undefined,
    entries: gatherFormEntries(form, submitter, filesByInputName),
    validationErrors: validateForm(form, submitter),
  };
}

/** Encode a plan into url + body + content type, browser style. */
export function encodeFormSubmission(plan: FormSubmissionPlan): {
  url: string;
  body?: Buffer;
  contentType?: string;
} {
  const stringEntries = plan.entries.filter(
    (e): e is { name: string; value: string } => 'value' in e,
  );
  if (plan.method === 'GET') {
    const u = new URL(plan.actionUrl);
    u.search = '';
    for (const e of stringEntries) u.searchParams.append(e.name, e.value);
    // File inputs in a GET form contribute only the filename.
    for (const e of plan.entries) {
      if ('file' in e) u.searchParams.append(e.name, e.file.filename);
    }
    return { url: u.toString() };
  }
  if (plan.enctype === 'multipart/form-data') {
    const boundary = `----HollowFormBoundary${Math.random().toString(36).slice(2)}${Date.now().toString(36)}`;
    const chunks: Buffer[] = [];
    for (const e of plan.entries) {
      if ('value' in e) {
        chunks.push(Buffer.from(
          `--${boundary}\r\nContent-Disposition: form-data; name="${e.name.replace(/"/g, '%22')}"\r\n\r\n${e.value}\r\n`,
        ));
      } else {
        chunks.push(Buffer.from(
          `--${boundary}\r\nContent-Disposition: form-data; name="${e.name.replace(/"/g, '%22')}"; filename="${e.file.filename.replace(/"/g, '%22')}"\r\n` +
          `Content-Type: ${e.file.contentType || 'application/octet-stream'}\r\n\r\n`,
        ));
        chunks.push(e.file.bytes);
        chunks.push(Buffer.from('\r\n'));
      }
    }
    chunks.push(Buffer.from(`--${boundary}--\r\n`));
    return {
      url: plan.actionUrl,
      body: Buffer.concat(chunks),
      contentType: `multipart/form-data; boundary=${boundary}`,
    };
  }
  if (plan.enctype === 'text/plain') {
    const lines = plan.entries.map(e =>
      'value' in e ? `${e.name}=${e.value}` : `${e.name}=${e.file.filename}`);
    return {
      url: plan.actionUrl,
      body: Buffer.from(lines.join('\r\n')),
      contentType: 'text/plain',
    };
  }
  const params = new URLSearchParams();
  for (const e of plan.entries) {
    params.append(e.name, 'value' in e ? e.value : e.file.filename);
  }
  return {
    url: plan.actionUrl,
    body: Buffer.from(params.toString()),
    contentType: 'application/x-www-form-urlencoded',
  };
}

/**
 * Extract server-side validation errors from a response page:
 * aria-invalid controls with their describedby/label text, and
 * role=alert / error summary blocks. Best effort, capped.
 */
export function extractServerValidationErrors(document: unknown): ValidationError[] {
  const doc = document as AnyEl & { getElementById?: (id: string) => AnyEl | null };
  if (!doc?.querySelectorAll) return [];
  const errors: ValidationError[] = [];
  for (const node of doc.querySelectorAll('[aria-invalid="true"]')) {
    const el = node as AnyEl;
    const describedBy = el.getAttribute?.('aria-describedby');
    let message = '';
    if (describedBy) {
      for (const id of describedBy.split(/\s+/)) {
        const target = doc.getElementById?.(id);
        const text = str(target?.textContent).trim().replace(/\s+/g, ' ');
        if (text) { message = text; break; }
      }
    }
    errors.push({
      name: el.getAttribute?.('name') ?? undefined,
      message: message || 'Invalid value.',
    });
    if (errors.length >= 20) return errors;
  }
  for (const node of doc.querySelectorAll('[role="alert"], .error-summary, .form-errors')) {
    const text = str((node as AnyEl).textContent).trim().replace(/\s+/g, ' ');
    if (text && text.length <= 500 && !errors.some(e => e.message === text)) {
      errors.push({ message: text });
    }
    if (errors.length >= 20) break;
  }
  return errors;
}
