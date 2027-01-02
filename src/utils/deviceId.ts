// Persistent per-install device identifier.
// Used as the OTP anti-abuse lock key (together with IP fallback on the
// server) so that lockouts apply to the device itself, never to a phone
// number that someone else might type in.
const DEVICE_ID_KEY = 'thuraya_device_id';

export function getOrCreateDeviceId(): string {
  try {
    const existing = window.localStorage.getItem(DEVICE_ID_KEY);
    if (existing && /^[A-Za-z0-9][A-Za-z0-9_-]{7,127}$/.test(existing)) return existing;
    const generated =
      typeof crypto !== 'undefined' && 'randomUUID' in crypto
        ? crypto.randomUUID()
        : `dev-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 12)}`;
    window.localStorage.setItem(DEVICE_ID_KEY, generated);
    return generated;
  } catch {
    return '';
  }
}
