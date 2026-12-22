package com.thuraya.messenger;

import android.content.Intent;
import androidx.activity.result.ActivityResult;
import com.getcapacitor.JSObject;
import com.getcapacitor.Plugin;
import com.getcapacitor.PluginCall;
import com.getcapacitor.PluginMethod;
import com.getcapacitor.annotation.ActivityCallback;
import com.getcapacitor.annotation.CapacitorPlugin;
import com.google.android.gms.auth.api.signin.GoogleSignIn;
import com.google.android.gms.auth.api.signin.GoogleSignInAccount;
import com.google.android.gms.auth.api.signin.GoogleSignInClient;
import com.google.android.gms.auth.api.signin.GoogleSignInOptions;
import com.google.android.gms.common.api.ApiException;
import com.google.android.gms.tasks.Task;

@CapacitorPlugin(name = "ThurayaGoogleAuth")
public class ThurayaGoogleAuthPlugin extends Plugin {
    private static final String FALLBACK_WEB_CLIENT_ID =
        "634313832888-9q5nunop3an97tvd969hed9nhi50k2rh.apps.googleusercontent.com";

    private GoogleSignInClient googleSignInClient;

    @Override
    public void load() {
        super.load();
        int webClientIdRes = getContext()
            .getResources()
            .getIdentifier("default_web_client_id", "string", getContext().getPackageName());
        String webClientId = webClientIdRes != 0
            ? getContext().getString(webClientIdRes)
            : FALLBACK_WEB_CLIENT_ID;
        if (webClientId == null || webClientId.trim().isEmpty()) {
            webClientId = FALLBACK_WEB_CLIENT_ID;
        }
        GoogleSignInOptions gso = new GoogleSignInOptions.Builder(GoogleSignInOptions.DEFAULT_SIGN_IN)
            .requestIdToken(webClientId)
            .requestEmail()
            .requestProfile()
            .build();
        googleSignInClient = GoogleSignIn.getClient(getActivity(), gso);
    }

    @PluginMethod
    public void signIn(PluginCall call) {
        if (googleSignInClient == null) {
            call.reject("Google Sign-In client not initialized", "-1");
            return;
        }
        getActivity().runOnUiThread(() -> {
            googleSignInClient.signOut().addOnCompleteListener(task -> {
                Intent signInIntent = googleSignInClient.getSignInIntent();
                startActivityForResult(call, signInIntent, "handleGoogleSignInResult");
            });
        });
    }

    @ActivityCallback
    private void handleGoogleSignInResult(PluginCall call, ActivityResult result) {
        if (call == null) {
            return;
        }
        try {
            Task<GoogleSignInAccount> task = GoogleSignIn.getSignedInAccountFromIntent(result.getData());
            GoogleSignInAccount account = task.getResult(ApiException.class);
            JSObject ret = new JSObject();
            ret.put("ok", true);
            ret.put("idToken", account.getIdToken() != null ? account.getIdToken() : "");
            ret.put("email", account.getEmail() != null ? account.getEmail() : "");
            ret.put("displayName", account.getDisplayName() != null ? account.getDisplayName() : "");
            ret.put("photoUrl", account.getPhotoUrl() != null ? account.getPhotoUrl().toString() : "");
            call.resolve(ret);
        } catch (ApiException e) {
            call.reject("Google Sign-In error (" + e.getStatusCode() + ")", String.valueOf(e.getStatusCode()), e);
        } catch (Exception e) {
            call.reject(e.getMessage() != null ? e.getMessage() : "Google Sign-In failed", "-1", e);
        }
    }

    @PluginMethod
    public void signOut(PluginCall call) {
        if (googleSignInClient != null) {
            googleSignInClient.signOut().addOnCompleteListener(task -> call.resolve());
        } else {
            call.resolve();
        }
    }
}
