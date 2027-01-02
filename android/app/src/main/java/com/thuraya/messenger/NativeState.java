package com.thuraya.messenger;

import android.app.NotificationChannel;
import android.app.NotificationManager;
import android.content.Context;
import android.content.Intent;
import android.content.SharedPreferences;
import android.media.AudioAttributes;
import android.net.Uri;
import android.os.Build;
import org.json.JSONObject;
import java.io.OutputStream;
import java.net.HttpURLConnection;
import java.net.URL;
import java.net.URLEncoder;
import java.nio.charset.StandardCharsets;

/**
 * Shared native state for push and calls: notification channels, the pending
 * navigation target produced by taps/lock-screen actions (consumed by the
 * WebView via the ThurayaMedia bridge), the FCM token, the session token used
 * for lock-screen call declines, and foreground tracking for FCM routing.
 */
final class NativeState {
    static final String PREFS = "thuraya_native";
    static final String KEY_AUTH = "auth_token";
    static final String KEY_FCM = "fcm_token";
    static final String KEY_TARGET = "pending_target";

    static final String ACTION_ANSWER = "com.thuraya.messenger.CALL_ANSWER";
    static final String ACTION_DECLINE = "com.thuraya.messenger.CALL_DECLINE";

    static final String CHANNEL_MESSAGES = "thuraya_messages_v2";
    static final String CHANNEL_CALLS = "thuraya_calls_v2";
    static final String CHANNEL_ONGOING = "thuraya_call_ongoing";

    static final int NOTIF_CALL = 4201;
    static final int NOTIF_ONGOING = 4202;

    static final String SERVER_ORIGIN = "https://thuraya.vornixhost.com";

    private static volatile boolean foreground = false;

    private NativeState() {
    }

    static boolean isForeground() {
        return foreground;
    }

    static void setForeground(boolean value) {
        foreground = value;
    }

    static SharedPreferences prefs(Context ctx) {
        return ctx.getApplicationContext().getSharedPreferences(PREFS, Context.MODE_PRIVATE);
    }

    static void setAuthToken(Context ctx, String token) {
        SharedPreferences.Editor e = prefs(ctx).edit();
        if (token == null || token.isEmpty()) e.remove(KEY_AUTH);
        else e.putString(KEY_AUTH, token);
        e.apply();
    }

    static String getAuthToken(Context ctx) {
        String v = prefs(ctx).getString(KEY_AUTH, "");
        return v == null ? "" : v;
    }

    static void setFcmToken(Context ctx, String token) {
        if (token != null && !token.isEmpty()) prefs(ctx).edit().putString(KEY_FCM, token).apply();
    }

    static String getFcmToken(Context ctx) {
        String v = prefs(ctx).getString(KEY_FCM, "");
        return v == null ? "" : v;
    }

    static void setPendingTarget(Context ctx, String json) {
        if (json == null || json.isEmpty()) return;
        prefs(ctx).edit().putString(KEY_TARGET, json).apply();
    }

    static String consumePendingTarget(Context ctx) {
        SharedPreferences p = prefs(ctx);
        String v = p.getString(KEY_TARGET, "");
        if (v != null && !v.isEmpty()) p.edit().remove(KEY_TARGET).apply();
        return v == null ? "" : v;
    }

    static String targetJson(String kind, String chatId, String callId) {
        try {
            JSONObject o = new JSONObject();
            o.put("kind", kind);
            if (chatId != null && !chatId.isEmpty()) o.put("chatId", chatId);
            if (callId != null && !callId.isEmpty()) o.put("callId", callId);
            return o.toString();
        } catch (Throwable ignored) {
            return "";
        }
    }

    static void dispatchToJs(String js) {
        MainActivity.evaluateJs(js);
    }

    static void ensureChannels(Context ctx) {
        try {
            NotificationManager nm = (NotificationManager) ctx.getSystemService(Context.NOTIFICATION_SERVICE);
            if (nm == null) return;

            NotificationChannel messages = new NotificationChannel(
                CHANNEL_MESSAGES, "الرسائل", NotificationManager.IMPORTANCE_HIGH);
            messages.setDescription("رسائل جديدة");
            messages.enableVibration(true);
            setChannelSound(ctx, messages, "thuraya_alert", AudioAttributes.USAGE_NOTIFICATION);

            NotificationChannel calls = new NotificationChannel(
                CHANNEL_CALLS, "المكالمات", NotificationManager.IMPORTANCE_MAX);
            calls.setDescription("المكالمات الواردة");
            calls.enableVibration(true);
            calls.setLockscreenVisibility(android.app.Notification.VISIBILITY_PUBLIC);
            setChannelSound(ctx, calls, "thuraya_ring", AudioAttributes.USAGE_NOTIFICATION_RINGTONE);

            NotificationChannel ongoing = new NotificationChannel(
                CHANNEL_ONGOING, "مكالمة جارية", NotificationManager.IMPORTANCE_LOW);
            ongoing.setDescription("إشعار المكالمة الحالية");
            ongoing.setSound(null, null);
            ongoing.enableVibration(false);

            nm.createNotificationChannel(messages);
            nm.createNotificationChannel(calls);
            nm.createNotificationChannel(ongoing);
        } catch (Throwable ignored) {
            // Channels are also created from JS; failure here is not fatal.
        }
    }

    private static void setChannelSound(Context ctx, NotificationChannel channel, String rawName, int usage) {
        try {
            int resId = ctx.getResources().getIdentifier(rawName, "raw", ctx.getPackageName());
            if (resId == 0) return;
            Uri uri = Uri.parse("android.resource://" + ctx.getPackageName() + "/" + resId);
            AudioAttributes attrs = new AudioAttributes.Builder()
                .setUsage(usage)
                .setContentType(AudioAttributes.CONTENT_TYPE_SONIFICATION)
                .build();
            channel.setSound(uri, attrs);
        } catch (Throwable ignored) {
            // Fall back to the default channel sound.
        }
    }

    static boolean canUseFullScreenIntent(Context ctx) {
        try {
            if (Build.VERSION.SDK_INT < 34) return true;
            NotificationManager nm = (NotificationManager) ctx.getSystemService(Context.NOTIFICATION_SERVICE);
            return nm != null && nm.canUseFullScreenIntent();
        } catch (Throwable ignored) {
            return false;
        }
    }

    static void cancelCallNotification(Context ctx) {
        try {
            NotificationManager nm = (NotificationManager) ctx.getSystemService(Context.NOTIFICATION_SERVICE);
            if (nm != null) nm.cancel(NOTIF_CALL);
        } catch (Throwable ignored) {
            // ignore
        }
    }

    static void openMainActivity(Context ctx) {
        try {
            Intent open = new Intent(ctx, MainActivity.class);
            open.setFlags(Intent.FLAG_ACTIVITY_NEW_TASK | Intent.FLAG_ACTIVITY_CLEAR_TOP | Intent.FLAG_ACTIVITY_SINGLE_TOP);
            ctx.startActivity(open);
        } catch (Throwable ignored) {
            // Activity launch from background can be blocked; the pending
            // target is still consumed on the next manual open.
        }
    }

    static void handleCallAnswer(Context ctx, String callId, String chatId) {
        cancelCallNotification(ctx);
        IncomingCallActivity.dismissIfShowing();
        setPendingTarget(ctx, targetJson("call-answer", chatId, callId));
        openMainActivity(ctx);
        dispatchToJs("window.__thurayaNativeResume && window.__thurayaNativeResume();");
    }

    static void handleCallDecline(Context ctx, String callId, String chatId) {
        cancelCallNotification(ctx);
        IncomingCallActivity.dismissIfShowing();
        setPendingTarget(ctx, targetJson("call-declined", chatId, callId));
        declineCallRest(ctx, callId);
    }

    static void declineCallRest(final Context ctx, final String callId) {
        if (callId == null || callId.isEmpty()) return;
        new Thread(() -> {
            HttpURLConnection conn = null;
            try {
                String token = getAuthToken(ctx);
                URL url = new URL(SERVER_ORIGIN + "/api/calls/" + URLEncoder.encode(callId, "UTF-8") + "/decline");
                conn = (HttpURLConnection) url.openConnection();
                conn.setRequestMethod("POST");
                conn.setConnectTimeout(8000);
                conn.setReadTimeout(8000);
                conn.setRequestProperty("Content-Type", "application/json");
                if (token != null && !token.isEmpty()) {
                    conn.setRequestProperty("Authorization", "Bearer " + token);
                }
                conn.setDoOutput(true);
                try (OutputStream os = conn.getOutputStream()) {
                    os.write("{}".getBytes(StandardCharsets.UTF_8));
                }
                conn.getResponseCode();
            } catch (Throwable ignored) {
                // Offline or no token: the server-side ring timeout settles it.
            } finally {
                if (conn != null) conn.disconnect();
            }
        }).start();
    }
}
