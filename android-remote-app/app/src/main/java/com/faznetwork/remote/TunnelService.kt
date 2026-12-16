package com.faznetwork.remote

import android.app.Notification
import android.app.NotificationChannel
import android.app.NotificationManager
import android.app.PendingIntent
import android.app.Service
import android.content.Intent
import android.os.Build
import android.os.IBinder
import android.os.PowerManager
import android.net.wifi.WifiManager
import android.util.Base64
import io.socket.client.IO
import io.socket.client.Socket
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.Job
import kotlinx.coroutines.SupervisorJob
import kotlinx.coroutines.cancel
import kotlinx.coroutines.delay
import kotlinx.coroutines.isActive
import kotlinx.coroutines.launch
import okhttp3.MediaType.Companion.toMediaTypeOrNull
import okhttp3.Request
import okhttp3.RequestBody.Companion.toRequestBody
import org.json.JSONArray
import org.json.JSONObject
import java.net.URI

/** Shared live state read by MainActivity. */
object TunnelState {
    @Volatile var running = false
    @Volatile var connected = false
    @Volatile var lastPongMs = 0L
    @Volatile var expiresAtMs = 0L
    @Volatile var bytesUsed = 0L
    // No defaults and no server field: the panel is the hardcoded
    // NetworkHelper.PANEL_BASE_URL, and the gateway is the private
    // address MainActivity detected on the connected Wi-Fi at pairing.
    // An empty gateway is an error, never a guessed address.
    @Volatile var gatewayIp = ""
    @Volatile var sessionToken = ""
    @Volatile var code = ""
    var onChange: (() -> Unit)? = null
    fun notifyChange() { onChange?.invoke() }
}

// Hop-by-hop / encoding headers must never be relayed. OkHttp already
// decompresses gzip bodies, so forwarding the router's original
// content-encoding / content-length / transfer-encoding makes the admin
// browser hang or truncate assets (partial rendering on reload). The
// Express proxy strips the same set again and sets the exact
// Content-Length of the final body.
private val RELAY_ALLOWED_HEADERS = setOf(
    "user-agent", "accept", "accept-language", "content-type",
    "cookie", "origin", "referer",
    // Router HTTP auth + AJAX/cache validators: without authorization
    // Basic/Digest routers loop on 401 forever.
    "authorization", "x-requested-with", "if-none-match", "if-modified-since"
)
private val RELAY_DROP_HEADERS = setOf(
    "content-encoding", "transfer-encoding", "content-length",
    "connection", "keep-alive", "upgrade", "te", "trailers",
    "proxy-connection", "proxy-authenticate", "proxy-authorization"
)

class TunnelService : Service() {
    private var socket: Socket? = null
    // Every relay request runs in its own coroutine on Dispatchers.IO:
    // a page reload fires HTML/CSS/JS/images concurrently over the
    // WebSocket and none of them may queue behind another asset.
    private var scope = CoroutineScope(SupervisorJob() + Dispatchers.IO)
    private var heartbeatJob: Job? = null
    private var wakeLock: PowerManager.WakeLock? = null
    private var wifiLock: WifiManager.WifiLock? = null
    private var reconnectJob: Job? = null
    @Volatile private var reconnectAttempts = 0
    // Scheme that last worked for this gateway. Trying https first for
    // EVERY asset of an http-only router added a failed handshake to
    // each file; once a scheme succeeds it is reused for the session.
    @Volatile private var preferredScheme: String? = null

    override fun onBind(intent: Intent?): IBinder? = null

    override fun onStartCommand(intent: Intent?, flags: Int, startId: Int): Int {
        if (intent?.action == ACTION_STOP) { stopTunnel(); return START_NOT_STICKY }
        startForeground(1, notification())
        TunnelState.running = true
        acquireLocks()
        connect()
        return START_STICKY
    }
    private fun notification(): Notification {
        val nm = getSystemService(NotificationManager::class.java)
        if (Build.VERSION.SDK_INT >= 26) nm.createNotificationChannel(
            NotificationChannel("tunnel", "Remote support", NotificationManager.IMPORTANCE_LOW))
        val openApp = PendingIntent.getActivity(
            this, 0, Intent(this, MainActivity::class.java),
            PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_IMMUTABLE)
        return Notification.Builder(this, "tunnel")
            .setContentTitle("FAZ Care")
            .setContentText("Remote support active / রিমোট সাপোর্ট চালু আছে (max 30 min)")
            .setSmallIcon(R.drawable.ic_stat_faz)
            .setContentIntent(openApp)
            .setOngoing(true)
            .build()
    }
    private fun connect() {
        if (TunnelState.sessionToken.isEmpty() ||
            !NetworkHelper.isPrivateIpv4(TunnelState.gatewayIp)) { stopTunnel(); return }
        if (!scope.isActive) scope = CoroutineScope(SupervisorJob() + Dispatchers.IO)
        NetworkHelper.ensureNetworks(this)
        val opts = IO.Options().apply {
            auth = mapOf("sessionToken" to TunnelState.sessionToken)
            transports = arrayOf("websocket")
            // Brief mobile-data drops must not kill the session: keep
            // reconnecting with the same sessionToken (1s -> 15s backoff)
            // for as long as the foreground service is active. The
            // server keeps the DB session 'active' across reconnects.
            reconnection = true
            reconnectionAttempts = Int.MAX_VALUE
            reconnectionDelay = 1000
            reconnectionDelayMax = 15000
            randomizationFactor = 0.5
            timeout = 20000
            // Route the socket over the upstream network (cellular via
            // requestNetwork, validated Wi-Fi fallback): socket.io uses
            // OkHttp via callFactory/webSocketFactory when set, so the
            // socket factory, DNS and 15s pingInterval of upstreamClient
            // apply.
            val client = NetworkHelper.upstreamClient(this@TunnelService)
            callFactory = client; webSocketFactory = client
        }
        val s = IO.socket(URI.create(NetworkHelper.PANEL_BASE_URL + "/ws/remote-router"), opts)
        socket = s
        s.on("ready") {
            reconnectAttempts = 0
            TunnelState.lastPongMs = System.currentTimeMillis()
            TunnelState.connected = true; TunnelState.notifyChange()
        }
        s.on(Socket.EVENT_CONNECT) { TunnelState.connected = true; TunnelState.notifyChange() }
        s.on(Socket.EVENT_DISCONNECT) { TunnelState.connected = false; TunnelState.notifyChange() }
        s.on(Socket.EVENT_CONNECT_ERROR) { TunnelState.connected = false; TunnelState.notifyChange() }
        s.on("tunnel:pong") {
            TunnelState.lastPongMs = System.currentTimeMillis()
            if (!TunnelState.connected) { TunnelState.connected = true; TunnelState.notifyChange() }
        }
        s.on("tunnel:closed") { stopTunnel() }
        s.on("tunnel:error") {
            // The server sends this when a (re)connect finds the session
            // not active. If the 30-minute window is still open this is
            // usually a transient race (server restart, brief drop), so
            // reconnect with the same sessionToken instead of dying and
            // leaving the admin with a dead "session timeout" page.
            // Bounded attempts: a session the admin really stopped
            // still ends the tunnel within ~2 minutes.
            TunnelState.connected = false; TunnelState.notifyChange()
            val expired = TunnelState.expiresAtMs in 1..System.currentTimeMillis()
            if (!TunnelState.running || expired || reconnectAttempts >= 10) {
                stopTunnel()
            } else if (reconnectJob?.isActive != true) {
                reconnectAttempts++
                reconnectJob = scope.launch {
                    delay(2000L * reconnectAttempts)
                    if (TunnelState.running) {
                        try { s.disconnect() } catch (_: Exception) {}
                        connect()
                    }
                }
            }
        }
        s.on("tunnel:request") { args ->
            val msg = args.firstOrNull() as? JSONObject ?: return@on
            scope.launch { handleRequest(s, msg) }
        }
        // Heartbeat every 15s, matching the server ping interval.
        if (heartbeatJob?.isActive != true) {
            heartbeatJob = scope.launch {
                while (isActive && TunnelState.running) {
                    delay(15000)
                    if (System.currentTimeMillis() > TunnelState.expiresAtMs && TunnelState.expiresAtMs > 0) {
                        stopTunnel(); break
                    }
                    try { socket?.emit("tunnel:ping") } catch (_: Exception) {}
                    // Live UI truth: no pong for 40s = not connected,
                    // even if no disconnect event fired in background.
                    val stale = TunnelState.lastPongMs > 0 &&
                        System.currentTimeMillis() - TunnelState.lastPongMs > 40000
                    if (stale && TunnelState.connected) {
                        TunnelState.connected = false; TunnelState.notifyChange()
                    }
                    if (socket?.connected() != true && TunnelState.running) {
                        try { socket?.connect() } catch (_: Exception) {}
                    }
                }
            }
        }
        s.connect()
    }
    private fun handleRequest(s: Socket, msg: JSONObject) {
        val reqId = msg.optString("reqId")
        try {
            // Router requests go ONLY to the private gateway detected on
            // this phone's Wi-Fi at pairing time. A gateway named by the
            // server is never trusted over the detected one, and if the
            // phone has moved to a different Wi-Fi (detected gateway no
            // longer matches) the request is refused instead of being
            // sent to some other network's device.
            val gateway = TunnelState.gatewayIp
            if (!NetworkHelper.isPrivateIpv4(gateway)) {
                throw IllegalStateException("Router gateway not detected")
            }
            val detectedNow = NetworkHelper.detect(this).gatewayIp
            if (detectedNow != gateway) {
                throw IllegalStateException("Wi-Fi changed; router gateway no longer matches")
            }
            // Path must be a plain absolute path on that gateway: no
            // authority injection ("@host"), no protocol-relative
            // "//host", no backslashes or whitespace tricks.
            val path = msg.optString("path", "/")
            if (!path.startsWith("/") || path.startsWith("//") ||
                path.any { it == '\\' || it == ' ' || it.code < 0x20 }) {
                throw IllegalArgumentException("Invalid router path")
            }
            val method = msg.optString("method", "GET").uppercase()
            if (method !in setOf("GET", "HEAD", "POST", "PUT", "PATCH", "DELETE", "OPTIONS")) {
                throw IllegalArgumentException("Invalid router method")
            }
            val bodyB64 = msg.optString("body", "")
            val body = if (bodyB64.isEmpty()) null else Base64.decode(bodyB64, Base64.DEFAULT)
            val headers = msg.optJSONObject("headers")

            fun attempt(scheme: String): Triple<Int, JSONObject, ByteArray> {
                val rb = Request.Builder().url("$scheme://$gateway$path")
                // Whitelist only: embedded router servers answer 400
                // Bad Request when browser/Cloudflare header bulk
                // (cf_*, X-Forwarded-*, Sec-Fetch-*, panel cookies,
                // br/zstd Accept-Encoding) reaches them. Host is set
                // by OkHttp from the gateway URL itself; Accept-Encoding
                // is OkHttp's own gzip negotiation. The server applies
                // the same whitelist and namespaces router cookies.
                headers?.keys()?.forEach { k ->
                    val lk = k.lowercase()
                    if (lk in RELAY_ALLOWED_HEADERS)
                        rb.header(lk, headers.optString(k))
                }
                val contentType = headers?.optString("content-type")?.toMediaTypeOrNull()
                when (method) {
                    "GET", "HEAD" -> rb.method(method, null)
                    else -> rb.method(method, (body ?: ByteArray(0)).toRequestBody(contentType))
                }
                val client = NetworkHelper.routerClient(this, gateway, insecureTls = scheme == "https")
                client.newCall(rb.build()).execute().use { resp ->
                    val bytes = resp.body?.bytes() ?: ByteArray(0)
                    val outHeaders = JSONObject()
                    resp.headers.forEach { (k, v) ->
                        val lk = k.lowercase()
                        // Set-Cookie is handled below as a list: collapsing
                        // multiple cookies into one JSON value dropped the
                        // router's login session cookie, so a page reload
                        // landed on the router's "session timeout" screen.
                        if (lk != "set-cookie" && lk !in RELAY_DROP_HEADERS) {
                            outHeaders.put(lk, v)
                        }
                    }
                    val cookies = resp.headers.values("Set-Cookie")
                    if (cookies.isNotEmpty()) outHeaders.put("set-cookie", JSONArray(cookies))
                    return Triple(resp.code, outHeaders, bytes)
                }
            }

            // https first (routers that force https; self-signed cert on
            // the private gateway is accepted only inside routerClient
            // for this exact gateway), http fallback when the https
            // attempt cannot even connect / hand-shake. A response of any
            // status from https is final; a mid-request failure is not
            // retried, so a form post is never submitted twice. The
            // scheme that worked is cached, so reloads go straight to it.
            val first = preferredScheme ?: "https"
            val (status, outHeaders, bytes) = try {
                attempt(first).also { preferredScheme = first }
            } catch (e: Exception) {
                val retryable = e is javax.net.ssl.SSLException ||
                    e is java.net.ConnectException || e is java.net.UnknownHostException
                if (!retryable) throw e
                val other = if (first == "https") "http" else "https"
                attempt(other).also { preferredScheme = other }
            }
            synchronized(TunnelState) { TunnelState.bytesUsed += bytes.size + (body?.size ?: 0) }
            val out = JSONObject()
                .put("reqId", reqId).put("status", status)
                .put("headers", outHeaders)
                .put("body", Base64.encodeToString(bytes, Base64.NO_WRAP))
            s.emit("tunnel:response", out)
            TunnelState.notifyChange()
        } catch (e: Exception) {
            val out = JSONObject().put("reqId", reqId).put("status", 502)
                .put("headers", JSONObject().put("content-type", "text/plain"))
                .put("body", Base64.encodeToString(("Router unreachable: " + e.message).toByteArray(), Base64.NO_WRAP))
            s.emit("tunnel:response", out)
        }
    }
    private fun acquireLocks() {
        try {
            val pm = getSystemService(PowerManager::class.java)
            wakeLock = pm?.newWakeLock(PowerManager.PARTIAL_WAKE_LOCK, "fazcare:tunnel")
                ?.apply { setReferenceCounted(false); acquire(31 * 60 * 1000L) }
        } catch (_: Exception) {}
        try {
            val wm = applicationContext.getSystemService(WifiManager::class.java)
            @Suppress("DEPRECATION")
            wifiLock = wm?.createWifiLock(WifiManager.WIFI_MODE_FULL_LOW_LATENCY, "fazcare:tunnel")
                ?.apply { setReferenceCounted(false); acquire() }
        } catch (_: Exception) {}
    }
    private fun releaseLocks() {
        try { if (wakeLock?.isHeld == true) wakeLock?.release() } catch (_: Exception) {}
        try { if (wifiLock?.isHeld == true) wifiLock?.release() } catch (_: Exception) {}
        wakeLock = null; wifiLock = null
    }
    private fun stopTunnel() {
        releaseLocks()
        TunnelState.running = false; TunnelState.connected = false
        preferredScheme = null
        reconnectAttempts = 0
        heartbeatJob?.cancel(); heartbeatJob = null
        reconnectJob?.cancel(); reconnectJob = null
        try { socket?.disconnect() } catch (_: Exception) {}
        socket = null
        NetworkHelper.releaseNetworks(this)
        TunnelState.notifyChange()
        stopForeground(STOP_FOREGROUND_REMOVE); stopSelf()
    }
    override fun onDestroy() {
        TunnelState.running = false
        try { socket?.disconnect() } catch (_: Exception) {}
        scope.cancel()
        super.onDestroy()
    }
    companion object { const val ACTION_STOP = "com.faznetwork.remote.STOP" }
}
