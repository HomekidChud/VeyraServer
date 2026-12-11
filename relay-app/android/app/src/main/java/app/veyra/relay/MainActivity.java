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

    // Opening the app is the intent to relay. The service is started here, while
    // the app is on screen, because Android refuses that from the background.
    if (Config.read(this).paired()) {
      ContextCompat.startForegroundService(this,
          new Intent(this, RelayService.class).setAction(RelayService.ACTION_START));
    }
  }

  @Override protected void onDestroy() {
    if (bridge != null) bridge.stop();
    if (view != null) view.destroy();
    super.onDestroy();
  }
}
