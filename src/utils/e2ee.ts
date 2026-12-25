// Real Web Crypto ECDH P-256 + AES-GCM-256 End-to-End Encryption Engine
// Private key stays strictly in device IndexedDB; only Public Key JWK is shared via server.

const DB_NAME = 'thuraya_e2ee_store';
const STORE_NAME = 'keys';

function openKeyDb(): Promise<IDBDatabase> {
  return new Promise((resolve, reject) => {
    const req = indexedDB.open(DB_NAME, 1);
    req.onupgradeneeded = () => {
      if (!req.result.objectStoreNames.contains(STORE_NAME)) {
        req.result.createObjectStore(STORE_NAME);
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

async function idbSet(key: string, value: unknown): Promise<void> {
  const db = await openKeyDb();
  return new Promise((resolve, reject) => {
    const tx = db.transaction(STORE_NAME, 'readwrite');
    const req = tx.objectStore(STORE_NAME).put(value, key);
    req.onsuccess = () => resolve();
    req.onerror = () => reject(req.error);
  });
}

export async function ensureUserE2EEKeypair(userId: string): Promise<{
  publicKeyJwk: string;
  privateKey: CryptoKey;
}> {
  const existing = await idbGet<{ privateJwk: JsonWebKey; publicJwk: JsonWebKey }>(`kp_${userId}`);
  if (existing) {
    const privateKey = await crypto.subtle.importKey(
      'jwk',
      existing.privateJwk,
      { name: 'ECDH', namedCurve: 'P-256' },
      true,
      ['deriveKey']
    );
    return { publicKeyJwk: JSON.stringify(existing.publicJwk), privateKey };
  }

  const kp = await crypto.subtle.generateKey({ name: 'ECDH', namedCurve: 'P-256' }, true, ['deriveKey']);
  const privateJwk = await crypto.subtle.exportKey('jwk', kp.privateKey);
  const publicJwk = await crypto.subtle.exportKey('jwk', kp.publicKey);
  await idbSet(`kp_${userId}`, { privateJwk, publicJwk });

  return { publicKeyJwk: JSON.stringify(publicJwk), privateKey: kp.privateKey };
}

async function deriveSharedAesKey(myUserId: string, peerPublicKeyJwkStr: string): Promise<CryptoKey> {
  const { privateKey } = await ensureUserE2EEKeypair(myUserId);
  const peerJwk = JSON.parse(peerPublicKeyJwkStr) as JsonWebKey;
  const peerPubKey = await crypto.subtle.importKey(
    'jwk',
    peerJwk,
    { name: 'ECDH', namedCurve: 'P-256' },
    false,
    []
  );
  return crypto.subtle.deriveKey(
    { name: 'ECDH', public: peerPubKey },
    privateKey,
    { name: 'AES-GCM', length: 256 },
    false,
    ['encrypt', 'decrypt']
  );
}

export async function encryptDirectMessage(
  myUserId: string,
  myPublicKeyJwk: string,
  peerPublicKeyJwk: string,
  plaintext: string
): Promise<string> {
  const aesKey = await deriveSharedAesKey(myUserId, peerPublicKeyJwk);
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const encoded = new TextEncoder().encode(plaintext);
  const cipherBuf = await crypto.subtle.encrypt({ name: 'AES-GCM', iv }, aesKey, encoded);

  const toB64 = (arr: Uint8Array) => btoa(String.fromCharCode(...arr));
  return JSON.stringify({
    v: 1,
    alg: 'ECDH-P256+AES-GCM',
    senderPub: myPublicKeyJwk,
    iv: toB64(iv),
    ct: toB64(new Uint8Array(cipherBuf)),
  });
}

export async function decryptDirectMessage(
  myUserId: string,
  envelopeStr: string,
  fallbackPeerPublicKeyJwk?: string | null
): Promise<string> {
  try {
    const env = JSON.parse(envelopeStr) as {
      v?: number;
      senderPub?: string;
      iv?: string;
      ct?: string;
    };
    if (!env.iv || !env.ct) return envelopeStr;

    // The sender's public key is bound to this ciphertext envelope. Prefer it over
    // the peer's current profile key, which may have rotated since this message was sent.
    const keySource = env.senderPub || fallbackPeerPublicKeyJwk;
    if (!keySource) return '🔒 [رسالة مشفرة]';

    const aesKey = await deriveSharedAesKey(myUserId, keySource);
    const fromB64 = (s: string) => Uint8Array.from(atob(s), (c) => c.charCodeAt(0));
    const plainBuf = await crypto.subtle.decrypt(
      { name: 'AES-GCM', iv: fromB64(env.iv) },
      aesKey,
      fromB64(env.ct)
    );
    return new TextDecoder().decode(plainBuf);
  } catch {
    return '🔒 [رسالة مشفرة بمفتاح جهاز سابق]';
  }
}

export async function computeSafetyFingerprint(pubA: string | null, pubB: string | null): Promise<string> {
  if (!pubA || !pubB) return 'غير مكتمل';
  const sorted = [pubA, pubB].sort().join('|');
  const hash = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(sorted));
  const bytes = Array.from(new Uint8Array(hash)).slice(0, 12);
  return bytes.map((b) => b.toString(10).padStart(3, '0')).join(' ');
}
