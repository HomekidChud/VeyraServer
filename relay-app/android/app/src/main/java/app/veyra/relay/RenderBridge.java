package app.veyra.relay;

import android.content.Context;
import android.os.Handler;
import android.os.Looper;
import android.webkit.CookieManager;
import android.webkit.WebResourceError;
import android.webkit.WebResourceRequest;
import android.webkit.WebSettings;
import android.webkit.WebView;
import android.webkit.WebViewClient;

import org.json.JSONArray;
import org.json.JSONObject;
import org.json.JSONTokener;

import java.net.URI;
import java.security.MessageDigest;
import java.security.SecureRandom;
import java.util.ArrayDeque;
import java.util.Locale;
import java.util.concurrent.atomic.AtomicBoolean;

// Relay Chromium on a phone.
//
// The relay on a computer drives a browser it installed. A phone has no such
// program to start, but Android ships one: the System WebView is Chromium, and
// it renders with this phone's connection and this phone's cookie jar. This
// class lends that browser to the relay over the app's own loopback server, so
// a site that demands JavaScript — a sign-in check, a bot wall, a consent gate
// — is answered here instead of being handed back to Veyra as a page that will
// never finish loading.
//
// It is a renderer, not a remote control: it opens a URL, waits for the page to
// settle, and returns the finished HTML and the cookies that came with it. It
// cannot press, type or scroll, so the relay advertises `render` from this
// bridge and not `act`.
//
// The bridge is reachable only from 127.0.0.1 and only with the token below,
// which is generated fresh in this process. Without that, any other app on the
// phone could use this WebView as an open proxy on the user's connection.
final class RenderBridge {
  static final String TOKEN = newToken();

  private static final Handler MAIN = new Handler(Looper.getMainLooper());
  private static final ArrayDeque<Runnable> QUEUE = new ArrayDeque<>();
  private static boolean busy = false;

  interface Callback {
    void done(JSONObject result);
  }

  private RenderBridge() {}

  static void render(Context context, String rawUrl, int settleMs, int timeoutMs, Callback callback) {
    JSONObject refused = refusal(rawUrl);
    if (refused != null) {
      callback.done(refused);
      return;
    }
    final Context app = context.getApplicationContext();
    final String url = rawUrl.trim();
    final int settle = Math.max(0, Math.min(settleMs, 8000));
    final int budget = Math.max(5000, Math.min(timeoutMs <= 0 ? 45000 : timeoutMs, 60000));
    enqueue(() -> start(app, url, settle, budget, callback));
  }

  static boolean tokenMatches(String given) {
    if (given == null || given.isEmpty()) return false;
    return MessageDigest.isEqual(
        given.getBytes(java.nio.charset.StandardCharsets.UTF_8),
        TOKEN.getBytes(java.nio.charset.StandardCharsets.UTF_8));
  }

  // One render at a time. A WebView is a Chromium surface with a real memory
  // cost, and two pages loading at once on a phone is the shape of a crash.
  private static void enqueue(Runnable work) {
    synchronized (QUEUE) {
      QUEUE.add(work);
      if (busy) return;
      busy = true;
    }
    MAIN.post(RenderBridge::next);
  }

  private static void next() {
    Runnable work;
    synchronized (QUEUE) {
      work = QUEUE.poll();
      if (work == null) {
        busy = false;
        return;
      }
    }
    try {
      work.run();
    } catch (Throwable error) {
      MAIN.post(RenderBridge::next);
    }
  }

  private static void start(Context context, String url, int settleMs, int budgetMs, Callback callback) {
    final Session session;
    try {
      session = new Session(new WebView(context), url, settleMs, budgetMs, callback);
    } catch (Throwable error) {
      callback.done(failure("Chromium could not start on this phone."));
      MAIN.post(RenderBridge::next);
      return;
    }
    try {
      session.begin();
    } catch (Throwable error) {
      session.finish(failure("Chromium could not open that page on this phone."));
    }
  }

  private static final class Session {
    private final WebView view;
    private final String url;
    private final int settleMs;
    private final int budgetMs;
    private final Callback callback;
    private final AtomicBoolean finished = new AtomicBoolean(false);
    private final Runnable timeout = () -> finish(failure("The page took too long to render on this phone."));
    private final Runnable capture = this::capture;
    private String finalUrl;

    Session(WebView view, String url, int settleMs, int budgetMs, Callback callback) {
      this.view = view;
      this.url = url;
      this.settleMs = settleMs;
      this.budgetMs = budgetMs;
      this.callback = callback;
      this.finalUrl = url;
    }

    void begin() {
      WebSettings settings = view.getSettings();
      settings.setJavaScriptEnabled(true);
      settings.setDomStorageEnabled(true);
      settings.setAllowFileAccess(false);
      settings.setAllowContentAccess(false);
      settings.setJavaScriptCanOpenWindowsAutomatically(false);
      settings.setSupportMultipleWindows(false);
      settings.setMixedContentMode(WebSettings.MIXED_CONTENT_COMPATIBILITY_MODE);
      view.setBackgroundColor(0x00000000);

      CookieManager cookies = CookieManager.getInstance();
      cookies.setAcceptCookie(true);
      cookies.setAcceptThirdPartyCookies(view, true);

      view.setWebViewClient(new WebViewClient() {
        @Override public boolean shouldOverrideUrlLoading(WebView ignored, WebResourceRequest request) {
          String scheme = request.getUrl() == null ? "" : request.getUrl().getScheme();
          // Only the open web. A page may not navigate this WebView to a file,
          // a content provider or an app deep link while acting as a renderer.
          return !("http".equalsIgnoreCase(scheme) || "https".equalsIgnoreCase(scheme));
        }

        @Override public void onPageFinished(WebView ignored, String loaded) {
          finalUrl = loaded == null || loaded.isEmpty() ? finalUrl : loaded;
          MAIN.removeCallbacks(capture);
          MAIN.postDelayed(capture, settleMs);
        }

        @Override public void onReceivedError(WebView ignored, WebResourceRequest request, WebResourceError error) {
          if (request != null && request.isForMainFrame()) {
            finish(failure("That page could not be loaded on this phone."));
          }
        }
      });

      MAIN.postDelayed(timeout, budgetMs);
      view.loadUrl(url);
    }

    private void capture() {
      if (finished.get()) return;
      view.evaluateJavascript(
          "(function(){try{return document.documentElement?document.documentElement.outerHTML:''}catch(e){return ''}})()",
          value -> {
            if (finished.get()) return;
            String html = decode(value);
            if (html == null || html.isEmpty()) {
              finish(failure("That page did not produce a document."));
              return;
            }
            try {
              JSONObject result = new JSONObject();
              result.put("ok", true);
              result.put("html", html);
              result.put("url", finalUrl == null ? url : finalUrl);
              result.put("cookies", cookies(finalUrl == null ? url : finalUrl));
              finish(result);
            } catch (Exception error) {
              finish(failure("The rendered page could not be read."));
            }
          });
    }

    private JSONArray cookies(String at) {
      JSONArray list = new JSONArray();
      try {
        String header = CookieManager.getInstance().getCookie(at);
        if (header == null) return list;
        for (String part : header.split(";")) {
          int equals = part.indexOf('=');
          if (equals <= 0) continue;
          JSONObject cookie = new JSONObject();
          cookie.put("name", part.substring(0, equals).trim());
          cookie.put("value", part.substring(equals + 1).trim());
          cookie.put("path", "/");
          list.put(cookie);
        }
      } catch (Exception ignored) {
      }
      return list;
    }

    private void finish(JSONObject result) {
      if (!finished.compareAndSet(false, true)) return;
      MAIN.removeCallbacks(timeout);
      MAIN.removeCallbacks(capture);
      try { view.stopLoading(); } catch (Throwable ignored) {}
      try { view.loadUrl("about:blank"); } catch (Throwable ignored) {}
      try { view.destroy(); } catch (Throwable ignored) {}
      callback.done(result);
      MAIN.post(RenderBridge::next);
    }
  }

  private static String decode(String value) {
    try {
      Object parsed = new JSONTokener(value).nextValue();
      return parsed instanceof String ? (String) parsed : null;
    } catch (Exception error) {
      return null;
    }
  }

  // A loopback render endpoint must not be turned into a way to read this
  // phone's own services, so only addresses on the open web are accepted.
  private static JSONObject refusal(String raw) {
    try {
      URI uri = new URI(String.valueOf(raw == null ? "" : raw).trim());
      String scheme = uri.getScheme();
      if (scheme == null || !(scheme.equalsIgnoreCase("http") || scheme.equalsIgnoreCase("https"))) {
        return failure("That address is not a web address.");
      }
      String host = uri.getHost();
      if (host == null || host.isEmpty()) return failure("That address is not a web address.");
      String name = host.toLowerCase(Locale.US);
      if (isPrivate(name)) return failure("That address is not a public web address.");
      return null;
    } catch (Exception error) {
      return failure("That address is not a web address.");
    }
  }


  private static boolean isPrivate(String name) {
    if (name.equals("localhost") || name.endsWith(".localhost") || name.equals("::1") || name.equals("[::1]")
        || name.equals("0.0.0.0") || name.startsWith("127.") || name.startsWith("10.")
        || name.startsWith("192.168.") || name.startsWith("169.254.")) return true;
    // 172.16.0.0/12 is private; 172.200 is not, so the second octet is read
    // instead of matching the prefix.
    if (name.startsWith("172.")) {
      int dot = name.indexOf('.', 4);
      if (dot > 4) {
        try {
          int second = Integer.parseInt(name.substring(4, dot));
          return second >= 16 && second <= 31;
        } catch (NumberFormatException ignored) {
          return false;
        }
      }
    }
    return false;
  }

  private static JSONObject failure(String message) {
    JSONObject answer = new JSONObject();
    try {
      answer.put("ok", false);
      answer.put("error", message);
    } catch (Exception ignored) {
    }
    return answer;
  }

  private static String newToken() {
    byte[] bytes = new byte[32];
    new SecureRandom().nextBytes(bytes);
    StringBuilder token = new StringBuilder(bytes.length * 2);
    for (byte value : bytes) token.append(String.format(Locale.US, "%02x", value));
    return token.toString();
  }
}
