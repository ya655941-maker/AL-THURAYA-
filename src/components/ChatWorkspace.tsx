import React, { useEffect, useMemo, useRef, useState } from 'react';
import {
  Archive,
  ArchiveRestore,
  UsersRound,
  MailOpen,
  ArrowLeft,
  ArrowRight,
  Ban,
  Bookmark,
  Check,
  CheckCheck,
  Clock,
  CornerUpLeft,
  Copy,
  Edit3,
  FileText,
  Flag,
  Forward,
  Image as ImageIcon,
  MapPin,
  MessageSquare,
  Mic,
  MoreVertical,
  Paperclip,
  Pause,
  Phone,
  Play,
  Pin,
  Plus,
  RotateCcw,
  Search,
  Send,
  Smile,
  Square,
  Trash2,
  Users,
  UserPlus,
  Video,
  VolumeX,
  X,
} from 'lucide-react';
import { t } from '../i18n/translations';
import type { ChatMessage, ChatSummary, Language, PeerUser, UserProfile } from '../types';
import { apiRequest, resolveApiUrl } from '../utils/api';
import { LocalMedia } from './LocalMedia';
import { deleteLocalMessage, getChatMessages, initLocalDb, putMessages } from '../lib/localdb';
import { flushAllOutbox, flushOutboxItem, newClientId, pullServerSync, queueMessage } from '../lib/sync';
// Legacy read-only support for envelopes sent by older (pre-1.2.2) builds.
// New messages are plain text; nothing in the app encrypts anymore and no
// encryption UI is shown anywhere.
import {
  decryptDirectMessage,
  getCachedSentPlaintext,
  isEncryptedEnvelope,
  isLockedPlaceholder,
} from '../utils/e2ee';
import { playSendSound } from '../lib/sounds';
import { BrandAvatar } from './BrandMark';
import {
  formatPhoneDisplay,
  getContactLabel,
  getContactLabels,
  pickPhoneBookContacts,
  resolvePersonLabel,
  setContactLabel,
  supportsPhoneBookPicker,
} from '../utils/contactLabels';

interface ChatWorkspaceProps {
  lang: Language;
  currentUser: UserProfile;
  chats: ChatSummary[];
  activeChatId: string | null;
  wsConnected: boolean;
  wsSyncTick: number;
  typingMap: Record<string, string[]>;
  recordingMap: Record<string, string[]>;
  onSelectChat: (chatId: string | null) => void;
  onRefreshChats: () => Promise<void>;
  onStartCall: (peer: PeerUser, chatId: string, callType: 'audio' | 'video') => void;
  onSendWs: (event: string, payload: Record<string, unknown>) => void;
  incomingMessages: ChatMessage[];
  editedMessages: Array<{ id: string; chatId: string; content: string; editedAt: number }>;
  deletedMessages: Array<{ id: string; chatId: string }>;
  receiptUpdates: Array<{ messageId: string; chatId: string; userId: string; deliveredAt?: number; readAt?: number }>;
}

const QUICK_EMOJIS = ['👍', '❤️', '😂', '🙏', '🔥', '✨', '👏', '😊', '🎉', '💯'];

export const ChatWorkspace: React.FC<ChatWorkspaceProps> = ({
  lang,
  currentUser,
  chats,
  activeChatId,
  wsConnected,
  wsSyncTick,
  typingMap,
  recordingMap,
  onSelectChat,
  onRefreshChats,
  onStartCall,
  onSendWs,
  incomingMessages,
  editedMessages,
  deletedMessages,
  receiptUpdates,
}) => {
  const dict = t(lang);
  const [filterTab, setFilterTab] = useState<'all' | 'unread' | 'groups' | 'archived'>('all');
  const [chatSearch, setChatSearch] = useState('');
  const [messages, setMessages] = useState<ChatMessage[]>([]);
  const [loadingMsgs, setLoadingMsgs] = useState(false);
  const [msgSearchOpen, setMsgSearchOpen] = useState(false);
  const [msgSearchQuery, setMsgSearchQuery] = useState('');

  // Locally-saved contact names: direct chats show the saved label or the
  // phone number itself — never the peer's registered display name.
  const [contactLabels, setContactLabels] = useState<Record<string, string>>(() => getContactLabels(currentUser.id));
  const refreshContactLabels = () => setContactLabels(getContactLabels(currentUser.id));
  const [labelEditorOpen, setLabelEditorOpen] = useState(false);
  const [labelInput, setLabelInput] = useState('');
  const [importingContacts, setImportingContacts] = useState(false);

  const chatDisplayTitle = (chat: ChatSummary): string => {
    if (chat.type !== 'direct' || !chat.peer) return chat.title;
    if (chat.peer.id === currentUser.id) return chat.title;
    return resolvePersonLabel(currentUser.id, chat.peer, contactLabels) || chat.title;
  };

  const personLabel = (person: PeerUser): string =>
    resolvePersonLabel(currentUser.id, person, contactLabels) || person.displayName;

  const handleImportPhoneContacts = async () => {
    setImportingContacts(true);
    try {
      const contacts = await pickPhoneBookContacts();
      for (const contact of contacts) {
        for (const phone of contact.phones) setContactLabel(currentUser.id, phone, contact.name);
      }
      refreshContactLabels();
    } finally {
      setImportingContacts(false);
    }
  };

  // Composer state
  const [textInput, setTextInput] = useState('');
  const [replyTo, setReplyTo] = useState<ChatMessage | null>(null);
  const [editingMsg, setEditingMsg] = useState<ChatMessage | null>(null);
  const [chatLastReadAt, setChatLastReadAt] = useState<number | null>(null);
  const [lightbox, setLightbox] = useState<{ url: string; name: string; isVideo: boolean } | null>(null);
  const swipeStartRef = useRef<{ x: number; y: number; id: string } | null>(null);
  // Preserve per-chat composer drafts across chat switches (localStorage).
  useEffect(() => {
    if (!activeChatId) return;
    try {
      setTextInput(localStorage.getItem(`thuraya_draft_${activeChatId}`) || '');
    } catch { /* storage unavailable */ }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [activeChatId]);
  useEffect(() => {
    if (!activeChatId || editingMsg) return;
    try {
      if (textInput) localStorage.setItem(`thuraya_draft_${activeChatId}`, textInput);
      else localStorage.removeItem(`thuraya_draft_${activeChatId}`);
    } catch { /* ignore */ }
  }, [textInput, activeChatId, editingMsg]);
  const firstUnreadMessageId = useMemo(() => {
    if (!chatLastReadAt) return null;
    const m = messages.find((x) => x.senderId !== currentUser.id && x.createdAt > chatLastReadAt && !x.deletedForAll);
    return m ? m.id : null;
  }, [messages, chatLastReadAt, currentUser.id]);

  const [showAttachMenu, setShowAttachMenu] = useState(false);
  const [showEmojiBar, setShowEmojiBar] = useState(false);
  const [sending, setSending] = useState(false);

  // Voice recording
  const [isRecording, setIsRecording] = useState(false);
  const [recordSeconds, setRecordSeconds] = useState(0);
  const [voicePreview, setVoicePreview] = useState<{ url: string; blob: Blob; name: string } | null>(null);
  const [isPaused, setIsPaused] = useState(false);
  const voiceCancelledRef = useRef(false);
  const localDbInitRef = useRef<string | null>(null);
  const [forwardTargets, setForwardTargets] = useState<string[]>([]);
  const mediaRecorderRef = useRef<MediaRecorder | null>(null);
  const audioChunksRef = useRef<Blob[]>([]);
  const recordTimerRef = useRef<number | null>(null);

  // Modals
  const [newChatOpen, setNewChatOpen] = useState(false);
  const [newGroupOpen, setNewGroupOpen] = useState(false);
  const [userSearchQ, setUserSearchQ] = useState('');
  const [searchResults, setSearchResults] = useState<PeerUser[]>([]);
  const [groupTitle, setGroupTitle] = useState('');
  const [selectedGroupUsers, setSelectedGroupUsers] = useState<string[]>([]);
  const [forwardMsg, setForwardMsg] = useState<ChatMessage | null>(null);
  const [chatMenuOpen, setChatMenuOpen] = useState(false);
  const [reportModalOpen, setReportModalOpen] = useState(false);
  const [reportReason, setReportReason] = useState('');
  const [locationConsentOpen, setLocationConsentOpen] = useState(false);
  const [actionMsgMenuId, setActionMsgMenuId] = useState<string | null>(null);
  const [highlightedMessageId, setHighlightedMessageId] = useState<string | null>(null);
  const [selectedMessageId, setSelectedMessageId] = useState<string | null>(null);
  const [toast, setToast] = useState<string | null>(null);
  const [decryptedPreviews, setDecryptedPreviews] = useState<Record<string, string>>({});

  const fileInputRef = useRef<HTMLInputElement | null>(null);
  const fileKindRef = useRef<'image' | 'video' | 'file'>('image');
  const messagesEndRef = useRef<HTMLDivElement | null>(null);
  const composerInputRef = useRef<HTMLInputElement | null>(null);
  const messagesRef = useRef<ChatMessage[]>([]);
  const longPressTimerRef = useRef<number | null>(null);
  const justLongPressedAtRef = useRef(0);
  const typingTimeoutRef = useRef<number | null>(null);
  const activeChatRef = useRef<ChatSummary | null>(null);
  const lastLoadedChatRef = useRef<string | null>(null);

  const processedIncomingRef = useRef<WeakSet<object>>(new WeakSet());
  const processedEditedRef = useRef<WeakSet<object>>(new WeakSet());
  const processedDeletedRef = useRef<WeakSet<object>>(new WeakSet());
  const processedReceiptRef = useRef<WeakSet<object>>(new WeakSet());

  const activeChat = useMemo(() => chats.find((c) => c.id === activeChatId) || null, [chats, activeChatId]);
  activeChatRef.current = activeChat;
  messagesRef.current = messages;
  const selectedMessage = messages.find((m) => m.id === selectedMessageId) || null;

  // Android hardware/browser Back returns from an open conversation to the chat list.
  useEffect(() => {
    if (!activeChatId) return;

    const backState = { ...(window.history.state || {}), thurayaChat: activeChatId };
    window.history.pushState(backState, '');

    const handleBack = () => {
      onSelectChat(null);
    };

    window.addEventListener('popstate', handleBack);
    return () => {
      window.removeEventListener('popstate', handleBack);
      if (window.history.state?.thurayaChat === activeChatId) {
        const { thurayaChat: _chatMarker, ...previousState } = window.history.state;
        window.history.replaceState(previousState, '');
      }
    };
  }, [activeChatId, onSelectChat]);

  const showToast = (msg: string) => {
    setToast(msg);
    setTimeout(() => setToast(null), 3500);
  };

  const quoteTextOf = (m: ChatMessage): string => {
    if (m.deletedForAll) return lang === 'ar' ? 'تم حذف الرسالة' : 'Message deleted';
    if (m.type === 'text') {
      const candidate = m.decryptedText && !isLockedPlaceholder(m.decryptedText) ? m.decryptedText : m.content;
      if (candidate && !isEncryptedEnvelope(candidate)) return candidate;
      return m.decryptedText || (lang === 'ar' ? 'رسالة غير متاحة على هذا الجهاز' : 'Message unavailable on this device');
    }
    if (m.type === 'image') return lang === 'ar' ? 'صورة' : 'Photo';
    if (m.type === 'video') return lang === 'ar' ? 'فيديو' : 'Video';
    if (m.type === 'audio') return lang === 'ar' ? 'رسالة صوتية' : 'Voice message';
    if (m.type === 'location') return m.locationLabel || (lang === 'ar' ? 'موقع' : 'Location');
    return m.mediaName || (lang === 'ar' ? 'ملف' : 'File');
  };

  const localQuotePreview = (target: ChatMessage): ChatMessage['replyPreview'] => ({
    id: target.id,
    senderId: target.senderId,
    isEncrypted: target.isEncrypted,
    content: quoteTextOf(target),
    type: target.type,
    senderName: target.senderName,
  });

  const withLocalQuote = (msg: ChatMessage, quoting: ChatMessage | null): ChatMessage =>
    quoting ? { ...msg, replyPreview: localQuotePreview(quoting) } : msg;

  const replySenderLabel = (senderId: string, fallback: string): string => {
    if (senderId === currentUser.id) return currentUser.display_name;
    const member = activeChat?.members.find((m) => m.id === senderId);
    if (member) return personLabel(member);
    if (activeChat?.type === 'direct' && activeChat.peer?.id === senderId) return chatDisplayTitle(activeChat);
    return fallback;
  };

  const startReply = (msg: ChatMessage) => {
    setReplyTo(msg);
    setActionMsgMenuId(null);
    window.setTimeout(() => composerInputRef.current?.focus({ preventScroll: true }), 60);
  };
  const toggleReaction = async (msg: ChatMessage, emoji: string) => {
    try {
      const res = await apiRequest<{ reactions: Array<{ emoji: string; count: number; mine: boolean }> }>(`/api/messages/${msg.id}/react`, { method: 'POST', body: { emoji } });
      setMessages((prev) => prev.map((m) => (m.id === msg.id ? { ...m, reactions: res.reactions } : m)));
    } catch { /* keep current reactions on failure */ }
  };


  const jumpToMessage = (messageId: string) => {
    document.getElementById(`msg-${messageId}`)?.scrollIntoView({ behavior: 'smooth', block: 'center' });
    setHighlightedMessageId(messageId);
    window.setTimeout(() => {
      setHighlightedMessageId((cur) => (cur === messageId ? null : cur));
    }, 1800);
  };

  const startLongPress = (messageId: string) => {
    cancelLongPress();
    longPressTimerRef.current = window.setTimeout(() => {
      justLongPressedAtRef.current = Date.now();
      setActionMsgMenuId(messageId);
      try {
        navigator.vibrate?.(10);
      } catch {
        // Vibration unsupported.
      }
    }, 480);
  };

  const cancelLongPress = () => {
    if (longPressTimerRef.current !== null) {
      window.clearTimeout(longPressTimerRef.current);
      longPressTimerRef.current = null;
    }
  };

  const handleBubbleClick = (event: React.MouseEvent, msg: ChatMessage) => {
    if (Date.now() - justLongPressedAtRef.current < 700) return;
    const target = event.target as HTMLElement;
    if (target.closest('a, button, video, audio, input, textarea, select')) return;
    setActionMsgMenuId(null);
    setSelectedMessageId((cur) => (cur === msg.id ? null : msg.id));
  };

  // Decrypt helper for any message in a direct chat. Sender-side visibility is
  // guaranteed first by the local plaintext cache, then by sender-aware ECDH
  // decryption (own private + peer public), with a fresh-key retry on failure.
  // Reply previews of encrypted originals are decrypted the same way.
  const hydrateMessages = async (rawList: ChatMessage[], chat: ChatSummary | null): Promise<ChatMessage[]> => {
    const peerId = chat?.peer?.id || null;
    let freshPeerPub: string | null | undefined;
    const resolveFreshPeerPub = async (): Promise<string | null> => {
      if (freshPeerPub !== undefined) return freshPeerPub;
      freshPeerPub = chat?.peer?.publicKeyJwk || null;
      if (peerId) {
        try {
          const fresh = await apiRequest<{ publicKeyJwk: string | null }>(`/api/users/${peerId}/public-key`);
          if (fresh.publicKeyJwk) freshPeerPub = fresh.publicKeyJwk;
        } catch {
          // Keep cached peer key.
        }
      }
      return freshPeerPub;
    };
    const decryptText = async (content: string, senderId?: string, ownMessageId?: string): Promise<string> => {
      if (ownMessageId) {
        const cached = await getCachedSentPlaintext(currentUser.id, ownMessageId);
        if (cached) return cached;
      }
      const peerPub = chat?.peer?.publicKeyJwk || null;
      let plain = await decryptDirectMessage(currentUser.id, content, peerPub, { senderId });
      if ((!plain || isLockedPlaceholder(plain)) && peerId) {
        const fresh = await resolveFreshPeerPub();
        if (fresh && fresh !== peerPub) {
          plain = await decryptDirectMessage(currentUser.id, content, fresh, { senderId });
        }
      }
      return plain;
    };
    return Promise.all(
      rawList.map(async (m) => {
        let out = m;
        if (m.isEncrypted && m.content && !m.deletedForAll) {
          const plain = await decryptText(m.content, m.senderId, m.senderId === currentUser.id ? m.id : undefined);
          out = { ...out, decryptedText: plain };
        }
        if (out.replyPreview && !out.deletedForAll) {
          const preview = out.replyPreview;
          if (
            (preview.isEncrypted || isEncryptedEnvelope(preview.content)) &&
            preview.content &&
            preview.content !== 'تم حذف الرسالة'
          ) {
            const plain = await decryptText(
              preview.content,
              preview.senderId,
              preview.senderId === currentUser.id ? preview.id : undefined
            );
            out = { ...out, replyPreview: { ...preview, content: plain } };
          }
        }
        return out;
      })
    );
  };

  const appendUniqueMessage = (msg: ChatMessage) => {
    setMessages((prev) => {
      if (prev.some((m) => m.id === msg.id)) return prev;
      return [...prev, msg];
    });
  };

  const buildOptimistic = (
    clientId: string,
    chatId: string,
    fields: Partial<ChatMessage> & Pick<ChatMessage, 'type' | 'content'>,
  ): ChatMessage => ({
    id: `local-${clientId}`,
    chatId,
    senderId: currentUser.id,
    senderName: currentUser.display_name,
    senderAvatar: '',
    replyToId: null,
    replyPreview: null,
    forwardedFromId: null,
    isEncrypted: false,
    mediaUrl: '',
    mediaName: '',
    mediaSize: 0,
    mediaMime: '',
    lat: null,
    lng: null,
    locationLabel: '',
    isEdited: false,
    deletedForAll: false,
    createdAt: Date.now(),
    editedAt: null,
    receipts: [],
    clientId,
    deliveryState: 'pending',
    ...fields,
  });

  const reconcileSentMessage = (serverMsg: ChatMessage, clientId?: string) => {
    setMessages((prev) => {
      const localIdx = clientId
        ? prev.findIndex((m) => m.clientId === clientId || m.id === `local-${clientId}`)
        : -1;
      if (prev.some((m) => m.id === serverMsg.id)) {
        // Server copy already arrived (e.g. WS echo) — drop the optimistic twin.
        if (localIdx >= 0) {
          const next = [...prev];
          next.splice(localIdx, 1);
          return next;
        }
        return prev;
      }
      if (localIdx >= 0) {
        const next = [...prev];
        next[localIdx] = { ...serverMsg, deliveryState: 'sent' as const };
        return next;
      }
      return [...prev, serverMsg];
    });
  };

  const markMessageFailed = (clientId: string) => {
    setMessages((prev) => {
      const next = prev.map((m) =>
        m.clientId === clientId || m.id === `local-${clientId}` ? { ...m, deliveryState: 'failed' as const } : m,
      );
      const changed = next.find((m) => m.clientId === clientId || m.id === `local-${clientId}`);
      if (changed) void putMessages([changed]).catch(() => undefined);
      return next;
    });
  };

  const dispatchQueued = async (clientId: string) => {
    try {
      const sent = await flushOutboxItem(clientId);
      if (sent) {
        reconcileSentMessage(sent, clientId);
        playSendSound();
        void onRefreshChats();
      }
    } catch {
      markMessageFailed(clientId);
    }
  };

  const retryMessage = (msg: ChatMessage) => {
    if (!msg.clientId) return;
    setMessages((prev) =>
      prev.map((m) => (m.clientId === msg.clientId ? { ...m, deliveryState: 'pending' as const } : m)),
    );
    void dispatchQueued(msg.clientId);
  };

  const flushPendingOutbox = async () => {
    const res = await flushAllOutbox().catch(() => null);
    if (!res) return;
    for (const sent of res.sent) reconcileSentMessage(sent.message, sent.clientId);
    for (const failedId of res.failedClientIds) markMessageFailed(failedId);
    if (res.sent.length) void onRefreshChats();
  };

  // Local DB init (once per user) + incremental server sync + outbox flush.
  useEffect(() => {
    if (localDbInitRef.current === currentUser.id) return;
    localDbInitRef.current = currentUser.id;
    void (async () => {
      await initLocalDb(currentUser.id).catch(() => undefined);
      await pullServerSync().catch(() => undefined);
      await flushPendingOutbox();
    })();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [currentUser.id]);

  // Flush queued sends whenever connectivity returns.
  useEffect(() => {
    const onOnline = () => {
      void flushPendingOutbox();
      void pullServerSync().catch(() => undefined);
    };
    window.addEventListener('online', onOnline);
    return () => window.removeEventListener('online', onOnline);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  useEffect(() => {
    if (wsConnected) void flushPendingOutbox();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [wsConnected]);

  // Decrypt sidebar chat list previews for E2EE direct chats
  useEffect(() => {
    let cancelled = false;
    const encryptedItems = chats.filter((c) => c.lastMessage?.isEncrypted && !c.lastMessage.deletedForAll);
    if (encryptedItems.length === 0) return;

    Promise.all(
      encryptedItems.map(async (c) => {
        const msg = c.lastMessage!;
        const plain = await decryptDirectMessage(currentUser.id, msg.content, c.peer?.publicKeyJwk || null, { senderId: msg.senderId });
        return [msg.id, plain] as const;
      })
    ).then((pairs) => {
      if (cancelled) return;
      setDecryptedPreviews((prev) => {
        const next = { ...prev };
        for (const [id, plain] of pairs) {
          next[id] = plain;
        }
        return next;
      });
    });

    return () => {
      cancelled = true;
    };
  }, [chats, currentUser.id, currentUser.public_key_jwk]);

  // Re-hydrate messages if peer public key arrives/updates after chat opens
  useEffect(() => {
    if (!activeChatId || !activeChat?.peer?.publicKeyJwk) return;
    setMessages((prev) => {
      if (!prev.some((m) => m.isEncrypted && (!m.decryptedText || isLockedPlaceholder(m.decryptedText)))) {
        return prev;
      }
      hydrateMessages(prev, activeChat).then((hydrated) => {
        setMessages(hydrated);
      });
      return prev;
    });
  }, [activeChatId, activeChat?.peer?.publicKeyJwk, currentUser.public_key_jwk]);

  // Load messages when activeChatId, search, or WebSocket reconnect sync changes
  useEffect(() => {
    if (!activeChatId) {
      lastLoadedChatRef.current = null;
      setMessages([]);
      return;
    }
    let cancelled = false;
    const isInitialForChat = lastLoadedChatRef.current !== activeChatId;
    if (isInitialForChat) {
      setLoadingMsgs(true);
    }
    lastLoadedChatRef.current = activeChatId;
    const qs = msgSearchQuery ? `?q=${encodeURIComponent(msgSearchQuery)}` : '';
    if (!msgSearchQuery) {
      void getChatMessages(activeChatId)
        .then((local) => {
          if (!cancelled && local.length) setMessages(local);
        })
        .catch(() => undefined);
    }
    apiRequest<{ messages: ChatMessage[]; lastReadAt?: number | null }>(`/api/chats/${activeChatId}/messages${qs}`)
      .then(async (res) => {
        if (cancelled) return;
        if (isInitialForChat) setChatLastReadAt(res.lastReadAt ?? null);
        const hydrated = await hydrateMessages(res.messages, activeChatRef.current);
        if (!cancelled) {
          void putMessages(hydrated).catch(() => undefined);
          setMessages((prev) => {
            const serverIds = new Set(hydrated.map((m) => m.id));
            const clientIds = new Set(hydrated.map((m) => m.clientId).filter(Boolean) as string[]);
            const pendingLocal = prev.filter(
              (m) =>
                (m.id.startsWith('local-') || m.deliveryState === 'pending' || m.deliveryState === 'failed') &&
                !serverIds.has(m.id) &&
                !(m.clientId && clientIds.has(m.clientId)),
            );
            return pendingLocal.length ? [...hydrated, ...pendingLocal] : hydrated;
          });
          apiRequest(`/api/chats/${activeChatId}/read`, { method: 'POST' })
            .then(() => onRefreshChats())
            .catch(() => {});
        }
      })
      .catch((err) => {
        if (!cancelled && isInitialForChat) {
          showToast((err as Error).message);
        }
      })
      .finally(() => {
        if (!cancelled) setLoadingMsgs(false);
      });
    return () => {
      cancelled = true;
    };
  }, [activeChatId, msgSearchQuery, wsSyncTick]);

  // Fallback lightweight sync only while WebSocket is disconnected
  useEffect(() => {
    if (!activeChatId || wsConnected) return;
    const id = window.setInterval(() => {
      const qs = msgSearchQuery ? `?q=${encodeURIComponent(msgSearchQuery)}` : '';
      apiRequest<{ messages: ChatMessage[] }>(`/api/chats/${activeChatId}/messages${qs}`)
        .then(async (res) => {
          const hydrated = await hydrateMessages(res.messages, activeChatRef.current);
          setMessages((prev) => {
            if (prev.length === hydrated.length && prev[prev.length - 1]?.id === hydrated[hydrated.length - 1]?.id) {
              return prev;
            }
            return hydrated;
          });
          onRefreshChats();
        })
        .catch(() => {});
    }, 4000);
    return () => clearInterval(id);
  }, [activeChatId, wsConnected, msgSearchQuery]);

  // Apply ALL unseen real-time incoming messages (no dropped events)
  useEffect(() => {
    if (incomingMessages.length === 0) return;
    const unseen = incomingMessages.filter((m) => !processedIncomingRef.current.has(m));
    if (unseen.length === 0) return;
    for (const m of unseen) processedIncomingRef.current.add(m);

    if (!activeChatId) return;
    const forActive = unseen.filter((m) => m.chatId === activeChatId);
    if (forActive.length === 0) return;

    (async () => {
      const hydratedList = await hydrateMessages(forActive, activeChatRef.current);
      setMessages((prev) => {
        const existingIds = new Set(prev.map((m) => m.id));
        const additions = hydratedList.filter((m) => !existingIds.has(m.id));
        return additions.length > 0 ? [...prev, ...additions] : prev;
      });
      void putMessages(hydratedList).catch(() => undefined);
      if (hydratedList.some((m) => m.senderId !== currentUser.id)) {
        apiRequest(`/api/chats/${activeChatId}/read`, { method: 'POST' })
          .then(() => onRefreshChats())
          .catch(() => {});
      }
    })();
  }, [incomingMessages, activeChatId]);

  useEffect(() => {
    if (editedMessages.length === 0) return;
    const unseen = editedMessages.filter((ev) => !processedEditedRef.current.has(ev));
    if (unseen.length === 0) return;
    for (const ev of unseen) processedEditedRef.current.add(ev);

    if (!activeChatId) return;
    const forActive = unseen.filter((ev) => ev.chatId === activeChatId);
    if (forActive.length === 0) return;
    void (async () => {
      const chat = activeChatRef.current;
      const byId = new Map<string, { content: string; decryptedText: string; editedAt: number }>();
      for (const ev of forActive) {
        let plain = ev.content;
        if (isEncryptedEnvelope(ev.content)) {
          const existing = messagesRef.current.find((m) => m.id === ev.id);
          const senderId = existing?.senderId;
          if (senderId === currentUser.id) {
            plain = (await getCachedSentPlaintext(currentUser.id, ev.id)) || plain;
          }
          if (isEncryptedEnvelope(plain)) {
            plain = await decryptDirectMessage(currentUser.id, ev.content, chat?.peer?.publicKeyJwk || null, { senderId });
          }
        }
        byId.set(ev.id, { content: ev.content, decryptedText: plain, editedAt: ev.editedAt });
      }
      setMessages((prev) =>
        prev.map((m) => {
          const upd = byId.get(m.id);
          return upd ? { ...m, content: upd.content, decryptedText: upd.decryptedText, isEdited: true, editedAt: upd.editedAt } : m;
        })
      );
    })();
  }, [editedMessages, activeChatId, currentUser.id]);

  useEffect(() => {
    if (deletedMessages.length === 0) return;
    const unseen = deletedMessages.filter((ev) => !processedDeletedRef.current.has(ev));
    if (unseen.length === 0) return;
    for (const ev of unseen) processedDeletedRef.current.add(ev);

    if (!activeChatId) return;
    const deletedIds = new Set(unseen.filter((ev) => ev.chatId === activeChatId).map((ev) => ev.id));
    if (deletedIds.size === 0) return;
    setMessages((prev) =>
      prev.map((m) => (deletedIds.has(m.id) ? { ...m, deletedForAll: true, content: '', decryptedText: '', mediaUrl: '' } : m))
    );
  }, [deletedMessages, activeChatId]);

  useEffect(() => {
    if (receiptUpdates.length === 0) return;
    const unseen = receiptUpdates.filter((ev) => !processedReceiptRef.current.has(ev));
    if (unseen.length === 0) return;
    for (const ev of unseen) processedReceiptRef.current.add(ev);

    if (!activeChatId) return;
    const forActive = unseen.filter((ev) => ev.chatId === activeChatId);
    if (forActive.length === 0) return;
    setMessages((prev) =>
      prev.map((m) => {
        const matching = forActive.filter((r) => r.messageId === m.id);
        if (matching.length === 0) return m;
        let nextReceipts = [...m.receipts];
        for (const upd of matching) {
          const idx = nextReceipts.findIndex((r) => r.user_id === upd.userId);
          const merged = {
            user_id: upd.userId,
            delivered_at: upd.deliveredAt ?? (idx >= 0 ? nextReceipts[idx].delivered_at : null),
            read_at: upd.readAt ?? (idx >= 0 ? nextReceipts[idx].read_at : null),
          };
          if (idx >= 0) nextReceipts[idx] = merged;
          else nextReceipts.push(merged);
        }
        return { ...m, receipts: nextReceipts };
      })
    );
  }, [receiptUpdates, activeChatId]);

  useEffect(() => {
    messagesEndRef.current?.scrollIntoView({ behavior: 'smooth' });
  }, [messages.length, activeChatId]);

  // Search users for new chat/group
  useEffect(() => {
    if (!newChatOpen && !newGroupOpen) return;
    const id = setTimeout(() => {
      apiRequest<{ users: PeerUser[] }>(`/api/users/search?q=${encodeURIComponent(userSearchQ)}`)
        .then((res) => setSearchResults(res.users))
        .catch(() => {});
    }, 180);
    return () => clearTimeout(id);
  }, [userSearchQ, newChatOpen, newGroupOpen]);

  const filteredChats = useMemo(() => {
    return chats.filter((c) => {
      if (filterTab === 'archived') return c.isArchived;
      if (c.isArchived) return false;
      if (filterTab === 'unread' && c.unreadCount === 0) return false;
      if (filterTab === 'groups' && c.type !== 'group') return false;
      if (chatSearch.trim()) {
        const q = chatSearch.toLowerCase();
        return (chatDisplayTitle(c) + ' ' + (c.peer?.phone || '')).toLowerCase().includes(q) || (c.lastMessage?.content || '').toLowerCase().includes(q);
      }
      return true;
    });
  }, [chats, filterTab, chatSearch]);

  const handleTyping = () => {
    if (!activeChatId) return;
    onSendWs('typing:start', { chatId: activeChatId });
    if (typingTimeoutRef.current) window.clearTimeout(typingTimeoutRef.current);
    typingTimeoutRef.current = window.setTimeout(() => {
      onSendWs('typing:stop', { chatId: activeChatId });
    }, 1800);
  };

  const handleSendText = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!activeChatId || !textInput.trim() || sending) return;
    const raw = textInput.trim();
    const quoting = replyTo;
    setSending(true);
    try {
      if (editingMsg) {
        await apiRequest(`/api/messages/${editingMsg.id}`, {
          method: 'PATCH',
          body: { content: raw, isEncrypted: false },
        });
        setMessages((prev) =>
          prev.map((m) => (m.id === editingMsg.id ? { ...m, content: raw, decryptedText: raw, isEncrypted: false, isEdited: true } : m))
        );
        setEditingMsg(null);
        setTextInput('');
        await onRefreshChats();
        return;
      }

      const clientId = newClientId();
      const optimistic = buildOptimistic(clientId, activeChatId, {
        type: 'text',
        content: raw,
        replyToId: quoting?.id || null,
      });
      const quoted = withLocalQuote(optimistic, quoting);
      appendUniqueMessage(quoted);
      onSendWs('typing:stop', { chatId: activeChatId });
      setTextInput('');
      setReplyTo(null);
      await queueMessage({
        clientId,
        chatId: activeChatId,
        body: { type: 'text', content: raw, isEncrypted: false, replyToId: quoting?.id || null },
        optimistic: quoted,
      });
      void dispatchQueued(clientId);
    } catch (err) {
      showToast((err as Error).message);
    } finally {
      setSending(false);
    }
  };

  const handleFileChosen = async (e: React.ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    e.target.value = '';
    if (!file || !activeChatId) return;
    setShowAttachMenu(false);
    setSending(true);
    try {
      const kind = file.type.startsWith('image/')
        ? 'image'
        : file.type.startsWith('video/')
          ? 'video'
          : file.type.startsWith('audio/')
            ? 'audio'
            : 'file';
      const clientId = newClientId();
      const optimistic = buildOptimistic(clientId, activeChatId, {
        type: kind,
        content: file.name,
        mediaName: file.name,
        mediaSize: file.size,
        mediaMime: file.type || 'application/octet-stream',
        replyToId: replyTo?.id || null,
      });
      const quoted = withLocalQuote(optimistic, replyTo);
      appendUniqueMessage(quoted);
      const quotingId = replyTo?.id || null;
      setReplyTo(null);
      await queueMessage({
        clientId,
        chatId: activeChatId,
        body: { type: kind, content: file.name, replyToId: quotingId },
        mediaBlob: file,
        mediaFileName: file.name,
        optimistic: quoted,
      });
      void dispatchQueued(clientId);
    } catch (err) {
      showToast((err as Error).message);
    } finally {
      setSending(false);
    }
  };

  const startVoiceRecording = async () => {
    if (!activeChatId || isRecording) return;
    try {
      const stream = await navigator.mediaDevices.getUserMedia({ audio: true });
      const recorder = new MediaRecorder(stream);
      audioChunksRef.current = [];
      recorder.ondataavailable = (ev) => {
        if (ev.data.size > 0) audioChunksRef.current.push(ev.data);
      };
      recorder.onstop = () => {
        stream.getTracks().forEach((tr) => tr.stop());
        if (voiceCancelledRef.current || audioChunksRef.current.length === 0) return;
        const blob = new Blob(audioChunksRef.current, { type: recorder.mimeType || 'audio/webm' });
        if (blob.size < 500) return;
        // Preview before send: nothing is uploaded or sent yet.
        setVoicePreview({ url: URL.createObjectURL(blob), blob, name: `voice-${Date.now()}.webm` });
      };
      mediaRecorderRef.current = recorder;
      recorder.start();
      voiceCancelledRef.current = false;
      setIsPaused(false);
      setIsRecording(true);
      onSendWs('recording:start', { chatId: activeChatId });
      setRecordSeconds(0);
      recordTimerRef.current = window.setInterval(() => {
        setRecordSeconds((s) => s + 1);
      }, 1000);
    } catch {
      showToast(lang === 'ar' ? 'يرجى السماح بالوصول إلى الميكروفون' : 'Microphone permission required');
    }
  };

  const discardVoicePreview = () => {
    if (voicePreview) URL.revokeObjectURL(voicePreview.url);
    setVoicePreview(null);
  };

  const stopVoiceRecording = (cancel = false) => {
    if (recordTimerRef.current) {
      clearInterval(recordTimerRef.current);
      recordTimerRef.current = null;
    }
    if (cancel) {
      voiceCancelledRef.current = true;
      audioChunksRef.current = [];
      discardVoicePreview();
    }
    if (activeChatId) onSendWs('recording:stop', { chatId: activeChatId });
    mediaRecorderRef.current?.stop();
    setIsRecording(false);
    setIsPaused(false);
    setRecordSeconds(0);
  };

  const togglePauseRecording = () => {
    const rec = mediaRecorderRef.current;
    if (!rec) return;
    if (rec.state === 'recording' && typeof rec.pause === 'function') {
      rec.pause();
      setIsPaused(true);
      if (recordTimerRef.current) {
        window.clearInterval(recordTimerRef.current);
        recordTimerRef.current = null;
      }
    } else if (rec.state === 'paused' && typeof rec.resume === 'function') {
      rec.resume();
      setIsPaused(false);
      recordTimerRef.current = window.setInterval(() => setRecordSeconds((s) => s + 1), 1000);
    }
  };

  const sendVoicePreview = async () => {
    if (!voicePreview || !activeChatId || sending) return;
    const blob = voicePreview.blob;
    const name = voicePreview.name;
    const clientId = newClientId();
    const optimistic = buildOptimistic(clientId, activeChatId, {
      type: 'audio',
      content: lang === 'ar' ? 'رسالة صوتية' : 'Voice message',
      mediaName: name,
      mediaSize: blob.size,
      mediaMime: blob.type || 'audio/webm',
    });
    appendUniqueMessage(optimistic);
    setSending(true);
    try {
      await queueMessage({
        clientId,
        chatId: activeChatId,
        body: { type: 'audio', content: lang === 'ar' ? 'رسالة صوتية' : 'Voice message' },
        mediaBlob: blob,
        mediaFileName: name,
        optimistic,
      });
      discardVoicePreview();
      void dispatchQueued(clientId);
    } catch (err) {
      showToast((err as Error).message);
    } finally {
      setSending(false);
    }
  };

  const handleShareLocation = () => {
    setLocationConsentOpen(false);
    setShowAttachMenu(false);
    if (!navigator.geolocation || !activeChatId) {
      showToast(lang === 'ar' ? 'المتصفح لا يدعم تحديد الموقع' : 'Geolocation unsupported');
      return;
    }
    navigator.geolocation.getCurrentPosition(
      async (pos) => {
        try {
          const res = await apiRequest<{ message: ChatMessage }>(`/api/chats/${activeChatId}/messages`, {
            method: 'POST',
            body: {
              type: 'location',
              lat: pos.coords.latitude,
              lng: pos.coords.longitude,
              locationLabel: lang === 'ar' ? 'الموقع الجغرافي الحالي' : 'Current Location',
            },
          });
          appendUniqueMessage(res.message);
          playSendSound();
          await onRefreshChats();
        } catch (err) {
          showToast((err as Error).message);
        }
      },
      () => {
        showToast(lang === 'ar' ? 'تم رفض إذن الوصول إلى الموقع' : 'Location permission denied');
      },
      { enableHighAccuracy: true, timeout: 10000 }
    );
  };

  const handleStartDirectChat = async (targetId: string) => {
    try {
      const res = await apiRequest<{ chatId: string }>('/api/chats/direct', {
        method: 'POST',
        body: { targetUserId: targetId },
      });
      setNewChatOpen(false);
      await onRefreshChats();
      onSelectChat(res.chatId);
    } catch (err) {
      showToast((err as Error).message);
    }
  };

  const handleCreateGroup = async (e: React.FormEvent) => {
    e.preventDefault();
    try {
      const res = await apiRequest<{ chatId: string; rejectedNames: string[] }>('/api/chats/group', {
        method: 'POST',
        body: { title: groupTitle, memberIds: selectedGroupUsers },
      });
      setNewGroupOpen(false);
      setGroupTitle('');
      setSelectedGroupUsers([]);
      if (res.rejectedNames?.length) {
        showToast(
          lang === 'ar'
            ? `لم تتم إضافة (${res.rejectedNames.join(', ')}) بسبب إعدادات الخصوصية لديهم`
            : `Skipped (${res.rejectedNames.join(', ')}) due to their group privacy settings`
        );
      }
      await onRefreshChats();
      onSelectChat(res.chatId);
    } catch (err) {
      showToast((err as Error).message);
    }
  };

  const handleDeleteMsg = async (msgId: string, scope: 'me' | 'everyone') => {
    setActionMsgMenuId(null);
    try {
      await apiRequest(`/api/messages/${msgId}?scope=${scope}`, { method: 'DELETE' });
      if (scope === 'me') {
        void deleteLocalMessage(msgId).catch(() => undefined);
        setMessages((prev) => prev.filter((m) => m.id !== msgId));
      } else {
        const currentMsg = messagesRef.current.find((m) => m.id === msgId);
        if (currentMsg) {
          void putMessages([{ ...currentMsg, deletedForAll: true, content: '', mediaUrl: '' }]).catch(() => undefined);
        }
        setMessages((prev) => prev.map((m) => (m.id === msgId ? { ...m, deletedForAll: true, content: '', mediaUrl: '' } : m)));
      }
      await onRefreshChats();
    } catch (err) {
      showToast((err as Error).message);
    }
  };

  const handleForwardToTargets = async () => {
    if (!forwardMsg || forwardTargets.length === 0) return;
    const isMedia = forwardMsg.type === 'image' || forwardMsg.type === 'video' || forwardMsg.type === 'audio' || forwardMsg.type === 'file';
    if (isMedia && forwardMsg.mediaDeleted && !forwardMsg.mediaUrl) {
      showToast(lang === 'ar' ? 'انتهت نسخة الوسائط على الخادم ولا يمكن توجيهها' : 'Server media copy expired — cannot forward');
      return;
    }
    let okCount = 0;
    for (const targetChatId of forwardTargets) {
      try {
        await apiRequest(`/api/chats/${targetChatId}/messages`, {
          method: 'POST',
          body: {
            type: forwardMsg.type,
            content: forwardMsg.decryptedText || forwardMsg.content,
            mediaUrl: forwardMsg.mediaUrl,
            mediaName: forwardMsg.mediaName,
            mediaSize: forwardMsg.mediaSize,
            mediaMime: forwardMsg.mediaMime,
            lat: forwardMsg.lat,
            lng: forwardMsg.lng,
            locationLabel: forwardMsg.locationLabel,
            forwardedFromId: forwardMsg.id,
            clientId: newClientId(),
          },
        });
        okCount += 1;
      } catch {
        // Continue with remaining targets; failures are reported below.
      }
    }
    setForwardMsg(null);
    setForwardTargets([]);
    showToast(
      okCount > 0
        ? lang === 'ar'
          ? `تم التوجيه إلى ${okCount} محادثة`
          : `Forwarded to ${okCount} chat(s)`
        : lang === 'ar'
          ? 'تعذّر التوجيه — تحقق من الاتصال وحاول مجدداً'
          : 'Forward failed — check connection and retry',
    );
    await onRefreshChats();
  };

  const toggleForwardTarget = (chatId: string) => {
    setForwardTargets((prev) => (prev.includes(chatId) ? prev.filter((id) => id !== chatId) : [...prev, chatId]));
  };

  const handleToggleMembershipFlag = async (patch: Record<string, unknown>) => {
    if (!activeChat) return;
    setChatMenuOpen(false);
    try {
      await apiRequest(`/api/chats/${activeChat.id}/membership`, { method: 'PATCH', body: patch });
      await onRefreshChats();
    } catch (err) {
      showToast((err as Error).message);
    }
  };

  const handleBlockPeer = async () => {
    if (!activeChat?.peer) return;
    setChatMenuOpen(false);
    try {
      await apiRequest(`/api/users/${activeChat.peer.id}/block`, { method: 'POST' });
      showToast(lang === 'ar' ? 'تم حظر المستخدم' : 'User blocked');
      onSelectChat(null);
      await onRefreshChats();
    } catch (err) {
      showToast((err as Error).message);
    }
  };

  const handleSubmitReport = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!activeChat?.peer || !reportReason.trim()) return;
    try {
      await apiRequest('/api/reports', {
        method: 'POST',
        body: { reportedUserId: activeChat.peer.id, reason: reportReason.trim() },
      });
      setReportModalOpen(false);
      setReportReason('');
      showToast(lang === 'ar' ? 'تم إرسال البلاغ للإدارة' : 'Report submitted');
    } catch (err) {
      showToast((err as Error).message);
    }
  };

  const formatTime = (ts: number) =>
    new Date(ts).toLocaleTimeString(lang === 'ar' ? 'ar-SA' : 'en-US', { hour: '2-digit', minute: '2-digit' });

  const activeTypingUsers = activeChatId ? typingMap[activeChatId] || [] : [];
  const activeRecordingUsers = activeChatId ? recordingMap[activeChatId] || [] : [];

  return (
    <div className="flex-1 flex h-full min-h-0 bg-white dark:bg-[#0B1114] relative">
      {toast && (
        <div className="fixed top-4 left-1/2 -translate-x-1/2 z-50 px-4 py-2.5 rounded-xl bg-slate-900 dark:bg-white text-white dark:text-slate-900 text-xs font-medium shadow-lg">
          {toast}
        </div>
      )}

      {/* Conversation List Pane */}
      <aside
        className={`${
          activeChatId ? 'hidden md:flex' : 'flex'
        } w-full md:w-[340px] lg:w-[380px] shrink-0 flex-col border-e border-slate-200 dark:border-slate-800 bg-white dark:bg-[#121B20]`}
      >
        <div className="p-4 border-b border-slate-200 dark:border-slate-800 space-y-3">
          <div className="flex items-center justify-between gap-2">
            <h2 className="text-lg font-bold text-slate-900 dark:text-white">{dict.chats}</h2>
            <div className="flex items-center gap-1.5">
              <button
                type="button"
                onClick={() => {
                  setUserSearchQ('');
                  setNewChatOpen(true);
                }}
                title={dict.newChat}
                className="min-h-[44px] min-w-[44px] rounded-xl bg-[#0D5C54]/10 text-[#0D5C54] dark:bg-[#1F9D8B]/15 dark:text-[#1F9D8B] flex items-center justify-center hover:bg-[#0D5C54]/20 transition-colors"
              >
                <Plus className="w-5 h-5" />
              </button>
              <button
                type="button"
                onClick={() => {
                  setUserSearchQ('');
                  setNewGroupOpen(true);
                }}
                title={dict.newGroup}
                className="min-h-[44px] min-w-[44px] rounded-xl border border-slate-200 dark:border-slate-700 text-slate-700 dark:text-slate-200 flex items-center justify-center hover:bg-slate-100 dark:hover:bg-slate-800 transition-colors"
              >
                <Users className="w-4 h-4" />
              </button>
            </div>
          </div>

          <div className="relative">
            <Search className="w-4 h-4 text-slate-400 absolute top-1/2 -translate-y-1/2 start-3.5" />
            <input
              type="text"
              value={chatSearch}
              onChange={(e) => setChatSearch(e.target.value)}
              placeholder={dict.searchChats}
              className="w-full min-h-[42px] ps-10 pe-3 rounded-xl bg-slate-100 dark:bg-[#0B1114] text-sm focus:outline-none focus:ring-2 focus:ring-[#0D5C54]"
            />
          </div>

          {/* Interactive segmented filter */}
          <div className="grid grid-cols-4 gap-2 p-1.5 rounded-2xl bg-slate-100/90 dark:bg-[#0B1114]">
            {([
              ['all', MessageSquare, 'from-sky-500 to-blue-600'],
              ['unread', MailOpen, 'from-rose-500 to-pink-600'],
              ['groups', UsersRound, 'from-violet-500 to-purple-700'],
              ['archived', ArchiveRestore, 'from-amber-500 to-orange-600'],
            ] as const).map(([tab, TabIcon, color]) => (
              <button
                key={tab}
                type="button"
                onClick={() => setFilterTab(tab)}
                aria-pressed={filterTab === tab}
                className={`min-h-[68px] rounded-xl flex flex-col items-center justify-center gap-1.5 px-1 transition-all border ${
                  filterTab === tab
                    ? 'bg-white dark:bg-[#1A262D] border-[#B48A3E]/60 text-slate-900 dark:text-white shadow-md -translate-y-0.5'
                    : 'bg-white/50 dark:bg-[#121B20]/50 border-transparent text-slate-600 dark:text-slate-400'
                }`}
              >
                <span className={`w-9 h-9 rounded-xl bg-gradient-to-br ${color} text-white flex items-center justify-center shadow-sm`}>
                  <TabIcon className="w-5 h-5" strokeWidth={2.6} />
                </span>
                <span className="text-[11px] leading-none font-extrabold whitespace-nowrap">{dict[tab]}</span>
              </button>
            ))}
          </div>
        </div>

        <div className="flex-1 overflow-y-auto divide-y divide-slate-100 dark:divide-slate-800/60">
          {filteredChats.length === 0 ? (
            <div className="p-8 text-center space-y-3">
              <p className="text-sm font-semibold text-slate-800 dark:text-slate-200">{dict.noChatsTitle}</p>
              <p className="text-xs text-slate-500">{dict.noChatsHint}</p>
              <button
                type="button"
                onClick={() => setNewChatOpen(true)}
                className="min-h-[44px] px-4 py-2 rounded-xl bg-[#0D5C54] text-white text-xs font-medium"
              >
                {dict.newChat}
              </button>
            </div>
          ) : (
            filteredChats.map((chat) => {
              const isSelected = chat.id === activeChatId;
              const isTyping = (typingMap[chat.id] || []).length > 0;
              const previewText = isTyping
                ? dict.typing
                : chat.lastMessage
                  ? chat.lastMessage.deletedForAll
                    ? dict.deletedMessage
                    : chat.lastMessage.isEncrypted
                      ? decryptedPreviews[chat.lastMessage.id] || (lang === 'ar' ? 'رسالة غير متاحة على هذا الجهاز' : 'Message unavailable on this device')
                      : chat.lastMessage.content || chat.lastMessage.mediaName || chat.lastMessage.locationLabel
                  : lang === 'ar'
                    ? 'محادثة جديدة'
                    : 'New conversation';

              return (
                <button
                  key={chat.id}
                  type="button"
                  onClick={() => onSelectChat(chat.id)}
                  className={`w-full px-4 py-3.5 flex items-center gap-3 text-start transition-colors min-h-[68px] ${
                    isSelected
                      ? 'bg-[#0D5C54]/10 dark:bg-[#1F9D8B]/15'
                      : 'hover:bg-slate-50 dark:hover:bg-[#1A262D]/60'
                  }`}
                >
                  <BrandAvatar
                    src={chat.avatarUrl}
                    name={chatDisplayTitle(chat)}
                    online={chat.type === 'direct' && !!chat.peer?.isOnline}
                  />
                  <div className="flex-1 min-w-0">
                    <div className="flex items-center justify-between gap-2">
                      <span className="font-semibold text-sm text-slate-900 dark:text-white truncate">{chatDisplayTitle(chat)}</span>
                      <span className="text-[11px] text-slate-500 font-mono-tabular shrink-0">
                        {formatTime(chat.updatedAt)}
                      </span>
                    </div>
                    <div className="flex items-center justify-between gap-2 mt-0.5">
                      <span
                        className={`text-xs truncate ${
                          isTyping ? 'text-[#0D5C54] dark:text-[#1F9D8B] font-medium' : 'text-slate-500 dark:text-slate-400'
                        }`}
                      >
                        {previewText}
                      </span>
                      <div className="flex items-center gap-1.5 shrink-0">
                        {chat.isPinned && <Pin className="w-3.5 h-3.5 text-[#B48A3E]" />}
                        {chat.mutedUntil > Date.now() && <VolumeX className="w-3.5 h-3.5 text-slate-400" />}
                        {chat.unreadCount > 0 && (
                          <span className="min-w-[20px] h-5 px-1.5 rounded-full bg-[#0D5C54] text-white text-[11px] font-mono-tabular flex items-center justify-center">
                            {chat.unreadCount}
                          </span>
                        )}
                      </div>
                    </div>
                  </div>
                </button>
              );
            })
          )}
        </div>
      </aside>

      {/* Active Chat Pane */}
      <section className={`${activeChatId ? 'flex' : 'hidden md:flex'} flex-1 flex-col min-w-0 min-h-0 overflow-hidden bg-[#F4F6F6] dark:bg-[#0B1114]`}>
        {!activeChat ? (
          <div className="flex-1 flex flex-col items-center justify-center p-8 text-center">
            <div className="w-16 h-16 rounded-2xl bg-[#0D5C54]/10 dark:bg-[#1F9D8B]/15 text-[#0D5C54] dark:text-[#1F9D8B] flex items-center justify-center mb-4">
              <MessageSquare className="w-7 h-7" />
            </div>
            <h3 className="text-lg font-bold text-slate-900 dark:text-white">{dict.appName}</h3>
            <p className="mt-1.5 text-sm text-slate-500 max-w-md">{dict.selectChatPrompt}</p>
          </div>
        ) : (
          <>
            {/* Chat Header */}
            <header className="shrink-0 px-4 py-3 bg-white dark:bg-[#121B20] border-b border-slate-200 dark:border-slate-800 flex items-center justify-between gap-3">
              <div className="flex items-center gap-3 min-w-0">
                <button
                  type="button"
                  onClick={() => window.history.back()}
                  aria-label={lang === 'ar' ? 'العودة إلى قائمة المحادثات' : 'Back to chats'}
                  className="md:hidden min-h-[44px] min-w-[44px] rounded-xl flex items-center justify-center hover:bg-slate-100 dark:hover:bg-slate-800"
                >
                  {lang === 'ar' ? <ArrowRight className="w-5 h-5" /> : <ArrowLeft className="w-5 h-5" />}
                </button>
                <BrandAvatar
                  src={activeChat.avatarUrl}
                  name={chatDisplayTitle(activeChat)}
                  online={activeChat.type === 'direct' && !!activeChat.peer?.isOnline}
                />
                <div className="min-w-0">
                  <div className="flex items-center gap-2">
                    <h3 className="font-bold text-sm sm:text-base text-slate-900 dark:text-white truncate">
                      {chatDisplayTitle(activeChat)}
                    </h3>
                  </div>
                  <p className="text-xs text-slate-500 dark:text-slate-400 truncate">
                    {activeRecordingUsers.length > 0
                      ? lang === 'ar'
                        ? 'يسجّل رسالة صوتية…'
                        : 'Recording a voice message…'
                      : activeTypingUsers.length > 0
                      ? dict.typing
                      : activeChat.type === 'group'
                        ? `${activeChat.members.length} ${lang === 'ar' ? 'أعضاء' : 'members'}`
                        : activeChat.peer?.isOnline
                          ? dict.online
                          : activeChat.peer?.lastSeenAt
                            ? `${dict.lastSeen} ${formatTime(activeChat.peer.lastSeenAt)}`
                            : dict.offline}
                  </p>
                </div>
              </div>

              <div className="flex items-center gap-1 shrink-0 relative">
                {activeChat.type === 'direct' && activeChat.peer && (
                  <>
                    <button
                      type="button"
                      onClick={() => onStartCall(activeChat.peer!, activeChat.id, 'audio')}
                      aria-label="Audio call"
                      className="min-h-[44px] min-w-[44px] rounded-xl flex items-center justify-center hover:bg-slate-100 dark:hover:bg-slate-800 text-slate-700 dark:text-slate-200"
                    >
                      <Phone className="w-4 h-4" />
                    </button>
                    <button
                      type="button"
                      onClick={() => onStartCall(activeChat.peer!, activeChat.id, 'video')}
                      aria-label="Video call"
                      className="min-h-[44px] min-w-[44px] rounded-xl flex items-center justify-center hover:bg-slate-100 dark:hover:bg-slate-800 text-slate-700 dark:text-slate-200"
                    >
                      <Video className="w-4 h-4" />
                    </button>
                  </>
                )}
                <button
                  type="button"
                  onClick={() => setMsgSearchOpen((v) => !v)}
                  aria-label="Search in chat"
                  className="min-h-[44px] min-w-[44px] rounded-xl flex items-center justify-center hover:bg-slate-100 dark:hover:bg-slate-800 text-slate-700 dark:text-slate-200"
                >
                  <Search className="w-4 h-4" />
                </button>
                <button
                  type="button"
                  onClick={() => setChatMenuOpen((v) => !v)}
                  aria-label="Chat menu"
                  className="min-h-[44px] min-w-[44px] rounded-xl flex items-center justify-center hover:bg-slate-100 dark:hover:bg-slate-800 text-slate-700 dark:text-slate-200"
                >
                  <MoreVertical className="w-4 h-4" />
                </button>

                {chatMenuOpen && (
                  <div className="absolute top-12 end-0 w-56 rounded-2xl bg-white dark:bg-[#1A262D] border border-slate-200 dark:border-slate-700 shadow-xl py-1.5 z-30 text-sm">
                    <button
                      type="button"
                      onClick={() => handleToggleMembershipFlag({ isPinned: !activeChat.isPinned })}
                      className="w-full px-4 py-2.5 text-start flex items-center gap-2.5 hover:bg-slate-100 dark:hover:bg-slate-800"
                    >
                      <Pin className="w-4 h-4" />
                      <span>{activeChat.isPinned ? dict.unpinChat : dict.pinChat}</span>
                    </button>
                    <button
                      type="button"
                      onClick={() => handleToggleMembershipFlag({ isArchived: !activeChat.isArchived })}
                      className="w-full px-4 py-2.5 text-start flex items-center gap-2.5 hover:bg-slate-100 dark:hover:bg-slate-800"
                    >
                      <Archive className="w-4 h-4" />
                      <span>{activeChat.isArchived ? dict.unarchiveChat : dict.archiveChat}</span>
                    </button>
                    <button
                      type="button"
                      onClick={() =>
                        handleToggleMembershipFlag({
                          mutedUntil: activeChat.mutedUntil > Date.now() ? 0 : Date.now() + 24 * 60 * 60 * 1000,
                        })
                      }
                      className="w-full px-4 py-2.5 text-start flex items-center gap-2.5 hover:bg-slate-100 dark:hover:bg-slate-800"
                    >
                      <VolumeX className="w-4 h-4" />
                      <span>{activeChat.mutedUntil > Date.now() ? dict.unmuteChat : dict.muteChat}</span>
                    </button>
                    {activeChat.type === 'direct' && activeChat.peer && (
                      <>
                        <button
                          type="button"
                          onClick={() => {
                            setChatMenuOpen(false);
                            setLabelInput(getContactLabel(currentUser.id, activeChat.peer?.phone || ''));
                            setLabelEditorOpen(true);
                          }}
                          className="w-full px-4 py-2.5 text-start flex items-center gap-2.5 hover:bg-slate-100 dark:hover:bg-slate-800"
                        >
                          <UserPlus className="w-4 h-4" />
                          <span>{lang === 'ar' ? 'حفظ الاسم في جهاتي' : 'Save name in my contacts'}</span>
                        </button>
                        <button
                          type="button"
                          onClick={handleBlockPeer}
                          className="w-full px-4 py-2.5 text-start flex items-center gap-2.5 text-red-600 dark:text-red-400 hover:bg-slate-100 dark:hover:bg-slate-800"
                        >
                          <Ban className="w-4 h-4" />
                          <span>{dict.blockUser}</span>
                        </button>
                        <button
                          type="button"
                          onClick={() => {
                            setChatMenuOpen(false);
                            setReportModalOpen(true);
                          }}
                          className="w-full px-4 py-2.5 text-start flex items-center gap-2.5 text-amber-600 dark:text-amber-400 hover:bg-slate-100 dark:hover:bg-slate-800"
                        >
                          <Flag className="w-4 h-4" />
                          <span>{dict.reportUser}</span>
                        </button>
                      </>
                    )}
                  </div>
                )}
              </div>
            </header>

            {labelEditorOpen && activeChat.type === 'direct' && activeChat.peer && (
              <div className="px-4 py-2.5 bg-white dark:bg-[#121B20] border-b border-slate-200 dark:border-slate-800 flex items-center gap-2">
                <input
                  type="text"
                  value={labelInput}
                  onChange={(e) => setLabelInput(e.target.value)}
                  placeholder={formatPhoneDisplay(activeChat.peer.phone || '')}
                  className="flex-1 min-w-0 min-h-[38px] px-3 rounded-lg bg-slate-100 dark:bg-[#0B1114] text-sm"
                />
                <button
                  type="button"
                  onClick={() => {
                    setContactLabel(currentUser.id, activeChat.peer?.phone || '', labelInput);
                    refreshContactLabels();
                    setLabelEditorOpen(false);
                  }}
                  className="min-h-[38px] px-3.5 rounded-lg bg-[#0D5C54] text-white text-xs font-semibold shrink-0"
                >
                  {lang === 'ar' ? 'حفظ' : 'Save'}
                </button>
                <button type="button" onClick={() => setLabelEditorOpen(false)} className="min-h-[38px] px-3 text-xs text-slate-500 shrink-0">
                  {dict.close}
                </button>
              </div>
            )}

            {msgSearchOpen && (
              <div className="px-4 py-2 bg-white dark:bg-[#121B20] border-b border-slate-200 dark:border-slate-800 flex items-center gap-2">
                <input
                  type="text"
                  value={msgSearchQuery}
                  onChange={(e) => setMsgSearchQuery(e.target.value)}
                  placeholder={dict.searchMessages}
                  className="flex-1 min-h-[38px] px-3 rounded-lg bg-slate-100 dark:bg-[#0B1114] text-sm"
                />
                <button
                  type="button"
                  onClick={() => {
                    setMsgSearchQuery('');
                    setMsgSearchOpen(false);
                  }}
                  className="min-h-[38px] px-3 text-xs text-slate-500"
                >
                  {dict.close}
                </button>
              </div>
            )}

            {/* Messages Feed */}
            <div className="thuraya-chat-wallpaper relative flex-1 min-h-0 overflow-y-auto overscroll-contain px-3 sm:px-6 py-4 space-y-2.5">
              {loadingMsgs ? (
                <div className="text-center py-8 text-xs text-slate-500">...</div>
              ) : (
                messages.map((msg) => {
                  const isMine = msg.senderId === currentUser.id;
                  const bodyText = msg.decryptedText ?? msg.content;
                  const anyRead = msg.receipts.some((r) => !!r.read_at);
                  const anyDelivered = msg.receipts.some((r) => !!r.delivered_at);

                  return (
                    <div
                      key={msg.id}
                      id={`msg-${msg.id}`}
                      className={`flex flex-col ${isMine ? 'items-end' : 'items-start'} ${highlightedMessageId === msg.id ? 'rounded-2xl ring-2 ring-amber-400 ring-offset-1 dark:ring-offset-[#0B1114]' : ''}`}
                      onTouchStart={(e) => { swipeStartRef.current = { x: e.touches[0].clientX, y: e.touches[0].clientY, id: msg.id }; }}
                      onTouchEnd={(e) => {
                        const s = swipeStartRef.current;
                        swipeStartRef.current = null;
                        if (!s || s.id !== msg.id || msg.deletedForAll || msg.deliveryState === 'pending' || msg.deliveryState === 'failed') return;
                        const dx = e.changedTouches[0].clientX - s.x;
                        const dy = Math.abs(e.changedTouches[0].clientY - s.y);
                        const rtl = document.documentElement.dir === 'rtl';
                        if (dy < 40 && Math.abs(dx) > 70 && (rtl ? dx < 0 : dx > 0)) startReply(msg);
                      }}
                    >
                      {firstUnreadMessageId === msg.id && (
                        <div className="self-center flex items-center gap-2 my-1 text-[11px] font-semibold text-[#B48A3E]">
                          <span className="h-px w-10 bg-[#D99A27]/50" />
                          <span>{lang === 'ar' ? 'رسائل جديدة' : 'New messages'}</span>
                          <span className="h-px w-10 bg-[#D99A27]/50" />
                        </div>
                      )}
                      <div
                        className={`group relative max-w-[85%] sm:max-w-[70%] rounded-2xl px-3.5 py-2.5 shadow-sm ${
                          isMine
                            ? 'bg-[#0D5C54] text-white rounded-ee-sm'
                            : 'bg-white dark:bg-[#1A262D] text-slate-900 dark:text-slate-100 border border-slate-200/70 dark:border-slate-800 rounded-es-sm'
                        } ${selectedMessageId === msg.id ? 'ring-2 ring-amber-400 ring-offset-1 dark:ring-offset-[#0B1114]' : ''}`}
                        onClick={(e) => handleBubbleClick(e, msg)}
                        onPointerDown={() => startLongPress(msg.id)}
                        onPointerUp={cancelLongPress}
                        onPointerLeave={cancelLongPress}
                        onPointerCancel={cancelLongPress}
                        onContextMenu={(e) => {
                          e.preventDefault();
                          setActionMsgMenuId(msg.id);
                        }}
                      >
                        {!isMine && activeChat.type === 'group' && (
                          <div className="text-[11px] font-semibold text-[#B48A3E] mb-1">{resolvePersonLabel(currentUser.id, activeChat.members.find((m) => m.id === msg.senderId), contactLabels) || msg.senderName}</div>
                        )}

                        {msg.forwardedFromId && !msg.deletedForAll && (
                          <div className={`text-[11px] italic mb-1 ${isMine ? 'text-white/75' : 'text-slate-400'}`}>
                            {dict.forward}
                          </div>
                        )}

                        {msg.replyPreview && !msg.deletedForAll && (
                          <button
                            type="button"
                            onClick={() => jumpToMessage(msg.replyPreview!.id)}
                            className={`mb-2 w-full px-2.5 py-1.5 rounded-lg text-xs text-start border-s-2 ${
                              isMine
                                ? 'bg-black/20 text-white/90 border-white/50'
                                : 'bg-slate-100 dark:bg-[#121B20] text-slate-700 dark:text-slate-300 border-[#0D5C54] dark:border-[#1F9D8B]'
                            }`}
                          >
                            <div className="font-semibold text-[11px]">
                              {replySenderLabel(msg.replyPreview.senderId, msg.replyPreview.senderName)}
                            </div>
                            <div className="truncate">
                              {msg.replyPreview.isEncrypted || isEncryptedEnvelope(msg.replyPreview.content)
                                ? isLockedPlaceholder(msg.replyPreview.content)
                                  ? msg.replyPreview.content
                                  : lang === 'ar'
                                    ? 'رسالة غير متاحة على هذا الجهاز'
                                    : 'Message unavailable on this device'
                                : msg.replyPreview.content}
                            </div>
                          </button>
                        )}

                        {msg.deletedForAll ? (
                          <p className={`text-xs italic ${isMine ? 'text-white/75' : 'text-slate-400'}`}>
                            {dict.deletedMessage}
                          </p>
                        ) : (
                          <>
                            {(msg.type === 'image' || msg.type === 'video' || msg.type === 'audio' || msg.type === 'file') &&
                              (msg.mediaUrl || msg.mediaDeleted || msg.clientId) && (
                                <span
                                  className="block cursor-pointer"
                                  onClickCapture={(e) => {
                                    if (msg.type !== 'image' && msg.type !== 'video') return;
                                    const t = e.target as HTMLElement;
                                    if ((t.tagName === 'IMG' || t.tagName === 'VIDEO') && msg.mediaUrl) {
                                      e.preventDefault();
                                      e.stopPropagation();
                                      setLightbox({ url: msg.mediaUrl, name: msg.mediaName || '', isVideo: msg.type === 'video' });
                                    }
                                  }}
                                >
                                  <LocalMedia msg={msg} currentUserId={currentUser.id} lang={lang} isMine={isMine} />
                                </span>
                              )}
                            {msg.type === 'location' && msg.lat != null && msg.lng != null && (
                              <a
                                href={`https://www.openstreetmap.org/?mlat=${msg.lat}&mlon=${msg.lng}#map=16/${msg.lat}/${msg.lng}`}
                                target="_blank"
                                rel="noopener noreferrer"
                                className={`flex items-center gap-2.5 p-2.5 rounded-xl mb-1 ${
                                  isMine ? 'bg-black/15 text-white' : 'bg-slate-100 dark:bg-[#121B20]'
                                }`}
                              >
                                <MapPin className="w-5 h-5 shrink-0 text-[#F3D999]" />
                                <div className="text-xs">
                                  <div className="font-semibold">{msg.locationLabel || dict.shareLocation}</div>
                                  <div className="font-mono-tabular opacity-80">
                                    {msg.lat.toFixed(5)}, {msg.lng.toFixed(5)}
                                  </div>
                                </div>
                              </a>
                            )}
                            {msg.type === 'text' && (
                              <p dir="auto" className="text-sm whitespace-pre-wrap break-words leading-relaxed">{bodyText}</p>
                            )}
                          </>
                        )}

                        <div
                          className={`mt-1 flex items-center justify-end gap-1.5 text-[10px] font-mono-tabular ${
                            isMine ? 'text-white/75' : 'text-slate-400'
                          }`}
                        >
                          {msg.isEdited && !msg.deletedForAll && <span>{dict.edited} ·</span>}
                          <span>{formatTime(msg.createdAt)}</span>
                          {isMine &&
                            (msg.deliveryState === 'pending' ? (
                              <Clock className="w-3.5 h-3.5" aria-label={lang === 'ar' ? 'جارٍ الإرسال' : 'Sending'} />
                            ) : msg.deliveryState === 'failed' ? (
                              <button
                                type="button"
                                onClick={(e) => {
                                  e.stopPropagation();
                                  retryMessage(msg);
                                }}
                                className="flex items-center gap-1 font-semibold text-red-300 hover:text-red-200"
                              >
                                <RotateCcw className="w-3.5 h-3.5" />
                                <span>{lang === 'ar' ? 'فشل — إعادة' : 'Failed — retry'}</span>
                              </button>
                            ) : anyRead ? (
                              <CheckCheck className="w-3.5 h-3.5 text-[#F3D999]" />
                            ) : anyDelivered ? (
                              <CheckCheck className="w-3.5 h-3.5" />
                            ) : (
                              <Check className="w-3.5 h-3.5" />
                            ))}
                        </div>

                        {(msg.reactions?.length ?? 0) > 0 && (
                          <div className="mt-1.5 flex flex-wrap gap-1">
                            {msg.reactions!.map((r) => (
                              <button
                                key={r.emoji}
                                type="button"
                                onClick={(e) => { e.stopPropagation(); void toggleReaction(msg, r.emoji); }}
                                className={`flex items-center gap-1 px-2 py-0.5 rounded-full text-xs border ${r.mine ? 'bg-[#D99A27]/25 border-[#D99A27] text-[#F8D66D]' : isMine ? 'bg-black/20 border-white/30 text-white' : 'bg-slate-100 dark:bg-[#232f36] border-slate-200 dark:border-slate-700'}`}
                              >
                                <span>{r.emoji}</span>
                                <span className="font-semibold">{r.count}</span>
                              </button>
                            ))}
                          </div>
                        )}

                        {/* Message Context Trigger */}
                        {!msg.deletedForAll && (
                          <button
                            type="button"
                            onClick={(e) => {
                              e.stopPropagation();
                              setActionMsgMenuId(actionMsgMenuId === msg.id ? null : msg.id);
                            }}
                            aria-label="Message actions"
                            className={`absolute top-1.5 ${
                              isMine ? '-start-8' : '-end-8'
                            } opacity-100 md:opacity-0 md:group-hover:opacity-100 focus-visible:opacity-100 w-8 h-8 rounded-lg bg-white dark:bg-[#1A262D] border border-slate-200 dark:border-slate-700 text-slate-600 dark:text-slate-300 flex items-center justify-center shadow-sm transition-opacity`}
                          >
                            <MoreVertical className="w-3.5 h-3.5" />
                          </button>
                        )}

                        {actionMsgMenuId === msg.id && (
                          <div
                            className={`absolute top-8 ${
                              isMine ? 'end-0' : 'start-0'
                            } w-44 rounded-xl bg-white dark:bg-[#121B20] text-slate-900 dark:text-slate-100 border border-slate-200 dark:border-slate-700 shadow-xl py-1 z-30 text-xs`}
                          >
                            <div className="flex items-center gap-1 px-2 py-1.5 border-b border-slate-100 dark:border-slate-800">
                              {['👍', '❤️', '😂', '😮', '😢', '😡', '🙏', '🔥', '👏', '💯', '🎉', '❓'].map((em) => (
                                <button key={em} type="button" className="text-lg leading-none hover:scale-125 transition-transform" onClick={() => { void toggleReaction(msg, em); setActionMsgMenuId(null); }}>{em}</button>
                              ))}
                            </div>
                            <button
                              type="button"
                              onClick={() => startReply(msg)}
                              className="w-full px-3 py-2 text-start flex items-center gap-2 hover:bg-slate-100 dark:hover:bg-slate-800"
                            >
                              <CornerUpLeft className="w-3.5 h-3.5" />
                              <span>{dict.reply}</span>
                            </button>
                            <button
                              type="button"
                              onClick={() => {
                                setForwardMsg(msg);
                                setActionMsgMenuId(null);
                              }}
                              className="w-full px-3 py-2 text-start flex items-center gap-2 hover:bg-slate-100 dark:hover:bg-slate-800"
                            >
                              <Forward className="w-3.5 h-3.5" />
                              <span>{dict.forward}</span>
                            </button>
                            {isMine && msg.type === 'text' && (
                              <button
                                type="button"
                                onClick={() => {
                                  setEditingMsg(msg);
                                  setTextInput(msg.decryptedText ?? msg.content);
                                  setActionMsgMenuId(null);
                                }}
                                className="w-full px-3 py-2 text-start flex items-center gap-2 hover:bg-slate-100 dark:hover:bg-slate-800"
                              >
                                <Edit3 className="w-3.5 h-3.5" />
                                <span>{dict.edit}</span>
                              </button>
                            )}
                            <button
                              type="button"
                              onClick={() => handleDeleteMsg(msg.id, 'me')}
                              className="w-full px-3 py-2 text-start flex items-center gap-2 text-red-600 hover:bg-slate-100 dark:hover:bg-slate-800"
                            >
                              <Trash2 className="w-3.5 h-3.5" />
                              <span>{dict.deleteForMe}</span>
                            </button>
                            {isMine && (
                              <button
                                type="button"
                                onClick={() => handleDeleteMsg(msg.id, 'everyone')}
                                className="w-full px-3 py-2 text-start flex items-center gap-2 text-red-600 hover:bg-slate-100 dark:hover:bg-slate-800"
                              >
                                <Trash2 className="w-3.5 h-3.5" />
                                <span>{dict.deleteForEveryone}</span>
                              </button>
                            )}
                          </div>
                        )}
                      </div>
                    </div>
                  );
                })
              )}
              <div ref={messagesEndRef} />
            </div>

            {selectedMessage && !editingMsg && (
              <div className="px-3 py-2 bg-white dark:bg-[#121B20] border-t border-slate-200 dark:border-slate-800 flex items-center gap-1.5 flex-wrap">
                <span className="text-xs font-semibold text-slate-500 truncate max-w-[110px]">
                  {lang === 'ar' ? 'رسالة محددة' : 'Message selected'}
                </span>
                <button
                  type="button"
                  disabled={selectedMessage.deletedForAll}
                  onClick={() => {
                    startReply(selectedMessage);
                    setSelectedMessageId(null);
                  }}
                  className="min-h-[40px] px-3.5 rounded-xl bg-[#0D5C54] text-white text-xs font-semibold flex items-center gap-1.5 disabled:opacity-50"
                >
                  <CornerUpLeft className="w-4 h-4" />
                  <span>{dict.reply}</span>
                </button>
                <button
                  type="button"
                  disabled={selectedMessage.deletedForAll || selectedMessage.type !== 'text'}
                  onClick={async () => {
                    try {
                      await navigator.clipboard.writeText(quoteTextOf(selectedMessage));
                      showToast(lang === 'ar' ? 'تم نسخ الرسالة' : 'Message copied');
                    } catch {
                      showToast(lang === 'ar' ? 'تعذّر النسخ على هذا الجهاز' : 'Copy unavailable on this device');
                    }
                  }}
                  className="min-h-[40px] px-3 rounded-xl border border-slate-300 dark:border-slate-700 text-xs font-medium flex items-center gap-1.5 disabled:opacity-50"
                >
                  <Copy className="w-4 h-4" />
                  <span>{lang === 'ar' ? 'نسخ' : 'Copy'}</span>
                </button>
                <button
                  type="button"
                  disabled={selectedMessage.deletedForAll}
                  onClick={() => {
                    setForwardMsg(selectedMessage);
                    setSelectedMessageId(null);
                  }}
                  className="min-h-[40px] px-3 rounded-xl border border-slate-300 dark:border-slate-700 text-xs font-medium flex items-center gap-1.5 disabled:opacity-50"
                >
                  <Forward className="w-4 h-4" />
                  <span>{dict.forward}</span>
                </button>
                <button
                  type="button"
                  onClick={() => {
                    void handleDeleteMsg(selectedMessage.id, 'me');
                    setSelectedMessageId(null);
                  }}
                  className="min-h-[40px] px-3 rounded-xl border border-red-200 dark:border-red-900/50 text-red-600 dark:text-red-400 text-xs font-medium flex items-center gap-1.5"
                >
                  <Trash2 className="w-4 h-4" />
                  <span>{lang === 'ar' ? 'حذف' : 'Delete'}</span>
                </button>
                <button
                  type="button"
                  onClick={() => setSelectedMessageId(null)}
                  aria-label={lang === 'ar' ? 'إلغاء التحديد' : 'Clear selection'}
                  className="min-h-[40px] min-w-[40px] rounded-xl flex items-center justify-center text-slate-500 hover:bg-slate-100 dark:hover:bg-slate-800"
                >
                  <X className="w-4 h-4" />
                </button>
              </div>
            )}

            {/* Reply / Edit Banner */}
            {(replyTo || editingMsg) && (
              <div className="px-4 py-2 bg-white dark:bg-[#121B20] border-t border-slate-200 dark:border-slate-800 flex items-center justify-between gap-3">
                <div className="min-w-0 text-xs">
                  <div className="font-semibold text-[#0D5C54] dark:text-[#1F9D8B]">
                    {editingMsg ? dict.edit : `${dict.reply} · ${replyTo ? replySenderLabel(replyTo.senderId, replyTo.senderName) : ''}`}
                  </div>
                  <div className="text-slate-500 truncate">
                    {editingMsg ? editingMsg.decryptedText || editingMsg.content : replyTo ? quoteTextOf(replyTo) : ''}
                  </div>
                </div>
                <button
                  type="button"
                  onClick={() => {
                    if (editingMsg) {
                      setEditingMsg(null);
                      setTextInput('');
                    } else {
                      setReplyTo(null);
                    }
                  }}
                  className="min-h-[36px] min-w-[36px] flex items-center justify-center text-slate-500"
                >
                  <X className="w-4 h-4" />
                </button>
              </div>
            )}

            {/* Emoji Quick Bar */}
            {showEmojiBar && (
              <div className="px-4 py-2 bg-white dark:bg-[#121B20] border-t border-slate-200 dark:border-slate-800 flex items-center gap-2 overflow-x-auto">
                {QUICK_EMOJIS.map((em) => (
                  <button
                    key={em}
                    type="button"
                    onClick={() => setTextInput((p) => p + em)}
                    className="min-w-[36px] min-h-[36px] text-lg rounded-lg hover:bg-slate-100 dark:hover:bg-slate-800"
                  >
                    {em}
                  </button>
                ))}
              </div>
            )}

            {/* Message Composer */}
            <footer className="shrink-0 p-3 pb-[max(0.75rem,env(safe-area-inset-bottom))] bg-white dark:bg-[#121B20] border-t border-slate-200 dark:border-slate-800 relative z-20">
              <input
                ref={fileInputRef}
                type="file"
                className="hidden"
                accept={
                  fileKindRef.current === 'image'
                    ? 'image/*'
                    : fileKindRef.current === 'video'
                      ? 'video/*'
                      : '*/*'
                }
                onChange={handleFileChosen}
              />

              {showAttachMenu && (
                <div className="absolute bottom-20 start-4 w-56 rounded-2xl bg-white dark:bg-[#1A262D] border border-slate-200 dark:border-slate-700 shadow-xl py-2 z-30 text-sm">
                  <button
                    type="button"
                    onClick={() => {
                      fileKindRef.current = 'image';
                      fileInputRef.current?.click();
                    }}
                    className="w-full px-4 py-2.5 flex items-center gap-3 hover:bg-slate-100 dark:hover:bg-slate-800"
                  >
                    <ImageIcon className="w-4 h-4 text-emerald-600" />
                    <span>{lang === 'ar' ? 'صورة' : 'Photo'}</span>
                  </button>
                  <button
                    type="button"
                    onClick={() => {
                      fileKindRef.current = 'video';
                      fileInputRef.current?.click();
                    }}
                    className="w-full px-4 py-2.5 flex items-center gap-3 hover:bg-slate-100 dark:hover:bg-slate-800"
                  >
                    <Video className="w-4 h-4 text-sky-600" />
                    <span>{lang === 'ar' ? 'فيديو' : 'Video'}</span>
                  </button>
                  <button
                    type="button"
                    onClick={() => {
                      fileKindRef.current = 'file';
                      fileInputRef.current?.click();
                    }}
                    className="w-full px-4 py-2.5 flex items-center gap-3 hover:bg-slate-100 dark:hover:bg-slate-800"
                  >
                    <FileText className="w-4 h-4 text-amber-600" />
                    <span>{lang === 'ar' ? 'ملف أو مستند' : 'Document / File'}</span>
                  </button>
                  <button
                    type="button"
                    onClick={() => {
                      setShowAttachMenu(false);
                      setLocationConsentOpen(true);
                    }}
                    className="w-full px-4 py-2.5 flex items-center gap-3 hover:bg-slate-100 dark:hover:bg-slate-800"
                  >
                    <MapPin className="w-4 h-4 text-rose-600" />
                    <span>{dict.shareLocation}</span>
                  </button>
                </div>
              )}

              {voicePreview && !isRecording ? (
                <div className="flex items-center gap-2 px-2 py-1.5">
                  <audio src={voicePreview.url} controls className="flex-1 min-w-0 h-10" />
                  <button
                    type="button"
                    onClick={() => stopVoiceRecording(true)}
                    aria-label={lang === 'ar' ? 'حذف التسجيل' : 'Discard recording'}
                    className="min-h-[44px] min-w-[44px] rounded-xl flex items-center justify-center text-red-600 hover:bg-red-50 dark:hover:bg-red-950/40"
                  >
                    <Trash2 className="w-5 h-5" />
                  </button>
                  <button
                    type="button"
                    onClick={() => void sendVoicePreview()}
                    disabled={sending}
                    className="min-h-[44px] px-3.5 rounded-xl bg-[#0D5C54] text-white text-xs font-medium flex items-center gap-1.5 disabled:opacity-50"
                  >
                    <Send className="w-4 h-4" />
                    <span>{lang === 'ar' ? 'إرسال' : 'Send'}</span>
                  </button>
                </div>
              ) : isRecording ? (
                <div className="flex items-center justify-between gap-3 px-3 py-1.5 rounded-xl bg-red-50 dark:bg-red-950/30 border border-red-200 dark:border-red-900">
                  <div className="flex items-center gap-2 text-red-600 dark:text-red-400 text-sm font-mono-tabular">
                    <Mic className="w-4 h-4" />
                    <span>{dict.recording}</span>
                    <span>
                      {String(Math.floor(recordSeconds / 60)).padStart(2, '0')}:
                      {String(recordSeconds % 60).padStart(2, '0')}
                    </span>
                  </div>
                  <div className="flex items-center gap-2">
                    <button
                      type="button"
                      onClick={togglePauseRecording}
                      aria-label={isPaused ? (lang === 'ar' ? 'استئناف' : 'Resume') : lang === 'ar' ? 'إيقاف مؤقت' : 'Pause'}
                      className="min-h-[40px] min-w-[40px] rounded-lg flex items-center justify-center text-slate-600 dark:text-slate-300 hover:bg-slate-200 dark:hover:bg-slate-800"
                    >
                      {isPaused ? <Play className="w-4 h-4" /> : <Pause className="w-4 h-4" />}
                    </button>
                    <button
                      type="button"
                      onClick={() => stopVoiceRecording(true)}
                      className="min-h-[40px] px-3 rounded-lg text-xs font-medium text-slate-600 dark:text-slate-300 hover:bg-slate-200 dark:hover:bg-slate-800"
                    >
                      {dict.cancel}
                    </button>
                    <button
                      type="button"
                      onClick={() => stopVoiceRecording(false)}
                      className="min-h-[40px] px-3.5 rounded-lg bg-[#0D5C54] text-white text-xs font-medium flex items-center gap-1.5"
                    >
                      <Square className="w-3.5 h-3.5" />
                      <span>{lang === 'ar' ? 'إيقاف ومعاينة' : 'Stop & preview'}</span>
                    </button>
                  </div>
                </div>
              ) : (
                <form onSubmit={handleSendText} className="flex w-full min-w-0 flex-row-reverse items-center gap-2">
                  <button
                    type="button"
                    onClick={() => setShowAttachMenu((v) => !v)}
                    aria-label="Attach"
                    className="min-h-[44px] min-w-[44px] rounded-xl flex items-center justify-center text-slate-600 dark:text-slate-300 hover:bg-slate-100 dark:hover:bg-slate-800"
                  >
                    <Paperclip className="w-5 h-5" />
                  </button>
                  <button
                    type="button"
                    onClick={() => setShowEmojiBar((v) => !v)}
                    aria-label="Emoji"
                    className="min-h-[44px] min-w-[44px] rounded-xl flex items-center justify-center text-slate-600 dark:text-slate-300 hover:bg-slate-100 dark:hover:bg-slate-800"
                  >
                    <Smile className="w-5 h-5" />
                  </button>
                  <input
                    ref={composerInputRef}
                    type="text"
                    value={textInput}
                    onChange={(e) => {
                      setTextInput(e.target.value);
                      handleTyping();
                    }}
                    placeholder={dict.typeMessage}
                    className="flex-1 min-w-0 min-h-[44px] px-4 rounded-xl bg-slate-100 dark:bg-[#0B1114] text-sm focus:outline-none focus:ring-2 focus:ring-[#0D5C54]"
                  />
                  {textInput.trim() ? (
                    <button
                      type="submit"
                      disabled={sending}
                      aria-label={dict.send}
                      className="shrink-0 min-h-[44px] min-w-[48px] px-4 rounded-xl bg-[#0D5C54] hover:bg-[#0A4A43] text-white flex items-center justify-center shadow-md"
                    >
                      <Send className="w-4 h-4" />
                    </button>
                  ) : (
                    <button
                      type="button"
                      onClick={startVoiceRecording}
                      aria-label={dict.voiceNote}
                      className="min-h-[44px] min-w-[44px] rounded-xl bg-[#0D5C54]/10 text-[#0D5C54] dark:bg-[#1F9D8B]/15 dark:text-[#1F9D8B] flex items-center justify-center"
                    >
                      <Mic className="w-5 h-5" />
                    </button>
                  )}
                </form>
              )}
            </footer>
          </>
        )}
      </section>

      {/* New Direct Chat Modal */}
      {newChatOpen && (
        <div className="fixed inset-0 z-50 bg-black/60 backdrop-blur-sm flex items-center justify-center p-4">
          <div className="w-full max-w-md rounded-2xl bg-white dark:bg-[#121B20] border border-slate-200 dark:border-slate-800 p-5 space-y-4">
            <div className="flex items-center justify-between">
              <h3 className="font-bold text-base">{dict.newChat}</h3>
              <button type="button" onClick={() => setNewChatOpen(false)} className="min-h-[40px] min-w-[40px] flex items-center justify-center">
                <X className="w-5 h-5" />
              </button>
            </div>
            <input
              type="text"
              value={userSearchQ}
              onChange={(e) => setUserSearchQ(e.target.value)}
              placeholder={lang === 'ar' ? 'ابحث بالاسم أو رقم الهاتف أو البريد الإلكتروني...' : 'Search by name, phone, or email...'}
              className="w-full min-h-[44px] px-3.5 rounded-xl bg-slate-100 dark:bg-[#0B1114] text-sm"
            />
            <button
              type="button"
              onClick={() => handleStartDirectChat(currentUser.id)}
              className="w-full py-3 px-3 rounded-xl bg-[#0D5C54]/10 dark:bg-[#1F9D8B]/15 border border-[#0D5C54]/25 dark:border-[#1F9D8B]/30 flex items-center gap-3 hover:bg-[#0D5C54]/15 text-start transition-colors"
            >
              <div className="w-10 h-10 rounded-full bg-[#0D5C54] text-white flex items-center justify-center shrink-0">
                <Bookmark className="w-4 h-4" />
              </div>
              <div className="min-w-0">
                <div className="text-sm font-bold text-[#0D5C54] dark:text-[#1F9D8B]">
                  {lang === 'ar' ? 'الرسائل المحفوظة (مراسلة نفسك)' : 'Saved Messages (Message Yourself)'}
                </div>
                <div className="text-xs text-slate-500">
                  {lang === 'ar' ? 'احفظ رسائلك وملفاتك وتأكد من عمل الإرسال الفوري' : 'Store notes & verify instant sync'}
                </div>
              </div>
            </button>
            {supportsPhoneBookPicker() && (
              <button
                type="button"
                disabled={importingContacts}
                onClick={() => void handleImportPhoneContacts()}
                className="w-full min-h-[44px] px-3 rounded-xl bg-slate-100 dark:bg-[#1A262D] text-sm font-semibold flex items-center justify-center gap-2 disabled:opacity-60"
              >
                <UserPlus className="w-4 h-4" />
                <span>{importingContacts ? '...' : lang === 'ar' ? 'استيراد جهات اتصال الهاتف' : 'Import phone contacts'}</span>
              </button>
            )}
            <div className="max-h-72 overflow-y-auto divide-y divide-slate-100 dark:divide-slate-800">
              {searchResults.length === 0 ? (
                <p className="text-center py-6 text-xs text-slate-500">
                  {lang === 'ar'
                    ? 'لا يوجد مستخدمون آخرون مسجلون حالياً — يمكنك بدء "الرسائل المحفوظة" أعلاه أو التسجيل بحساب ثانٍ للمراسلة.'
                    : 'No other registered users yet — use Saved Messages above or sign up a second account.'}
                </p>
              ) : (
                searchResults.map((u) => (
                  <button
                    key={u.id}
                    type="button"
                    onClick={() => handleStartDirectChat(u.id)}
                    className="w-full py-3 px-2 flex items-center gap-3 hover:bg-slate-50 dark:hover:bg-slate-800/60 text-start"
                  >
                    <BrandAvatar src={u.avatarUrl} name={personLabel(u)} online={u.isOnline} />
                    <div className="min-w-0">
                      <div className="text-sm font-semibold truncate">{personLabel(u)}</div>
                      <div className="text-xs text-slate-500 font-mono-tabular" dir="ltr">{u.phone}</div>
                    </div>
                  </button>
                ))
              )}
            </div>
          </div>
        </div>
      )}

      {/* New Group Modal */}
      {newGroupOpen && (
        <div className="fixed inset-0 z-50 bg-black/60 backdrop-blur-sm flex items-center justify-center p-4">
          <form
            onSubmit={handleCreateGroup}
            className="w-full max-w-md rounded-2xl bg-white dark:bg-[#121B20] border border-slate-200 dark:border-slate-800 p-5 space-y-4"
          >
            <div className="flex items-center justify-between">
              <h3 className="font-bold text-base">{dict.newGroup}</h3>
              <button type="button" onClick={() => setNewGroupOpen(false)} className="min-h-[40px] min-w-[40px] flex items-center justify-center">
                <X className="w-5 h-5" />
              </button>
            </div>
            <input
              type="text"
              required
              value={groupTitle}
              onChange={(e) => setGroupTitle(e.target.value)}
              placeholder={lang === 'ar' ? 'اسم المجموعة' : 'Group name'}
              className="w-full min-h-[44px] px-3.5 rounded-xl bg-slate-100 dark:bg-[#0B1114] text-sm"
            />
            <div className="max-h-56 overflow-y-auto divide-y divide-slate-100 dark:divide-slate-800">
              {searchResults.map((u) => {
                const checked = selectedGroupUsers.includes(u.id);
                return (
                  <label key={u.id} className="py-2.5 px-2 flex items-center justify-between gap-3 cursor-pointer">
                    <div className="flex items-center gap-3 min-w-0">
                      <BrandAvatar src={u.avatarUrl} name={personLabel(u)} size="sm" />
                      <span className="text-sm truncate">{personLabel(u)}</span>
                    </div>
                    <input
                      type="checkbox"
                      checked={checked}
                      onChange={() =>
                        setSelectedGroupUsers((prev) =>
                          checked ? prev.filter((id) => id !== u.id) : [...prev, u.id]
                        )
                      }
                      className="w-4 h-4 accent-[#0D5C54]"
                    />
                  </label>
                );
              })}
            </div>
            <button
              type="submit"
              className="w-full min-h-[44px] rounded-xl bg-[#0D5C54] text-white text-sm font-semibold"
            >
              {lang === 'ar' ? 'إنشاء المجموعة' : 'Create Group'}
            </button>
          </form>
        </div>
      )}

      {/* Forward Modal */}
{lightbox && (
        <div className="fixed inset-0 z-[80] bg-black/90 flex items-center justify-center p-4" onClick={() => setLightbox(null)}>
          <button
            type="button"
            className="absolute top-4 end-4 w-10 h-10 rounded-full bg-white/10 text-white flex items-center justify-center text-lg"
            aria-label="Close"
            onClick={() => setLightbox(null)}
          >
            ✕
          </button>
          {lightbox.isVideo ? (
            <video src={lightbox.url} controls autoPlay className="max-h-[85vh] max-w-full rounded-xl" onClick={(e) => e.stopPropagation()} />
          ) : (
            <img src={lightbox.url} alt={lightbox.name} className="max-h-[85vh] max-w-full rounded-xl object-contain" onClick={(e) => e.stopPropagation()} />
          )}
          {lightbox.name && <div className="absolute bottom-5 start-1/2 -translate-x-1/2 text-white/85 text-sm">{lightbox.name}</div>}
        </div>
      )}
      {forwardMsg && (
        <div className="fixed inset-0 z-50 bg-black/60 backdrop-blur-sm flex items-center justify-center p-4">
          <div className="w-full max-w-sm rounded-2xl bg-white dark:bg-[#121B20] border border-slate-200 dark:border-slate-800 p-5 space-y-3">
            <div className="flex items-center justify-between">
              <h3 className="font-bold text-sm">{dict.forward}</h3>
              <button type="button" onClick={() => { setForwardMsg(null); setForwardTargets([]); }}>
                <X className="w-4 h-4" />
              </button>
            </div>
            <div className="rounded-xl bg-slate-50 dark:bg-[#0B1114] px-3 py-2 text-xs truncate">
              <span className="font-semibold">{lang === 'ar' ? 'الرسالة المراد توجيهها: ' : 'Forwarding: '}</span>
              {forwardMsg.type === 'text'
                ? forwardMsg.decryptedText || forwardMsg.content
                : forwardMsg.mediaName || forwardMsg.type}
            </div>
            <div className="max-h-64 overflow-y-auto divide-y divide-slate-100 dark:divide-slate-800">
              {chats
                .filter((c) => c.id !== activeChatId)
                .map((c) => {
                  const selected = forwardTargets.includes(c.id);
                  return (
                    <button
                      key={c.id}
                      type="button"
                      onClick={() => toggleForwardTarget(c.id)}
                      aria-pressed={selected}
                      className="w-full py-2.5 flex items-center gap-3 hover:bg-slate-50 dark:hover:bg-slate-800 text-start"
                    >
                      <BrandAvatar src={c.avatarUrl} name={c.title} size="sm" />
                      <span className="text-sm truncate flex-1">{c.title}</span>
                      <span
                        className={`w-5 h-5 rounded-md border flex items-center justify-center shrink-0 ${
                          selected ? 'bg-[#0D5C54] border-[#0D5C54] text-white' : 'border-slate-300 dark:border-slate-600'
                        }`}
                      >
                        {selected && <Check className="w-3.5 h-3.5" />}
                      </span>
                    </button>
                  );
                })}
            </div>
            <button
              type="button"
              disabled={forwardTargets.length === 0}
              onClick={() => void handleForwardToTargets()}
              className="w-full min-h-[44px] rounded-xl bg-[#0D5C54] text-white text-sm font-semibold flex items-center justify-center gap-2 disabled:opacity-40"
            >
              <Forward className="w-4 h-4" />
              <span>
                {dict.forward}
                {forwardTargets.length > 0 ? ` (${forwardTargets.length})` : ''}
              </span>
            </button>
          </div>
        </div>
      )}

      {/* Location Consent Modal */}
      {locationConsentOpen && (
        <div className="fixed inset-0 z-50 bg-black/60 backdrop-blur-sm flex items-center justify-center p-4">
          <div className="w-full max-w-sm rounded-2xl bg-white dark:bg-[#121B20] border border-slate-200 dark:border-slate-800 p-6 space-y-4">
            <div className="flex items-center gap-3">
              <MapPin className="w-6 h-6 text-[#0D5C54] dark:text-[#1F9D8B]" />
              <h3 className="font-bold text-base">{dict.shareLocation}</h3>
            </div>
            <p className="text-xs text-slate-600 dark:text-slate-400 leading-relaxed">
              {lang === 'ar'
                ? 'بموافقتك سيتم إرسال إحداثيات موقعك الجغرافي الحالي داخل هذه المحادثة فقط.'
                : 'With your consent, your current GPS coordinates will be sent to this conversation.'}
            </p>
            <div className="flex gap-2">
              <button
                type="button"
                onClick={handleShareLocation}
                className="flex-1 min-h-[44px] rounded-xl bg-[#0D5C54] text-white text-sm font-medium"
              >
                {lang === 'ar' ? 'موافق وإرسال' : 'Consent & Send'}
              </button>
              <button
                type="button"
                onClick={() => setLocationConsentOpen(false)}
                className="min-h-[44px] px-4 rounded-xl border border-slate-200 dark:border-slate-700 text-sm"
              >
                {dict.cancel}
              </button>
            </div>
          </div>
        </div>
      )}

      {/* Report Modal */}
      {reportModalOpen && (
        <div className="fixed inset-0 z-50 bg-black/60 backdrop-blur-sm flex items-center justify-center p-4">
          <form
            onSubmit={handleSubmitReport}
            className="w-full max-w-sm rounded-2xl bg-white dark:bg-[#121B20] border border-slate-200 dark:border-slate-800 p-5 space-y-4"
          >
            <h3 className="font-bold text-base">{dict.reportUser}</h3>
            <textarea
              required
              rows={3}
              value={reportReason}
              onChange={(e) => setReportReason(e.target.value)}
              placeholder={lang === 'ar' ? 'اكتب سبب البلاغ...' : 'Describe the abuse or issue...'}
              className="w-full p-3 rounded-xl bg-slate-100 dark:bg-[#0B1114] text-sm"
            />
            <div className="flex gap-2">
              <button type="submit" className="flex-1 min-h-[44px] rounded-xl bg-red-600 text-white text-sm font-medium">
                {dict.send}
              </button>
              <button
                type="button"
                onClick={() => setReportModalOpen(false)}
                className="min-h-[44px] px-4 rounded-xl border border-slate-200 dark:border-slate-700 text-sm"
              >
                {dict.cancel}
              </button>
            </div>
          </form>
        </div>
      )}
    </div>
  );
};