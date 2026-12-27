/**
 * Upload file manager (phase 3, Gb flowchart Dec 26 2026).
 *
 * AI requests attachment -> Hollow file manager -> resolve authorized
 * file reference -> policy check -> construct File/Blob -> mechanism
 * branch (native file input / drag and drop / dynamic file chooser)
 * -> website JS or HTML form -> Hollow network engine (multipart /
 * presigned PUT / chunked sub-routes) -> destination server ->
 * verify upload outcome.
 *
 * Every node has a structured failure exit: unauthorized reference,
 * policy denied, no mechanism found (a first-class outcome, not a
 * silent no-op), server reject, verification fail. The terminal step
 * is required: confirm a server acceptance signal and report it to
 * the agent, or say plainly that verification is still pending.
 *
 * Vault files are capability-gated at the tab layer, type and size
 * checked at vault ingest and again at policy check, SSRF-guarded on
 * every network hop by the interception layer in dom.ts, and bytes
 * are never logged.
 */

import type { NetworkRequestRecord } from './types';

export type UploadMechanism =
  | 'native-input'
  | 'dynamic-chooser'
  | 'drag-drop'
  | 'react-uploader'
  | 'immediate-js'
  | 'presigned-put'
  | 'chunked'
  | 'resumable'
  | 'unknown';

export type UploadFailureCode =
  | 'unauthorized-reference'
  | 'policy-denied'
  | 'too-many-files'
  | 'no-mechanism'
  | 'server-reject'
  | 'verification-fail'
  | 'network-error';

export interface UploadFailure {
  code: UploadFailureCode;
  /** Flowchart node where the failure exited. */
  node: 'resolve' | 'policy' | 'construct' | 'mechanism' | 'network' | 'verify';
  message: string;
}

export interface UploadOutcome {
  status: 'verified' | 'submitted' | 'failed';
  mechanism: UploadMechanism;
  fileId?: string;
  filename?: string;
  /** All vault references attached by this action (multi-file). */
  fileIds?: string[];
  filenames?: string[];
  network?: {
    route: NetworkRequestRecord['route'];
    requests: NetworkRequestRecord[];
    uploadSessionId?: string;
    bytesSent: number;
  };
  verification: {
    signal: 'http-2xx' | 'page-state' | 'pending' | 'none';
    detail: string;
  };
  failure?: UploadFailure;
}

export function uploadFailure(
  code: UploadFailureCode,
  node: UploadFailure['node'],
  message: string,
  mechanism: UploadMechanism = 'unknown',
  fileId?: string,
  filename?: string,
): UploadOutcome {
  return {
    status: 'failed',
    mechanism,
    fileId,
    filename,
    verification: { signal: 'none', detail: message },
    failure: { code, node, message },
  };
}

/** Does a file satisfy an input accept attribute? Browser semantics. */
export function acceptMatches(accept: string | null | undefined, filename: string, contentType: string): boolean {
  if (!accept || !accept.trim()) return true;
  const ext = filename.includes('.') ? `.${filename.split('.').pop()!.toLowerCase()}` : '';
  const type = contentType.split(';')[0].trim().toLowerCase();
  return accept.split(',').map(s => s.trim().toLowerCase()).filter(Boolean).some(rule => {
    if (rule.startsWith('.')) return ext === rule;
    if (rule.endsWith('/*')) return type.startsWith(rule.slice(0, -1));
    return type === rule;
  });
}

export interface UploadPolicyInput {
  filename: string;
  contentType: string;
  bytes: number;
  accept?: string | null;
  maxBytes: number;
  origin?: string | null;
}

/** Policy node between resolve and construct. Null means allowed. */
export function checkUploadPolicy(input: UploadPolicyInput): UploadFailure | null {
  if (input.bytes > input.maxBytes) {
    return {
      code: 'policy-denied', node: 'policy',
      message: `File is ${input.bytes} bytes, over the ${input.maxBytes} byte upload cap.`,
    };
  }
  if (input.bytes === 0) {
    return { code: 'policy-denied', node: 'policy', message: 'File is empty.' };
  }
  if (!acceptMatches(input.accept, input.filename, input.contentType)) {
    return {
      code: 'policy-denied', node: 'policy',
      message: `File type ${input.contentType} (${input.filename}) does not match the input accept="${input.accept}"${input.origin ? ` for ${input.origin}` : ''}.`,
    };
  }
  return null;
}

/** Classify a network request into a network-engine sub-route. */
export function classifyUploadRoute(
  method: string,
  url: string,
  contentType: string | undefined,
  headers: Record<string, string>,
  hasFileBody: boolean,
): NetworkRequestRecord['route'] {
  const lower = Object.fromEntries(
    Object.entries(headers).map(([k, v]) => [k.toLowerCase(), v]),
  );
  const isChunk =
    'content-range' in lower || 'x-upload-chunk' in lower ||
    /[?&](chunk|part|offset)=/i.test(url) || /\/(chunk|chunks|parts)(\/|$|\?)/i.test(url);
  if (isChunk) return 'chunked';
  if (method.toUpperCase() === 'PUT' && hasFileBody) return 'presigned-put';
  if ((contentType ?? '').includes('multipart/form-data')) return 'multipart';
  return 'other';
}

export function extractUploadSessionId(
  url: string,
  headers: Record<string, string>,
  responsePreview?: string,
): string | undefined {
  const lower = Object.fromEntries(
    Object.entries(headers).map(([k, v]) => [k.toLowerCase(), v]),
  );
  for (const key of ['x-upload-id', 'x-upload-session', 'upload-id', 'tus-resumable']) {
    if (lower[key] && key !== 'tus-resumable') return lower[key];
  }
  try {
    const u = new URL(url);
    for (const key of ['uploadId', 'upload_id', 'sessionId', 'session_id']) {
      const v = u.searchParams.get(key);
      if (v) return v;
    }
    const pathMatch = /\/(?:uploads?|sessions?)\/([A-Za-z0-9_-]{4,})/.exec(u.pathname);
    if (pathMatch) return pathMatch[1];
  } catch { /* relative or invalid URL */ }
  if (responsePreview) {
    try {
      const parsed = JSON.parse(responsePreview) as Record<string, unknown>;
      for (const key of ['uploadId', 'upload_id', 'sessionId', 'session_id', 'id']) {
        const v = parsed[key];
        if (typeof v === 'string' && v) return v;
        if (typeof v === 'number') return String(v);
      }
    } catch { /* non-JSON response */ }
  }
  return undefined;
}

/** Requests that look like upload traffic (file body or upload route). */
export function uploadRequests(records: NetworkRequestRecord[]): NetworkRequestRecord[] {
  return records.filter(r =>
    (r.fileNames && r.fileNames.length > 0) ||
    r.route === 'multipart' || r.route === 'presigned-put' || r.route === 'chunked');
}

/**
 * Terminal verification step. Server acceptance is a 2xx on the
 * upload request(s); a non-2xx is a server reject; no request at all
 * means the file reached page state only and verification is pending
 * until the agent submits or the page confirms.
 */
export function verifyUploadOutcome(input: {
  mechanism: UploadMechanism;
  fileId?: string;
  filename?: string;
  fileIds?: string[];
  filenames?: string[];
  requests: NetworkRequestRecord[];
  pageStateSignal?: string;
}): UploadOutcome {
  const requests = uploadRequests(input.requests);
  if (requests.length > 0) {
    const bytesSent = requests.reduce((sum, r) => sum + (r.bytesSent ?? 0), 0);
    const uploadSessionId = [...requests].reverse().find(r => r.uploadSessionId)?.uploadSessionId;
    const route = requests[requests.length - 1].route;
    const rejected = requests.find(r => r.status !== undefined && r.status >= 400);
    const errored = requests.find(r => r.error);
    if (rejected) {
      return {
        status: 'failed', mechanism: input.mechanism,
        fileId: input.fileId, filename: input.filename,
        fileIds: input.fileIds, filenames: input.filenames,
        network: { route, requests, uploadSessionId, bytesSent },
        verification: {
          signal: 'none',
          detail: `Server rejected ${rejected.method} ${rejected.url} with HTTP ${rejected.status}.`,
        },
        failure: {
          code: 'server-reject', node: 'network',
          message: `Destination server returned HTTP ${rejected.status} for the upload.`,
        },
      };
    }
    if (errored && !requests.some(r => r.ok)) {
      return {
        status: 'failed', mechanism: input.mechanism,
        fileId: input.fileId, filename: input.filename,
        fileIds: input.fileIds, filenames: input.filenames,
        network: { route, requests, uploadSessionId, bytesSent },
        verification: { signal: 'none', detail: errored.error ?? 'Network error.' },
        failure: {
          code: 'network-error', node: 'network',
          message: errored.error ?? 'Upload request failed in transport.',
        },
      };
    }
    if (requests.every(r => r.ok)) {
      return {
        status: 'verified', mechanism: input.mechanism,
        fileId: input.fileId, filename: input.filename,
        fileIds: input.fileIds, filenames: input.filenames,
        network: { route, requests, uploadSessionId, bytesSent },
        verification: {
          signal: 'http-2xx',
          detail: `Server accepted ${requests.length} upload request(s)` +
            `${uploadSessionId ? `, upload session ${uploadSessionId}` : ''}.`,
        },
      };
    }
  }
  if (input.pageStateSignal) {
    return {
      status: 'submitted', mechanism: input.mechanism,
      fileId: input.fileId, filename: input.filename,
        fileIds: input.fileIds, filenames: input.filenames,
      verification: {
        signal: 'page-state',
        detail: `${input.pageStateSignal} No upload request yet; verification pending until the page submits.`,
      },
    };
  }
  return uploadFailure(
    'verification-fail', 'verify',
    'File was attached but no upload request and no page-state signal confirmed acceptance.',
    input.mechanism, input.fileId, input.filename,
  );
}
