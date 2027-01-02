// Locally-saved contact names (like a phone address book inside the app).
// Conversation titles never use the remote user's registered display name:
// they show the name saved locally for that number, or the number itself.

const KEY_PREFIX = 'thuraya_contact_labels:';

export function normalizePhoneKey(phone: string): string {
  const digits = String(phone || '').replace(/\D/g, '');
  if (!digits) return '';
  return `+${digits}`;
}

export function formatPhoneDisplay(phone: string): string {
  const key = normalizePhoneKey(phone);
  if (!key) return String(phone || '');
  const digits = key.slice(1);
  if (digits.startsWith('967') && digits.length === 12) {
    return `+967 ${digits.slice(3, 6)} ${digits.slice(6, 9)} ${digits.slice(9)}`;
  }
  if (digits.startsWith('967') && digits.length > 3) {
    const rest = digits.slice(3);
    const groups: string[] = [];
    for (let i = 0; i < rest.length; i += 3) groups.push(rest.slice(i, i + 3));
    return `+967 ${groups.join(' ')}`;
  }
  return key;
}

function storageKey(userId: string): string {
  return `${KEY_PREFIX}${userId || 'anon'}`;
}

export function getContactLabels(userId: string): Record<string, string> {
  try {
    const raw = window.localStorage.getItem(storageKey(userId));
    if (!raw) return {};
    const parsed = JSON.parse(raw) as Record<string, string>;
    return parsed && typeof parsed === 'object' ? parsed : {};
  } catch {
    return {};
  }
}

export function getContactLabel(userId: string, phone: string): string {
  const key = normalizePhoneKey(phone);
  if (!key) return '';
  return getContactLabels(userId)[key] || '';
}

export function setContactLabel(userId: string, phone: string, label: string): void {
  const key = normalizePhoneKey(phone);
  if (!key) return;
  try {
    const labels = getContactLabels(userId);
    const clean = label.trim();
    if (clean) labels[key] = clean;
    else delete labels[key];
    window.localStorage.setItem(storageKey(userId), JSON.stringify(labels));
  } catch {
    // Storage unavailable (private mode): labels simply won't persist.
  }
}

export function isUsablePhone(phone: string | null | undefined): boolean {
  if (!phone) return false;
  const value = String(phone);
  return value.includes('+') && !value.includes('*') && value.replace(/\D/g, '').length >= 9;
}

// Resolve the title to show for a person: locally-saved name first, then the
// phone number itself. The registered display name is only a last-resort
// fallback when no usable number is available (e.g. privacy-masked phones).
export function resolvePersonLabel(
  userId: string,
  person: { phone?: string | null; displayName?: string | null } | null | undefined,
  labels?: Record<string, string>
): string {
  if (!person) return '';
  const phone = String(person.phone || '');
  if (isUsablePhone(phone)) {
    const saved = (labels || getContactLabels(userId))[normalizePhoneKey(phone)] || '';
    if (saved.trim()) return saved.trim();
    return formatPhoneDisplay(phone);
  }
  return String(person.displayName || '').trim();
}

export interface PhoneBookContact {
  name: string;
  phones: string[];
}

// Read the device address book via the Contacts Picker API where available
// (Chrome on Android). Returns [] when unsupported or permission-denied.
export async function pickPhoneBookContacts(): Promise<PhoneBookContact[]> {
  try {
    const nav = navigator as unknown as {
      contacts?: {
        select: (props: string[], opts?: { multiple?: boolean }) => Promise<Array<Record<string, unknown>>>;
      };
    };
    if (!nav.contacts || typeof nav.contacts.select !== 'function') return [];
    const selected = await nav.contacts.select(['name', 'tel'], { multiple: true });
    const out: PhoneBookContact[] = [];
    for (const entry of selected || []) {
      const names = (entry.name as string[] | undefined) || [];
      const tels = (entry.tel as string[] | undefined) || [];
      const name = String(names[0] || '').trim();
      const phones = tels.filter((t) => isUsablePhone(normalizePhoneKey(String(t))));
      if (name && phones.length > 0) out.push({ name, phones });
    }
    return out;
  } catch {
    return [];
  }
}

export function supportsPhoneBookPicker(): boolean {
  try {
    const nav = navigator as unknown as { contacts?: { select?: unknown } };
    return Boolean(nav.contacts && typeof nav.contacts.select === 'function');
  } catch {
    return false;
  }
}
