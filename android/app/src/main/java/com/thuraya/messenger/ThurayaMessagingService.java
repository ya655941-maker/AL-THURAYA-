package com.thuraya.messenger;

import android.app.Notification;
import android.app.NotificationManager;
import android.app.PendingIntent;
import android.content.Intent;
import androidx.core.app.NotificationCompat;
import com.google.firebase.messaging.FirebaseMessagingService;
import com.google.firebase.messaging.RemoteMessage;
import org.json.JSONObject;
import java.util.Map;

/**
 * FCM entry point (replaces the Capacitor push plugin service). Routing:
 * foreground -> forwarded to the WebView; background message -> heads-up
 * notification on the messages channel; background call -> full-screen
 * incoming-call activity when allowed, plus a call notification with
 * answer/decline actions as a reliable fallback.
 */
public class ThurayaMessagingService extends FirebaseMessagingService {

    @Override
    public void onMessageReceived(RemoteMessage message) {
        try {
            NativeState.ensureChannels(this);
            Map<String, String> data = message.getData();
            String type = data.get("type");
            if ("call".equals(type)) {
                handleCall(data, message);
                return;
            }
            if (NativeState.isForeground()) {
                forwardToJs(data);
                return;
            }
            showMessageNotification(data, message);
        } catch (Throwable t) {
            try {
                showMessageNotification(message.getData(), message);
            } catch (Throwable ignored) {
                // Never crash from a push handler.
            }
        }
    }

    @Override
    public void onNewToken(String token) {
        try {
            NativeState.setFcmToken(this, token);
            if (NativeState.isForeground()) {
                NativeState.dispatchToJs(
                    "window.__thurayaPushToken && window.__thurayaPushToken(" + JSONObject.quote(token) + ");");
            }
        } catch (Throwable ignored) {
            // Token is re-read from native storage on next app start.
        }
    }

    private void forwardToJs(Map<String, String> data) {
        try {
            JSONObject obj = new JSONObject();
            for (Map.Entry<String, String> e : data.entrySet()) {
                obj.put(e.getKey(), e.getValue());
            }
            NativeState.dispatchToJs(
                "window.__thurayaPushReceived && window.__thurayaPushReceived(" + obj.toString() + ");");
        } catch (Throwable ignored) {
            // ignore
        }
    }

    private String callerNameOf(Map<String, String> data, RemoteMessage message) {
        String name = data.get("callerName");
        if (name != null && !name.isEmpty()) return name;
        if (message.getNotification() != null && message.getNotification().getTitle() != null) {
            return message.getNotification().getTitle();
        }
        return "الثريا";
    }

    private void handleCall(Map<String, String> data, RemoteMessage message) {
        String callId = data.get("callId");
        String chatId = data.get("chatId");
        String callType = data.get("callType");
        String callerName = callerNameOf(data, message);

        if (NativeState.isForeground()) {
            forwardToJs(data);
            return;
        }

        postCallNotification(callId, chatId, callType, callerName);

        if (NativeState.canUseFullScreenIntent(this)) {
            try {
                Intent call = new Intent(this, IncomingCallActivity.class);
                call.setFlags(Intent.FLAG_ACTIVITY_NEW_TASK | Intent.FLAG_ACTIVITY_CLEAR_TOP);
                call.putExtra("callId", callId);
                call.putExtra("chatId", chatId);
                call.putExtra("callType", callType);
                call.putExtra("callerName", callerName);
                startActivity(call);
            } catch (Throwable ignored) {
                // Fallback: the posted call notification remains tappable.
            }
        }
    }

    private PendingIntent callActionPendingIntent(String action, String callId, String chatId, int requestCode) {
        Intent intent = new Intent(this, CallActionReceiver.class);
        intent.setAction(action);
        intent.putExtra("callId", callId);
        intent.putExtra("chatId", chatId);
        return PendingIntent.getBroadcast(
            this, requestCode, intent, PendingIntent.FLAG_UPDATE_CURRENT | PendingIntent.FLAG_IMMUTABLE);
    }

    private void postCallNotification(String callId, String chatId, String callType, String callerName) {
        try {
            Intent open = new Intent(this, MainActivity.class);
            open.setFlags(Intent.FLAG_ACTIVITY_NEW_TASK | Intent.FLAG_ACTIVITY_CLEAR_TOP | Intent.FLAG_ACTIVITY_SINGLE_TOP);
            open.putExtra("targetType", "call");
            open.putExtra("callId", callId);
            open.putExtra("chatId", chatId);
            PendingIntent openPi = PendingIntent.getActivity(
                this, 4301, open, PendingIntent.FLAG_UPDATE_CURRENT | PendingIntent.FLAG_IMMUTABLE);

            boolean video = "video".equals(callType);
            Notification notification = new NotificationCompat.Builder(this, NativeState.CHANNEL_CALLS)
                .setSmallIcon(R.drawable.ic_stat_thuraya)
                .setContentTitle(callerName)
                .setContentText(video ? "مكالمة فيديو واردة" : "مكالمة صوتية واردة")
                .setCategory(NotificationCompat.CATEGORY_CALL)
                .setPriority(NotificationCompat.PRIORITY_MAX)
                .setVisibility(NotificationCompat.VISIBILITY_PUBLIC)
                .setAutoCancel(false)
                .setOngoing(false)
                .setTimeoutAfter(45000)
                .setContentIntent(openPi)
                .addAction(new NotificationCompat.Action.Builder(
                        R.drawable.ic_stat_thuraya, "رد",
                        callActionPendingIntent(NativeState.ACTION_ANSWER, callId, chatId, 4302))
                    .build())
                .addAction(new NotificationCompat.Action.Builder(
                        R.drawable.ic_stat_thuraya, "رفض",
                        callActionPendingIntent(NativeState.ACTION_DECLINE, callId, chatId, 4303))
                    .build())
                .build();

            NotificationManager nm = (NotificationManager) getSystemService(NOTIFICATION_SERVICE);
            if (nm != null) nm.notify(NativeState.NOTIF_CALL, notification);
        } catch (Throwable ignored) {
            // The full-screen activity (when shown) still handles the call.
        }
    }

    private void showMessageNotification(Map<String, String> data, RemoteMessage message) {
        try {
            String title = "الثريا";
            String body = "";
            if (message.getNotification() != null) {
                if (message.getNotification().getTitle() != null) title = message.getNotification().getTitle();
                if (message.getNotification().getBody() != null) body = message.getNotification().getBody();
            }
            if (data.get("title") != null && !data.get("title").isEmpty()) title = data.get("title");
            if (data.get("body") != null && !data.get("body").isEmpty()) body = data.get("body");

            String chatId = data.get("chatId");
            Intent open = new Intent(this, MainActivity.class);
            open.setFlags(Intent.FLAG_ACTIVITY_NEW_TASK | Intent.FLAG_ACTIVITY_CLEAR_TOP | Intent.FLAG_ACTIVITY_SINGLE_TOP);
            open.putExtra("targetType", "message");
            open.putExtra("chatId", chatId);
            open.putExtra("messageId", data.get("messageId"));
            int reqCode = 4400 + (chatId == null ? 0 : Math.abs(chatId.hashCode()) % 1000);
            PendingIntent openPi = PendingIntent.getActivity(
                this, reqCode, open, PendingIntent.FLAG_UPDATE_CURRENT | PendingIntent.FLAG_IMMUTABLE);

            Notification notification = new NotificationCompat.Builder(this, NativeState.CHANNEL_MESSAGES)
                .setSmallIcon(R.drawable.ic_stat_thuraya)
                .setContentTitle(title)
                .setContentText(body)
                .setStyle(new NotificationCompat.BigTextStyle().bigText(body))
                .setCategory(NotificationCompat.CATEGORY_MESSAGE)
                .setPriority(NotificationCompat.PRIORITY_HIGH)
                .setVisibility(NotificationCompat.VISIBILITY_PRIVATE)
                .setAutoCancel(true)
                .setContentIntent(openPi)
                .build();

            NotificationManager nm = (NotificationManager) getSystemService(NOTIFICATION_SERVICE);
            if (nm != null) {
                int id = chatId == null ? 4500 : 4500 + (Math.abs(chatId.hashCode()) % 1000);
                nm.notify(id, notification);
            }
        } catch (Throwable ignored) {
            // ignore
        }
    }
}
