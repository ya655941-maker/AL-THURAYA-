package com.thuraya.messenger;

import android.app.KeyguardManager;
import android.content.Intent;
import android.media.Ringtone;
import android.media.RingtoneManager;
import android.net.Uri;
import android.os.Build;
import android.os.Bundle;
import android.os.Handler;
import android.os.Looper;
import android.os.VibrationEffect;
import android.os.Vibrator;
import android.view.View;
import android.view.WindowManager;
import android.widget.Button;
import android.widget.TextView;
import androidx.appcompat.app.AppCompatActivity;
import java.lang.ref.WeakReference;
import java.util.Locale;

/**
 * Full-screen incoming-call screen shown over the lock screen when a call
 * arrives while the app is closed/backgrounded (full-screen intent). Answering
 * opens the app, which picks up the pending call; declining also rejects it
 * server-side over REST when a session token is stored natively.
 */
public class IncomingCallActivity extends AppCompatActivity {
    private static WeakReference<IncomingCallActivity> current;

    private Ringtone ringtone;
    private Vibrator vibrator;
    private final Handler handler = new Handler(Looper.getMainLooper());
    private Runnable timeoutRunnable;
    private String callId;
    private String chatId;
    private boolean finished = false;

    static void dismissIfShowing() {
        IncomingCallActivity activity = current != null ? current.get() : null;
        if (activity != null) {
            activity.runOnUiThread(activity::finish);
        }
    }

    @Override
    protected void onCreate(Bundle savedInstanceState) {
        super.onCreate(savedInstanceState);
        current = new WeakReference<>(this);
        NativeState.ensureChannels(this);

        try {
            getWindow().addFlags(
                WindowManager.LayoutParams.FLAG_SHOW_WHEN_LOCKED
                    | WindowManager.LayoutParams.FLAG_TURN_SCREEN_ON
                    | WindowManager.LayoutParams.FLAG_KEEP_SCREEN_ON
                    | WindowManager.LayoutParams.FLAG_DISMISS_KEYGUARD);
            if (Build.VERSION.SDK_INT >= 27) {
                setShowWhenLocked(true);
                setTurnScreenOn(true);
            }
        } catch (Throwable ignored) {
            // Flags are best-effort on some OEM builds.
        }

        setContentView(R.layout.activity_incoming_call);

        Intent intent = getIntent();
        callId = intent != null ? intent.getStringExtra("callId") : null;
        chatId = intent != null ? intent.getStringExtra("chatId") : null;
        String callType = intent != null ? intent.getStringExtra("callType") : null;
        String callerName = intent != null ? intent.getStringExtra("callerName") : null;
        if (callerName == null || callerName.isEmpty()) callerName = "الثريا";

        TextView typeLabel = findViewById(R.id.callTypeLabel);
        typeLabel.setText("video".equals(callType) ? "مكالمة فيديو واردة" : "مكالمة صوتية واردة");
        TextView nameView = findViewById(R.id.callerName);
        nameView.setText(callerName);
        TextView initials = findViewById(R.id.callerInitials);
        String trimmed = callerName.trim();
        initials.setText(trimmed.isEmpty() ? "ث" : trimmed.substring(0, 1).toUpperCase(Locale.ROOT));

        Button answerBtn = findViewById(R.id.answerBtn);
        Button declineBtn = findViewById(R.id.declineBtn);
        answerBtn.setOnClickListener(v -> {
            stopRinging();
            NativeState.handleCallAnswer(this, callId, chatId);
            finish();
        });
        declineBtn.setOnClickListener(v -> {
            stopRinging();
            NativeState.handleCallDecline(this, callId, chatId);
            finish();
        });

        startRinging();

        timeoutRunnable = () -> {
            if (!finished) finish();
        };
        handler.postDelayed(timeoutRunnable, 45000);
    }

    private void startRinging() {
        try {
            Uri uri = RingtoneManager.getDefaultUri(RingtoneManager.TYPE_RINGTONE);
            if (uri == null) uri = RingtoneManager.getDefaultUri(RingtoneManager.TYPE_NOTIFICATION);
            ringtone = RingtoneManager.getRingtone(this, uri);
            if (ringtone != null) ringtone.play();
        } catch (Throwable ignored) {
            ringtone = null;
        }
        try {
            vibrator = (Vibrator) getSystemService(VIBRATOR_SERVICE);
            if (vibrator != null && vibrator.hasVibrator()) {
                long[] pattern = {0, 450, 750};
                if (Build.VERSION.SDK_INT >= 26) {
                    vibrator.vibrate(VibrationEffect.createWaveform(pattern, 0));
                } else {
                    vibrator.vibrate(pattern, 0);
                }
            }
        } catch (Throwable ignored) {
            vibrator = null;
        }
    }

    private void stopRinging() {
        try {
            if (ringtone != null && ringtone.isPlaying()) ringtone.stop();
        } catch (Throwable ignored) {
            // ignore
        }
        try {
            if (vibrator != null) vibrator.cancel();
        } catch (Throwable ignored) {
            // ignore
        }
    }

    @Override
    protected void onDestroy() {
        finished = true;
        stopRinging();
        if (timeoutRunnable != null) handler.removeCallbacks(timeoutRunnable);
        if (current != null && current.get() == this) current = null;
        super.onDestroy();
    }
}
