import { DeleteObjectCommand, GetObjectCommand, HeadBucketCommand, PutObjectCommand, S3Client } from '@aws-sdk/client-s3';
import { getSignedUrl } from '@aws-sdk/s3-request-presigner';
import path from 'node:path';
import { generateId } from './crypto.ts';
import { isAttachmentKey } from './storage-paths.ts';

const bucket = process.env.B2_BUCKET!.trim();
const endpoint = process.env.B2_ENDPOINT!.trim();
const region = process.env.B2_REGION!.trim();
const signedUrlTtlSeconds = 60 * 60;

const storageClient = new S3Client({
  endpoint,
  region,
  forcePathStyle: true,
  credentials: {
    accessKeyId: process.env.B2_KEY_ID!.trim(),
    secretAccessKey: process.env.B2_APPLICATION_KEY!.trim(),
  },
});

export async function uploadPrivateAttachment(
  userId: string,
  file: Pick<Express.Multer.File, 'originalname' | 'buffer' | 'mimetype'>
): Promise<{ key: string; signedUrl: string }> {
  const extension = path.extname(file.originalname).toLowerCase().replace(/[^a-z0-9.]/g, '').slice(0, 10);
  const key = `${userId}/${generateId('media')}${extension || '.bin'}`;
  await uploadAttachmentObject(key, file.buffer, file.mimetype);
  try {
    return { key, signedUrl: await signPrivateAttachment(key) };
  } catch (error) {
    try {
      await deleteAttachmentObject(key);
    } catch (cleanupError) {
      throw new AggregateError([error, cleanupError], 'Attachment URL signing failed and uploaded object cleanup failed.');
    }
    throw error;
  }
}

export async function uploadAttachmentObject(key: string, body: Uint8Array, contentType: string): Promise<void> {
  if (!isAttachmentKey(key)) {
    throw new Error('Invalid private attachment key');
  }
  await storageClient.send(new PutObjectCommand({
    Bucket: bucket,
    Key: key,
    Body: body,
    ContentType: contentType || 'application/octet-stream',
    CacheControl: `private, max-age=${signedUrlTtlSeconds}`,
  }));
}

export async function deleteAttachmentObject(key: string): Promise<void> {
  if (!isAttachmentKey(key)) {
    throw new Error('Invalid private attachment key');
  }
  await storageClient.send(new DeleteObjectCommand({ Bucket: bucket, Key: key }));
}

export async function signPrivateAttachment(key: string): Promise<string> {
  if (!isAttachmentKey(key)) {
    throw new Error('Invalid private attachment key');
  }
  return getSignedUrl(
    storageClient,
    new GetObjectCommand({ Bucket: bucket, Key: key }),
    { expiresIn: signedUrlTtlSeconds }
  );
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
  try {
    await storageClient.send(new HeadBucketCommand({ Bucket: bucket }));
  } catch {
    throw new Error('Backblaze B2 bucket is unavailable or inaccessible.');
  }
}
