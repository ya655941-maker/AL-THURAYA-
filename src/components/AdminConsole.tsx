import React, { useEffect, useRef, useState } from 'react';
import { Activity, Ban, CheckCircle, Download, ShieldAlert, Upload, Users } from 'lucide-react';
import type { Language } from '../types';
import { apiRequest, getAuthToken, resolveApiUrl } from '../utils/api';

interface AdminStats {
  usersCount: number;
  messagesCount: number;
  callsCount: number;
  openReportsCount: number;
  activeWsConnections: number;
  avgResponseMs: number;
}

export const AdminConsole: React.FC<{ lang: Language }> = ({ lang }) => {
  const [stats, setStats] = useState<AdminStats | null>(null);
  const [users, setUsers] = useState<Array<Record<string, unknown>>>([]);
  const [reports, setReports] = useState<Array<Record<string, unknown>>>([]);
  const [errorLogs, setErrorLogs] = useState<Array<Record<string, unknown>>>([]);
  const [auditLogs, setAuditLogs] = useState<Array<Record<string, unknown>>>([]);
  const [msg, setMsg] = useState<string | null>(null);
  const restoreFileRef = useRef<HTMLInputElement | null>(null);

  const loadAll = async () => {
    const [ov, us, rep] = await Promise.all([
      apiRequest<{ stats: AdminStats; errorLogs: Array<Record<string, unknown>>; auditLogs: Array<Record<string, unknown>> }>(
        '/api/admin/overview'
      ),
      apiRequest<{ users: Array<Record<string, unknown>> }>('/api/admin/users'),
      apiRequest<{ reports: Array<Record<string, unknown>> }>('/api/admin/reports'),
    ]);
    setStats(ov.stats);
    setErrorLogs(ov.errorLogs);
    setAuditLogs(ov.auditLogs);
    setUsers(us.users);
    setReports(rep.reports);
  };

  useEffect(() => {
    loadAll().catch(() => {});
  }, []);

  const handleToggleBan = async (id: string, currentlyBanned: boolean) => {
    await apiRequest(`/api/admin/users/${id}`, {
      method: 'PATCH',
      body: { isBanned: !currentlyBanned },
    });
    await loadAll();
  };

  const handleResolveReport = async (id: string) => {
    await apiRequest(`/api/admin/reports/${id}`, {
      method: 'PATCH',
      body: { status: 'resolved' },
    });
    await loadAll();
  };

  const handleDownloadBackup = async () => {
    try {
      const token = getAuthToken();
      const headers: Record<string, string> = { 'X-Requested-With': 'XMLHttpRequest' };
      if (token) headers['Authorization'] = `Bearer ${token}`;
      const resp = await fetch(resolveApiUrl('/api/admin/backup'), {
        headers,
        credentials: 'include',
      });
      if (!resp.ok) throw new Error(`HTTP ${resp.status}`);
      const blob = await resp.blob();
      const url = URL.createObjectURL(blob);
      const a = document.createElement('a');
      a.href = url;
      a.download = `al-thuraya-backup-${new Date().toISOString().slice(0, 10)}.json`;
      document.body.appendChild(a);
      a.click();
      a.remove();
      setTimeout(() => URL.revokeObjectURL(url), 5000);
    } catch (err) {
      setMsg((err as Error).message);
    }
  };

  const handleRestoreFile = async (e: React.ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    e.target.value = '';
    if (!file) return;
    try {
      const text = await file.text();
      const parsed = JSON.parse(text);
      await apiRequest('/api/admin/restore', { method: 'POST', body: parsed });
      setMsg(lang === 'ar' ? 'تمت استعادة النسخة الاحتياطية بنجاح' : 'Backup restored successfully');
      await loadAll();
    } catch (err) {
      setMsg((err as Error).message);
    }
  };

  return (
    <div className="flex-1 overflow-y-auto p-4 sm:p-8 max-w-6xl mx-auto w-full space-y-6 pb-24">
      <div className="flex items-center justify-between gap-4 flex-wrap">
        <div>
          <h2 className="text-2xl font-bold text-slate-900 dark:text-white">
            {lang === 'ar' ? 'لوحة الإدارة والمراقبة' : 'Admin & Operations Console'}
          </h2>
          <p className="text-sm text-slate-500">
            {lang === 'ar'
              ? 'إدارة المستخدمين والإبلاغات ومراقبة الأداء والنسخ الاحتياطي'
              : 'User governance, abuse reports, performance logs, and database backup/restore'}
          </p>
        </div>
        <div className="flex items-center gap-2 flex-wrap">
          <button
            type="button"
            onClick={handleDownloadBackup}
            className="min-h-[42px] px-4 rounded-xl bg-[#0D5C54] text-white text-xs font-medium flex items-center gap-2"
          >
            <Download className="w-4 h-4" />
            <span>{lang === 'ar' ? 'تنزيل نسخة احتياطية' : 'Download Backup'}</span>
          </button>
          <button
            type="button"
            onClick={() => restoreFileRef.current?.click()}
            className="min-h-[42px] px-4 rounded-xl border border-slate-300 dark:border-slate-700 text-xs font-medium flex items-center gap-2"
          >
            <Upload className="w-4 h-4" />
            <span>{lang === 'ar' ? 'استعادة نسخة' : 'Restore Backup'}</span>
          </button>
          <input ref={restoreFileRef} type="file" accept="application/json" className="hidden" onChange={handleRestoreFile} />
        </div>
      </div>

      {msg && (
        <div className="p-3 rounded-xl bg-emerald-50 dark:bg-emerald-950/40 border border-emerald-200 dark:border-emerald-800 text-xs">
          {msg}
        </div>
      )}

      {/* KPI Strip */}
      {stats && (
        <div className="grid grid-cols-2 sm:grid-cols-3 lg:grid-cols-6 gap-3">
          {[
            [lang === 'ar' ? 'المستخدمون' : 'Users', stats.usersCount],
            [lang === 'ar' ? 'الرسائل' : 'Messages', stats.messagesCount],
            [lang === 'ar' ? 'المكالمات' : 'Calls', stats.callsCount],
            [lang === 'ar' ? 'بلاغات مفتوحة' : 'Open Reports', stats.openReportsCount],
            [lang === 'ar' ? 'اتصالات WebSocket' : 'Active WS', stats.activeWsConnections],
            [lang === 'ar' ? 'متوسط الاستجابة' : 'Avg Latency', `${stats.avgResponseMs}ms`],
          ].map(([label, val]) => (
            <div
              key={String(label)}
              className="rounded-xl bg-white dark:bg-[#121B20] border border-slate-200 dark:border-slate-800 p-4"
            >
              <div className="text-xs text-slate-500">{label}</div>
              <div className="text-xl font-bold font-mono-tabular mt-1">{val}</div>
            </div>
          ))}
        </div>
      )}

      {/* Users Table */}
      <section className="rounded-2xl bg-white dark:bg-[#121B20] border border-slate-200 dark:border-slate-800 overflow-hidden">
        <div className="px-5 py-4 border-b border-slate-200 dark:border-slate-800 flex items-center gap-2">
          <Users className="w-4 h-4 text-[#0D5C54]" />
          <h3 className="font-bold text-sm">{lang === 'ar' ? 'المستخدمون المسجلون (مع عزل PIN)' : 'Registered Users (PIN Isolated)'}</h3>
        </div>
        <div className="overflow-x-auto">
          <table className="w-full text-sm text-start">
            <thead className="bg-slate-50 dark:bg-[#0B1114] text-xs text-slate-500">
              <tr>
                <th className="px-4 py-3 text-start">{lang === 'ar' ? 'الاسم' : 'Name'}</th>
                <th className="px-4 py-3 text-start">{lang === 'ar' ? 'الهاتف' : 'Phone'}</th>
                <th className="px-4 py-3 text-start">{lang === 'ar' ? 'الدور' : 'Role'}</th>
                <th className="px-4 py-3 text-start">2FA</th>
                <th className="px-4 py-3 text-start">{lang === 'ar' ? 'الإجراء' : 'Action'}</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-slate-100 dark:divide-slate-800">
              {users.map((u) => {
                const banned = Number(u.is_banned) === 1;
                return (
                  <tr key={String(u.id)} className="hover:bg-slate-50 dark:hover:bg-slate-800/40">
                    <td className="px-4 py-3 font-medium">{String(u.display_name)}</td>
                    <td className="px-4 py-3 font-mono-tabular text-xs" dir="ltr">
                      {String(u.phone)}
                    </td>
                    <td className="px-4 py-3 text-xs">{String(u.role)}</td>
                    <td className="px-4 py-3 text-xs">
                      {Number(u.two_fa_enabled) === 1 && Number(u.totp_enabled) === 1
                        ? 'PIN + Google 2FA'
                        : Number(u.totp_enabled) === 1
                          ? 'Google 2FA'
                          : Number(u.two_fa_enabled) === 1
                            ? 'PIN'
                            : 'Off'}
                    </td>
                    <td className="px-4 py-3">
                      <button
                        type="button"
                        onClick={() => handleToggleBan(String(u.id), banned)}
                        className={`text-xs font-medium px-2.5 py-1 rounded-lg ${
                          banned ? 'bg-emerald-500/15 text-emerald-600' : 'bg-red-500/10 text-red-600'
                        }`}
                      >
                        <Ban className="w-3 h-3 inline me-1" />
                        {banned ? (lang === 'ar' ? 'إلغاء الحظر' : 'Unban') : lang === 'ar' ? 'حظر' : 'Ban'}
                      </button>
                    </td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        </div>
      </section>

      {/* Reports & Monitoring */}
      <div className="grid grid-cols-1 lg:grid-cols-2 gap-6">
        <section className="rounded-2xl bg-white dark:bg-[#121B20] border border-slate-200 dark:border-slate-800 p-5 space-y-3">
          <div className="flex items-center gap-2 font-bold text-sm">
            <ShieldAlert className="w-4 h-4 text-amber-500" />
            <span>{lang === 'ar' ? 'الإبلاغات' : 'Abuse Reports'}</span>
          </div>
          {reports.length === 0 ? (
            <p className="text-xs text-slate-500">{lang === 'ar' ? 'لا توجد بلاغات' : 'No reports'}</p>
          ) : (
            <div className="divide-y divide-slate-100 dark:divide-slate-800">
              {reports.map((r) => (
                <div key={String(r.id)} className="py-3 flex items-center justify-between gap-3 text-xs">
                  <div>
                    <div className="font-semibold">
                      {String(r.reporter_name)} → {String(r.reported_name)}
                    </div>
                    <div className="text-slate-500">{String(r.reason)}</div>
                  </div>
                  {r.status === 'open' ? (
                    <button
                      type="button"
                      onClick={() => handleResolveReport(String(r.id))}
                      className="px-3 py-1.5 rounded-lg bg-[#0D5C54] text-white font-medium shrink-0"
                    >
                      {lang === 'ar' ? 'إغلاق البلاغ' : 'Resolve'}
                    </button>
                  ) : (
                    <span className="text-emerald-600 flex items-center gap-1">
                      <CheckCircle className="w-3.5 h-3.5" />
                      {String(r.status)}
                    </span>
                  )}
                </div>
              ))}
            </div>
          )}
        </section>

        <section className="rounded-2xl bg-white dark:bg-[#121B20] border border-slate-200 dark:border-slate-800 p-5 space-y-3">
          <div className="flex items-center gap-2 font-bold text-sm">
            <Activity className="w-4 h-4 text-[#0D5C54]" />
            <span>{lang === 'ar' ? 'سجل الأمان والأخطاء' : 'Security Audit & Error Logs'}</span>
          </div>
          <div className="max-h-64 overflow-y-auto space-y-2 text-xs font-mono-tabular">
            {auditLogs.map((a) => (
              <div key={String(a.id)} className="flex items-center justify-between gap-2 py-1 border-b border-slate-100 dark:border-slate-800/60">
                <span className="truncate">{String(a.event)} · {String(a.detail)}</span>
                <span className="text-slate-400 shrink-0">
                  {new Date(Number(a.created_at)).toLocaleTimeString()}
                </span>
              </div>
            ))}
            {errorLogs.map((e) => (
              <div key={String(e.id)} className="flex items-center justify-between gap-2 py-1 text-red-500">
                <span>
                  {String(e.method)} {String(e.route)} ({String(e.status_code)})
                </span>
                <span>{String(e.duration_ms)}ms</span>
              </div>
            ))}
          </div>
        </section>
      </div>
    </div>
  );
};
