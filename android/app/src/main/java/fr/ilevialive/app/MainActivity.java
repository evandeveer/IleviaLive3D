package fr.ilevialive.app;

import android.Manifest;
import android.annotation.SuppressLint;
import android.app.Activity;
import android.content.Intent;
import android.content.pm.PackageManager;
import android.graphics.Color;
import android.net.Uri;
import android.os.Bundle;
import android.view.Gravity;
import android.view.View;
import android.webkit.GeolocationPermissions;
import android.webkit.WebChromeClient;
import android.webkit.WebResourceError;
import android.webkit.WebResourceRequest;
import android.webkit.WebSettings;
import android.webkit.WebView;
import android.webkit.WebViewClient;
import android.widget.FrameLayout;
import android.widget.TextView;

// Le site ilevia-live-map.web.app en plein écran, comme l'appli iOS : liens externes dans le navigateur,
// localisation pour le bouton « Me localiser », message quand il n'y a pas de connexion.
public class MainActivity extends Activity {

    private static final String HOME = "https://ilevia-live-map.web.app/";
    private static final String HOST = "ilevia-live-map.web.app";
    private static final int LOCATION_REQUEST = 1;

    private WebView webView;
    private TextView offline;
    private String pendingOrigin;
    private GeolocationPermissions.Callback pendingCallback;

    @SuppressLint("SetJavaScriptEnabled")
    @Override
    protected void onCreate(Bundle savedInstanceState) {
        super.onCreate(savedInstanceState);
        FrameLayout root = new FrameLayout(this);
        root.setBackgroundColor(Color.parseColor("#F4F0E6"));

        webView = new WebView(this);
        WebSettings s = webView.getSettings();
        s.setJavaScriptEnabled(true);
        s.setDomStorageEnabled(true);
        s.setDatabaseEnabled(true);
        s.setGeolocationEnabled(true);
        s.setMediaPlaybackRequiresUserGesture(false);
        s.setUserAgentString(s.getUserAgentString() + " IleviaLiveApp/1.0");
        webView.setBackgroundColor(Color.parseColor("#F4F0E6"));
        webView.setWebViewClient(new Client());
        webView.setWebChromeClient(new Chrome());
        root.addView(webView, new FrameLayout.LayoutParams(-1, -1));

        offline = new TextView(this);
        offline.setText(R.string.offline);
        offline.setTextSize(18);
        offline.setTextColor(Color.parseColor("#1B1B1F"));
        offline.setGravity(Gravity.CENTER);
        offline.setPadding(64, 0, 64, 0);
        offline.setBackgroundColor(Color.parseColor("#F4F0E6"));
        offline.setVisibility(View.GONE);
        offline.setOnClickListener(v -> {
            offline.setVisibility(View.GONE);
            if (webView.getUrl() == null) webView.loadUrl(HOME); else webView.reload();
        });
        root.addView(offline, new FrameLayout.LayoutParams(-1, -1));

        setContentView(root);
        if (savedInstanceState != null) webView.restoreState(savedInstanceState);
        else webView.loadUrl(HOME);
    }

    @Override
    protected void onSaveInstanceState(Bundle outState) {
        super.onSaveInstanceState(outState);
        webView.saveState(outState);
    }

    @Override
    public void onBackPressed() {
        if (webView.canGoBack()) webView.goBack(); else super.onBackPressed();
    }

    private static boolean isInternal(Uri uri) {
        String scheme = uri.getScheme();
        return HOST.equals(uri.getHost()) || "about".equals(scheme) || "blob".equals(scheme) || "data".equals(scheme);
    }

    private class Client extends WebViewClient {
        @Override
        public boolean shouldOverrideUrlLoading(WebView view, WebResourceRequest request) {
            Uri uri = request.getUrl();
            if (isInternal(uri)) return false;
            try { startActivity(new Intent(Intent.ACTION_VIEW, uri)); } catch (Exception ignored) { }
            return true;
        }

        @Override
        public void onReceivedError(WebView view, WebResourceRequest request, WebResourceError error) {
            if (request.isForMainFrame()) offline.setVisibility(View.VISIBLE);
        }

        @Override
        public boolean onRenderProcessGone(WebView view, android.webkit.RenderProcessGoneDetail detail) {
            recreate(); // le moteur web a été arrêté en arrière-plan : on repart proprement
            return true;
        }
    }

    private class Chrome extends WebChromeClient {
        @Override
        public void onGeolocationPermissionsShowPrompt(String origin, GeolocationPermissions.Callback callback) {
            if (checkSelfPermission(Manifest.permission.ACCESS_FINE_LOCATION) == PackageManager.PERMISSION_GRANTED
                    || checkSelfPermission(Manifest.permission.ACCESS_COARSE_LOCATION) == PackageManager.PERMISSION_GRANTED) {
                callback.invoke(origin, true, false);
                return;
            }
            pendingOrigin = origin;
            pendingCallback = callback;
            requestPermissions(new String[] { Manifest.permission.ACCESS_FINE_LOCATION, Manifest.permission.ACCESS_COARSE_LOCATION }, LOCATION_REQUEST);
        }
    }

    @Override
    public void onRequestPermissionsResult(int requestCode, String[] permissions, int[] results) {
        super.onRequestPermissionsResult(requestCode, permissions, results);
        if (requestCode != LOCATION_REQUEST || pendingCallback == null) return;
        boolean granted = false;
        for (int r : results) granted |= r == PackageManager.PERMISSION_GRANTED;
        pendingCallback.invoke(pendingOrigin, granted, false);
        pendingCallback = null;
        pendingOrigin = null;
    }
}
