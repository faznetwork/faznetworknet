package com.faznetwork.remote

import android.Manifest
import android.app.Activity
import android.app.AlertDialog
import android.content.Intent
import android.content.pm.PackageManager
import android.graphics.Color
import android.os.Build
import android.os.Bundle
import android.os.Handler
import android.os.Looper
import android.text.InputType
import android.view.Gravity
import android.widget.*
import okhttp3.MediaType.Companion.toMediaType
import okhttp3.Request
import okhttp3.RequestBody.Companion.toRequestBody
import org.json.JSONObject
import java.util.concurrent.Executors

class MainActivity : Activity() {
    private var bn = true
    private val pool = Executors.newSingleThreadExecutor()
    private val handler = Handler(Looper.getMainLooper())
    private lateinit var root: LinearLayout
    private var code = ""; private var appSecret = ""; private var server = "https://faznetwork.com"
    private var wifi = WifiInfo("", "", false, false)

    private fun t(en: String, bnText: String) = if (bn) bnText else en
    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)
        Thread.setDefaultUncaughtExceptionHandler { _, e ->
            try { handler.post { showError(e) } } catch (_: Exception) {}
        }
        try { start() } catch (e: Exception) { showError(e) }
    }
    private fun showError(e: Throwable) {
        try {
            val tv = TextView(this).apply { text = "App error / অ্যাপে সমস্যা:\n" + (e.message ?: e.javaClass.simpleName); setPadding(48,48,48,48) }
            setContentView(tv)
            AlertDialog.Builder(this).setTitle("FAZ Remote Router").setMessage(e.message ?: e.javaClass.simpleName).setPositiveButton("OK", null).show()
        } catch (_: Exception) {}
    }
    private fun start() {
        val perms = mutableListOf(Manifest.permission.ACCESS_FINE_LOCATION)
        if (Build.VERSION.SDK_INT >= 33) { perms += Manifest.permission.POST_NOTIFICATIONS; perms += Manifest.permission.NEARBY_WIFI_DEVICES }
        val missing = perms.filter { try { checkSelfPermission(it) != PackageManager.PERMISSION_GRANTED } catch (_: Exception) { false } }
        if (missing.isNotEmpty()) try { requestPermissions(missing.toTypedArray(), 1) } catch (_: Exception) {}
        root = LinearLayout(this).apply { orientation = LinearLayout.VERTICAL; setPadding(48, 48, 48, 48) }
        setContentView(ScrollView(this).apply { addView(root) })
        TunnelState.onChange = { handler.post { if (TunnelState.running) showActive() } }
        showCodeScreen()
    }
    private fun clear(title: String) {
        root.removeAllViews()
        val row = LinearLayout(this).apply { orientation = LinearLayout.HORIZONTAL; gravity = Gravity.END }
        row.addView(Button(this).apply { text = if (bn) "English" else "বাংলা"; setOnClickListener { bn = !bn; showCodeScreen() } })
        root.addView(row)
        root.addView(TextView(this).apply { text = title; textSize = 22f; setTextColor(Color.rgb(0, 120, 70)) })
    }
    private fun label(s: String) = TextView(this).apply { text = s; textSize = 16f; setPadding(0, 16, 0, 4) }
    private fun bigButton(s: String, color: Int = Color.rgb(0, 150, 80)) = Button(this).apply {
        text = s; setBackgroundColor(color); setTextColor(Color.WHITE); textSize = 17f
        layoutParams = LinearLayout.LayoutParams(-1, -2).apply { topMargin = 24 }
    }
    private fun toast(s: String) = Toast.makeText(this, s, Toast.LENGTH_LONG).show()

    private fun showCodeScreen() {
        wifi = try { NetworkHelper.detect(this) } catch (_: Exception) { WifiInfo("", "", false, false) }
        clear(t("FAZ Remote Router", "FAZ রিমোট রাউটার"))
        root.addView(label(t("Wi-Fi: ", "ওয়াই-ফাই: ") + (wifi.ssid.ifEmpty { "—" })))
        root.addView(label(t("Router IP: ", "রাউটার IP: ") + (wifi.gatewayIp.ifEmpty { "—" })))
        root.addView(label(when {
            wifi.wifiHasInternet -> t("Internet: Wi-Fi", "ইন্টারনেট: ওয়াই-ফাই")
            wifi.onMobileData -> t("Internet: Mobile Data (router Wi-Fi has no internet)", "ইন্টারনেট: মোবাইল ডাটা (রাউটারে ইন্টারনেট নেই)")
            else -> t("Internet: not detected", "ইন্টারনেট: পাওয়া যাচ্ছে না")
        }))
        val serverInput = EditText(this).apply { setText(server); hint = t("ISP server", "ISP সার্ভার") }
        root.addView(label(t("ISP server", "ISP সার্ভার"))); root.addView(serverInput)
        val codeInput = EditText(this).apply {
            hint = t("6-digit code from your ISP", "ISP থেকে পাওয়া ৬ সংখ্যার কোড")
            inputType = InputType.TYPE_CLASS_NUMBER; textSize = 24f; gravity = Gravity.CENTER
        }
        root.addView(label(t("Enter code", "কোড দিন"))); root.addView(codeInput)
        root.addView(bigButton(t("Continue", "এগিয়ে যান")).apply {
            setOnClickListener {
                code = codeInput.text.toString().trim()
                server = serverInput.text.toString().trim().trimEnd('/').ifEmpty { "https://faznetwork.com" }
                if (code.length != 6) { toast(t("Enter the 6-digit code", "৬ সংখ্যার কোড দিন")); return@setOnClickListener }
                wifi = try { NetworkHelper.detect(this@MainActivity) } catch (_: Exception) { WifiInfo("", "", false, false) }
                if (wifi.gatewayIp.isEmpty()) { toast(t("Connect to your router Wi-Fi first", "আগে রাউটারের ওয়াই-ফাইয়ে যুক্ত হোন")); return@setOnClickListener }
                preview()
            }
        })
    }
    private fun postJson(path: String, body: JSONObject, cb: (JSONObject?, String?) -> Unit) {
        pool.execute {
            try {
                val req = Request.Builder().url(server + path)
                    .post(body.toString().toRequestBody("application/json".toMediaType())).build()
                NetworkHelper.internetClient(this).newCall(req).execute().use { r ->
                    val text = r.body?.string() ?: "{}"
                    val json = JSONObject(text)
                    handler.post { if (r.isSuccessful && json.optBoolean("success")) cb(json, null) else cb(null, json.optString("message", "HTTP ${r.code}")) }
                }
            } catch (e: Exception) { handler.post { cb(null, e.message) } }
        }
    }
    private fun preview() {
        val body = JSONObject().put("code", code).put("wifi_ssid", wifi.ssid)
            .put("gateway_ip", wifi.gatewayIp).put("device_name", Build.MODEL)
        postJson("/api/remote-router/pair/preview", body) { json, err ->
            if (json == null) { toast(err ?: "Error"); return@postJson }
            appSecret = json.optString("app_secret")
            showConsent(json.optString("tenantName", "ISP"))
        }
    }
    private fun showConsent(isp: String) {
        clear(t("Allow remote support?", "রিমোট সাপোর্টের অনুমতি দেবেন?"))
        root.addView(label(t("Your ISP: ", "আপনার ISP: ") + isp))
        root.addView(label(t(
            "Your ISP can only open your router settings page for 30 minutes — never your phone, photos, or messages. You can stop anytime.",
            "আপনার ISP শুধু ৩০ মিনিট আপনার রাউটারের সেটিংস পেজ খুলতে পারবে — আপনার ফোন, ছবি বা মেসেজ কখনোই নয়। যেকোনো সময় বন্ধ করতে পারবেন।")))
        root.addView(bigButton(t("Allow for 30 minutes", "৩০ মিনিটের জন্য অনুমতি দিন")).apply {
            setOnClickListener { allow() }
        })
        root.addView(bigButton(t("Cancel", "বাতিল"), Color.GRAY).apply { setOnClickListener { showCodeScreen() } })
    }
    private fun allow() {
        val body = JSONObject().put("code", code).put("app_secret", appSecret)
        postJson("/api/remote-router/pair/allow", body) { json, err ->
            if (json == null) { toast(err ?: "Error"); return@postJson }
            TunnelState.server = server; TunnelState.code = code
            TunnelState.sessionToken = json.optString("sessionToken")
            TunnelState.expiresAtMs = System.currentTimeMillis() + 30 * 60 * 1000
            TunnelState.bytesUsed = 0
            startForegroundService(Intent(this, TunnelService::class.java))
            showActive()
        }
    }
    private fun showActive() {
        clear(t("Remote support active", "রিমোট সাপোর্ট চালু আছে"))
        val status = label(""); val timer = label(""); val data = label("")
        root.addView(status); root.addView(timer); root.addView(data)
        root.addView(bigButton(t("Stop Now", "এখনই বন্ধ করুন"), Color.rgb(200, 30, 30)).apply {
            setOnClickListener { stopSession() }
        })
        val tick = object : Runnable {
            override fun run() {
                if (!TunnelState.running) { showCodeScreen(); return }
                val left = ((TunnelState.expiresAtMs - System.currentTimeMillis()) / 1000).coerceAtLeast(0)
                status.text = if (TunnelState.connected) t("Connected", "যুক্ত আছে") else t("Connecting…", "যুক্ত হচ্ছে…")
                timer.text = t("Time left: ", "বাকি সময়: ") + "%02d:%02d".format(left / 60, left % 60)
                data.text = t("Data used: ", "ডাটা ব্যবহার: ") + "%.1f MB".format(TunnelState.bytesUsed / 1048576.0)
                if (left <= 0) { stopSession(); return }
                handler.postDelayed(this, 1000)
            }
        }
        handler.post(tick)
    }
    private fun stopSession() {
        val body = JSONObject().put("session_token", TunnelState.sessionToken).put("code", code)
        postJson("/api/remote-router/pair/stop", body) { _, _ -> }
        startService(Intent(this, TunnelService::class.java).setAction(TunnelService.ACTION_STOP))
        TunnelState.running = false
        showCodeScreen()
    }
}
