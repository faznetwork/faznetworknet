package com.faznetwork.remote

import android.app.Notification
import android.app.NotificationChannel
import android.app.NotificationManager
import android.app.PendingIntent
import android.app.Service
import android.content.Intent
import android.os.Build
import android.os.IBinder
import android.util.Base64
import io.socket.client.IO
import io.socket.client.Socket
import okhttp3.MediaType.Companion.toMediaTypeOrNull
import okhttp3.Request
import okhttp3.RequestBody.Companion.toRequestBody
import org.json.JSONObject
import java.net.URI
import java.util.concurrent.Executors

/** Shared live state read by MainActivity. */
object TunnelState {
    @Volatile var running = false
    @Volatile var connected = false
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

class TunnelService : Service() {
    private var socket: Socket? = null
    private val pool = Executors.newCachedThreadPool()
    override fun onBind(intent: Intent?): IBinder? = null

    override fun onStartCommand(intent: Intent?, flags: Int, startId: Int): Int {
        if (intent?.action == ACTION_STOP) { stopTunnel(); return START_NOT_STICKY }
        startForeground(1, notification())
        TunnelState.running = true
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
        NetworkHelper.ensureNetworks(this)
        val opts = IO.Options().apply {
            auth = mapOf("sessionToken" to TunnelState.sessionToken)
            transports = arrayOf("websocket")
            reconnection = true
            // Route the socket over the upstream network (cellular via
            // requestNetwork, validated Wi-Fi fallback): socket.io uses
            // OkHttp via callFactory/webSocketFactory when set, so the
            // socket factory and DNS of upstreamClient apply.
            val client = NetworkHelper.upstreamClient(this@TunnelService)
            callFactory = client; webSocketFactory = client
        }
        val s = IO.socket(URI.create(NetworkHelper.PANEL_BASE_URL + "/ws/remote-router"), opts)
        socket = s
        s.on("ready") { TunnelState.connected = true; TunnelState.notifyChange() }
        s.on(Socket.EVENT_DISCONNECT) { TunnelState.connected = false; TunnelState.notifyChange() }
        s.on("tunnel:closed") { stopTunnel() }
        s.on("tunnel:error") { stopTunnel() }
        s.on("tunnel:request") { args ->
            val msg = args.firstOrNull() as? JSONObject ?: return@on
            pool.execute { handleRequest(s, msg) }
        }
        // heartbeat
        pool.execute {
            while (TunnelState.running) {
                try { Thread.sleep(20000) } catch (_: InterruptedException) { break }
                if (System.currentTimeMillis() > TunnelState.expiresAtMs && TunnelState.expiresAtMs > 0) { stopTunnel(); break }
                socket?.emit("tunnel:ping")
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
                headers?.keys()?.forEach { k ->
                    val lk = k.lowercase()
                    if (lk !in setOf("host", "content-length", "connection", "accept-encoding"))
                        rb.header(k, headers.optString(k))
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
                    resp.headers.forEach { (k, v) -> outHeaders.put(k.lowercase(), v) }
                    return Triple(resp.code, outHeaders, bytes)
                }
            }

            // https first (routers that force https; self-signed cert on
            // the private gateway is accepted only inside routerClient
            // for this exact gateway), http fallback when the https
            // attempt cannot even connect / hand-shake. A response of any
            // status from https is final; a mid-request failure is not
            // retried, so a form post is never submitted twice.
            val (status, outHeaders, bytes) = try {
                attempt("https")
            } catch (e: Exception) {
                if (e is javax.net.ssl.SSLException || e is java.net.ConnectException ||
                    e is java.net.UnknownHostException) attempt("http") else throw e
            }
            TunnelState.bytesUsed += bytes.size + (body?.size ?: 0)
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
    private fun stopTunnel() {
        TunnelState.running = false; TunnelState.connected = false
        try { socket?.disconnect() } catch (_: Exception) {}
        socket = null
        NetworkHelper.releaseNetworks(this)
        TunnelState.notifyChange()
        stopForeground(STOP_FOREGROUND_REMOVE); stopSelf()
    }
    override fun onDestroy() { TunnelState.running = false; try { socket?.disconnect() } catch (_: Exception) {}; super.onDestroy() }
    companion object { const val ACTION_STOP = "com.faznetwork.remote.STOP" }
}
