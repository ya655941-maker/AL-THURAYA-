import React, { useEffect, useRef, useState } from 'react';
import { Eye, Image as ImageIcon, Plus, Send, Trash2, Type, Video, X } from 'lucide-react';
import type { Language, PeerUser, StatusItem, UserProfile } from '../types';
import { apiRequest, resolveApiUrl, uploadMediaFile } from '../utils/api';
import { BrandAvatar } from './BrandMark';

const BG_PALETTE = ['#0D5C54', '#1E293B', '#7C2D12', '#312E81', '#831843', '#14532D'];

export const StatusView: React.FC<{
  lang: Language;
  currentUser: UserProfile;
}> = ({ lang, currentUser }) => {
  const [statuses, setStatuses] = useState<StatusItem[]>([]);
  const [createOpen, setCreateOpen] = useState(false);
  const [statusType, setStatusType] = useState<'text' | 'image' | 'video'>('text');
  const [content, setContent] = useState('');
  const [bgColor, setBgColor] = useState(BG_PALETTE[0]);
  const [privacy, setPrivacy] = useState<'everyone' | 'contacts' | 'only'>('everyone');
  const [allowedIds, setAllowedIds] = useState<string[]>([]);
  const [contacts, setContacts] = useState<PeerUser[]>([]);
  const [mediaUrl, setMediaUrl] = useState('');
  const [mediaStoragePath, setMediaStoragePath] = useState('');
  const [uploading, setUploading] = useState(false);

  const [viewingStatus, setViewingStatus] = useState<StatusItem | null>(null);
  const [replyText, setReplyText] = useState('');
  const [replyState, setReplyState] = useState<'idle' | 'sending' | 'sent' | 'error'>('idle');

  const handleReply = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!viewingStatus || !replyText.trim() || replyState === 'sending') return;
    setReplyState('sending');
    try {
      await apiRequest(`/api/statuses/${viewingStatus.id}/reply`, { method: 'POST', body: { content: replyText.trim() } });
      setReplyText('');
      setReplyState('sent');
    } catch {
      setReplyState('error');
    }
  };
  const fileRef = useRef<HTMLInputElement | null>(null);

  const loadStatuses = async () => {
    const res = await apiRequest<{ statuses: StatusItem[] }>('/api/statuses');
    setStatuses(res.statuses);
  };

  useEffect(() => {
    loadStatuses().catch(() => {});
  }, []);

  useEffect(() => {
    if (createOpen && privacy === 'only') {
      apiRequest<{ users: PeerUser[] }>('/api/users/search?q=')
        .then((r) => setContacts(r.users))
        .catch(() => {});
    }
  }, [createOpen, privacy]);

  const handleFile = async (e: React.ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    if (!file) return;
    setUploading(true);
    try {
      const up = await uploadMediaFile(file);
      setMediaUrl(up.url);
      setMediaStoragePath(up.storagePath);
      setStatusType(up.mime.startsWith('video/') ? 'video' : 'image');
    } finally {
      setUploading(false);
    }
  };

  const handleCreate = async (e: React.FormEvent) => {
    e.preventDefault();
    await apiRequest('/api/statuses', {
      method: 'POST',
      body: { type: statusType, content, mediaUrl: mediaStoragePath, bgColor, privacy, allowedIds },
    });
    setCreateOpen(false);
    setContent('');
    setMediaUrl('');
    setMediaStoragePath('');
    await loadStatuses();
  };

  const openViewer = async (s: StatusItem) => {
    setViewingStatus(s);
    if (s.userId !== currentUser.id && !s.viewedByMe) {
      await apiRequest(`/api/statuses/${s.id}/view`, { method: 'POST' }).catch(() => {});
      await loadStatuses();
    }
  };

  const handleDelete = async (id: string) => {
    await apiRequest(`/api/statuses/${id}`, { method: 'DELETE' });
    setViewingStatus(null);
    await loadStatuses();
  };

  const myStatuses = statuses.filter((s) => s.userId === currentUser.id);
  const othersStatuses = statuses.filter((s) => s.userId !== currentUser.id);

  return (
    <div className="flex-1 overflow-y-auto p-4 sm:p-8 max-w-4xl mx-auto w-full space-y-6">
      <div className="flex items-center justify-between gap-4">
        <div>
          <h2 className="text-2xl font-bold text-slate-900 dark:text-white">
            {lang === 'ar' ? 'الحالات (24 ساعة)' : 'Statuses (24h)'}
          </h2>
          <p className="text-sm text-slate-500 mt-0.5">
            {lang === 'ar' ? 'شارك لحظاتك مع التحكم الكامل بمن يشاهدها' : 'Share text, photos, or videos with granular privacy'}
          </p>
        </div>
        <button
          type="button"
          onClick={() => setCreateOpen(true)}
          className="min-h-[44px] px-4 py-2 rounded-xl bg-[#0D5C54] hover:bg-[#0A4A43] text-white text-sm font-medium flex items-center gap-2 shrink-0"
        >
          <Plus className="w-4 h-4" />
          <span>{lang === 'ar' ? 'إضافة حالة' : 'Add Status'}</span>
        </button>
      </div>

      {/* My Statuses */}
      <section className="rounded-2xl bg-white dark:bg-[#121B20] border border-slate-200 dark:border-slate-800 p-5 space-y-3">
        <h3 className="text-sm font-bold text-slate-700 dark:text-slate-300">
          {lang === 'ar' ? 'حالاتي' : 'My Statuses'}
        </h3>
        {myStatuses.length === 0 ? (
          <p className="text-xs text-slate-500">
            {lang === 'ar' ? 'لم تنشر أي حالة خلال آخر 24 ساعة.' : 'You have no active statuses.'}
          </p>
        ) : (
          <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
            {myStatuses.map((s) => (
              <button
                key={s.id}
                type="button"
                onClick={() => openViewer(s)}
                className="p-3.5 rounded-xl border border-slate-200 dark:border-slate-700 flex items-center justify-between gap-3 text-start hover:bg-slate-50 dark:hover:bg-slate-800/50"
              >
                <div className="flex items-center gap-3 min-w-0">
                  <div
                    className="w-11 h-11 rounded-xl shrink-0 flex items-center justify-center text-white text-xs overflow-hidden"
                    style={{ backgroundColor: s.bgColor }}
                  >
                    {s.mediaUrl && s.type === 'image' ? (
                      <img src={resolveApiUrl(s.mediaUrl)} alt="" className="w-full h-full object-cover" />
                    ) : (
                      <span>{s.type === 'video' ? '▶' : s.content.slice(0, 2)}</span>
                    )}
                  </div>
                  <div className="min-w-0">
                    <div className="text-sm font-medium truncate">{s.content || s.type}</div>
                    <div className="text-xs text-slate-500 font-mono-tabular">
                      {new Date(s.createdAt).toLocaleTimeString(lang === 'ar' ? 'ar-SA' : 'en-US', {
                        hour: '2-digit',
                        minute: '2-digit',
                      })}
                    </div>
                  </div>
                </div>
                <div className="flex items-center gap-1.5 text-xs text-slate-600 dark:text-slate-300 font-mono-tabular shrink-0">
                  <Eye className="w-4 h-4" />
                  <span>{s.viewsCount}</span>
                </div>
              </button>
            ))}
          </div>
        )}
      </section>

      {/* Contacts' Statuses */}
      <section className="rounded-2xl bg-white dark:bg-[#121B20] border border-slate-200 dark:border-slate-800 p-5 space-y-3">
        <h3 className="text-sm font-bold text-slate-700 dark:text-slate-300">
          {lang === 'ar' ? 'حالات المستخدمين' : 'Recent Updates'}
        </h3>
        {othersStatuses.length === 0 ? (
          <p className="text-xs text-slate-500">
            {lang === 'ar' ? 'لا توجد حالات متاحة حالياً.' : 'No statuses available right now.'}
          </p>
        ) : (
          <div className="divide-y divide-slate-100 dark:divide-slate-800">
            {othersStatuses.map((s) => (
              <button
                key={s.id}
                type="button"
                onClick={() => openViewer(s)}
                className="w-full py-3 flex items-center justify-between gap-3 text-start hover:bg-slate-50 dark:hover:bg-slate-800/40 px-2 rounded-xl"
              >
                <div className="flex items-center gap-3 min-w-0">
                  <div className={`p-0.5 rounded-full ${s.viewedByMe ? 'ring-2 ring-slate-300 dark:ring-slate-700' : 'ring-2 ring-[#0D5C54]'}`}>
                    <BrandAvatar src={s.avatarUrl} name={s.displayName} />
                  </div>
                  <div className="min-w-0">
                    <div className="text-sm font-semibold truncate">{s.displayName}</div>
                    <div className="text-xs text-slate-500 truncate">{s.content || s.type}</div>
                  </div>
                </div>
                <span className="text-xs text-slate-400 font-mono-tabular">
                  {new Date(s.createdAt).toLocaleTimeString(lang === 'ar' ? 'ar-SA' : 'en-US', {
                    hour: '2-digit',
                    minute: '2-digit',
                  })}
                </span>
              </button>
            ))}
          </div>
        )}
      </section>

      {/* Create Status Modal */}
      {createOpen && (
        <div className="fixed inset-0 z-50 bg-black/60 backdrop-blur-sm flex items-center justify-center p-4">
          <form
            onSubmit={handleCreate}
            className="w-full max-w-md rounded-2xl bg-white dark:bg-[#121B20] border border-slate-200 dark:border-slate-800 p-5 space-y-4"
          >
            <div className="flex items-center justify-between">
              <h3 className="font-bold text-base">{lang === 'ar' ? 'نشر حالة جديدة' : 'Publish Status'}</h3>
              <button type="button" onClick={() => setCreateOpen(false)}>
                <X className="w-5 h-5" />
              </button>
            </div>

            <div className="flex gap-2">
              <button
                type="button"
                onClick={() => {
                  setStatusType('text');
                  setMediaUrl('');
                  setMediaStoragePath('');
                }}
                className={`flex-1 min-h-[42px] rounded-xl text-xs font-medium flex items-center justify-center gap-1.5 border ${
                  statusType === 'text' ? 'bg-[#0D5C54] text-white border-[#0D5C54]' : 'border-slate-200 dark:border-slate-700'
                }`}
              >
                <Type className="w-4 h-4" />
                <span>{lang === 'ar' ? 'نص' : 'Text'}</span>
              </button>
              <button
                type="button"
                onClick={() => fileRef.current?.click()}
                className={`flex-1 min-h-[42px] rounded-xl text-xs font-medium flex items-center justify-center gap-1.5 border ${
                  statusType !== 'text' ? 'bg-[#0D5C54] text-white border-[#0D5C54]' : 'border-slate-200 dark:border-slate-700'
                }`}
              >
                {statusType === 'video' ? <Video className="w-4 h-4" /> : <ImageIcon className="w-4 h-4" />}
                <span>{uploading ? '...' : lang === 'ar' ? 'صورة / فيديو' : 'Photo / Video'}</span>
              </button>
              <input ref={fileRef} type="file" accept="image/*,video/*" className="hidden" onChange={handleFile} />
            </div>

            {statusType === 'text' && (
              <div className="flex items-center gap-2">
                {BG_PALETTE.map((col) => (
                  <button
                    key={col}
                    type="button"
                    onClick={() => setBgColor(col)}
                    className={`w-7 h-7 rounded-full ${bgColor === col ? 'ring-2 ring-offset-2 ring-[#0D5C54]' : ''}`}
                    style={{ backgroundColor: col }}
                  />
                ))}
              </div>
            )}

            {mediaUrl && statusType === 'image' && (
              <img src={resolveApiUrl(mediaUrl)} alt="" className="max-h-48 w-full object-cover rounded-xl" />
            )}
            {mediaUrl && statusType === 'video' && (
              <video src={resolveApiUrl(mediaUrl)} controls className="max-h-48 w-full rounded-xl" />
            )}

            <textarea
              rows={3}
              required={statusType === 'text'}
              value={content}
              onChange={(e) => setContent(e.target.value)}
              placeholder={lang === 'ar' ? 'اكتب نص الحالة أو تعليقاً...' : 'Write status text or caption...'}
              className="w-full p-3 rounded-xl bg-slate-100 dark:bg-[#0B1114] text-sm"
            />

            <div>
              <label className="block text-xs font-medium text-slate-600 dark:text-slate-400 mb-1">
                {lang === 'ar' ? 'من يستطيع مشاهدة الحالة؟' : 'Who can view this status?'}
              </label>
              <select
                value={privacy}
                onChange={(e) => setPrivacy(e.target.value as 'everyone' | 'contacts' | 'only')}
                className="w-full min-h-[42px] px-3 rounded-xl bg-slate-100 dark:bg-[#0B1114] text-sm"
              >
                <option value="everyone">{lang === 'ar' ? 'الجميع' : 'Everyone'}</option>
                <option value="contacts">{lang === 'ar' ? 'جهات الاتصال / المحادثات المشتركة' : 'Contacts only'}</option>
                <option value="only">{lang === 'ar' ? 'أشخاص محددون فقط' : 'Specific people only'}</option>
              </select>
            </div>

            {privacy === 'only' && (
              <div className="max-h-32 overflow-y-auto border border-slate-200 dark:border-slate-700 rounded-xl p-2 space-y-1">
                {contacts.map((c) => (
                  <label key={c.id} className="flex items-center justify-between text-xs py-1 px-2 cursor-pointer">
                    <span>{c.displayName}</span>
                    <input
                      type="checkbox"
                      checked={allowedIds.includes(c.id)}
                      onChange={() =>
                        setAllowedIds((prev) =>
                          prev.includes(c.id) ? prev.filter((id) => id !== c.id) : [...prev, c.id]
                        )
                      }
                    />
                  </label>
                ))}
              </div>
            )}

            <button
              type="submit"
              disabled={uploading}
              className="w-full min-h-[44px] rounded-xl bg-[#0D5C54] text-white text-sm font-semibold"
            >
              {lang === 'ar' ? 'نشر الحالة' : 'Publish'}
            </button>
          </form>
        </div>
      )}

      {/* Status Story Viewer */}
      {viewingStatus && (
        <div className="fixed inset-0 z-[70] bg-black text-white flex flex-col justify-between p-5 pb-[max(1.25rem,env(safe-area-inset-bottom))]">
          <div className="flex items-center justify-between gap-3">
            <div className="flex items-center gap-3">
              <BrandAvatar src={viewingStatus.avatarUrl} name={viewingStatus.displayName} />
              <div>
                <div className="font-semibold text-sm">{viewingStatus.displayName}</div>
                <div className="text-xs text-slate-400 font-mono-tabular">
                  {new Date(viewingStatus.createdAt).toLocaleString(lang === 'ar' ? 'ar-SA' : 'en-US')}
                </div>
              </div>
            </div>
            <div className="flex items-center gap-2">
              {viewingStatus.userId === currentUser.id && (
                <button
                  type="button"
                  onClick={() => handleDelete(viewingStatus.id)}
                  className="min-h-[44px] min-w-[44px] rounded-xl bg-white/10 flex items-center justify-center text-red-300"
                >
                  <Trash2 className="w-4 h-4" />
                </button>
              )}
              <button
                type="button"
                onClick={() => { setViewingStatus(null); setReplyText(''); setReplyState('idle'); }}
                className="min-h-[44px] min-w-[44px] rounded-xl bg-white/10 flex items-center justify-center"
              >
                <X className="w-5 h-5" />
              </button>
            </div>
          </div>

          <div
            className="flex-1 my-6 rounded-3xl flex items-center justify-center p-6 max-w-xl w-full mx-auto overflow-hidden"
            style={{ backgroundColor: viewingStatus.type === 'text' ? viewingStatus.bgColor : '#0B1114' }}
          >
            {viewingStatus.type === 'image' && viewingStatus.mediaUrl ? (
              <img src={resolveApiUrl(viewingStatus.mediaUrl)} alt="" className="max-h-full max-w-full object-contain rounded-2xl" />
            ) : viewingStatus.type === 'video' && viewingStatus.mediaUrl ? (
              <video src={resolveApiUrl(viewingStatus.mediaUrl)} controls autoPlay className="max-h-full max-w-full rounded-2xl" />
            ) : (
              <p className="text-2xl font-bold text-center leading-relaxed">{viewingStatus.content}</p>
            )}
          </div>

          {viewingStatus.userId === currentUser.id && (
            <div className="max-w-xl w-full mx-auto rounded-2xl bg-white/10 p-4 space-y-2 max-h-44 overflow-y-auto">
              <div className="text-xs font-semibold flex items-center gap-2">
                <Eye className="w-4 h-4" />
                <span>
                  {lang === 'ar' ? `المشاهدات (${viewingStatus.viewsCount})` : `Views (${viewingStatus.viewsCount})`}
                </span>
              </div>
              {viewingStatus.viewers.length === 0 ? (
                <div className="text-xs text-slate-300">{lang === 'ar' ? 'لا توجد مشاهدات بعد' : 'No views yet'}</div>
              ) : (
                viewingStatus.viewers.map((v) => (
                  <div key={v.viewer_id} className="flex items-center justify-between text-xs">
                    <span>{v.display_name}</span>
                    <span className="font-mono-tabular text-slate-300">
                      {new Date(v.viewed_at).toLocaleTimeString(lang === 'ar' ? 'ar-SA' : 'en-US')}
                    </span>
                  </div>
                ))
              )}
            </div>
          )}
          {viewingStatus.userId !== currentUser.id && (
            <form onSubmit={handleReply} className="max-w-xl w-full mx-auto flex items-center gap-2">
              <input
                value={replyText}
                onChange={(e) => { setReplyText(e.target.value); if (replyState !== 'sending') setReplyState('idle'); }}
                maxLength={2000}
                placeholder={lang === 'ar' ? 'رُدّ على الحالة…' : 'Reply to status…'}
                aria-label={lang === 'ar' ? 'رد على الحالة' : 'Reply to status'}
                className="flex-1 min-h-[44px] rounded-xl bg-white/10 px-4 text-sm text-white placeholder:text-slate-400 outline-none focus:ring-2 focus:ring-[#14B8A6]"
              />
              <button
                type="submit"
                disabled={!replyText.trim() || replyState === 'sending'}
                aria-label={lang === 'ar' ? 'إرسال' : 'Send'}
                className="min-h-[44px] min-w-[44px] rounded-xl bg-[#0D5C54] flex items-center justify-center disabled:opacity-50"
              >
                <Send className="w-4 h-4" />
              </button>
            </form>
          )}
          {viewingStatus.userId !== currentUser.id && replyState !== 'idle' && replyState !== 'sending' && (
            <div className={`max-w-xl w-full mx-auto mt-2 text-xs ${replyState === 'sent' ? 'text-emerald-300' : 'text-red-300'}`}>
              {replyState === 'sent'
                ? (lang === 'ar' ? 'تم إرسال ردك في المحادثة' : 'Reply sent to chat')
                : (lang === 'ar' ? 'تعذر إرسال الرد' : 'Could not send reply')}
            </div>
          )}
        </div>
      )}
    </div>
  );
};
