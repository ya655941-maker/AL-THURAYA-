import path from 'node:path';
import { ATTACHMENTS_BUCKET, getStorageClient } from './db.ts';
import { generateId } from './crypto.ts';
import { isAttachmentKey } from './storage-paths.ts';

const SIGNED_URL_TTL_SECONDS = 60 * 60;

export async function uploadPrivateAttachment(
  userId: string,
  file: Express.Multer.File
): Promise<{ key: string; signedUrl: string }> {
  const extension = path.extname(file.originalname).toLowerCase().replace(/[^a-z0-9.]/g, '').slice(0, 10);
  const key = `${userId}/${generateId('media')}${extension || '.bin'}`;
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
    throw new Error('Legacy local attachment requires migration before serving');
  }
  return signPrivateAttachment(url);
}

export async function checkAttachmentStorage(): Promise<void> {
  const { data, error } = await getStorageClient().storage.getBucket(ATTACHMENTS_BUCKET);
  if (error || !data || data.public) {
    throw new Error('Supabase private attachment bucket is missing or public');
  }
}
