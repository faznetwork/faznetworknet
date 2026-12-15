# FAZ Care release keep rules (R8 minify + shrinkResources).
# The app itself is tiny; the risk is reflection/native-ish behaviour in
# the networking libraries, so keep those whole rather than guess.

# App entry points named from the manifest / intents.
-keep class com.faznetwork.remote.MainActivity { *; }
-keep class com.faznetwork.remote.TunnelService { *; }

# OkHttp + Okio (also ship consumer rules; stated explicitly here).
-keep class okhttp3.** { *; }
-keep interface okhttp3.** { *; }
-keep class okio.** { *; }
-dontwarn okhttp3.**
-dontwarn okio.**
-dontwarn org.conscrypt.**
-dontwarn org.bouncycastle.**
-dontwarn org.openjsse.**

# socket.io / engine.io client (uses reflection + org.json callbacks).
-keep class io.socket.** { *; }
-dontwarn io.socket.**

# org.json is provided by the Android framework.
-keep class org.json.** { *; }
-dontwarn org.json.**

# Kotlin runtime metadata / intrinsics.
-keep class kotlin.Metadata { *; }
-keep class kotlin.jvm.internal.Intrinsics { *; }
-dontwarn kotlin.**
-keepattributes Signature, InnerClasses, EnclosingMethod, *Annotation*
