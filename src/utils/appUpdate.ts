import { Capacitor } from '@capacitor/core';
import { App as CapacitorApp } from '@capacitor/app';
import { Browser } from '@capacitor/browser';
import { apiRequest, resolveApiUrl } from './api';

export interface LatestAppVersion {
  versionCode: number;
  versionName: string;
  apkUrl: string;
  mandatory: boolean;
  minSupportedVersionCode: number;
  publishedAt: string;
  releaseNotes: { ar: string[]; en: string[] };
}

export interface InstalledAppVersion {
  versionCode: number;
  versionName: string;
}

export interface AppUpdateCheckResult {
  installed: InstalledAppVersion;
  latest: LatestAppVersion;
  updateAvailable: boolean;
  mandatory: boolean;
}

const DISMISSED_VERSION_KEY = 'thuraya_update_dismissed_version_code';
export const APP_UPDATE_CHECK_EVENT = 'thuraya:check-app-update';
export const APP_UPDATE_SHOW_EVENT = 'thuraya:show-app-update';

export function isNativeAndroidApp(): boolean {
  try {
    return Capacitor.isNativePlatform() && Capacitor.getPlatform() === 'android';
  } catch {
    return false;
  }
}

export async function getInstalledAppVersion(): Promise<InstalledAppVersion | null> {
  if (!isNativeAndroidApp()) return null;
  try {
    const info = await CapacitorApp.getInfo();
    const versionCode = Number.parseInt(String(info.build || ''), 10);
    return {
      versionCode: Number.isFinite(versionCode) ? versionCode : 0,
      versionName: String(info.version || ''),
    };
  } catch {
    return null;
  }
}

export async function fetchLatestAppVersion(): Promise<LatestAppVersion> {
  const res = await apiRequest<LatestAppVersion>('/api/app/latest');
  return {
    versionCode: Number(res.versionCode || 0),
    versionName: String(res.versionName || ''),
    apkUrl: String(res.apkUrl || '/al-thuraya.apk'),
    mandatory: res.mandatory === true,
    minSupportedVersionCode: Number(res.minSupportedVersionCode || 1),
    publishedAt: String(res.publishedAt || ''),
    releaseNotes: {
      ar: Array.isArray(res.releaseNotes?.ar) ? res.releaseNotes.ar.map(String) : [],
      en: Array.isArray(res.releaseNotes?.en) ? res.releaseNotes.en.map(String) : [],
    },
  };
}

export function isUpdateDismissed(versionCode: number): boolean {
  try {
    return Number(localStorage.getItem(DISMISSED_VERSION_KEY) || 0) === versionCode;
  } catch {
    return false;
  }
}

export function dismissAppUpdate(versionCode: number): void {
  try {
    localStorage.setItem(DISMISSED_VERSION_KEY, String(versionCode));
  } catch {
    // Storage may be unavailable; the prompt will simply reappear next launch.
  }
}

export async function checkForAndroidUpdate(force = false): Promise<AppUpdateCheckResult | null> {
  if (!isNativeAndroidApp()) return null;
  const installed = await getInstalledAppVersion();
  if (!installed) return null;
  const latest = await fetchLatestAppVersion();
  if (!latest.versionCode) return null;
  const mandatory = latest.mandatory || installed.versionCode < latest.minSupportedVersionCode;
  const updateAvailable = latest.versionCode > installed.versionCode;
  const suppressed = !force && !mandatory && isUpdateDismissed(latest.versionCode);
  return {
    installed,
    latest,
    updateAvailable: updateAvailable && !suppressed,
    mandatory: mandatory && updateAvailable,
  };
}

export async function openAppUpdateDownload(latest: LatestAppVersion): Promise<void> {
  const url = resolveApiUrl(latest.apkUrl);
  try {
    await Browser.open({ url, windowName: '_blank' });
  } catch {
    window.open(url, '_blank', 'noopener,noreferrer');
  }
}
