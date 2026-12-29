package com.thuraya.messenger;

import android.Manifest;
import android.media.AudioDeviceInfo;
import android.media.AudioManager;
import android.content.Intent;
import android.content.pm.PackageManager;
import android.os.Build;
import android.os.Bundle;
import android.webkit.CookieManager;
import android.webkit.JavascriptInterface;
import android.webkit.WebView;
import androidx.activity.result.ActivityResultLauncher;
import androidx.activity.result.contract.ActivityResultContracts;
import androidx.biometric.BiometricManager;
import androidx.biometric.BiometricPrompt;
import androidx.core.app.ActivityCompat;
import androidx.core.content.ContextCompat;
import com.getcapacitor.BridgeActivity;
import com.google.android.gms.auth.api.signin.GoogleSignIn;
import com.google.android.gms.auth.api.signin.GoogleSignInAccount;
import com.google.android.gms.auth.api.signin.GoogleSignInClient;
import com.google.android.gms.auth.api.signin.GoogleSignInOptions;
import com.google.android.gms.common.api.ApiException;
import com.google.android.gms.tasks.Task;
import org.json.JSONObject;

public class MainActivity extends BridgeActivity {
    private static final String FALLBACK_WEB_CLIENT_ID =
        "634313832888-9q5nunop3an97tvd969hed9nhi50k2rh.apps.googleusercontent.com";

    private GoogleSignInClient googleSignInClient;
    private ActivityResultLauncher<Intent> googleSignInLauncher;
    private boolean jsBridgeAttached = false;
    private boolean biometricBridgeAttached = false;
    private boolean speakerBridgeAttached = false;

    private void enableWebViewCookiesAndBridge() {
        CookieManager cookieManager = CookieManager.getInstance();
        cookieManager.setAcceptCookie(true);
        if (this.bridge != null) {
            WebView webView = this.bridge.getWebView();
            if (webView != null) {
                cookieManager.setAcceptThirdPartyCookies(webView, true);
                if (!jsBridgeAttached) {
                    webView.addJavascriptInterface(new GoogleAuthJsBridge(), "ThurayaGoogleAuth");
                    jsBridgeAttached = true;
                }
                if (!biometricBridgeAttached) {
                    webView.addJavascriptInterface(new BiometricJsBridge(), "ThurayaBiometric");
                    biometricBridgeAttached = true;
                }
                if (!speakerBridgeAttached) {
                    webView.addJavascriptInterface(new SpeakerphoneJsBridge(), "ThurayaAudioRoute");
                    speakerBridgeAttached = true;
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

    private class SpeakerphoneJsBridge {
        @JavascriptInterface
        public boolean isAvailable() {
            return getSystemService(AUDIO_SERVICE) instanceof AudioManager;
        }

        @JavascriptInterface
        public boolean setSpeakerphone(boolean enabled) {
            runOnUiThread(() -> {
                AudioManager audioManager = (AudioManager) getSystemService(AUDIO_SERVICE);
                if (audioManager == null) return;
                audioManager.setMode(AudioManager.MODE_IN_COMMUNICATION);
                if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.S) {
                    int targetType = enabled
                        ? AudioDeviceInfo.TYPE_BUILTIN_SPEAKER
                        : AudioDeviceInfo.TYPE_BUILTIN_EARPIECE;
                    for (AudioDeviceInfo device : audioManager.getAvailableCommunicationDevices()) {
                        if (device.getType() == targetType) {
                            audioManager.setCommunicationDevice(device);
                            return;
                        }
                    }
                    if (enabled) {
                        audioManager.clearCommunicationDevice();
                    }
                } else {
                    audioManager.setSpeakerphoneOn(enabled);
                }
            });
            return true;
        }

        @JavascriptInterface
        public void resetAudioRoute() {
            runOnUiThread(() -> {
                AudioManager audioManager = (AudioManager) getSystemService(AUDIO_SERVICE);
                if (audioManager == null) return;
                if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.S) {
                    audioManager.clearCommunicationDevice();
                } else {
                    audioManager.setSpeakerphoneOn(false);
                }
                audioManager.setMode(AudioManager.MODE_NORMAL);
            });
        }
    }

    private void initGoogleSignIn() {
        int webClientIdRes = getResources().getIdentifier("default_web_client_id", "string", getPackageName());
        String webClientId = webClientIdRes != 0 ? getString(webClientIdRes) : FALLBACK_WEB_CLIENT_ID;
        if (webClientId == null || webClientId.trim().isEmpty()) {
            webClientId = FALLBACK_WEB_CLIENT_ID;
        }
        GoogleSignInOptions gso = new GoogleSignInOptions.Builder(GoogleSignInOptions.DEFAULT_SIGN_IN)
            .requestIdToken(webClientId)
            .requestEmail()
            .requestProfile()
            .build();
        googleSignInClient = GoogleSignIn.getClient(this, gso);

        googleSignInLauncher = registerForActivityResult(
            new ActivityResultContracts.StartActivityForResult(),
            result -> {
                try {
                    Task<GoogleSignInAccount> task = GoogleSignIn.getSignedInAccountFromIntent(result.getData());
                    GoogleSignInAccount account = task.getResult(ApiException.class);
                    JSONObject payload = new JSONObject();
                    payload.put("ok", true);
                    payload.put("idToken", account.getIdToken() != null ? account.getIdToken() : "");
                    payload.put("email", account.getEmail() != null ? account.getEmail() : "");
                    payload.put("displayName", account.getDisplayName() != null ? account.getDisplayName() : "");
                    payload.put("photoUrl", account.getPhotoUrl() != null ? account.getPhotoUrl().toString() : "");
                    dispatchGoogleAuthToJs(payload.toString());
                } catch (ApiException e) {
                    emitGoogleError("Google Sign-In error (" + e.getStatusCode() + ")", e.getStatusCode());
                } catch (Exception e) {
                    emitGoogleError(e.getMessage() != null ? e.getMessage() : "Google Sign-In failed", -1);
                }
            }
        );
    }

    private void emitGoogleError(String message, int code) {
        try {
            JSONObject payload = new JSONObject();
            payload.put("ok", false);
            payload.put("error", message);
            payload.put("code", code);
            dispatchGoogleAuthToJs(payload.toString());
        } catch (Exception ignored) {
        }
    }

    private void dispatchGoogleAuthToJs(String jsonString) {
        runOnUiThread(() -> {
            if (this.bridge != null && this.bridge.getWebView() != null) {
                String script = "window.__thurayaResolveGoogleAuth && window.__thurayaResolveGoogleAuth("
                    + JSONObject.quote(jsonString) + ");";
                this.bridge.getWebView().evaluateJavascript(script, null);
            }
        });
    }

    private class GoogleAuthJsBridge {
        @JavascriptInterface
        public boolean isAvailable() {
            return googleSignInClient != null && googleSignInLauncher != null;
        }

        @JavascriptInterface
        public void signIn() {
            runOnUiThread(() -> {
                if (googleSignInClient == null || googleSignInLauncher == null) {
                    emitGoogleError("Google Sign-In is not configured", -1);
                    return;
                }
                googleSignInClient.signOut().addOnCompleteListener(task -> {
                    Intent signInIntent = googleSignInClient.getSignInIntent();
                    googleSignInLauncher.launch(signInIntent);
                });
            });
        }

        @JavascriptInterface
        public void signOut() {
            if (googleSignInClient != null) {
                googleSignInClient.signOut();
            }
        }
    }

    @Override
    public void onCreate(Bundle savedInstanceState) {
        registerPlugin(ThurayaGoogleAuthPlugin.class);
        super.onCreate(savedInstanceState);
        initGoogleSignIn();
        enableWebViewCookiesAndBridge();
        if (Build.VERSION.SDK_INT >= 33) {
            if (ContextCompat.checkSelfPermission(this, Manifest.permission.POST_NOTIFICATIONS)
                != PackageManager.PERMISSION_GRANTED) {
                ActivityCompat.requestPermissions(this, new String[] { Manifest.permission.POST_NOTIFICATIONS }, 1001);
            }
        }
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
    public void onPause() {
        CookieManager.getInstance().flush();
        super.onPause();
    }
}
