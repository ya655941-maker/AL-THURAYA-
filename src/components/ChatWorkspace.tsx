import React, { useEffect, useMemo, useRef, useState } from 'react';
import {
  Archive,
  ArrowLeft,
  ArrowRight,
  Ban,
  Bookmark,
  Check,
  CheckCheck,
  CornerUpLeft,
  Edit3,
  FileText,
  Flag,
  Forward,
  Image as ImageIcon,
  Lock,
  MapPin,
  Mic,
  MoreVertical,
  Paperclip,
  Phone,
  Pin,
  Plus,
  Search,
  Send,
  Shield,
  Smile,
  Square,
  Trash2,
  Users,
  Video,
  VolumeX,
  X,
} from 'lucide-react';
import { t } from '../i18n/translations';
import type { ChatMessage, ChatSummary, Language, PeerUser, UserProfile } from '../types';
import { apiRequest, resolveApiUrl, uploadMediaFile } from '../utils/api';
import { compressMediaForUpload } from '../utils/media-compression';
import { computeSafetyFingerprint, decryptDirectMessage, encryptDirectMessage } from '../utils/e2ee';
import { BrandAvatar } from './BrandMark';

interface ChatWorkspaceProps {
  lang: Language;
  currentUser: UserProfile;
  chats: ChatSummary[];
  activeChatId: string | null;
  wsConnected: boolean;
  wsSyncTick: number;
  typingMap: Record<string, string[]>;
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

  // Composer state
  const [textInput, setTextInput] = useState('');
  const [replyTo, setReplyTo] = useState<ChatMessage | null>(null);
  const [editingMsg, setEditingMsg] = useState<ChatMessage | null>(null);
  const [showAttachMenu, setShowAttachMenu] = useState(false);
  const [showEmojiBar, setShowEmojiBar] = useState(false);
  const [sending, setSending] = useState(false);

  // Voice recording
  const [isRecording, setIsRecording] = useState(false);
  const [recordSeconds, setRecordSeconds] = useState(0);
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
  const [safetyModalOpen, setSafetyModalOpen] = useState(false);
  const [safetyFingerprint, setSafetyFingerprint] = useState('');
  const [chatMenuOpen, setChatMenuOpen] = useState(false);
  const [reportModalOpen, setReportModalOpen] = useState(false);
  const [reportReason, setReportReason] = useState('');
  const [locationConsentOpen, setLocationConsentOpen] = useState(false);
  const [actionMsgMenuId, setActionMsgMenuId] = useState<string | null>(null);
  const [toast, setToast] = useState<string | null>(null);
  const [decryptedPreviews, setDecryptedPreviews] = useState<Record<string, string>>({});

  const fileInputRef = useRef<HTMLInputElement | null>(null);
  const fileKindRef = useRef<'image' | 'video' | 'file'>('image');
  const messagesEndRef = useRef<HTMLDivElement | null>(null);
  const typingTimeoutRef = useRef<number | null>(null);
  const activeChatRef = useRef<ChatSummary | null>(null);
  const lastLoadedChatRef = useRef<string | null>(null);

  const processedIncomingRef = useRef<WeakSet<object>>(new WeakSet());
  const processedEditedRef = useRef<WeakSet<object>>(new WeakSet());
  const processedDeletedRef = useRef<WeakSet<object>>(new WeakSet());
  const processedReceiptRef = useRef<WeakSet<object>>(new WeakSet());

  const activeChat = useMemo(() => chats.find((c) => c.id === activeChatId) || null, [chats, activeChatId]);
  activeChatRef.current = activeChat;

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

  // Decrypt helper for any message in a direct chat
  const hydrateMessages = async (rawList: ChatMessage[], chat: ChatSummary | null): Promise<ChatMessage[]> => {
    return Promise.all(
      rawList.map(async (m) => {
        if (m.isEncrypted && m.content && !m.deletedForAll) {
          const peerPub = chat?.peer?.publicKeyJwk || null;
          const plain = await decryptDirectMessage(currentUser.id, m.content, peerPub);
          return { ...m, decryptedText: plain };
        }
        return m;
      })
    );
  };

  const appendUniqueMessage = (msg: ChatMessage) => {
    setMessages((prev) => {
      if (prev.some((m) => m.id === msg.id)) return prev;
      return [...prev, msg];
    });
  };

  // Decrypt sidebar chat list previews for E2EE direct chats
  useEffect(() => {
    let cancelled = false;
    const encryptedItems = chats.filter((c) => c.lastMessage?.isEncrypted && !c.lastMessage.deletedForAll);
    if (encryptedItems.length === 0) return;

    Promise.all(
      encryptedItems.map(async (c) => {
        const msg = c.lastMessage!;
        const plain = await decryptDirectMessage(currentUser.id, msg.content, c.peer?.publicKeyJwk || null);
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
      if (!prev.some((m) => m.isEncrypted && (!m.decryptedText || m.decryptedText.startsWith('🔒')))) {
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
    apiRequest<{ messages: ChatMessage[] }>(`/api/chats/${activeChatId}/messages${qs}`)
      .then(async (res) => {
        if (cancelled) return;
        const hydrated = await hydrateMessages(res.messages, activeChatRef.current);
        if (!cancelled) {
          setMessages(hydrated);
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
    const byId = new Map(forActive.map((ev) => [ev.id, ev]));
    setMessages((prev) =>
      prev.map((m) => {
        const upd = byId.get(m.id);
        return upd ? { ...m, content: upd.content, decryptedText: upd.content, isEdited: true, editedAt: upd.editedAt } : m;
      })
    );
  }, [editedMessages, activeChatId]);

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
        return c.title.toLowerCase().includes(q) || (c.lastMessage?.content || '').toLowerCase().includes(q);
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
    setSending(true);
    try {
      if (editingMsg) {
        await apiRequest(`/api/messages/${editingMsg.id}`, {
          method: 'PATCH',
          body: { content: raw },
        });
        setMessages((prev) =>
          prev.map((m) => (m.id === editingMsg.id ? { ...m, content: raw, decryptedText: raw, isEdited: true } : m))
        );
        setEditingMsg(null);
        setTextInput('');
        await onRefreshChats();
        return;
      }

      let contentToSend = raw;
      let isEncrypted = false;
      if (
        activeChat?.type === 'direct' &&
        activeChat.peer?.publicKeyJwk &&
        currentUser.public_key_jwk
      ) {
        contentToSend = await encryptDirectMessage(
          currentUser.id,
          currentUser.public_key_jwk,
          activeChat.peer.publicKeyJwk,
          raw
        );
        isEncrypted = true;
      }

      const res = await apiRequest<{ message: ChatMessage }>(`/api/chats/${activeChatId}/messages`, {
        method: 'POST',
        body: {
          type: 'text',
          content: contentToSend,
          isEncrypted,
          replyToId: replyTo?.id || null,
        },
      });
      onSendWs('typing:stop', { chatId: activeChatId });
      const msgWithPlain = isEncrypted ? { ...res.message, decryptedText: raw } : res.message;
      appendUniqueMessage(msgWithPlain);
      setTextInput('');
      setReplyTo(null);
      await onRefreshChats();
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
      const uploadFile = await compressMediaForUpload(file);
      const uploaded = await uploadMediaFile(uploadFile);
      const kind = uploaded.mime.startsWith('image/')
        ? 'image'
        : uploaded.mime.startsWith('video/')
          ? 'video'
          : uploaded.mime.startsWith('audio/')
            ? 'audio'
            : 'file';
      const res = await apiRequest<{ message: ChatMessage }>(`/api/chats/${activeChatId}/messages`, {
        method: 'POST',
        body: {
          type: kind,
          content: uploadFile.name,
          mediaUrl: uploaded.storagePath,
          mediaName: uploaded.name,
          mediaSize: uploaded.size,
          mediaMime: uploaded.mime,
          replyToId: replyTo?.id || null,
        },
      });
      appendUniqueMessage(res.message);
      setReplyTo(null);
      await onRefreshChats();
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
      recorder.onstop = async () => {
        stream.getTracks().forEach((tr) => tr.stop());
        if (audioChunksRef.current.length === 0) return;
        const blob = new Blob(audioChunksRef.current, { type: recorder.mimeType || 'audio/webm' });
        if (blob.size < 500) return;
        setSending(true);
        try {
          const uploaded = await uploadMediaFile(blob, `voice-${Date.now()}.webm`);
          const res = await apiRequest<{ message: ChatMessage }>(`/api/chats/${activeChatId}/messages`, {
            method: 'POST',
            body: {
              type: 'audio',
              content: lang === 'ar' ? 'رسالة صوتية' : 'Voice message',
              mediaUrl: uploaded.storagePath,
              mediaName: uploaded.name,
              mediaSize: uploaded.size,
              mediaMime: uploaded.mime,
            },
          });
          appendUniqueMessage(res.message);
          await onRefreshChats();
        } catch (err) {
          showToast((err as Error).message);
        } finally {
          setSending(false);
        }
      };
      mediaRecorderRef.current = recorder;
      recorder.start();
      setIsRecording(true);
      setRecordSeconds(0);
      recordTimerRef.current = window.setInterval(() => {
        setRecordSeconds((s) => s + 1);
      }, 1000);
    } catch {
      showToast(lang === 'ar' ? 'يرجى السماح بالوصول إلى الميكروفون' : 'Microphone permission required');
    }
  };

  const stopVoiceRecording = (cancel = false) => {
    if (recordTimerRef.current) {
      clearInterval(recordTimerRef.current);
      recordTimerRef.current = null;
    }
    if (cancel) {
      audioChunksRef.current = [];
    }
    mediaRecorderRef.current?.stop();
    setIsRecording(false);
    setRecordSeconds(0);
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
        setMessages((prev) => prev.filter((m) => m.id !== msgId));
      } else {
        setMessages((prev) => prev.map((m) => (m.id === msgId ? { ...m, deletedForAll: true, content: '', mediaUrl: '' } : m)));
      }
      await onRefreshChats();
    } catch (err) {
      showToast((err as Error).message);
    }
  };

  const handleForwardTo = async (targetChatId: string) => {
    if (!forwardMsg) return;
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
        },
      });
      setForwardMsg(null);
      showToast(lang === 'ar' ? 'تمت إعادة التوجيه' : 'Message forwarded');
      await onRefreshChats();
    } catch (err) {
      showToast((err as Error).message);
    }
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

  const openSafetyCode = async () => {
    if (!activeChat?.peer) return;
    const fp = await computeSafetyFingerprint(currentUser.public_key_jwk, activeChat.peer.publicKeyJwk);
    setSafetyFingerprint(fp);
    setSafetyModalOpen(true);
  };

  const formatTime = (ts: number) =>
    new Date(ts).toLocaleTimeString(lang === 'ar' ? 'ar-SA' : 'en-US', { hour: '2-digit', minute: '2-digit' });
  const formatLastSeen = (ts: number) =>
    new Intl.DateTimeFormat(lang === 'ar' ? 'ar-SA' : 'en-US', {
      dateStyle: 'medium',
      timeStyle: 'short',
    }).format(new Date(ts));

  const activeTypingUsers = activeChatId ? typingMap[activeChatId] || [] : [];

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
          <div className="grid grid-cols-4 gap-1 p-1 rounded-xl bg-slate-100 dark:bg-[#0B1114]">
            {(['all', 'unread', 'groups', 'archived'] as const).map((tab) => (
              <button
                key={tab}
                type="button"
                onClick={() => setFilterTab(tab)}
                className={`min-h-[34px] rounded-lg text-xs font-medium transition-colors whitespace-nowrap truncate px-1 ${
                  filterTab === tab
                    ? 'bg-white dark:bg-[#1A262D] text-slate-900 dark:text-white shadow-sm'
                    : 'text-slate-600 dark:text-slate-400 hover:text-slate-900 dark:hover:text-white'
                }`}
              >
                {dict[tab]}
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
                      ? decryptedPreviews[chat.lastMessage.id] || `🔒 ${lang === 'ar' ? 'رسالة مشفرة' : 'Encrypted message'}`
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
                    name={chat.title}
                    online={chat.type === 'direct' && !!chat.peer?.isOnline}
                  />
                  <div className="flex-1 min-w-0">
                    <div className="flex items-center justify-between gap-2">
                      <span className="font-semibold text-sm text-slate-900 dark:text-white truncate">{chat.title}</span>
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
              <Lock className="w-7 h-7" />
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
                  name={activeChat.title}
                  online={activeChat.type === 'direct' && !!activeChat.peer?.isOnline}
                />
                <div className="min-w-0">
                  <div className="flex items-center gap-2">
                    <h3 className="font-bold text-sm sm:text-base text-slate-900 dark:text-white truncate">
                      {activeChat.title}
                    </h3>
                    {activeChat.type === 'direct' && activeChat.peer?.publicKeyJwk && (
                      <button
                        type="button"
                        onClick={openSafetyCode}
                        title={dict.e2eeBadge}
                        className="text-[#0D5C54] dark:text-[#1F9D8B] shrink-0"
                      >
                        <Shield className="w-3.5 h-3.5" />
                      </button>
                    )}
                  </div>
                  <p className="text-xs text-slate-500 dark:text-slate-400 truncate">
                    {activeTypingUsers.length > 0
                      ? dict.typing
                      : activeChat.type === 'group'
                        ? `${activeChat.members.length} ${lang === 'ar' ? 'أعضاء' : 'members'}`
                        : activeChat.peer?.isOnline
                          ? dict.online
                          : activeChat.peer?.lastSeenAt
                            ? `${dict.lastSeen} ${formatLastSeen(activeChat.peer.lastSeenAt)}`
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
            <div className="flex-1 min-h-0 overflow-y-auto overscroll-contain px-3 sm:px-6 py-4 space-y-2.5">
              {activeChat.type === 'direct' && activeChat.peer?.publicKeyJwk && (
                <div className="mx-auto max-w-md text-center py-2 px-4 text-xs text-slate-500 dark:text-slate-400">
                  <Lock className="w-3.5 h-3.5 inline me-1 text-[#0D5C54] dark:text-[#1F9D8B]" />
                  <span>{dict.e2eeBadge}</span>
                </div>
              )}

              {loadingMsgs ? (
                <div className="text-center py-8 text-xs text-slate-500">...</div>
              ) : (
                messages.map((msg) => {
                  const isMine = msg.senderId === currentUser.id;
                  const bodyText = msg.decryptedText ?? msg.content;
                  const anyRead = msg.receipts.some((r) => !!r.read_at);
                  const anyDelivered = msg.receipts.some((r) => !!r.delivered_at);

                  return (
                    <div key={msg.id} className={`flex flex-col ${isMine ? 'items-end' : 'items-start'}`}>
                      <div
                        className={`group relative max-w-[85%] sm:max-w-[70%] rounded-2xl px-3.5 py-2.5 shadow-sm ${
                          isMine
                            ? 'bg-[#0D5C54] text-white rounded-ee-sm'
                            : 'bg-white dark:bg-[#1A262D] text-slate-900 dark:text-slate-100 border border-slate-200/70 dark:border-slate-800 rounded-es-sm'
                        }`}
                      >
                        {!isMine && activeChat.type === 'group' && (
                          <div className="text-[11px] font-semibold text-[#B48A3E] mb-1">{msg.senderName}</div>
                        )}

                        {msg.forwardedFromId && !msg.deletedForAll && (
                          <div className={`text-[11px] italic mb-1 ${isMine ? 'text-white/75' : 'text-slate-400'}`}>
                            {dict.forward}
                          </div>
                        )}

                        {msg.replyPreview && !msg.deletedForAll && (
                          <div
                            className={`mb-2 px-2.5 py-1.5 rounded-lg text-xs ${
                              isMine ? 'bg-black/20 text-white/90' : 'bg-slate-100 dark:bg-[#121B20] text-slate-700 dark:text-slate-300'
                            }`}
                          >
                            <div className="font-semibold text-[11px]">{msg.replyPreview.senderName}</div>
                            <div className="truncate">{msg.replyPreview.content}</div>
                          </div>
                        )}

                        {msg.deletedForAll ? (
                          <p className={`text-xs italic ${isMine ? 'text-white/75' : 'text-slate-400'}`}>
                            {dict.deletedMessage}
                          </p>
                        ) : (
                          <>
                            {msg.type === 'image' && msg.mediaUrl && (
                              <img
                                src={resolveApiUrl(msg.mediaUrl)}
                                alt={msg.mediaName}
                                className="rounded-xl max-h-72 object-cover mb-1.5"
                              />
                            )}
                            {msg.type === 'video' && msg.mediaUrl && (
                              <video src={resolveApiUrl(msg.mediaUrl)} controls className="rounded-xl max-h-72 mb-1.5 w-full" />
                            )}
                            {msg.type === 'audio' && msg.mediaUrl && (
                              <audio src={resolveApiUrl(msg.mediaUrl)} controls className="max-w-full my-1" />
                            )}
                            {msg.type === 'file' && msg.mediaUrl && (
                              <a
                                href={resolveApiUrl(msg.mediaUrl)}
                                download={msg.mediaName}
                                className={`flex items-center gap-2.5 p-2.5 rounded-xl mb-1 ${
                                  isMine ? 'bg-black/15 text-white' : 'bg-slate-100 dark:bg-[#121B20]'
                                }`}
                              >
                                <FileText className="w-5 h-5 shrink-0" />
                                <div className="min-w-0">
                                  <div className="text-xs font-medium truncate">{msg.mediaName}</div>
                                  <div className="text-[11px] opacity-75 font-mono-tabular">
                                    {(msg.mediaSize / 1024).toFixed(1)} KB
                                  </div>
                                </div>
                              </a>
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
                              <p className="text-sm whitespace-pre-wrap break-words leading-relaxed">{bodyText}</p>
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
                            (anyRead ? (
                              <CheckCheck className="w-3.5 h-3.5 text-[#F3D999]" />
                            ) : anyDelivered ? (
                              <CheckCheck className="w-3.5 h-3.5" />
                            ) : (
                              <Check className="w-3.5 h-3.5" />
                            ))}
                        </div>

                        {/* Message Context Trigger */}
                        {!msg.deletedForAll && (
                          <button
                            type="button"
                            onClick={() => setActionMsgMenuId(actionMsgMenuId === msg.id ? null : msg.id)}
                            aria-label="Message actions"
                            className={`absolute top-1.5 ${
                              isMine ? '-start-8' : '-end-8'
                            } opacity-0 group-hover:opacity-100 focus:opacity-100 w-7 h-7 rounded-lg bg-white dark:bg-[#1A262D] border border-slate-200 dark:border-slate-700 text-slate-600 dark:text-slate-300 flex items-center justify-center shadow-sm transition-opacity`}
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
                            <button
                              type="button"
                              onClick={() => {
                                setReplyTo(msg);
                                setActionMsgMenuId(null);
                              }}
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

            {/* Reply / Edit Banner */}
            {(replyTo || editingMsg) && (
              <div className="px-4 py-2 bg-white dark:bg-[#121B20] border-t border-slate-200 dark:border-slate-800 flex items-center justify-between gap-3">
                <div className="min-w-0 text-xs">
                  <div className="font-semibold text-[#0D5C54] dark:text-[#1F9D8B]">
                    {editingMsg ? dict.edit : `${dict.reply}: ${replyTo?.senderName}`}
                  </div>
                  <div className="text-slate-500 truncate">
                    {editingMsg?.decryptedText || editingMsg?.content || replyTo?.decryptedText || replyTo?.content}
                  </div>
                </div>
                <button
                  type="button"
                  onClick={() => {
                    setReplyTo(null);
                    setEditingMsg(null);
                    setTextInput('');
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

              {isRecording ? (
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
                      <span>{dict.stopAndSend}</span>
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
                  {lang === 'ar' ? 'احفظ رسائلك وملفاتك وتأكد من عمل الإرسال الفوري' : 'Store notes & verify instant encrypted sync'}
                </div>
              </div>
            </button>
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
                    <BrandAvatar src={u.avatarUrl} name={u.displayName} online={u.isOnline} />
                    <div className="min-w-0">
                      <div className="text-sm font-semibold truncate">{u.displayName}</div>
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
                      <BrandAvatar src={u.avatarUrl} name={u.displayName} size="sm" />
                      <span className="text-sm truncate">{u.displayName}</span>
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
      {forwardMsg && (
        <div className="fixed inset-0 z-50 bg-black/60 backdrop-blur-sm flex items-center justify-center p-4">
          <div className="w-full max-w-sm rounded-2xl bg-white dark:bg-[#121B20] border border-slate-200 dark:border-slate-800 p-5 space-y-3">
            <div className="flex items-center justify-between">
              <h3 className="font-bold text-sm">{dict.forward}</h3>
              <button type="button" onClick={() => setForwardMsg(null)}>
                <X className="w-4 h-4" />
              </button>
            </div>
            <div className="max-h-64 overflow-y-auto divide-y divide-slate-100 dark:divide-slate-800">
              {chats.map((c) => (
                <button
                  key={c.id}
                  type="button"
                  onClick={() => handleForwardTo(c.id)}
                  className="w-full py-2.5 flex items-center gap-3 hover:bg-slate-50 dark:hover:bg-slate-800 text-start"
                >
                  <BrandAvatar src={c.avatarUrl} name={c.title} size="sm" />
                  <span className="text-sm truncate">{c.title}</span>
                </button>
              ))}
            </div>
          </div>
        </div>
      )}

      {/* E2EE Safety Fingerprint Modal */}
      {safetyModalOpen && (
        <div className="fixed inset-0 z-50 bg-black/60 backdrop-blur-sm flex items-center justify-center p-4">
          <div className="w-full max-w-sm rounded-2xl bg-white dark:bg-[#121B20] border border-slate-200 dark:border-slate-800 p-6 space-y-4 text-center">
            <Shield className="w-10 h-10 text-[#0D5C54] dark:text-[#1F9D8B] mx-auto" />
            <h3 className="font-bold text-base">{dict.e2eeBadge}</h3>
            <p className="text-xs text-slate-500 leading-relaxed">
              {lang === 'ar'
                ? 'رقم الأمان المشترك للتحقق من تطابق مفاتيح التشفير مع الطرف الآخر:'
                : 'Shared safety fingerprint to verify encryption keys with this contact:'}
            </p>
            <div className="p-3.5 rounded-xl bg-slate-100 dark:bg-[#0B1114] font-mono-tabular text-sm tracking-wider leading-relaxed" dir="ltr">
              {safetyFingerprint}
            </div>
            <button
              type="button"
              onClick={() => setSafetyModalOpen(false)}
              className="w-full min-h-[44px] rounded-xl bg-[#0D5C54] text-white text-sm font-medium"
            >
              {dict.close}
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