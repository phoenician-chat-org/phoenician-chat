# Called from native code (android/native/bridge.cpp) by name.
-keep class chat.phoenician.engine.NodeRuntime {
    native <methods>;
    public static void onReply(int, java.lang.String);
    public static void onEvent(java.lang.String);
    public static void onReady();
    public static byte[] hwWrap(byte[]);
    public static byte[] hwUnwrap(byte[]);
    public static void hwCommit(byte[]);
    public static byte[] hwRingWrap(byte[]);
    public static byte[] hwRingUnwrap(byte[]);
    public static void hwRingCommit(byte[]);
    public static byte[] hwKey(java.lang.String, byte[]);
}
