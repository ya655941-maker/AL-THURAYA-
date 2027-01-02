import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { ATTACHMENTS_BUCKET, DATA_DIR, getStorageClient, isLocalMode } from './db.ts';
import { generateId } from './crypto.ts';
import { isAttachmentKey } from './storage-paths.ts';

const SIGNED_URL_TTL_SECONDS = 24 * 60 * 60;

export const LOCAL_UPLOAD_DIR = process.env.UPLOADS_DIR
  ? path.resolve(process.env.UPLOADS_DIR)
  : path.join(DATA_DIR, 'uploads');

function localSigningSecret(): string {
  process.env.SESSION_SECRET ||= (() => {
    fs.mkdirSync(DATA_DIR, { recursive: true });
    const secretPath = path.join(DATA_DIR, '.session_secret');
    let secret = fs.existsSync(secretPath) ? fs.readFileSync(secretPath, 'utf8').trim() : '';
    if (secret.length < 32) {
      secret = crypto.randomBytes(48).toString('base64url');
      fs.writeFileSync(secretPath, secret, { mode: 0o600 });
    }
    return secret;
  })();
  return process.env.SESSION_SECRET;
}

function localFileFor(key: string): string {
  if (!isAttachmentKey(key)) throw new Error('Invalid private attachment key');
  const target = path.resolve(LOCAL_UPLOAD_DIR, key);
  if (!target.startsWith(path.resolve(LOCAL_UPLOAD_DIR) + path.sep)) {
    throw new Error('Invalid private attachment key');
  }
  return target;
}

function localSignature(key: string, exp: number): string {
  return crypto.createHmac('sha256', localSigningSecret()).update(`${key}:${exp}`).digest('base64url');
}

export function localAttachmentUrl(key: string): string {
  const exp = Math.floor(Date.now() / 1000) + SIGNED_URL_TTL_SECONDS;
  const sig = localSignature(key, exp);
  return `/api/uploads/${key}?exp=${exp}&sig=${sig}`;
}

export function verifyLocalAttachmentUrl(key: string, expRaw: unknown, sigRaw: unknown): boolean {
  if (!isAttachmentKey(key)) return false;
  const exp = Number(expRaw);
  if (!Number.isFinite(exp) || exp < Math.floor(Date.now() / 1000)) return false;
  const provided = String(sigRaw || '');
  const expected = localSignature(key, exp);
  if (provided.length !== expected.length) return false;
  return crypto.timingSafeEqual(Buffer.from(provided), Buffer.from(expected));
}

export async function uploadPrivateAttachment(
  userId: string,
  file: Express.Multer.File
): Promise<{ key: string; signedUrl: string }> {
  const extension = path.extname(file.originalname).toLowerCase().replace(/[^a-z0-9.]/g, '').slice(0, 10);
  const key = `${userId}/${generateId('media')}${extension || '.bin'}`;

  if (isLocalMode) {
    const target = localFileFor(key);
    fs.mkdirSync(path.dirname(target), { recursive: true });
    fs.writeFileSync(target, file.buffer, { mode: 0o600 });
    return { key, signedUrl: localAttachmentUrl(key) };
  }

  const { error: uploadError } = await getStorageClient().storage
    .from(ATTACHMENTS_BUCKET)
    .upload(key, file.buffer, {
      contentType: file.mimetype,
      cacheControl: String(SIGNED_URL_TTL_SECONDS),
      upsert: false,
    });
  if (uploadError) {
    throw new Error('Private attachment upload failed');
  }
  try {
    return { key, signedUrl: await signPrivateAttachment(key) };
  } catch (error) {
    await getStorageClient().storage.from(ATTACHMENTS_BUCKET).remove([key]);
    throw error;
  }
}

export async function signPrivateAttachment(key: string): Promise<string> {
  if (!isAttachmentKey(key)) {
    throw new Error('Invalid private attachment key');
  }
  if (isLocalMode) {
    if (!fs.existsSync(localFileFor(key))) throw new Error('Attachment file is missing');
    return localAttachmentUrl(key);
  }
  const { data, error } = await getStorageClient().storage
    .from(ATTACHMENTS_BUCKET)
    .createSignedUrl(key, SIGNED_URL_TTL_SECONDS);
  if (error || !data?.signedUrl) {
    throw new Error('Could not create private attachment URL');
  }
  return data.signedUrl;
}

export async function signAttachmentIfStored(value: unknown): Promise<string> {
  const url = String(value || '');
  if (!url || /^https?:\/\//i.test(url)) return url;
  if (url.startsWith('/uploads/')) {
    if (isLocalMode) {
      const key = url.slice('/uploads/'.length);
      if (isAttachmentKey(key) && fs.existsSync(localFileFor(key))) return localAttachmentUrl(key);
    }
    throw new Error('Legacy local attachment requires migration before serving');
  }
  return signPrivateAttachment(url);
}

export async function checkAttachmentStorage(): Promise<void> {
  if (isLocalMode) {
    fs.mkdirSync(LOCAL_UPLOAD_DIR, { recursive: true });
    const probe = path.join(LOCAL_UPLOAD_DIR, `.probe-${process.pid}`);
    fs.writeFileSync(probe, 'ok', { mode: 0o600 });
    fs.unlinkSync(probe);
    return;
  }
  const { data, error } = await getStorageClient().storage.getBucket(ATTACHMENTS_BUCKET);
  if (error || !data || data.public) {
    throw new Error('Supabase private attachment bucket is missing or public');
  }
}

// Permanently removes stored attachment objects (status expiry, account deletion).
export async function deletePrivateAttachments(keys: string[]): Promise<void> {
  const valid = [...new Set(keys.filter((key) => isAttachmentKey(key)))];
  if (valid.length === 0) return;
  if (isLocalMode) {
    for (const key of valid) {
      try {
        fs.rmSync(localFileFor(key), { force: true });
      } catch {
        // ignore missing files
      }
    }
    return;
  }
  for (let i = 0; i < valid.length; i += 100) {
    const { error } = await getStorageClient().storage.from(ATTACHMENTS_BUCKET).remove(valid.slice(i, i + 100));
    if (error) throw new Error('Private attachment delete failed');
  }
}

// Removes every object a user uploaded (all keys start with "<userId>/").
export async function deleteUserAttachments(userId: string): Promise<void> {
  if (!/^[A-Za-z0-9_-]+$/.test(userId)) return;
  if (isLocalMode) {
    const dir = path.resolve(LOCAL_UPLOAD_DIR, userId);
    if (dir.startsWith(path.resolve(LOCAL_UPLOAD_DIR) + path.sep)) fs.rmSync(dir, { recursive: true, force: true });
    return;
  }
  const bucket = getStorageClient().storage.from(ATTACHMENTS_BUCKET);
  for (;;) {
    const { data, error } = await bucket.list(userId, { limit: 100 });
    if (error) throw new Error('Private attachment listing failed');
    if (!data || data.length === 0) return;
    const { error: removeError } = await bucket.remove(data.map((item) => `${userId}/${item.name}`));
    if (removeError) throw new Error('Private attachment delete failed');
    if (data.length < 100) return;
  }
}
