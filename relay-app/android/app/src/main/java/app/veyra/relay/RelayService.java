package app.veyra.relay;

import android.app.Notification;
import android.app.NotificationChannel;
import android.app.NotificationManager;
import android.app.PendingIntent;
import android.app.Service;
import android.content.Context;
import android.content.Intent;
import android.os.Build;
import android.os.IBinder;
import android.os.PowerManager;

import java.io.File;
import java.io.IOException;
import java.io.InputStream;
import java.io.FileOutputStream;

// The relay is only useful if it is still there when the phone is in a pocket,
// so it runs in a foreground service with a notification that says so. There is
// no invisible mode on Android: a process that keeps a network connection open
// has to be visible in the shade, and pretending otherwise is how apps get
// killed and reported.
public class RelayService extends Service {
  static final String ACTION_START = "app.veyra.relay.START";
  static final String ACTION_STOP = "app.veyra.relay.STOP";

  private static final String CHANNEL_ID = "relay";
  private static final int NOTIFICATION_ID = 7;
  // Which build's files were copied into the app's folder. A new install copies
  // the relay script again, so an updated app never runs last version's worker.
  private static final String STAMP = "files.stamp";

  private static volatile boolean running = false;
  private PowerManager.WakeLock wakeLock;
  private Thread worker;
  // The window is served by the activity, but the relay can outlive it and
  // still needs the loopback render bridge. Binding here is a no-op when the
  // activity already holds the port, and keeps Relay Chromium working when the
  // screen is off and the activity is gone.
  private BridgeServer bridge;

  static boolean isRunning() {
    return running;
  }

  @Override public IBinder onBind(Intent intent) {
    return null;
  }

  @Override public int onStartCommand(Intent intent, int flags, int startId) {
    if (intent != null && ACTION_STOP.equals(intent.getAction())) {
      stopSelf();
      return START_NOT_STICKY;
    }
    startForeground(NOTIFICATION_ID, notification());
    if (running) return START_STICKY;

    Config config = Config.read(this);
    if (bridge == null) bridge = new BridgeServer(this);
    bridge.start();
    File root = new File(getFilesDir(), "nodejs");
    installAssets(root, config);

    if (!config.paired()) {
      appendLog("!   This phone is not paired yet. Paste the pairing code from Veyra on the app's own screen.\n");
      running = false;
      // Nothing is running, so the notification would be a lie.
      stopForeground(true);
      return START_NOT_STICKY;
    }

    PowerManager power = (PowerManager) getSystemService(Context.POWER_SERVICE);
    wakeLock = power.newWakeLock(PowerManager.PARTIAL_WAKE_LOCK, "veyra:relay");
    wakeLock.setReferenceCounted(false);
    wakeLock.acquire();

    running = true;
    final String logPath = new File(getFilesDir(), "relay.log").getAbsolutePath();
    final String directory = root.getAbsolutePath();
    worker = new Thread(() -> {
      try {
        NodeRuntime.startNode(new String[]{"node", "index.js"}, directory, logPath);
      } catch (Throwable error) {
        appendLog("!   The relay stopped: " + error + "\n");
      } finally {
        running = false;
        stopForeground(true);
        stopSelf();
      }
    }, "veyra-relay");
    worker.start();
    return START_STICKY;
  }

  @Override public void onDestroy() {
    running = false;
    // The bridge is deliberately left listening: it is process-wide, and the
    // activity may still be on screen using it when the relay is stopped.
    if (wakeLock != null && wakeLock.isHeld()) wakeLock.release();
    super.onDestroy();
  }

  private void appendLog(String line) {
    try (FileOutputStream out = new FileOutputStream(new File(getFilesDir(), "relay.log"), true)) {
      out.write(line.getBytes());
    } catch (IOException ignored) {
      // Nothing to do: the log is a convenience, not the relay.
    }
  }

  // The relay script and its bootstrap live in the APK. Android will not run
  // them from there, and assets cannot be required directly, so they are copied
  // into the app's folder once per build.
  private void installAssets(File root, Config config) {
    String stamp = BuildConfig.VERSION_NAME + ":" + BuildConfig.VERSION_CODE;
    File stampFile = new File(root, STAMP);
    boolean fresh = !root.exists() || !stampFile.exists() || !stamp.equals(readStamp(stampFile));
    if (fresh) {
      root.mkdirs();
      copy("nodejs", root);
      writeStamp(stampFile, stamp);
    }
    writeConfig(root, config);
    new File(root, "Downloads").mkdirs();
  }

  private void writeConfig(File root, Config config) {
    // The bootstrap reads this rather than taking the code on a command line,
    // because argv is visible to anything that can read /proc.
    try (FileOutputStream out = new FileOutputStream(new File(root, "config.json"))) {
      org.json.JSONObject json = new org.json.JSONObject();
      json.put("code", config.code);
      json.put("secret", config.secret);
      json.put("server", config.server);
      json.put("downloads", new File(getFilesDir(), "Downloads").getAbsolutePath());
      // Relay Chromium on this phone is the app's own WebView. The relay reaches
      // it on loopback and proves the request came from us with this process's
      // token, so rendering is never open to another app on the device.
      org.json.JSONObject render = new org.json.JSONObject();
      render.put("url", "http://127.0.0.1:" + BridgeServer.PORT + "/render");
      render.put("token", RenderBridge.TOKEN);
      json.put("render", render);
      out.write(json.toString().getBytes());
    } catch (Exception ignored) {
    }
  }

  private String readStamp(File file) {
    try (InputStream in = new java.io.FileInputStream(file)) {
      byte[] block = new byte[128];
      int read = in.read(block);
      return read <= 0 ? "" : new String(block, 0, read).trim();
    } catch (IOException error) {
      return "";
    }
  }

  private void writeStamp(File file, String stamp) {
    try (FileOutputStream out = new FileOutputStream(file)) {
      out.write(stamp.getBytes());
    } catch (IOException ignored) {
    }
  }

  private void copy(String assetPath, File root) {
    try {
      String[] entries = getAssets().list(assetPath);
      if (entries == null || entries.length == 0) {
        copyFile(assetPath, new File(root, assetPath.substring("nodejs/".length())));
        return;
      }
      for (String entry : entries) copy(assetPath + "/" + entry, root);
    } catch (IOException ignored) {
    }
  }

  private void copyFile(String assetPath, File target) {
    target.getParentFile().mkdirs();
    try (InputStream in = getAssets().open(assetPath);
         FileOutputStream out = new FileOutputStream(target)) {
      byte[] block = new byte[64 * 1024];
      int read;
      while ((read = in.read(block)) > 0) out.write(block, 0, read);
    } catch (IOException ignored) {
    }
  }

  private Notification notification() {
    NotificationManager manager = (NotificationManager) getSystemService(Context.NOTIFICATION_SERVICE);
    if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
      NotificationChannel channel = new NotificationChannel(CHANNEL_ID,
          getString(R.string.channel_name), NotificationManager.IMPORTANCE_LOW);
      channel.setDescription(getString(R.string.channel_description));
      channel.setShowBadge(false);
      manager.createNotificationChannel(channel);
    }
    Intent open = new Intent(this, MainActivity.class);
    PendingIntent pending = PendingIntent.getActivity(this, 0, open,
        PendingIntent.FLAG_UPDATE_CURRENT | PendingIntent.FLAG_IMMUTABLE);
    Intent stop = new Intent(this, RelayService.class).setAction(ACTION_STOP);
    PendingIntent stopPending = PendingIntent.getService(this, 1, stop,
        PendingIntent.FLAG_UPDATE_CURRENT | PendingIntent.FLAG_IMMUTABLE);
    Notification.Builder builder = Build.VERSION.SDK_INT >= Build.VERSION_CODES.O
        ? new Notification.Builder(this, CHANNEL_ID)
        : new Notification.Builder(this);
    return builder
        .setContentTitle("Veyra relay is running")
        .setContentText("This phone is carrying pages and files for Veyra.")
        .setSmallIcon(R.drawable.ic_launcher)
        .setContentIntent(pending)
        .setOngoing(true)
        .setPriority(Notification.PRIORITY_LOW)
        .addAction(new Notification.Action.Builder(
            android.graphics.drawable.Icon.createWithResource(this, R.drawable.ic_launcher),
            "Stop", stopPending).build())
        .build();
  }
}
