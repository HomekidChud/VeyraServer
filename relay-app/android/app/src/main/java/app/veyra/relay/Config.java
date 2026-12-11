package app.veyra.relay;

import android.content.Context;

import org.json.JSONObject;

import java.io.ByteArrayOutputStream;
import java.io.File;
import java.io.FileInputStream;
import java.io.FileOutputStream;
import java.io.InputStream;
import java.nio.charset.StandardCharsets;

// One small JSON file, in the app's own folder, exactly like the desktop app:
// no database, nothing hidden, and deleting it unpairs the phone.
final class Config {
  static final String DEFAULT_SERVER = "https://veyraserver-xscy.onrender.com";

  final String code;
  final String secret;
  final String server;

  Config(String code, String secret, String server) {
    this.code = code == null ? "" : code.trim();
    this.secret = secret == null ? "" : secret.trim();
    this.server = (server == null || server.trim().isEmpty()) ? DEFAULT_SERVER : server.trim();
  }

  boolean paired() {
    return !code.isEmpty() && !secret.isEmpty();
  }

  static File file(Context context) {
    return new File(context.getFilesDir(), "config.json");
  }

  static Config read(Context context) {
    File file = file(context);
    if (!file.exists()) return new Config("", "", DEFAULT_SERVER);
    try (InputStream in = new FileInputStream(file)) {
      ByteArrayOutputStream buffer = new ByteArrayOutputStream();
      byte[] block = new byte[4096];
      int read;
      while ((read = in.read(block)) > 0) buffer.write(block, 0, read);
      JSONObject json = new JSONObject(new String(buffer.toByteArray(), StandardCharsets.UTF_8));
      return new Config(json.optString("code", ""), json.optString("secret", ""),
          json.optString("server", DEFAULT_SERVER));
    } catch (Exception error) {
      return new Config("", "", DEFAULT_SERVER);
    }
  }

  Config save(Context context) {
    try (FileOutputStream out = new FileOutputStream(file(context))) {
      JSONObject json = new JSONObject();
      json.put("code", code);
      json.put("secret", secret);
      json.put("server", server);
      out.write(json.toString().getBytes(StandardCharsets.UTF_8));
      out.flush();
    } catch (Exception ignored) {
      // A config that cannot be written is reported by the relay itself: it will
      // start without a code and say so.
    }
    return this;
  }

  File downloads(Context context) {
    File folder = new File(context.getFilesDir(), "Downloads");
    if (!folder.exists()) folder.mkdirs();
    return folder;
  }
}
