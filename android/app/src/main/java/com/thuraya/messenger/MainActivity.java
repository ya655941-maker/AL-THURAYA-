package com.thuraya.messenger;

import android.Manifest;
import android.content.pm.PackageManager;
import android.os.Build;
import android.os.Bundle;
import android.webkit.CookieManager;
import android.webkit.JavascriptInterface;
import android.webkit.WebView;
import androidx.biometric.BiometricManager;
import androidx.biometric.BiometricPrompt;
import androidx.core.app.ActivityCompat;
import androidx.core.content.ContextCompat;
import com.getcapacitor.BridgeActivity;
import android.app.Notification;
import android.app.NotificationManager;
import android.content.Intent;
import android.media.AudioManager;
import android.net.Uri;
import android.os.PowerManager;
import android.provider.Settings;
import androidx.core.app.NotificationCompat;
import org.json.JSONObject;

public class MainActivity extends BridgeActivity {
    private boolean biometricBridgeAttached = false;
    private boolean mediaBridgeAttached = false;
    private static MainActivity current;

    static void evaluateJs(String js) {
        MainActivity activity = current;
        if (activity == null || activity.bridge == null || activity.bridge.getWebView() == null) return;
        activity.runOnUiThread(() -> {
            try {
                activity.bridge.getWebView().evaluateJavascript(js, null);
            } catch (Throwable ignored) {
                // WebView gone; the JS side re-reads state on next resume.
            }
        });
    }

    private void enableWebViewCookiesAndBridge() {
        CookieManager cookieManager = CookieManager.getInstance();
        cookieManager.setAcceptCookie(true);
        if (this.bridge != null) {
            WebView webView = this.bridge.getWebView();
            if (webView != null) {
                cookieManager.setAcceptThirdPartyCookies(webView, true);
                if (!biometricBridgeAttached) {
                    webView.addJavascriptInterface(new BiometricJsBridge(), "ThurayaBiometric");
                    biometricBridgeAttached = true;
                }
                if (!mediaBridgeAttached) {
                    webView.addJavascriptInterface(new MediaPermissionBridge(), "ThurayaMedia");
                    mediaBridgeAttached = true;
                }
            }
        }
    }

    private void dispatchBiometricResult(boolean success) {
        runOnUiThread(() -> {
            if (this.bridge != null && this.bridge.getWebView() != null) {
                this.bridge.getWebView().evaluateJavascript(
                    "window.__thurayaResolveBiometric && window.__thurayaResolveBiometric(" + success + ");",
                    null
                );
            }
        });
    }

    private class BiometricJsBridge {
        @JavascriptInterface
        public boolean isAvailable() {
            return BiometricManager.from(MainActivity.this)
                .canAuthenticate(BiometricManager.Authenticators.BIOMETRIC_WEAK)
                == BiometricManager.BIOMETRIC_SUCCESS;
        }

        @JavascriptInterface
        public void authenticate() {
            runOnUiThread(() -> {
                BiometricPrompt prompt = new BiometricPrompt(
                    MainActivity.this,
                    ContextCompat.getMainExecutor(MainActivity.this),
                    new BiometricPrompt.AuthenticationCallback() {
                        @Override
                        public void onAuthenticationSucceeded(BiometricPrompt.AuthenticationResult result) {
                            dispatchBiometricResult(true);
                        }

                        @Override
                        public void onAuthenticationError(int errorCode, CharSequence errString) {
                            dispatchBiometricResult(false);
                        }

                        @Override
                        public void onAuthenticationFailed() {
                            // Keep the native prompt open for another biometric attempt.
                        }
                    }
                );
                BiometricPrompt.PromptInfo info = new BiometricPrompt.PromptInfo.Builder()
                    .setTitle("فتح تطبيق الثريا")
                    .setSubtitle("تحقق من هويتك باستخدام بصمة الجهاز")
                    .setNegativeButtonText("إلغاء")
                    .setAllowedAuthenticators(BiometricManager.Authenticators.BIOMETRIC_WEAK)
                    .build();
                prompt.authenticate(info);
            });
        }
    }

    private void applyAudioRoute(String route) {
        try {
            AudioManager am = (AudioManager) getSystemService(AUDIO_SERVICE);
            if (am == null) return;
            boolean speaker = "speaker".equals(route);
            boolean bluetooth = "bluetooth".equals(route);
            am.setMode(AudioManager.MODE_IN_COMMUNICATION);
            if (bluetooth) {
                try {
                    am.startBluetoothSco();
                    am.setBluetoothScoOn(true);
                } catch (Throwable ignored) {
                }
                try {
                    am.setSpeakerphoneOn(false);
                } catch (Throwable ignored) {
                }
            } else {
                try {
                    am.setBluetoothScoOn(false);
                } catch (Throwable ignored) {
                }
                try {
                    am.stopBluetoothSco();
                } catch (Throwable ignored) {
                }
                try {
                    am.setSpeakerphoneOn(speaker);
                } catch (Throwable ignored) {
                }
            }
        } catch (Throwable ignored) {
            // Routing changes are best-effort; WebRTC keeps working regardless.
        }
    }

    private void dispatchNotificationPermissionResult(boolean granted) {
        runOnUiThread(() -> {
            if (this.bridge != null && this.bridge.getWebView() != null) {
                this.bridge.getWebView().evaluateJavascript(
                    "window.__thurayaNotificationPermission && window.__thurayaNotificationPermission(" + granted + ");",
                    null);
            }
        });
    }

    private boolean hasMediaPermissions(boolean needCamera) {
        boolean audioGranted = ContextCompat.checkSelfPermission(this, Manifest.permission.RECORD_AUDIO)
            == PackageManager.PERMISSION_GRANTED;
        boolean cameraGranted = !needCamera || ContextCompat.checkSelfPermission(this, Manifest.permission.CAMERA)
            == PackageManager.PERMISSION_GRANTED;
        return audioGranted && cameraGranted;
    }

    private void dispatchMediaPermissionResult(boolean granted) {
        runOnUiThread(() -> {
            if (this.bridge != null && this.bridge.getWebView() != null) {
                this.bridge.getWebView().evaluateJavascript(
                    "window.__thurayaResolveMediaPermission && window.__thurayaResolveMediaPermission(" + granted + ");",
                    null
                );
            }
        });
    }

    // Lets the WebView request RECORD_AUDIO/CAMERA at call time (Android
    // normally requires a runtime grant before getUserMedia succeeds).
    private class MediaPermissionBridge {
        @JavascriptInterface
        public boolean hasPermissions(boolean needCamera) {
            return hasMediaPermissions(needCamera);
        }

        @JavascriptInterface
        public void requestPermissions(boolean needCamera) {
            runOnUiThread(() -> {
                java.util.List<String> pending = new java.util.ArrayList<>();
                if (ContextCompat.checkSelfPermission(MainActivity.this, Manifest.permission.RECORD_AUDIO)
                    != PackageManager.PERMISSION_GRANTED) {
                    pending.add(Manifest.permission.RECORD_AUDIO);
                }
                if (needCamera && ContextCompat.checkSelfPermission(MainActivity.this, Manifest.permission.CAMERA)
                    != PackageManager.PERMISSION_GRANTED) {
                    pending.add(Manifest.permission.CAMERA);
                }
                if (pending.isEmpty()) {
                    dispatchMediaPermissionResult(true);
                    return;
                }
                ActivityCompat.requestPermissions(
                    MainActivity.this,
                    pending.toArray(new String[0]),
                    1002
                );
            });
        }

        @JavascriptInterface
        public String getRingerMode() {
            try {
                AudioManager am = (AudioManager) MainActivity.this.getSystemService(AUDIO_SERVICE);
                if (am == null) return "normal";
                int mode = am.getRingerMode();
                if (mode == AudioManager.RINGER_MODE_SILENT) return "silent";
                if (mode == AudioManager.RINGER_MODE_VIBRATE) return "vibrate";
                return "normal";
            } catch (Throwable ignored) {
                return "normal";
            }
        }

        @JavascriptInterface
        public void setAudioRoute(String route) {
            MainActivity.this.runOnUiThread(() -> applyAudioRoute(route));
        }

        @JavascriptInterface
        public String getAudioRouteState() {
            try {
                AudioManager am = (AudioManager) MainActivity.this.getSystemService(AUDIO_SERVICE);
                JSONObject state = new JSONObject();
                state.put("bluetoothAvailable", MainActivity.this.getPackageManager().hasSystemFeature(PackageManager.FEATURE_BLUETOOTH));
                state.put("bluetoothConnected", am != null && am.isBluetoothScoOn());
                state.put("speakerOn", am != null && am.isSpeakerphoneOn());
                return state.toString();
            } catch (Throwable ignored) {
                return "{}";
            }
        }

        @JavascriptInterface
        public void startCallNotification(String callerName, boolean isVideo) {
            MainActivity.this.runOnUiThread(() -> {
                try {
                    NativeState.ensureChannels(MainActivity.this);
                    Intent open = new Intent(MainActivity.this, MainActivity.class);
                    open.setFlags(Intent.FLAG_ACTIVITY_NEW_TASK | Intent.FLAG_ACTIVITY_CLEAR_TOP | Intent.FLAG_ACTIVITY_SINGLE_TOP);
                    android.app.PendingIntent pi = android.app.PendingIntent.getActivity(
                        MainActivity.this, 4601, open,
                        android.app.PendingIntent.FLAG_UPDATE_CURRENT | android.app.PendingIntent.FLAG_IMMUTABLE);
                    Notification notification = new NotificationCompat.Builder(MainActivity.this, NativeState.CHANNEL_ONGOING)
                        .setSmallIcon(R.drawable.ic_stat_thuraya)
                        .setContentTitle(callerName == null || callerName.isEmpty() ? "الثريا" : callerName)
                        .setContentText(isVideo ? "مكالمة فيديو جارية…" : "مكالمة صوتية جارية…")
                        .setOngoing(true)
                        .setSilent(true)
                        .setCategory(NotificationCompat.CATEGORY_CALL)
                        .setContentIntent(pi)
                        .build();
                    NotificationManager nm = (NotificationManager) MainActivity.this.getSystemService(NOTIFICATION_SERVICE);
                    if (nm != null) nm.notify(NativeState.NOTIF_ONGOING, notification);
                } catch (Throwable ignored) {
                    // Ongoing call notification is best-effort polish.
                }
            });
        }

        @JavascriptInterface
        public void stopCallNotification() {
            try {
                NotificationManager nm = (NotificationManager) MainActivity.this.getSystemService(NOTIFICATION_SERVICE);
                if (nm != null) nm.cancel(NativeState.NOTIF_ONGOING);
            } catch (Throwable ignored) {
                // ignore
            }
        }

        @JavascriptInterface
        public void setSessionToken(String token) {
            NativeState.setAuthToken(MainActivity.this, token);
        }

        @JavascriptInterface
        public void clearSessionToken() {
            NativeState.setAuthToken(MainActivity.this, null);
        }

        @JavascriptInterface
        public String consumeNativeTarget() {
            return NativeState.consumePendingTarget(MainActivity.this);
        }

        @JavascriptInterface
        public String getNativePushToken() {
            return NativeState.getFcmToken(MainActivity.this);
        }

        @JavascriptInterface
        public boolean isIgnoringBatteryOptimizations() {
            try {
                PowerManager pm = (PowerManager) MainActivity.this.getSystemService(POWER_SERVICE);
                return pm != null && pm.isIgnoringBatteryOptimizations(MainActivity.this.getPackageName());
            } catch (Throwable ignored) {
                return false;
            }
        }

        @JavascriptInterface
        public void requestIgnoreBatteryOptimizations() {
            MainActivity.this.runOnUiThread(() -> {
                try {
                    Intent intent = new Intent(Settings.ACTION_REQUEST_IGNORE_BATTERY_OPTIMIZATIONS);
                    intent.setData(Uri.parse("package:" + MainActivity.this.getPackageName()));
                    intent.addFlags(Intent.FLAG_ACTIVITY_NEW_TASK);
                    MainActivity.this.startActivity(intent);
                    return;
                } catch (Throwable ignored) {
                    // fall through to the settings list
                }
                try {
                    MainActivity.this.startActivity(new Intent(Settings.ACTION_IGNORE_BATTERY_OPTIMIZATION_SETTINGS));
                } catch (Throwable ignored2) {
                    // ignore
                }
            });
        }

        @JavascriptInterface
        public boolean canUseFullScreenIntent() {
            return NativeState.canUseFullScreenIntent(MainActivity.this);
        }

        @JavascriptInterface
        public void openFullScreenIntentSettings() {
            MainActivity.this.runOnUiThread(() -> {
                try {
                    if (Build.VERSION.SDK_INT >= 34) {
                        Intent intent = new Intent(Settings.ACTION_MANAGE_APP_USE_FULL_SCREEN_INTENT);
                        intent.setData(Uri.parse("package:" + MainActivity.this.getPackageName()));
                        MainActivity.this.startActivity(intent);
                        return;
                    }
                } catch (Throwable ignored) {
                    // fall through to notification settings
                }
                try {
                    Intent intent = new Intent(Settings.ACTION_APP_NOTIFICATION_SETTINGS);
                    intent.putExtra(Settings.EXTRA_APP_PACKAGE, MainActivity.this.getPackageName());
                    MainActivity.this.startActivity(intent);
                } catch (Throwable ignored) {
                    // ignore
                }
            });
        }

        @JavascriptInterface
        public void requestNotificationPermission() {
            MainActivity.this.runOnUiThread(() -> {
                if (Build.VERSION.SDK_INT >= 33
                    && ContextCompat.checkSelfPermission(MainActivity.this, Manifest.permission.POST_NOTIFICATIONS)
                        != PackageManager.PERMISSION_GRANTED) {
                    ActivityCompat.requestPermissions(
                        MainActivity.this, new String[] { Manifest.permission.POST_NOTIFICATIONS }, 1003);
                } else {
                    dispatchNotificationPermissionResult(true);
                }
            });
        }

    }

    @Override
    public void onRequestPermissionsResult(int requestCode, String[] permissions, int[] grantResults) {
        super.onRequestPermissionsResult(requestCode, permissions, grantResults);
        if (requestCode == 1003) {
            boolean granted = grantResults.length > 0 && grantResults[0] == PackageManager.PERMISSION_GRANTED;
            dispatchNotificationPermissionResult(granted);
            return;
        }
        if (requestCode == 1002) {
            boolean cameraRequested = false;
            boolean cameraGranted = true;
            boolean audioGranted = false;
            for (int i = 0; i < permissions.length; i++) {
                boolean granted = grantResults.length > i && grantResults[i] == PackageManager.PERMISSION_GRANTED;
                if (Manifest.permission.CAMERA.equals(permissions[i])) {
                    cameraRequested = true;
                    cameraGranted = granted;
                } else if (Manifest.permission.RECORD_AUDIO.equals(permissions[i])) {
                    audioGranted = granted;
                }
            }
            dispatchMediaPermissionResult(audioGranted && (!cameraRequested || cameraGranted));
        }
    }

    @Override
    public void onCreate(Bundle savedInstanceState) {
        super.onCreate(savedInstanceState);
        current = this;
        NativeState.ensureChannels(this);
        recordIntentTarget(getIntent());
        enableWebViewCookiesAndBridge();
        // POST_NOTIFICATIONS is requested progressively from JS after login
        // (ThurayaMedia.requestNotificationPermission), not at cold start.
    }

    @Override
    protected void onNewIntent(Intent intent) {
        super.onNewIntent(intent);
        setIntent(intent);
        NativeState.setForeground(true);
        recordIntentTarget(intent);
        NativeState.dispatchToJs("window.__thurayaNativeResume && window.__thurayaNativeResume();");
    }

    private void recordIntentTarget(Intent intent) {
        if (intent == null) return;
        String type = intent.getStringExtra("targetType");
        if (type == null) return;
        String kind = "call".equals(type) ? "call-answer" : type;
        NativeState.setPendingTarget(
            this,
            NativeState.targetJson(kind, intent.getStringExtra("chatId"), intent.getStringExtra("callId")));
    }

    @Override
    public void onStart() {
        super.onStart();
        enableWebViewCookiesAndBridge();
    }

    // Route the physical Android Back button through the WebView history first.
    // ChatWorkspace adds a history entry while a conversation is open; popping it
    // dispatches popstate and returns to the chat list instead of closing the app.
    @Override
    public void onBackPressed() {
        if (this.bridge != null && this.bridge.getWebView() != null
            && this.bridge.getWebView().canGoBack()) {
            this.bridge.getWebView().goBack();
            return;
        }
        super.onBackPressed();
    }

    @Override
    public void onResume() {
        super.onResume();
        NativeState.setForeground(true);
        NativeState.dispatchToJs("window.__thurayaNativeResume && window.__thurayaNativeResume();");
    }

    @Override
    public void onPause() {
        NativeState.setForeground(false);
        CookieManager.getInstance().flush();
        super.onPause();
    }

    @Override
    public void onDestroy() {
        if (current == this) current = null;
        super.onDestroy();
    }
}
