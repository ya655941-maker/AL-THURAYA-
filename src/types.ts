export type Language = 'ar' | 'en';
export type ThemeMode = 'dark' | 'light';
export type PrivacyLevel = 'everyone' | 'contacts' | 'nobody';

export interface TwoFaMethods {
  pin: boolean;
  totp: boolean;
  phoneCall?: boolean;
}

export interface UserProfile {
  id: string;
  phone: string;
  google_uid?: string | null;
  google_email?: string | null;
  display_name: string;
  bio: string;
  avatar_url: string;
  role: 'user' | 'admin';
  is_banned: number;
  two_fa_enabled: number;
  totp_enabled: number;
  pin_last_verified_at: number;
  recovery_email: string | null;
  recovery_email_verified: number;
  public_key_jwk: string | null;
  privacy_avatar: PrivacyLevel;
  privacy_status: PrivacyLevel;
  privacy_last_seen: PrivacyLevel;
  privacy_groups: PrivacyLevel;
  privacy_online?: PrivacyLevel;
  read_receipts_enabled?: number;
  typing_visibility?: number;
  voice_indicator_enabled?: number;
  notif_messages: number;
  notif_groups?: number;
  notif_calls: number;
  notif_statuses: number;
  language: Language;
  theme: ThemeMode;
  last_seen_at: number;
  created_at: number;
}

export interface PeerUser {
  id: string;
  displayName: string;
  phone: string;
  avatarUrl: string;
  bio: string;
  lastSeenAt: number | null;
  publicKeyJwk: string | null;
  privacyGroups: PrivacyLevel;
  isOnline: boolean;
  chatRole?: string;
}

export interface MessageReceipt {
  user_id: string;
  delivered_at: number | null;
  read_at: number | null;
}

export interface ChatMessage {
  id: string;
  chatId: string;
  senderId: string;
  senderName: string;
  senderAvatar: string;
  replyToId: string | null;
  replyPreview: {
    id: string;
    senderId: string;
    isEncrypted: boolean;
    content: string;
    type: string;
    senderName: string;
  } | null;
  forwardedFromId: string | null;
  type: 'text' | 'image' | 'video' | 'audio' | 'file' | 'location' | 'system';
  content: string;
  decryptedText?: string;
  isEncrypted: boolean;
  mediaUrl: string;
  mediaName: string;
  mediaSize: number;
  mediaMime: string;
  lat: number | null;
  lng: number | null;
  locationLabel: string;
  isEdited: boolean;
  deletedForAll: boolean;
  createdAt: number;
  editedAt: number | null;
  receipts: MessageReceipt[];
  reactions?: Array<{ emoji: string; count: number; mine: boolean }>;
  clientId?: string | null;
  mediaDeleted?: number | null;
  mediaExpiresAt?: number | null;
  /** Local-only delivery state for optimistic/outbox messages. */
  deliveryState?: 'pending' | 'sent' | 'delivered' | 'read' | 'failed';
}

export interface ChatSummary {
  id: string;
  type: 'direct' | 'group';
  title: string;
  avatarUrl: string;
  peer: PeerUser | null;
  members: PeerUser[];
  myRole: string;
  isPinned: boolean;
  isArchived: boolean;
  mutedUntil: number;
  unreadCount: number;
  lastMessage: ChatMessage | null;
  updatedAt: number;
}

export interface StatusViewer {
  viewer_id: string;
  viewed_at: number;
  display_name: string;
  avatar_url: string;
}

export interface StatusItem {
  id: string;
  userId: string;
  displayName: string;
  avatarUrl: string;
  type: 'text' | 'image' | 'video';
  content: string;
  mediaUrl: string;
  bgColor: string;
  privacy: 'everyone' | 'contacts' | 'only';
  expiresAt: number;
  createdAt: number;
  viewedByMe: boolean;
  viewsCount: number;
  viewers: StatusViewer[];
}

export interface CallRecord {
  id: string;
  caller_id: string;
  callee_id: string;
  chat_id: string | null;
  call_type: 'audio' | 'video';
  status: 'ringing' | 'active' | 'ended' | 'missed' | 'declined';
  started_at: number;
  ended_at: number | null;
  duration_sec: number;
  caller_name: string;
  caller_avatar: string;
  callee_name: string;
  callee_avatar: string;
}

export interface SessionItem {
  id: string;
  device_name: string;
  device_os: string;
  is_verified_2fa: number;
  last_active_at: number;
  created_at: number;
  isCurrent: boolean;
}
