import React, { useEffect, useState } from 'react';
import { ArrowDownLeft, ArrowUpRight, Phone, Video } from 'lucide-react';
import type { CallRecord, Language, PeerUser } from '../types';
import { apiRequest } from '../utils/api';
import { BrandAvatar } from './BrandMark';

export const CallsView: React.FC<{
  lang: Language;
  currentUserId: string;
  onStartCall: (peer: PeerUser, chatId: string, callType: 'audio' | 'video') => void;
}> = ({ lang, currentUserId, onStartCall }) => {
  const [calls, setCalls] = useState<CallRecord[]>([]);
  const [loading, setLoading] = useState(true);

  useEffect(() => {
    apiRequest<{ calls: CallRecord[] }>('/api/calls')
      .then((res) => setCalls(res.calls))
      .catch(() => {})
      .finally(() => setLoading(false));
  }, []);

  return (
    <div className="flex-1 overflow-y-auto p-4 sm:p-8 max-w-4xl mx-auto w-full space-y-6">
      <div>
        <h2 className="text-2xl font-bold text-slate-900 dark:text-white">
          {lang === 'ar' ? 'سجل المكالمات' : 'Call History'}
        </h2>
        <p className="text-sm text-slate-500 mt-1">
          {lang === 'ar' ? 'مكالمات صوتية ومرئية بين جهات اتصالك' : 'Audio and video calls with your contacts'}
        </p>
      </div>

      {loading ? (
        <div className="text-sm text-slate-500">...</div>
      ) : calls.length === 0 ? (
        <div className="rounded-2xl bg-white dark:bg-[#121B20] border border-slate-200 dark:border-slate-800 p-8 text-center text-sm text-slate-500">
          {lang === 'ar' ? 'لا توجد مكالمات مسجلة بعد. ابدأ مكالمة من داخل أي محادثة.' : 'No calls yet. Start a call from any chat.'}
        </div>
      ) : (
        <div className="rounded-2xl bg-white dark:bg-[#121B20] border border-slate-200 dark:border-slate-800 divide-y divide-slate-100 dark:divide-slate-800">
          {calls.map((c) => {
            const isOutgoing = c.caller_id === currentUserId;
            const peerId = isOutgoing ? c.callee_id : c.caller_id;
            const peerName = isOutgoing ? c.callee_name : c.caller_name;
            const peerAvatar = isOutgoing ? c.callee_avatar : c.caller_avatar;
            const missed = c.status === 'missed' || c.status === 'declined';

            return (
              <div key={c.id} className="px-4 py-3.5 flex items-center justify-between gap-3">
                <div className="flex items-center gap-3 min-w-0">
                  <BrandAvatar src={peerAvatar} name={peerName} />
                  <div className="min-w-0">
                    <div className={`text-sm font-semibold truncate ${missed ? 'text-red-600 dark:text-red-400' : ''}`}>
                      {peerName}
                    </div>
                    <div className="text-xs text-slate-500 flex items-center gap-1.5 font-mono-tabular">
                      {isOutgoing ? (
                        <ArrowUpRight className="w-3.5 h-3.5 text-emerald-600" />
                      ) : (
                        <ArrowDownLeft className={`w-3.5 h-3.5 ${missed ? 'text-red-500' : 'text-emerald-600'}`} />
                      )}
                      <span>{new Date(c.started_at).toLocaleString(lang === 'ar' ? 'ar-SA' : 'en-US')}</span>
                      {c.duration_sec > 0 && <span>· {c.duration_sec}s</span>}
                    </div>
                  </div>
                </div>
                <button
                  type="button"
                  onClick={() =>
                    onStartCall(
                      {
                        id: peerId,
                        displayName: peerName,
                        avatarUrl: peerAvatar,
                        phone: '',
                        bio: '',
                        lastSeenAt: null,
                        publicKeyJwk: null,
                        privacyGroups: 'everyone',
                        isOnline: false,
                      },
                      c.chat_id || '',
                      c.call_type
                    )
                  }
                  className="min-h-[44px] min-w-[44px] rounded-xl bg-[#0D5C54]/10 text-[#0D5C54] dark:bg-[#1F9D8B]/15 dark:text-[#1F9D8B] flex items-center justify-center"
                >
                  {c.call_type === 'video' ? <Video className="w-4 h-4" /> : <Phone className="w-4 h-4" />}
                </button>
              </div>
            );
          })}
        </div>
      )}
    </div>
  );
};
