export function isAttachmentKey(value: string): boolean {
  return /^[A-Za-z0-9_-]+\/[A-Za-z0-9_.-]+$/.test(value) && !value.includes('..');
}

export function ownedAttachmentKey(value: string, userId: string): string | null {
  if (!isAttachmentKey(value) || !value.startsWith(`${userId}/`)) return null;
  return value;
}
