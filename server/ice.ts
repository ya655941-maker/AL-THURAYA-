import crypto from 'node:crypto';

// WebRTC ICE servers. STUN alone fails on many mobile/carrier NATs, so a TURN
// relay is used when configured. Three options, all set via server env vars:
//  1. TURN_URLS + TURN_SECRET: coturn "use-auth-secret" (self-hosted, free software).
//     Short-lived credentials are derived per user; the secret never leaves the server.
//  2. TURN_URLS + TURN_USERNAME + TURN_CREDENTIAL: static credentials from a provider.
//  3. CLOUDFLARE_TURN_KEY_ID + CLOUDFLARE_TURN_API_TOKEN: Cloudflare Realtime TURN
//     (has a free monthly allowance; check current pricing before enabling).
const STUN = [{ urls: ['stun:stun.l.google.com:19302', 'stun:stun1.l.google.com:19302'] }];

export interface IceServer {
  urls: string | string[];
  username?: string;
  credential?: string;
}

let cfCache: { servers: IceServer[]; expiresAt: number } | null = null;

export async function buildIceServers(userId: string): Promise<IceServer[]> {
  const urls = (process.env.TURN_URLS || '').split(',').map((u) => u.trim()).filter((u) => /^turns?:/.test(u));
  const secret = process.env.TURN_SECRET?.trim();
  if (urls.length && secret) {
    const ttl = 6 * 60 * 60;
    const username = `${Math.floor(Date.now() / 1000) + ttl}:${userId}`;
    const credential = crypto.createHmac('sha1', secret).update(username).digest('base64');
    return [...STUN, { urls, username, credential }];
  }
  const staticUser = process.env.TURN_USERNAME?.trim();
  const staticCred = process.env.TURN_CREDENTIAL?.trim();
  if (urls.length && staticUser && staticCred) {
    return [...STUN, { urls, username: staticUser, credential: staticCred }];
  }
  const cfKey = process.env.CLOUDFLARE_TURN_KEY_ID?.trim();
  const cfToken = process.env.CLOUDFLARE_TURN_API_TOKEN?.trim();
  if (cfKey && cfToken) {
    if (cfCache && cfCache.expiresAt > Date.now()) return cfCache.servers;
    try {
      const resp = await fetch(`https://rtc.live.cloudflare.com/v1/turn/keys/${cfKey}/credentials/generate-ice-servers`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${cfToken}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({ ttl: 6 * 60 * 60 }),
      });
      if (resp.ok) {
        const data = await resp.json() as { iceServers: IceServer[] };
        cfCache = { servers: data.iceServers, expiresAt: Date.now() + 5 * 60 * 60 * 1000 };
        return data.iceServers;
      }
      console.warn(`Cloudflare TURN credential request failed (${resp.status})`);
    } catch {
      console.warn('Cloudflare TURN credential request failed');
    }
  }
  return STUN;
}
export interface IceConfig {
  iceServers: IceServer[];
  iceTransportPolicy: 'all' | 'relay';
  ttlSeconds: number;
  turnAvailable: boolean;
}

/**
 * Short-lived ICE config for clients: HMAC TURN credentials (1h guidance;
 * effective TTL comes from the coturn secret config) and relay-only policy
 * whenever a TURN server is available, so calls connect through hostile NATs.
 */
export async function buildIceConfig(userId: string): Promise<IceConfig> {
  const iceServers = await buildIceServers(userId);
  const turnAvailable = iceServers.some((srv) =>
    (Array.isArray(srv.urls) ? srv.urls.join(',') : String(srv.urls)).includes('turn'));
  return {
    iceServers,
    iceTransportPolicy: turnAvailable ? 'relay' : 'all',
    ttlSeconds: 3600,
    turnAvailable,
  };
}
