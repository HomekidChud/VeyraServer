package app.veyra.relay;

import android.app.Activity;
import android.content.Intent;
import android.os.Build;
import android.os.Bundle;
import androidx.core.content.ContextCompat;

import android.webkit.WebSettings;
import android.webkit.WebView;
import android.webkit.WebViewClient;

// The window is the same page the desktop app shows, served from inside the app
// on a loopback address. That keeps one UI for both, and means the page never
// gets a bridge to Java beyond the handful of requests the server answers.
public class MainActivity extends Activity {
  private WebView view;
  private BridgeServer bridge;

  @Override protected void onCreate(Bundle state) {
    super.onCreate(state);

    bridge = new BridgeServer(this);
    bridge.start();

    view = new WebView(this);
    WebSettings settings = view.getSettings();
    settings.setJavaScriptEnabled(true);
    settings.setDomStorageEnabled(true);
    settings.setAllowFileAccess(false);
    settings.setAllowContentAccess(false);
    view.setWebViewClient(new WebViewClient());
    view.setBackgroundColor(0xFF0D0F13);
    setContentView(view);
    view.loadUrl("http://127.0.0.1:" + BridgeServer.PORT + "/");

    if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.TIRAMISU) {
      requestPermissions(new String[]{"android.permission.POST_NOTIFICATIONS"}, 1);
    }

    handleLink(getIntent());

    // Opening the app is the intent to relay. The service is started here, while
    // the app is on screen, because Android refuses that from the background.
    if (Config.read(this).paired()) {
      ContextCompat.startForegroundService(this,
          new Intent(this, RelayService.class).setAction(RelayService.ACTION_START));
    }
  }

  @Override protected void onNewIntent(Intent intent) {
    super.onNewIntent(intent);
    setIntent(intent);
    if (handleLink(intent) && Config.read(this).paired()) {
      ContextCompat.startForegroundService(this,
          new Intent(this, RelayService.class).setAction(RelayService.ACTION_START));
    }
  }

  // veyra://open?code=…&secret=…&server=https://… pairs this phone with the
  // session that opened the link. Credentials must be base64url and the server
  // must be an HTTPS Veyra-style host, mirroring the desktop app.
  private boolean handleLink(Intent intent) {
    if (intent == null || intent.getData() == null) return false;
    android.net.Uri uri = intent.getData();
    if (!"veyra".equals(uri.getScheme())) return false;
    String code = uri.getQueryParameter("code");
    String secret = uri.getQueryParameter("secret");
    java.util.regex.Pattern ok = java.util.regex.Pattern.compile("^[A-Za-z0-9_-]{8,80}$");
    if (code == null || secret == null || !ok.matcher(code).matches() || !ok.matcher(secret).matches()) return false;
    Config current = Config.read(this);
    String server = current.server;
    String requested = uri.getQueryParameter("server");
    if (requested != null) {
      android.net.Uri s = android.net.Uri.parse(requested);
      String host = s.getHost() == null ? "" : s.getHost().toLowerCase(java.util.Locale.ROOT);
      boolean trusted = host.matches("(.+\\.)?(onrender\\.com|fly\\.dev|railway\\.app|koyeb\\.app|zeabur\\.app|veyra\\.dev)");
      if ("https".equals(s.getScheme()) && trusted && s.getUserInfo() == null) server = "https://" + host;
    }
    new Config(code, secret, server).save(this);
    return true;
  }

  @Override protected void onDestroy() {
    // Only the window that happens to hold the port may close it, and only when
    // nothing else needs it. A relay that outlives this window reaches Relay
    // Chromium through the same loopback bridge, so closing the socket here
    // would leave the relay talking to a dead port. If the service is not
    // running there is nobody to serve, and the port is released as before.
    if (bridge != null && !RelayService.isRunning()) bridge.stop();
    if (view != null) view.destroy();
    super.onDestroy();
  }
}
