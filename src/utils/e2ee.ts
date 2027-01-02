// Legacy envelope reader: decrypts pre-1.2.2 encrypted messages when this
// device still holds the corresponding keys. No new encryption is performed.
// Private key stays strictly in device IndexedDB; only Public Key JWK is shared via server.
//
// Key persistence strategy (fixes "encrypted with previous device key" breakage):
//  - The device keypair is stored under a STABLE id (`kp_device_v1`) in addition to
//    the legacy per-user id (`kp_<userId>`). Re-login with a new userId (e.g. after a
//    server database reset) therefore reuses the same device keypair instead of
//    silently rotating keys and breaking every conversation.
//  - Legacy `kp_<userId>` records are migrated automatically (write-through).
//  - On decryption failure with the primary key, every other locally stored private
//    key is tried, so messages encrypted to an older device key can still be read
//    whenever that key still exists on this device.

const DB_NAME = 'thuraya_e2ee_store';
const STORE_NAME = 'keys';
const SENT_PLAIN_STORE = 'sent_plain';
const DEVICE_KEY_ID = 'kp_device_v1';

// Neutral placeholder shown when a message was encrypted to a device key that
// no longer exists on this phone. Deliberately free of lock/encryption wording
// so end users never see encryption artifacts in the UI.
export const LOCKED_PLACEHOLDER_TEXT = 'رسالة غير متاحة على هذا الجهاز';

export function isLockedPlaceholder(text?: string | null): boolean {
  return !!text && text.startsWith(LOCKED_PLACEHOLDER_TEXT);
}
const LS_BACKUP_KEY = 'thuraya_e2ee_key_backup_v1';

// The public JWK is always reconstructed from the private JWK's public
// coordinates, so the uploaded profile key can never drift from the private
// key actually held by this device (a mismatch makes every incoming message
// undecryptable). A localStorage backup mirrors the IndexedDB record because
// some Android WebViews evict IndexedDB under storage pressure.
function publicJwkFromPrivate(privateJwk: JsonWebKey): JsonWebKey {
  return { kty: 'ECDH', crv: 'P-256', x: privateJwk.x, y: privateJwk.y, ext: true, key_ops: [] };
}

function loadLsBackup(): KeypairRecord | null {
  try {
    const raw = window.localStorage.getItem(LS_BACKUP_KEY);
    if (!raw) return null;
    const parsed = JSON.parse(raw) as { privateJwk?: JsonWebKey };
    if (!parsed?.privateJwk?.x || !parsed?.privateJwk?.y) return null;
    return { privateJwk: parsed.privateJwk, publicJwk: publicJwkFromPrivate(parsed.privateJwk) };
  } catch {
    return null;
  }
}


interface KeypairRecord {
  privateJwk: JsonWebKey;
  publicJwk: JsonWebKey;
}

function openKeyDb(): Promise<IDBDatabase> {
  return new Promise((resolve, reject) => {
    const req = indexedDB.open(DB_NAME, 2);
    req.onupgradeneeded = () => {
      if (!req.result.objectStoreNames.contains(STORE_NAME)) {
        req.result.createObjectStore(STORE_NAME);
      }
      if (!req.result.objectStoreNames.contains(SENT_PLAIN_STORE)) {
        req.result.createObjectStore(SENT_PLAIN_STORE);
      }
    };
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  });
}

async function idbGet<T>(key: string): Promise<T | null> {
  const db = await openKeyDb();
  return new Promise((resolve, reject) => {
    const tx = db.transaction(STORE_NAME, 'readonly');
    const req = tx.objectStore(STORE_NAME).get(key);
    req.onsuccess = () => resolve((req.result as T) ?? null);
    req.onerror = () => reject(req.error);
  });
}

async function idbAllKeys(): Promise<string[]> {
  const db = await openKeyDb();
  return new Promise((resolve, reject) => {
    const tx = db.transaction(STORE_NAME, 'readonly');
    const req = tx.objectStore(STORE_NAME).getAllKeys();
    req.onsuccess = () => resolve(((req.result as string[]) ?? []).filter((k) => typeof k === 'string'));
    req.onerror = () => reject(req.error);
  });
}

// Legacy plaintext cache written by older (pre-1.2.2) builds for messages
// THIS device sent encrypted. Read-only now: it helps display those old sent
// messages on this device. New messages are plain and never touch this store.
function sentPlainKey(userId: string, messageId: string): string {
  return `${userId}:${messageId}`;
}

export async function getCachedSentPlaintext(userId: string, messageId: string): Promise<string | null> {
  try {
    const db = await openKeyDb();
    const value = await new Promise<string | null>((resolve, reject) => {
      const tx = db.transaction(SENT_PLAIN_STORE, 'readonly');
      const req = tx.objectStore(SENT_PLAIN_STORE).get(sentPlainKey(userId, messageId));
      req.onsuccess = () => resolve((req.result as string) ?? null);
      req.onerror = () => reject(req.error);
    });
    return value && value.length > 0 ? value : null;
  } catch {
    return null;
  }
}

export function isEncryptedEnvelope(value: string): boolean {
  const trimmed = String(value || '').trim();
  if (!trimmed.startsWith('{')) return false;
  try {
    const parsed = JSON.parse(trimmed) as { iv?: unknown; ct?: unknown; alg?: unknown };
    return typeof parsed.iv === 'string' && typeof parsed.ct === 'string' && String(parsed.alg || '').includes('ECDH');
  } catch {
    return false;
  }
}

async function importPrivateKey(privateJwk: JsonWebKey): Promise<CryptoKey> {
  return crypto.subtle.importKey(
    'jwk',
    privateJwk,
    { name: 'ECDH', namedCurve: 'P-256' },
    true,
    ['deriveKey']
  );
}

// Lookup order: stable device key -> legacy per-user key -> any legacy kp_* record.
async function loadStoredKeypair(userId: string): Promise<KeypairRecord | null> {
  const deviceRecord = await idbGet<KeypairRecord>(DEVICE_KEY_ID);
  if (deviceRecord?.privateJwk && deviceRecord?.publicJwk) return deviceRecord;

  const byUser = await idbGet<KeypairRecord>(`kp_${userId}`);
  if (byUser?.privateJwk && byUser?.publicJwk) return byUser;

  const backup = loadLsBackup();
  if (backup) return backup;

  const allKeys = await idbAllKeys().catch(() => [] as string[]);
  for (const key of allKeys) {
    if (!key.startsWith('kp_')) continue;
    const record = await idbGet<KeypairRecord>(key);
    if (record?.privateJwk && record?.publicJwk) return record;
  }
  return null;
}


// All distinct locally stored private keys (for recovering messages encrypted to
// an older device key that still exists in this device's IndexedDB).
async function getAllLocalPrivateKeys(): Promise<CryptoKey[]> {
  const keys: CryptoKey[] = [];
  const seen = new Set<string>();
  const backup = loadLsBackup();
  if (backup?.privateJwk) {
    try {
      const fingerprint = `${backup.privateJwk.x || ''}.${backup.privateJwk.y || ''}`;
      seen.add(fingerprint);
      keys.push(await importPrivateKey(backup.privateJwk));
    } catch {
      // Ignore malformed backup.
    }
  }
  const allStoreKeys = await idbAllKeys().catch(() => [] as string[]);
  for (const storeKey of allStoreKeys) {
    if (!storeKey.startsWith('kp_')) continue;
    const record = await idbGet<KeypairRecord>(storeKey).catch(() => null);
    if (!record?.privateJwk || !record?.publicJwk) continue;
    const fingerprint = `${record.publicJwk.x || ''}.${record.publicJwk.y || ''}`;
    if (seen.has(fingerprint)) continue;
    seen.add(fingerprint);
    try {
      keys.push(await importPrivateKey(record.privateJwk));
    } catch {
      // Ignore malformed legacy records.
    }
  }
  return keys;
}

const toB64 = (arr: Uint8Array) => btoa(String.fromCharCode(...arr));
const fromB64 = (s: string) => Uint8Array.from(atob(s), (c) => c.charCodeAt(0));

async function deriveAesKey(privateKey: CryptoKey, peerPublicKeyJwkStr: string): Promise<CryptoKey> {
  const peerJwk = JSON.parse(peerPublicKeyJwkStr) as JsonWebKey;
  let peerPubKey: CryptoKey;
  try {
    peerPubKey = await crypto.subtle.importKey(
      'jwk',
      peerJwk,
      { name: 'ECDH', namedCurve: 'P-256' },
      false,
      []
    );
  } catch {
    // Some WebViews reject JWKs carrying key_ops/ext metadata; retry minimal.
    peerPubKey = await crypto.subtle.importKey(
      'jwk',
      { kty: peerJwk.kty || 'ECDH', crv: peerJwk.crv || 'P-256', x: peerJwk.x, y: peerJwk.y },
      { name: 'ECDH', namedCurve: 'P-256' },
      false,
      []
    );
  }
  return crypto.subtle.deriveKey(
    { name: 'ECDH', public: peerPubKey },
    privateKey,
    { name: 'AES-GCM', length: 256 },
    false,
    ['encrypt', 'decrypt']
  );
}


async function tryDecryptWithKey(
  privateKey: CryptoKey,
  peerPublicKeyJwkStr: string,
  ivB64: string,
  ctB64: string
): Promise<string> {
  const aesKey = await deriveAesKey(privateKey, peerPublicKeyJwkStr);
  const plainBuf = await crypto.subtle.decrypt(
    { name: 'AES-GCM', iv: fromB64(ivB64) },
    aesKey,
    fromB64(ctB64)
  );
  return new TextDecoder().decode(plainBuf);
}

export async function decryptDirectMessage(
  myUserId: string,
  envelopeStr: string,
  fallbackPeerPublicKeyJwk?: string | null,
  opts?: { senderId?: string }
): Promise<string> {
  let env: { v?: number; senderPub?: string; iv?: string; ct?: string };
  try {
    env = JSON.parse(envelopeStr);
  } catch {
    return envelopeStr;
  }
  if (!env.iv || !env.ct) return envelopeStr;

  // ECDH shared secrets are symmetric: the SENDER can also decrypt their own
  // envelope with (sender private + recipient public), while the recipient
  // uses (recipient private + sender public). Ordering therefore depends on
  // who is viewing: the sender must try the peer public key first, the
  // recipient must try the envelope's sender public key first. The viewer's
  // own public key is also tried (covers the Saved-Messages self chat).
  const viewerIsSender = Boolean(opts?.senderId && opts.senderId === myUserId);
  let ownPublicKeyJwk: string | undefined;
  let currentPrivateKey: CryptoKey | undefined;
  try {
    // Stored keys only: message encryption was removed in 1.2.2, so no new
    // keypairs are ever generated here. This path exists solely to keep
    // reading legacy envelopes produced by older app versions.
    const stored = await loadStoredKeypair(myUserId);
    if (stored) {
      currentPrivateKey = await importPrivateKey(stored.privateJwk);
      ownPublicKeyJwk = JSON.stringify(stored.publicJwk);
    }
  } catch {
    // Fall through to legacy-key recovery with whatever sources we have.
  }
  const orderedSources = viewerIsSender
    ? [fallbackPeerPublicKeyJwk, env.senderPub, ownPublicKeyJwk]
    : [env.senderPub, fallbackPeerPublicKeyJwk, ownPublicKeyJwk];
  const keySources = orderedSources.filter((v): v is string => Boolean(v));
  if (keySources.length === 0) return LOCKED_PLACEHOLDER_TEXT;

  // Fast path: current device key.
  if (currentPrivateKey) {
    for (const source of keySources) {
      try {
        return await tryDecryptWithKey(currentPrivateKey, source, env.iv, env.ct);
      } catch {
        // Try next source / fallback keys below.
      }
    }
  }

  // Recovery path: the message may have been encrypted to a previous device key
  // of ours (e.g. before a re-login rotated the userId). If that older private
  // key still exists in this device's IndexedDB, the message is recoverable.
  const legacyKeys = await getAllLocalPrivateKeys().catch(() => [] as CryptoKey[]);
  for (const privateKey of legacyKeys) {
    for (const source of keySources) {
      try {
        return await tryDecryptWithKey(privateKey, source, env.iv, env.ct);
      } catch {
        // Keep trying other local keys.
      }
    }
  }

  return LOCKED_PLACEHOLDER_TEXT;
}
