package app.veyra.relay;

import android.content.Context;
import android.content.Intent;
import android.net.Uri;

import androidx.core.content.ContextCompat;
import androidx.core.content.FileProvider;

import org.json.JSONArray;
import org.json.JSONObject;

import java.io.File;
import java.io.FileInputStream;
import java.io.IOException;
import java.io.InputStream;
import java.io.OutputStream;
import java.net.InetAddress;
import java.net.ServerSocket;
import java.net.Socket;
import java.nio.charset.StandardCharsets;
import java.util.ArrayList;
import java.util.Arrays;
import java.util.Comparator;
import java.util.HashMap;
import java.util.List;
import java.util.Locale;
import java.util.Map;
import java.util.concurrent.CountDownLatch;
import java.util.concurrent.TimeUnit;

// The window is a web page, so something has to serve it. That something is
// this: a server bound to 127.0.0.1 only, reachable from this phone and nowhere
// else, that hands the page its own assets and the relay's state.
final class BridgeServer {
  static final int PORT = 4788;

  private final Context context;
  private ServerSocket socket;
  private Thread thread;

  BridgeServer(Context context) {
    this.context = context.getApplicationContext();
  }

  void start() {
    if (thread != null) return;
    // Bind before returning, so the page the activity loads next finds a
    // listening socket instead of a refused connection.
    try {
      socket = new ServerSocket(PORT, 16, InetAddress.getByName("127.0.0.1"));
    } catch (IOException error) {
      // Already bound by an earlier instance of this app: that one is serving.
      socket = null;
      return;
    }
    final ServerSocket server = socket;
    thread = new Thread(() -> {
      try {
        while (!server.isClosed()) {
          final Socket client = server.accept();
          // One thread per connection: the WebView opens several at once and
          // keeps them alive, so a single serial loop stalls the whole page.
          Thread worker = new Thread(() -> {
            try {
              client.setSoTimeout(10000);
              handle(client);
            } catch (Exception ignored) {
              // A request that goes wrong must not take the server with it.
            } finally {
              try { client.close(); } catch (IOException ignored) {}
            }
          }, "veyra-bridge-request");
          worker.setDaemon(true);
          worker.start();
        }
      } catch (IOException ignored) {
      }
    }, "veyra-bridge");
    thread.setDaemon(true);
    thread.start();
  }

  void stop() {
    try {
      if (socket != null) socket.close();
    } catch (IOException ignored) {
    }
    socket = null;
    thread = null;
  }

  private void handle(Socket client) throws Exception {
    // Read the head, then exactly Content-Length bytes of body. Reading until
    // the client closes would hang forever: the WebView holds the connection
    // open waiting for the answer.
    InputStream in = client.getInputStream();
    java.io.ByteArrayOutputStream buffer = new java.io.ByteArrayOutputStream();
    byte[] block = new byte[8192];
    int headEnd = -1;
    while (headEnd < 0 && buffer.size() < 64 * 1024) {
      int read = in.read(block);
      if (read < 0) break;
      buffer.write(block, 0, read);
      headEnd = indexOf(buffer.toByteArray(), "\r\n\r\n".getBytes(StandardCharsets.US_ASCII));
    }
    if (headEnd < 0) return;
    byte[] all = buffer.toByteArray();
    String head = new String(all, 0, headEnd, StandardCharsets.UTF_8);
    int length = 0;
    for (String line : head.split("\r\n")) {
      if (line.toLowerCase().startsWith("content-length:")) {
        try { length = Integer.parseInt(line.substring(15).trim()); } catch (NumberFormatException ignored) {}
      }
    }
    length = Math.min(length, 256 * 1024);
    java.io.ByteArrayOutputStream body = new java.io.ByteArrayOutputStream();
    body.write(all, headEnd + 4, all.length - headEnd - 4);
    while (body.size() < length) {
      int read = in.read(block);
      if (read < 0) break;
      body.write(block, 0, read);
    }
    String payload = new String(body.toByteArray(), StandardCharsets.UTF_8);
    String[] lines = head.split("\r\n");
    if (lines.length == 0) return;
    String[] parts = lines[0].split(" ");
    if (parts.length < 2) return;
    String method = parts[0];
    String path = parts[1].split("\\?")[0];

    // The relay renders through this phone's Chromium by asking its own app,
    // and the request carries the per-process token RenderBridge generated.
    // Without a matching token another app on the phone could use this as an
    // open proxy, so the check comes before the body is looked at.
    if ("/render".equals(path)) {
      Map<String, String> request = headers(lines);
      if (!"POST".equals(method)) {
        send(client.getOutputStream(), 405, "application/json",
            "{\"ok\":false,\"error\":\"Use POST.\"}".getBytes(StandardCharsets.UTF_8));
        return;
      }
      if (!RenderBridge.tokenMatches(request.get("x-veyra-render-token"))) {
        send(client.getOutputStream(), 403, "application/json",
            "{\"ok\":false,\"error\":\"This render was not asked for by the relay.\"}".getBytes(StandardCharsets.UTF_8));
        return;
      }
      send(client.getOutputStream(), 200, "application/json", render(payload).toString().getBytes(StandardCharsets.UTF_8));
      return;
    }

    if (path.startsWith("/api/")) {
      JSONObject answer = api(path, method, payload);
      send(client.getOutputStream(), 200, "application/json", answer.toString().getBytes(StandardCharsets.UTF_8));
      return;
    }
    asset(client.getOutputStream(), path);
  }

  private void asset(OutputStream out, String path) throws IOException {
    String name = "/".equals(path) || path.isEmpty() ? "ui/index.html" : path.substring(1);
    if (!name.startsWith("ui/")) name = "ui/" + name;
    try (InputStream asset = context.getAssets().open(name)) {
      byte[] bytes = readAll(asset);
      String type = name.endsWith(".css") ? "text/css"
          : name.endsWith(".js") ? "application/javascript"
          : "text/html";
      send(out, 200, type + "; charset=utf-8", bytes);
    } catch (IOException missing) {
      send(out, 404, "text/plain; charset=utf-8", "Not here.".getBytes(StandardCharsets.UTF_8));
    }
  }

  private JSONObject api(String path, String method, String body) {
    JSONObject answer = new JSONObject();
    try {
      if ("/api/status".equals(path)) return status();
      if ("/api/config".equals(path) && "POST".equals(method)) {
        JSONObject input = new JSONObject(body);
        new Config(input.optString("code", ""), input.optString("secret", ""),
            input.optString("server", Config.DEFAULT_SERVER)).save(context);
        answer.put("ok", true);
        return answer;
      }
      if ("/api/start".equals(path)) {
        ContextCompat.startForegroundService(context, new Intent(context, RelayService.class)
            .setAction(RelayService.ACTION_START));
        answer.put("ok", true);
        return answer;
      }
      if ("/api/stop".equals(path)) {
        context.startService(new Intent(context, RelayService.class)
            .setAction(RelayService.ACTION_STOP));
        answer.put("ok", true);
        return answer;
      }
      if ("/api/clear-log".equals(path)) {
        new File(context.getFilesDir(), "relay.log").delete();
        answer.put("ok", true);
        return answer;
      }
      if ("/api/open".equals(path) && "POST".equals(method)) {
        File target = download(body);
        if (target == null) { answer.put("ok", false); answer.put("error", "No such file."); return answer; }
        Intent open = new Intent(Intent.ACTION_VIEW);
        open.setDataAndType(uriFor(target), guessType(target.getName()));
        open.addFlags(Intent.FLAG_GRANT_READ_URI_PERMISSION | Intent.FLAG_ACTIVITY_NEW_TASK);
        context.startActivity(open);
        answer.put("ok", true);
        return answer;
      }
      if ("/api/share".equals(path) && "POST".equals(method)) {
        File target = download(body);
        if (target == null) { answer.put("ok", false); answer.put("error", "No such file."); return answer; }
        Intent share = new Intent(Intent.ACTION_SEND);
        share.setType(guessType(target.getName()));
        share.putExtra(Intent.EXTRA_STREAM, uriFor(target));
        share.addFlags(Intent.FLAG_GRANT_READ_URI_PERMISSION);
        context.startActivity(Intent.createChooser(share, "Send with")
            .addFlags(Intent.FLAG_ACTIVITY_NEW_TASK));
        answer.put("ok", true);
        return answer;
      }
      answer.put("ok", false);
      answer.put("error", "Unknown request.");
    } catch (Exception error) {
      try { answer.put("ok", false); answer.put("error", String.valueOf(error.getMessage())); } catch (Exception ignored) {}
    }
    return answer;
  }

  private static Map<String, String> headers(String[] lines) {
    Map<String, String> headers = new HashMap<>();
    for (int index = 1; index < lines.length; index += 1) {
      int colon = lines[index].indexOf(':');
      if (colon <= 0) continue;
      headers.put(lines[index].substring(0, colon).trim().toLowerCase(Locale.US),
          lines[index].substring(colon + 1).trim());
    }
    return headers;
  }

  // A render is a whole page in a real browser, so the connection waits for it
  // rather than answering early: the relay is blocked on this answer and has
  // nothing useful to do until it arrives.
  private JSONObject render(String body) {
    final CountDownLatch latch = new CountDownLatch(1);
    final JSONObject[] answer = new JSONObject[1];
    try {
      JSONObject input = new JSONObject(body);
      RenderBridge.render(context, input.optString("url", ""), input.optInt("settleMs", 0),
          input.optInt("timeoutMs", 0), result -> { answer[0] = result; latch.countDown(); });
      if (!latch.await(90, TimeUnit.SECONDS) || answer[0] == null) {
        JSONObject late = new JSONObject();
        late.put("ok", false);
        late.put("error", "The page did not finish rendering in time.");
        return late;
      }
      return answer[0];
    } catch (Exception error) {
      JSONObject failure = new JSONObject();
      try {
        failure.put("ok", false);
        failure.put("error", String.valueOf(error.getMessage()));
      } catch (Exception ignored) {
      }
      return failure;
    }
  }

  private JSONObject status() throws Exception {
    Config config = Config.read(context);
    JSONObject answer = new JSONObject();
    answer.put("version", BuildConfig.VERSION_NAME);
    answer.put("build", BuildConfig.VERSION_CODE);
    answer.put("running", RelayService.isRunning());
    answer.put("paired", config.paired());
    answer.put("code", config.code);
    answer.put("secretSet", !config.secret.isEmpty());
    answer.put("server", config.server);
    answer.put("downloads", downloads(config));
    answer.put("log", log());
    return answer;
  }

  private JSONArray downloads(Config config) {
    JSONArray list = new JSONArray();
    File folder = config.downloads(context);
    File[] files = folder.listFiles();
    if (files == null) return list;
    List<File> sorted = new ArrayList<>(Arrays.asList(files));
    sorted.sort(Comparator.comparingLong(File::lastModified).reversed());
    for (File file : sorted) {
      if (!file.isFile()) continue;
      try {
        JSONObject entry = new JSONObject();
        entry.put("name", file.getName());
        entry.put("size", file.length());
        entry.put("modified", file.lastModified());
        list.put(entry);
      } catch (Exception ignored) {
      }
    }
    return list;
  }

  private JSONArray log() {
    JSONArray lines = new JSONArray();
    File file = new File(context.getFilesDir(), "relay.log");
    if (!file.exists()) return lines;
    try (FileInputStream in = new FileInputStream(file)) {
      // The relay writes to this file forever, so only the end of it is read.
      long keep = Math.min(file.length(), 96 * 1024);
      in.getChannel().position(Math.max(0, file.length() - keep));
      byte[] bytes = readAll(in);
      String text = new String(bytes, StandardCharsets.UTF_8);
      String[] all = text.split("\n");
      int start = Math.max(0, all.length - 400);
      for (int index = start; index < all.length; index += 1) lines.put(all[index]);
    } catch (IOException ignored) {
    }
    return lines;
  }

  private File download(String body) throws Exception {
    String name = new JSONObject(body).optString("name", "");
    if (name.isEmpty() || name.contains("/") || name.contains("..")) return null;
    File file = new File(Config.read(context).downloads(context), name);
    return file.exists() ? file : null;
  }

  private Uri uriFor(File file) {
    return FileProvider.getUriForFile(context, context.getPackageName() + ".files", file);
  }

  private static String guessType(String name) {
    String lower = name.toLowerCase();
    if (lower.endsWith(".pdf")) return "application/pdf";
    if (lower.endsWith(".png")) return "image/png";
    if (lower.endsWith(".jpg") || lower.endsWith(".jpeg")) return "image/jpeg";
    if (lower.endsWith(".mp4")) return "video/mp4";
    if (lower.endsWith(".mp3")) return "audio/mpeg";
    if (lower.endsWith(".zip")) return "application/zip";
    if (lower.endsWith(".apk")) return "application/vnd.android.package-archive";
    if (lower.endsWith(".txt")) return "text/plain";
    return "application/octet-stream";
  }

  private static int indexOf(byte[] data, byte[] needle) {
    outer:
    for (int i = 0; i + needle.length <= data.length; i += 1) {
      for (int j = 0; j < needle.length; j += 1) if (data[i + j] != needle[j]) continue outer;
      return i;
    }
    return -1;
  }

  private static byte[] readBounded(InputStream in, int limit) throws IOException {
    java.io.ByteArrayOutputStream buffer = new java.io.ByteArrayOutputStream();
    byte[] block = new byte[8192];
    int read;
    while (buffer.size() < limit && (read = in.read(block)) > 0) buffer.write(block, 0, read);
    return buffer.toByteArray();
  }

  private static byte[] readAll(InputStream in) throws IOException {
    java.io.ByteArrayOutputStream buffer = new java.io.ByteArrayOutputStream();
    byte[] block = new byte[8192];
    int read;
    while ((read = in.read(block)) > 0) buffer.write(block, 0, read);
    return buffer.toByteArray();
  }

  private static void send(OutputStream out, int code, String type, byte[] body) throws IOException {
    String reason = code == 200 ? "OK"
        : code == 400 ? "Bad Request"
        : code == 403 ? "Forbidden"
        : code == 405 ? "Method Not Allowed"
        : "Not Found";
    String head = "HTTP/1.1 " + code + " " + reason + "\r\nContent-Type: " + type
        + "\r\nContent-Length: " + body.length + "\r\nCache-Control: no-store\r\nConnection: close\r\n\r\n";
    out.write(head.getBytes(StandardCharsets.UTF_8));
    out.write(body);
    out.flush();
  }
}
