package com.thuraya.messenger;

import android.content.BroadcastReceiver;
import android.content.Context;
import android.content.Intent;

/** Handles the Answer/Decline actions on the incoming-call notification. */
public class CallActionReceiver extends BroadcastReceiver {
    @Override
    public void onReceive(Context context, Intent intent) {
        try {
            String action = intent.getAction();
            String callId = intent.getStringExtra("callId");
            String chatId = intent.getStringExtra("chatId");
            if (NativeState.ACTION_ANSWER.equals(action)) {
                NativeState.handleCallAnswer(context, callId, chatId);
            } else if (NativeState.ACTION_DECLINE.equals(action)) {
                NativeState.handleCallDecline(context, callId, chatId);
            }
        } catch (Throwable ignored) {
            // The pending target may still be consumed on next app open.
        }
    }
}
