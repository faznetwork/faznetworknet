package com.faznetwork.remote

import android.Manifest
import android.app.Activity
import android.app.AlertDialog
import android.content.Intent
import android.content.pm.PackageManager
import android.graphics.Color
import android.graphics.Typeface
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
    private var code = ""; private var appSecret = ""
    private var ispName = "ISP"
    private var consentChecked = false
    private var codeDraft = ""
    private var codeInputRef: EditText? = null
    private var screen = "code" // code | consent | active
    private var tickRunnable: Runnable? = null
    // Fixed panel server (NetworkHelper.PANEL_BASE_URL): the customer
    // only enters the 6-digit code; there is no server input anywhere.
    private val server = NetworkHelper.PANEL_BASE_URL
    private var wifi = WifiInfo("", "", false, false, "none", "")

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
            val tv = TextView(this).apply {
                text = "App error / অ্যাপে সমস্যা:\n" + (e.message ?: e.javaClass.simpleName)
                setPadding(48, 48, 48, 48)
            }
            setContentView(tv)
            AlertDialog.Builder(this).setTitle("FAZ Care")
                .setMessage(e.message ?: e.javaClass.simpleName)
                .setPositiveButton("OK", null).show()
        } catch (_: Exception) {}
    }
    private fun start() {
        // Only runtime permission this app needs: show the foreground
        // notification while a support session is active, so the
        // customer always sees it. No location / nearby-Wi-Fi: gateway
        // detection works without them and the SSID is optional.
        if (Build.VERSION.SDK_INT >= 33 &&
            checkSelfPermission(Manifest.permission.POST_NOTIFICATIONS) != PackageManager.PERMISSION_GRANTED) {
            try { requestPermissions(arrayOf(Manifest.permission.POST_NOTIFICATIONS), 1) }
            catch (_: Exception) {}
        }
        NetworkHelper.ensureNetworks(this)
        root = LinearLayout(this).apply { orientation = LinearLayout.VERTICAL; setPadding(56, 56, 56, 56) }
        setContentView(ScrollView(this).apply { addView(root) })
        TunnelState.onChange = { handler.post { if (TunnelState.running && screen != "active") showActive() } }
        if (TunnelState.running) showActive() else showCodeScreen()
    }
    private fun clear(title: String) {
        tickRunnable?.let { handler.removeCallbacks(it) }; tickRunnable = null
        root.removeAllViews()
        val row = LinearLayout(this).apply { orientation = LinearLayout.HORIZONTAL; gravity = Gravity.END }
        row.addView(Button(this).apply {
            text = if (bn) "English" else "বাংলা"
            setOnClickListener {
                codeInputRef?.let { codeDraft = it.text.toString() }
                bn = !bn
                when (screen) {
                    "consent" -> showConsent(ispName)
                    "active" -> showActive()
                    else -> showCodeScreen()
                }
            }
        })
        root.addView(row)
        root.addView(TextView(this).apply {
            text = title; textSize = 24f; setTypeface(typeface, Typeface.BOLD)
            setTextColor(Color.rgb(0, 110, 65))
        })
    }
    private fun label(s: String) = TextView(this).apply { text = s; textSize = 16f; setPadding(0, 14, 0, 4) }
    private fun bigButton(s: String, color: Int = Color.rgb(0, 140, 75)) = Button(this).apply {
        text = s; setBackgroundColor(color); setTextColor(Color.WHITE); textSize = 17f
        layoutParams = LinearLayout.LayoutParams(-1, -2).apply { topMargin = 24 }
    }
    private fun toast(s: String) = Toast.makeText(this, s, Toast.LENGTH_LONG).show()

    /** The four status lines, shown on the main and active screens. */
    private fun statusLabels(): List<TextView> {
        wifi = try { NetworkHelper.detect(this) } catch (_: Exception) { wifi }
        val wifiText = when {
            wifi.ssid.isNotEmpty() -> wifi.ssid
            wifi.wifiConnected -> t("Connected", "যুক্ত আছে")
            else -> t("Not connected", "যুক্ত নেই")
        }
        val upstreamText = when (wifi.upstream) {
            "cellular" -> t("Mobile Data", "মোবাইল ডাটা")
            "wifi" -> t("Wi-Fi", "ওয়াই-ফাই")
            else -> t("Not detected", "পাওয়া যাচ্ছে না")
        }
        val tunnelText = when {
            TunnelState.running && TunnelState.connected -> t("Connected", "যুক্ত আছে")
            TunnelState.running -> t("Connecting…", "যুক্ত হচ্ছে…")
            else -> t("Off", "বন্ধ")
        }
        return listOf(
            label(t("Wi-Fi: ", "ওয়াই-ফাই: ") + wifiText),
            label(t("Router (gateway): ", "রাউটার (গেটওয়ে): ") +
                (wifi.gatewayIp.ifEmpty { t("Not detected", "পাওয়া যাচ্ছে না") })),
            label(t("Internet (upstream): ", "ইন্টারনেট (আপস্ট্রিম): ") + upstreamText),
            label(t("Support tunnel: ", "সাপোর্ট টানেল: ") + tunnelText)
        )
    }

    private fun showCodeScreen() {
        screen = "code"
        clear("FAZ Care")
        root.addView(label(t(
            "Remote router support from your ISP",
            "আপনার ISP থেকে রিমোট রাউটার সাপোর্ট")))
        statusLabels().forEach { root.addView(it) }
        root.addView(Button(this).apply {
            text = t("Refresh status", "অবস্থা আবার দেখুন")
            layoutParams = LinearLayout.LayoutParams(-2, -2).apply { topMargin = 12 }
            setOnClickListener {
                codeInputRef?.let { codeDraft = it.text.toString() }
                showCodeScreen()
            }
        })
        // Consent, in plain words, before any code is entered.
        root.addView(TextView(this).apply {
            text = t("Before you start — please read", "শুরু করার আগে — অনুগ্রহ করে পড়ুন")
            textSize = 18f; setTypeface(typeface, Typeface.BOLD); setPadding(0, 28, 0, 4)
            setTextColor(Color.rgb(0, 110, 65))
        })
        root.addView(label(t(
            "• Your ISP can open only your router settings page, for at most 30 minutes.\n" +
            "• Your phone, photos, messages and other apps are never touched.\n" +
            "• You can stop the session anytime with the Stop button.\n" +
            "• Only enter a code your ISP gave you for this support session. " +
            "Never enter a code a stranger sent you.",
            "• আপনার ISP শুধু আপনার রাউটারের সেটিংস পেজ খুলতে পারবে, সর্বোচ্চ ৩০ মিনিটের জন্য।\n" +
            "• আপনার ফোন, ছবি, মেসেজ বা অন্য অ্যাপ কখনোই ছোঁয়া হবে না।\n" +
            "• স্টপ বোতাম দিয়ে যেকোনো সময় সেশন বন্ধ করতে পারবেন।\n" +
            "• শুধু এই সাপোর্ট সেশনের জন্য আপনার ISP-এর দেওয়া কোডই দিন। " +
            "অপরিচিত কারো পাঠানো কোড কখনোই দেবেন না।")))
        val consent = CheckBox(this).apply {
            text = t("I understand and agree", "আমি বুঝেছি এবং সম্মত আছি")
            textSize = 16f; isChecked = consentChecked; setPadding(0, 20, 0, 4)
            setOnCheckedChangeListener { _, checked -> consentChecked = checked }
        }
        root.addView(consent)
        val codeInput = EditText(this).apply {
            hint = t("6-digit code from your ISP", "ISP থেকে পাওয়া ৬ সংখ্যার কোড")
            inputType = InputType.TYPE_CLASS_NUMBER; textSize = 30f; gravity = Gravity.CENTER
            setPadding(24, 32, 24, 32); setBackgroundColor(Color.rgb(240, 247, 243))
            setText(codeDraft)
        }
        codeInputRef = codeInput
        root.addView(label(t("Enter code", "কোড দিন"))); root.addView(codeInput)
        root.addView(bigButton(t("Continue", "এগিয়ে যান")).apply {
            setOnClickListener {
                code = codeInput.text.toString().trim(); codeDraft = code
                if (!consentChecked) {
                    toast(t("Please tick \"I understand and agree\" first",
                        "আগে \"আমি বুঝেছি এবং সম্মত আছি\"-তে টিক দিন"))
                    return@setOnClickListener
                }
                if (code.length != 6) { toast(t("Enter the 6-digit code", "৬ সংখ্যার কোড দিন")); return@setOnClickListener }
                wifi = try { NetworkHelper.detect(this@MainActivity) } catch (_: Exception) { wifi }
                if (!wifi.wifiConnected || wifi.gatewayIp.isEmpty()) {
                    toast(t("Connect to your router Wi-Fi first", "আগে রাউটারের ওয়াই-ফাইয়ে যুক্ত হোন"))
                    return@setOnClickListener
                }
                if (!NetworkHelper.isPrivateIpv4(wifi.gatewayIp)) {
                    toast(t("Router gateway is not a private address; cannot continue",
                        "রাউটারের গেটওয়ে প্রাইভেট ঠিকানা নয়; এগোনো যাবে না"))
                    return@setOnClickListener
                }
                preview()
            }
        })
    }
    private fun postJson(path: String, body: JSONObject, cb: (JSONObject?, String?) -> Unit) {
        pool.execute {
            try {
                // Give the cellular leg a few seconds to come up when
                // the router Wi-Fi has no internet (see awaitUpstream).
                NetworkHelper.awaitUpstream(this)
                val req = Request.Builder().url(server + path)
                    .post(body.toString().toRequestBody("application/json".toMediaType()))
                    .apply {
                        // Pairing requests carry the signing-cert hash so
                        // the server can recognise a genuine build.
                        NetworkHelper.appIntegrityHeader(this@MainActivity)
                            ?.let { header("X-App-Integrity", it) }
                    }
                    .build()
                NetworkHelper.upstreamClient(this).newCall(req).execute().use { r ->
                    val text = r.body?.string() ?: "{}"
                    val json = JSONObject(text)
                    handler.post {
                        if (r.isSuccessful && json.optBoolean("success")) cb(json, null)
                        else cb(null, json.optString("message", "HTTP ${r.code}"))
                    }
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
            ispName = json.optString("tenantName", "ISP")
            showConsent(ispName)
        }
    }
    private fun showConsent(isp: String) {
        screen = "consent"; ispName = isp
        clear(t("Allow remote support?", "রিমোট সাপোর্টের অনুমতি দেবেন?"))
        root.addView(label(t("Your ISP: ", "আপনার ISP: ") + isp))
        statusLabels().forEach { root.addView(it) }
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
            TunnelState.code = code; TunnelState.gatewayIp = wifi.gatewayIp
            TunnelState.sessionToken = json.optString("sessionToken")
            TunnelState.expiresAtMs = System.currentTimeMillis() + 30 * 60 * 1000
            TunnelState.bytesUsed = 0
            startForegroundService(Intent(this, TunnelService::class.java))
            showActive()
        }
    }
    private fun showActive() {
        screen = "active"
        clear(t("Remote support active", "রিমোট সাপোর্ট চালু আছে"))
        val statusBox = LinearLayout(this).apply { orientation = LinearLayout.VERTICAL }
        root.addView(statusBox)
        val timer = label(""); val data = label("")
        root.addView(timer); root.addView(data)
        root.addView(bigButton(t("Stop Now", "এখনই বন্ধ করুন"), Color.rgb(200, 30, 30)).apply {
            setOnClickListener { stopSession() }
        })
        val tick = object : Runnable {
            override fun run() {
                if (!TunnelState.running) { showCodeScreen(); return }
                val left = ((TunnelState.expiresAtMs - System.currentTimeMillis()) / 1000).coerceAtLeast(0)
                statusBox.removeAllViews()
                statusLabels().forEach { statusBox.addView(it) }
                timer.text = t("Time left: ", "বাকি সময়: ") + "%02d:%02d".format(left / 60, left % 60)
                data.text = t("Data used: ", "ডাটা ব্যবহার: ") + "%.1f MB".format(TunnelState.bytesUsed / 1048576.0)
                if (left <= 0) { stopSession(); return }
                handler.postDelayed(this, 1000)
            }
        }
        tickRunnable = tick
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
