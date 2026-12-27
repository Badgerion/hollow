/**
 * Profile upload vault (phase 3).
 * POST multipart form field `file`, or JSON
 * { filename, contentType, dataBase64, lastModified? }. Type and size checked with
 * the download quarantine rules; bytes stored by reference, metadata
 * returned. Attach with tab act { type: "set-file", elementId, fileId }
 * on a tab with the upload capability granted.
 * GET lists vault metadata, never bytes.
 */
export const runtime = 'nodejs';
export const maxDuration = 60;

import { randomUUID, createHash } from 'crypto';
import { NextRequest, NextResponse } from 'next/server';
import { recordVaultFile, type VaultFileRecord } from '@/lib/hollow/browser';
import { quarantineVerdict, sanitizeFilename, MAX_DOWNLOAD_BYTES } from '@/lib/hollow/downloads';
import { requireProfile, v2Error } from '@/lib/hollow/v2-http';

export async function GET(_req: NextRequest, { params }: { params: { profileId: string } }): Promise<NextResponse> {
  const profile = await requireProfile(params.profileId);
  if (profile instanceof NextResponse) return profile;
  return NextResponse.json({ files: profile.files });
}

export async function POST(req: NextRequest, { params }: { params: { profileId: string } }): Promise<NextResponse> {
  const profile = await requireProfile(params.profileId);
  if (profile instanceof NextResponse) return profile;
  try {
    let filename = 'upload';
    let contentType = 'application/octet-stream';
    let bytes: Buffer;
    let lastModified: number | undefined;
    const requestType = req.headers.get('content-type') ?? '';
    if (requestType.includes('multipart/form-data')) {
      const form = await req.formData();
      const file = form.get('file');
      if (!(file instanceof File)) {
        return NextResponse.json({ error: 'multipart field `file` is required' }, { status: 400 });
      }
      filename = file.name || filename;
      contentType = file.type || contentType;
      if (Number.isFinite(file.lastModified) && file.lastModified > 0) {
        lastModified = file.lastModified;
      }
      bytes = Buffer.from(await file.arrayBuffer());
    } else {
      let body: { filename?: string; contentType?: string; dataBase64?: string; lastModified?: number };
      try { body = await req.json(); } catch {
        return NextResponse.json({ error: 'Invalid JSON body' }, { status: 400 });
      }
      if (!body.dataBase64) {
        return NextResponse.json({ error: '`dataBase64` is required' }, { status: 400 });
      }
      filename = body.filename ?? filename;
      contentType = body.contentType ?? contentType;
      if (Number.isFinite(body.lastModified) && (body.lastModified ?? 0) > 0) {
        lastModified = body.lastModified;
      }
      bytes = Buffer.from(body.dataBase64, 'base64');
    }
    if (bytes.length > MAX_DOWNLOAD_BYTES) {
      return NextResponse.json(
        { error: `File exceeds ${MAX_DOWNLOAD_BYTES} byte cap` }, { status: 413 });
    }
    const verdict = quarantineVerdict(contentType, bytes);
    if (!verdict.accepted) {
      return NextResponse.json(
        { error: `Vault upload rejected: ${verdict.reason}`, code: 'vault_rejected' },
        { status: 400 });
    }
    const record: VaultFileRecord = {
      id: randomUUID(),
      filename: sanitizeFilename(filename, 'https://vault.invalid/'),
      contentType: verdict.sniffedType ?? contentType.split(';')[0].trim().toLowerCase(),
      bytes: bytes.length,
      sha256: createHash('sha256').update(bytes).digest('hex'),
      at: Date.now(),
      lastModified: lastModified ?? Date.now(),
    };
    await recordVaultFile(profile, record, bytes);
    return NextResponse.json({ file: record }, { status: 201 });
  } catch (err) {
    return v2Error(err, 'files');
  }
}
