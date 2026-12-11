package app.veyra.relay;

// Android only lets an app run native code that lives in its library directory,
// so the relay is not a program here: Node is loaded as a library and started
// on a thread of its own.
final class NodeRuntime {
  static {
    System.loadLibrary("veyra_node");
  }

  static native int startNode(String[] arguments, String workingDirectory, String logPath);

  private NodeRuntime() {}
}
