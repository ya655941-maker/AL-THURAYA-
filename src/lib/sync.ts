import type { ChatMessage } from '../types';
import { apiRequest, resolveApiUrl, uploadMediaFile } from '../utils/api';
import {
  cacheMediaBlob,
  enqueueOutbox,
  getCachedMediaBlob,
  getMeta,
  listOutbox,
  localDbReady,
  putMessages,
  removeOutbox,
  setMeta,
  updateOutbox,
  type StoredOutboxItem,
} from './localdb';

/**
 * Outbox + incremental sync engine.
 * - Every send gets a stable clientId (idempotency key). The server dedupes
 *   on (sender, clientId), so retries never create duplicates.
 * - Sends are queued locally first, then flushed. Offline sends stay queued
 *   and flush automatically when connectivity returns.
 * - Media downloads are cached locally and only then acknowledged to the
 *   server (ack = "saved on this device"), which allows the server to delete
 *   its temporary copy.
 */

export function newClientId(): string {
  const rand = (n: number) => Array.from(crypto.getRandomValues(new Uint8Array(n)))
    .map((b) => b.toString(36).padStart(2, '0')).join('');
  return `${Date.now().toString(36)}-${rand(9)}`.replace(/[^A-Za-z0-9_-]/g, '').slice(0, 64);
}

export interface QueueSendInput {
  clientId: string;
  chatId: string;
  /** Message body without clientId (added here). For media with a local blob set mediaBlob + mediaFileName. */
  body: Record<string, unknown>;
  mediaBlob?: Blob | null;
  mediaFileName?: string;
  optimistic: ChatMessage;
}

const SYNC_CURSOR_KEY = 'sync_cursor_v1';

export async function queueMessage(input: QueueSendInput): Promise<StoredOutboxItem> {
  const item: StoredOutboxItem = {
    clientId: input.clientId,
    chatId: input.chatId,
    body: { ...input.body, clientId: input.clientId },
    mediaCacheKey: input.mediaBlob ? input.clientId : null,
    attempts: 0,
    createdAt: Date.now(),
  };
  if (input.mediaBlob) {
    await cacheMediaBlob(input.clientId, input.mediaBlob);
    (item.body as Record<string, unknown>)._pendingUploadName = input.mediaFileName || 'file';
  }
  await enqueueOutbox(item);
  await putMessages([input.optimistic]);
  return item;
}

async function flushOne(item: StoredOutboxItem): Promise<ChatMessage> {
  const body: Record<string, unknown> = { ...item.body };
  const pendingName = String(body._pendingUploadName || '');
  if (pendingName) {
    delete body._pendingUploadName;
    const blob = item.mediaCacheKey ? await getCachedMediaBlob(item.mediaCacheKey) : null;
    if (!blob) throw new Error('MEDIA_BLOB_MISSING');
    const uploaded = await uploadMediaFile(blob, pendingName);
    body.mediaUrl = uploaded.storagePath;
    body.mediaName = uploaded.name;
    body.mediaSize = uploaded.size;
    body.mediaMime = uploaded.mime;
  }
  const res = await apiRequest<{ message: ChatMessage }>(`/api/chats/${item.chatId}/messages`, {
    method: 'POST',
    body,
  });
  const serverMsg = res.message;
  // Replace the optimistic copy in the local DB with the authoritative one.
  await putMessages([serverMsg]);
  if (item.mediaCacheKey) {
    const blob = await getCachedMediaBlob(item.mediaCacheKey);
    if (blob) await cacheMediaBlob(serverMsg.id, blob);
  }
  await removeOutbox(item.clientId);
  return serverMsg;
}

export interface FlushResult {
  sent: Array<{ clientId: string; message: ChatMessage }>;
  failedClientIds: string[];
}

/** Tries to send one queued item. Returns the server message on success. */
export async function flushOutboxItem(clientId: string): Promise<ChatMessage | null> {
  const items = await listOutbox();
  const item = items.find((i) => i.clientId === clientId);
  if (!item) return null;
  try {
    return await flushOne(item);
  } catch (err) {
    item.attempts += 1;
    item.lastError = (err as Error).message;
    await updateOutbox(item);
    throw err;
  }
}

/** Flushes the whole outbox in order. Stops at the first failure to keep order. */
export async function flushAllOutbox(): Promise<FlushResult> {
  const result: FlushResult = { sent: [], failedClientIds: [] };
  const items = await listOutbox();
  for (const item of items) {
    try {
      const message = await flushOne(item);
      result.sent.push({ clientId: item.clientId, message });
    } catch (err) {
      item.attempts += 1;
      item.lastError = (err as Error).message;
      await updateOutbox(item).catch(() => undefined);
      result.failedClientIds.push(item.clientId);
      break;
    }
  }
  return result;
}

/**
 * Incremental pull: asks the server for everything changed since the stored
 * cursor (new/edited/deleted messages and media-deletions). Merged into the
 * local DB; returns the pulled messages (already persisted locally).
 */
export async function pullServerSync(): Promise<ChatMessage[]> {
  if (!localDbReady()) return [];
  const since = Number((await getMeta(SYNC_CURSOR_KEY)) || 0) || 0;
  const res = await apiRequest<{ messages: ChatMessage[]; cursor: number; serverTime: number }>(
    `/api/sync?since=${since}`,
  ).catch(() => null);
  if (!res) return [];
  if (res.messages.length) await putMessages(res.messages);
  await setMeta(SYNC_CURSOR_KEY, String(res.cursor || res.serverTime || since));
  return res.messages;
}

/** Acknowledge a completed local media download (allows server temp cleanup). */
export async function ackMediaDownload(chatId: string, messageId: string): Promise<void> {
  await apiRequest(`/api/chats/${chatId}/messages/${messageId}/media-ack`, { method: 'POST' }).catch(() => undefined);
}

/**
 * Downloads a message's media, saves it to the local media cache, and only
 * after the save completes sends the download-ack. Returns an object URL for
 * immediate display, or null when unavailable (expired / offline / deleted).
 */
export async function downloadAndCacheMedia(
  msg: Pick<ChatMessage, 'id' | 'chatId' | 'senderId' | 'mediaUrl' | 'mediaDeleted'>,
  currentUserId: string,
): Promise<string | null> {
  const cached = await getCachedMediaBlob(msg.id);
  if (cached) return URL.createObjectURL(cached);
  if (msg.mediaDeleted || !msg.mediaUrl) return null;
  const resp = await fetch(resolveApiUrl(msg.mediaUrl), { credentials: 'include' });
  if (!resp.ok) return null;
  const blob = await resp.blob();
  if (!blob.size) return null;
  await cacheMediaBlob(msg.id, blob);
  if (msg.senderId !== currentUserId) {
    await ackMediaDownload(msg.chatId, msg.id);
  }
  return URL.createObjectURL(blob);
}
