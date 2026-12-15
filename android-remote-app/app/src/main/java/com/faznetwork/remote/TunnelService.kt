package com.faznetwork.remote

import android.app.Notification
import android.app.NotificationChannel
import android.app.NotificationManager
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
    @Volatile var server = "https://faznetwork.com"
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
        return Notification.Builder(this, "tunnel")
            .setContentTitle("FAZ Remote Router")
            .setContentText("Remote support session active (max 30 minutes)")
            .setSmallIcon(android.R.drawable.stat_sys_data_bluetooth).build()
    }
    private fun connect() {
        val opts = IO.Options().apply {
            auth = mapOf("sessionToken" to TunnelState.sessionToken)
            transports = arrayOf("websocket")
            reconnection = true
            // Route socket over internet network (cellular when Wi-Fi offline):
            // socket.io uses OkHttp via callFactory/webSocketFactory when set.
            val client = NetworkHelper.internetClient(this@TunnelService)
            callFactory = client; webSocketFactory = client
        }
        val s = IO.socket(URI.create(TunnelState.server.trimEnd('/') + "/ws/remote-router"), opts)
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
            val gateway = msg.optString("gatewayIp").ifEmpty { "192.168.0.1" }
            val path = msg.optString("path", "/")
            val method = msg.optString("method", "GET")
            val bodyB64 = msg.optString("body", "")
            val body = if (bodyB64.isEmpty()) null else Base64.decode(bodyB64, Base64.DEFAULT)
            val rb = Request.Builder().url("http://$gateway$path")
            val headers = msg.optJSONObject("headers")
            headers?.keys()?.forEach { k ->
                val lk = k.lowercase()
                if (lk !in setOf("host", "content-length", "connection", "accept-encoding"))
                    rb.header(k, headers.optString(k))
            }
            val contentType = headers?.optString("content-type")?.toMediaTypeOrNull()
            when (method.uppercase()) {
                "GET", "HEAD" -> rb.method(method.uppercase(), null)
                else -> rb.method(method.uppercase(), (body ?: ByteArray(0)).toRequestBody(contentType))
            }
            NetworkHelper.routerClient(this).newCall(rb.build()).execute().use { resp ->
                val bytes = resp.body?.bytes() ?: ByteArray(0)
                TunnelState.bytesUsed += bytes.size + (body?.size ?: 0)
                val outHeaders = JSONObject()
                resp.headers.forEach { (k, v) -> outHeaders.put(k.lowercase(), v) }
                val out = JSONObject()
                    .put("reqId", reqId).put("status", resp.code)
                    .put("headers", outHeaders)
                    .put("body", Base64.encodeToString(bytes, Base64.NO_WRAP))
                s.emit("tunnel:response", out)
                TunnelState.notifyChange()
            }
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
        TunnelState.notifyChange()
        stopForeground(STOP_FOREGROUND_REMOVE); stopSelf()
    }
    override fun onDestroy() { TunnelState.running = false; try { socket?.disconnect() } catch (_: Exception) {}; super.onDestroy() }
    companion object { const val ACTION_STOP = "com.faznetwork.remote.STOP" }
}
