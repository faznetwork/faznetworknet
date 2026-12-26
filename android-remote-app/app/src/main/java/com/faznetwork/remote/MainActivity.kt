package com.faznetwork.remote

import android.Manifest
import android.annotation.SuppressLint
import android.app.Activity
import android.app.AlertDialog
import android.app.DownloadManager
import android.content.Intent
import android.content.pm.PackageManager
import android.content.res.ColorStateList
import android.graphics.Bitmap
import android.graphics.Color
import android.graphics.Typeface
import android.graphics.drawable.GradientDrawable
import android.net.Uri
import android.os.Build
import android.os.Bundle
import android.os.Environment
import android.os.Handler
import android.os.Looper
import android.text.InputFilter
import android.text.InputType
import android.view.Gravity
import android.view.View
import android.view.ViewGroup
import android.webkit.CookieManager
import android.webkit.JavascriptInterface
import android.webkit.URLUtil
import android.webkit.WebChromeClient
import android.webkit.WebResourceError
import android.webkit.WebResourceRequest
import android.webkit.WebResourceResponse
import android.webkit.WebView
import android.webkit.WebViewClient
import android.widget.*
import androidx.swiperefreshlayout.widget.SwipeRefreshLayout
import com.google.android.material.button.MaterialButton
import com.google.android.material.card.MaterialCardView
import okhttp3.MediaType.Companion.toMediaType
import okhttp3.Request
import okhttp3.RequestBody.Companion.toRequestBody
import org.json.JSONObject
import java.util.concurrent.Executors

/**
 * FAZ Care — Material 3 branded UI (v2.3). Views are built in code so
 * the bn/en toggle can rebuild the current screen instantly; the
 * networking, pairing and consent logic is unchanged. Clean natural
 * typography matching the web panel (sans-serif 400/500, #0F172A
 * headings, #475569 secondary) and a dynamic helpline row.
 * Design: deep navy-to-blue gradient header with the FM+Wi-Fi logo,
 * soft-slate background, elevated 18dp rounded cards, status pills.
 */
class MainActivity : Activity() {
    private var bn = true
    private val pool = Executors.newSingleThreadExecutor()
    private val handler = Handler(Looper.getMainLooper())
    private lateinit var root: LinearLayout
    private lateinit var content: LinearLayout
    private lateinit var webViewContainer: LinearLayout
    private lateinit var nativeSupportContainer: ScrollView
    private lateinit var webView: WebView
    private lateinit var swipeRefresh: SwipeRefreshLayout
    private lateinit var progressBar: ProgressBar
    private lateinit var webLoadingOverlay: LinearLayout
    private lateinit var offlineView: LinearLayout
    private lateinit var activeTunnelBanner: TextView
    private val dashboardUrl = NetworkHelper.PANEL_BASE_URL + "/customer/dashboard"
    private var code = ""; private var appSecret = ""
    private var ispName = "ISP"
    // Dynamic helpline from the pairing API (session tenant's
    // configured support phone); empty until preview, never hardcoded.
    private var helpline = ""
    private var consentChecked = false
    private var codeDraft = ""
    private var codeInputRef: EditText? = null
    private var screen = "code" // code | consent | active
    private var tickRunnable: Runnable? = null
    // Fixed panel server (NetworkHelper.PANEL_BASE_URL): the customer
    // only enters the 6-digit code; there is no server input anywhere.
    private val server = NetworkHelper.PANEL_BASE_URL
    private var wifi = WifiInfo("", "", false, false, "none", "")

    // Brand palette (Obsidian Charcoal + Warm-Stone)
    private val navy = Color.parseColor("#18181B")
    private val navyBlue = Color.parseColor("#27272A")
    private val primaryBlue = Color.parseColor("#18181B")
    private val slateBg = Color.parseColor("#FAFAF9")
    private val ink = Color.parseColor("#1C1917")
    private val muted = Color.parseColor("#57534E")
    private val green = Color.parseColor("#137333")
    private val greenBg = Color.parseColor("#E6F4EA")
    private val amber = Color.parseColor("#B06000")
    private val amberBg = Color.parseColor("#FEF7E0")
    private val red = Color.parseColor("#B3261E")
    private val redBg = Color.parseColor("#FCE8E6")

    private fun t(en: String, bnText: String) = if (bn) bnText else en
    private fun dp(v: Int) = (v * resources.displayMetrics.density).toInt()
    private fun lp(w: Int = -1, h: Int = -2, top: Int = 0, bottom: Int = 0, start: Int = 0) =
        LinearLayout.LayoutParams(w, h).apply {
            topMargin = dp(top); bottomMargin = dp(bottom); marginStart = dp(start)
        }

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
                setPadding(dp(24), dp(24), dp(24), dp(24))
            }
            setContentView(tv)
            AlertDialog.Builder(this).setTitle("FAZ Care")
                .setMessage(e.message ?: e.javaClass.simpleName)
                .setPositiveButton("OK", null).show()
        } catch (_: Exception) {}
    }
    @SuppressLint("SetJavaScriptEnabled")
    private fun start() {
        if (Build.VERSION.SDK_INT >= 33 &&
            checkSelfPermission(Manifest.permission.POST_NOTIFICATIONS) != PackageManager.PERMISSION_GRANTED) {
            try { requestPermissions(arrayOf(Manifest.permission.POST_NOTIFICATIONS), 1) }
            catch (_: Exception) {}
        }
        NetworkHelper.ensureNetworks(this)

        val mainRoot = FrameLayout(this)
        webViewContainer = LinearLayout(this).apply {
            orientation = LinearLayout.VERTICAL
            setBackgroundColor(Color.parseColor("#FAFAF9"))
            layoutParams = FrameLayout.LayoutParams(-1, -1)
        }

        val topBar = LinearLayout(this).apply {
            orientation = LinearLayout.HORIZONTAL
            gravity = Gravity.CENTER_VERTICAL
            setBackgroundColor(navy)
            setPadding(dp(14), dp(8), dp(14), dp(8))
        }
        topBar.addView(text("Faz Care", 15.5f, Color.WHITE, bold = true).apply {
            layoutParams = LinearLayout.LayoutParams(0, -2, 1f)
        })
        topBar.addView(TextView(this).apply {
            text = t("6-Digit Support", "৬-ডিজিট সাপোর্ট")
            textSize = 12f
            setTextColor(Color.WHITE)
            typeface = panelTypeface(true)
            setPadding(dp(12), dp(6), dp(12), dp(6))
            background = rounded(Color.parseColor("#26FFFFFF"), 999, Color.parseColor("#55FFFFFF"), 1)
            setOnClickListener { showNativeSupport() }
        })
        webViewContainer.addView(topBar)

        progressBar = ProgressBar(this, null, android.R.attr.progressBarStyleHorizontal).apply {
            max = 100
            visibility = View.GONE
            layoutParams = LinearLayout.LayoutParams(-1, dp(3))
        }
        webViewContainer.addView(progressBar)

        activeTunnelBanner = TextView(this).apply {
            text = t("Remote support session active — Tap to manage", "রিমোট সাপোর্ট চালু আছে — দেখতে ট্যাপ করুন")
            textSize = 12.5f
            setTextColor(green)
            setBackgroundColor(greenBg)
            setPadding(dp(14), dp(8), dp(14), dp(8))
            gravity = Gravity.CENTER
            visibility = View.GONE
            setOnClickListener { showNativeSupport() }
        }
        webViewContainer.addView(activeTunnelBanner)

        val webStage = FrameLayout(this).apply {
            layoutParams = LinearLayout.LayoutParams(-1, 0, 1f)
        }

        webView = WebView(this).apply {
            layoutParams = FrameLayout.LayoutParams(-1, -1)
            settings.javaScriptEnabled = true
            settings.domStorageEnabled = true
            settings.databaseEnabled = true
            settings.useWideViewPort = true
            settings.loadWithOverviewMode = true
            val cm = CookieManager.getInstance()
            cm.setAcceptCookie(true)
            cm.setAcceptThirdPartyCookies(this, true)
            addJavascriptInterface(FazCareBridge(), "FazCareNative")
            webChromeClient = object : WebChromeClient() {
                override fun onProgressChanged(view: WebView?, newProgress: Int) {
                    progressBar.progress = newProgress
                    progressBar.visibility = if (newProgress in 1..99) View.VISIBLE else View.GONE
                    if (newProgress >= 85) webLoadingOverlay.visibility = View.GONE
                }
            }
            webViewClient = object : WebViewClient() {
                override fun onPageStarted(view: WebView?, url: String?, favicon: Bitmap?) {
                    offlineView.visibility = View.GONE
                    webView.visibility = View.VISIBLE
                }
                override fun onPageFinished(view: WebView?, url: String?) {
                    webLoadingOverlay.visibility = View.GONE
                    swipeRefresh.isRefreshing = false
                    CookieManager.getInstance().flush()
                }
                override fun shouldOverrideUrlLoading(view: WebView?, request: WebResourceRequest?): Boolean {
                    val uri = request?.url ?: return false
                    val s = uri.toString()
                    val scheme = uri.scheme?.lowercase() ?: ""
                    if (scheme in listOf("tel", "mailto", "whatsapp") || s.startsWith("https://wa.me/")) {
                        try {
                            val act = if (scheme == "tel") Intent.ACTION_DIAL else Intent.ACTION_VIEW
                            startActivity(Intent(act, uri))
                        } catch (_: Exception) {}
                        return true
                    }
                    return false
                }
                override fun onReceivedError(view: WebView?, request: WebResourceRequest?, error: WebResourceError?) {
                    if (request?.isForMainFrame == true) {
                        swipeRefresh.isRefreshing = false
                        webLoadingOverlay.visibility = View.GONE
                        webView.visibility = View.GONE
                        offlineView.visibility = View.VISIBLE
                    }
                }
                override fun onReceivedHttpError(view: WebView?, request: WebResourceRequest?, errorResponse: WebResourceResponse?) {
                    if (request?.isForMainFrame == true && (errorResponse?.statusCode ?: 0) >= 500) {
                        swipeRefresh.isRefreshing = false
                        webLoadingOverlay.visibility = View.GONE
                        webView.visibility = View.GONE
                        offlineView.visibility = View.VISIBLE
                    }
                }
            }
            setDownloadListener { url, userAgent, contentDisposition, mimetype, _ ->
                try {
                    val req = DownloadManager.Request(Uri.parse(url)).apply {
                        setMimeType(mimetype)
                        addRequestHeader("Cookie", CookieManager.getInstance().getCookie(url) ?: "")
                        addRequestHeader("User-Agent", userAgent)
                        setTitle(URLUtil.guessFileName(url, contentDisposition, mimetype))
                        setNotificationVisibility(DownloadManager.Request.VISIBILITY_VISIBLE_NOTIFY_COMPLETED)
                        setDestinationInExternalPublicDir(Environment.DIRECTORY_DOWNLOADS, URLUtil.guessFileName(url, contentDisposition, mimetype))
                    }
                    (getSystemService(DOWNLOAD_SERVICE) as DownloadManager).enqueue(req)
                    toast(t("Downloading file…", "ফাইল ডাউনলোড হচ্ছে…"))
                } catch (_: Exception) {
                    try { startActivity(Intent(Intent.ACTION_VIEW, Uri.parse(url))) } catch (_: Exception) {}
                }
            }
        }
        swipeRefresh = SwipeRefreshLayout(this).apply {
            layoutParams = FrameLayout.LayoutParams(-1, -1)
            setColorSchemeColors(Color.parseColor("#18181B"))
            setOnChildScrollUpCallback { _, _ -> webView.scrollY > 0 }
            setOnRefreshListener { webView.reload() }
            addView(webView)
        }
        webStage.addView(swipeRefresh)

        webLoadingOverlay = LinearLayout(this).apply {
            orientation = LinearLayout.VERTICAL
            gravity = Gravity.CENTER
            setBackgroundColor(Color.parseColor("#FAFAF9"))
            setPadding(dp(24), dp(32), dp(24), dp(32))
            layoutParams = FrameLayout.LayoutParams(-1, -1)
            addView(ProgressBar(this@MainActivity).apply {
                layoutParams = LinearLayout.LayoutParams(dp(42), dp(42))
            })
            addView(text(t("Loading FAZ Care…", "FAZ Care লোড হচ্ছে…"), 15f, ink, bold = true).apply {
                gravity = Gravity.CENTER; layoutParams = lp(top = 14)
            })
            addView(outlinedButton(t("Open 6-Digit Support Code", "৬-ডিজিট সাপোর্ট কোড খুলুন"), primaryBlue, top = 20).apply {
                setOnClickListener { showNativeSupport() }
            })
        }
        webStage.addView(webLoadingOverlay)

        offlineView = LinearLayout(this).apply {
            orientation = LinearLayout.VERTICAL
            gravity = Gravity.CENTER
            setBackgroundColor(Color.parseColor("#FAFAF9"))
            setPadding(dp(24), dp(32), dp(24), dp(32))
            visibility = View.GONE
            layoutParams = FrameLayout.LayoutParams(-1, -1)
            addView(text(t("Unable to load dashboard", "ড্যাশবোর্ড লোড করা যাচ্ছে না"), 18f, ink, bold = true).apply { gravity = Gravity.CENTER })
            addView(text(t("Check your connection or open the 6-digit router support tool directly.", "ইন্টারনেট সংযোগ পরীক্ষা করুন অথবা সরাসরি ৬-ডিজিটের রাউটার সাপোর্ট খুলুন।"), 13.5f, muted).apply {
                gravity = Gravity.CENTER; layoutParams = lp(top = 8, bottom = 18)
            })
            addView(primaryButton(t("Retry", "আবার চেষ্টা করুন"), top = 6).apply {
                setOnClickListener {
                    offlineView.visibility = View.GONE
                    webLoadingOverlay.visibility = View.VISIBLE
                    webView.visibility = View.VISIBLE
                    webView.loadUrl(dashboardUrl)
                }
            })
            addView(outlinedButton(t("Open 6-Digit Support Code", "৬-ডিজিট সাপোর্ট কোড খুলুন"), primaryBlue, top = 12).apply {
                setOnClickListener { showNativeSupport() }
            })
        }
        webStage.addView(offlineView)
        webViewContainer.addView(webStage)

        root = LinearLayout(this).apply {
            orientation = LinearLayout.VERTICAL; setBackgroundColor(slateBg)
        }
        nativeSupportContainer = ScrollView(this).apply {
            setBackgroundColor(slateBg); isFillViewport = true
            visibility = View.GONE
            layoutParams = FrameLayout.LayoutParams(-1, -1)
            addView(root)
        }

        mainRoot.addView(webViewContainer)
        mainRoot.addView(nativeSupportContainer)
        setContentView(mainRoot)

        TunnelState.onChange = {
            handler.post {
                activeTunnelBanner.visibility = if (TunnelState.running) View.VISIBLE else View.GONE
                if (TunnelState.running && screen != "active") showActive()
            }
        }
        if (TunnelState.running) {
            activeTunnelBanner.visibility = View.VISIBLE
            showActive()
            showNativeSupport()
        } else {
            showCodeScreen()
        }
        webView.loadUrl(dashboardUrl)
        fetchStartupBranding()
    }

    inner class FazCareBridge {
        @JavascriptInterface
        fun openRemoteSupport() {
            handler.post { showNativeSupport() }
        }
        @JavascriptInterface
        fun isNativeApp(): Boolean = true
        @JavascriptInterface
        fun getAppVersion(): String = "3.3"
    }

    private fun showNativeSupport() {
        webViewContainer.visibility = View.GONE
        nativeSupportContainer.visibility = View.VISIBLE
        if (TunnelState.running && screen != "active") showActive()
    }

    private fun showWebView() {
        nativeSupportContainer.visibility = View.GONE
        webViewContainer.visibility = View.VISIBLE
        activeTunnelBanner.visibility = if (TunnelState.running) View.VISIBLE else View.GONE
    }

    @Deprecated("Deprecated in Java")
    override fun onBackPressed() {
        if (::nativeSupportContainer.isInitialized && nativeSupportContainer.visibility == View.VISIBLE) {
            showWebView()
            return
        }
        if (::webView.isInitialized && webView.visibility == View.VISIBLE && webView.canGoBack()) {
            webView.goBack()
            return
        }
        @Suppress("DEPRECATION")
        super.onBackPressed()
    }

    // --- Shared building blocks -------------------------------------------
    private fun rounded(color: Int, radiusDp: Int, stroke: Int? = null, strokeDp: Int = 1) =
        GradientDrawable().apply {
            shape = GradientDrawable.RECTANGLE
            cornerRadius = dp(radiusDp).toFloat(); setColor(color)
            if (stroke != null) setStroke(dp(strokeDp), stroke)
        }
    private fun gradient(colors: IntArray, radiusDp: Int = 0) =
        GradientDrawable(GradientDrawable.Orientation.LEFT_RIGHT, colors).apply {
            cornerRadius = dp(radiusDp).toFloat()
        }
    // Web-panel typography: bundled Inter (Latin) + Hind Siliguri
    // (Bengali), 400 body / 500 headings, no monospace.
    private fun panelTypeface(bold: Boolean): Typeface {
        val base = try {
            resources.getFont(if (bn) R.font.hind_siliguri else R.font.inter)
        } catch (_: Exception) { Typeface.DEFAULT }
        return if (bold && Build.VERSION.SDK_INT >= 28)
            Typeface.create(base, 500, false)
        else if (bold) Typeface.create(base, Typeface.BOLD)
        else base
    }
    private fun text(s: String, size: Float = 15f, color: Int = ink, bold: Boolean = false) =
        TextView(this).apply {
            text = s; textSize = size; setTextColor(color)
            typeface = panelTypeface(bold)
        }
    private fun card(top: Int = 16): Pair<MaterialCardView, LinearLayout> {
        val inner = LinearLayout(this).apply {
            orientation = LinearLayout.VERTICAL
            setPadding(dp(20), dp(18), dp(20), dp(18))
        }
        val card = MaterialCardView(this).apply {
            radius = dp(18).toFloat(); cardElevation = dp(3).toFloat()
            setCardBackgroundColor(Color.WHITE)
            strokeWidth = 0
            layoutParams = lp(top = top)
            addView(inner)
        }
        return card to inner
    }
    private fun pill(label: String, kind: String): TextView {
        val (bg, fg) = when (kind) {
            "ready" -> greenBg to green
            "warn" -> amberBg to amber
            else -> redBg to red
        }
        return TextView(this).apply {
            text = label; textSize = 12f; setTextColor(fg)
            typeface = panelTypeface(true)
            background = rounded(bg, 999)
            setPadding(dp(12), dp(5), dp(12), dp(5))
        }
    }
    private fun primaryButton(label: String, top: Int = 20) = MaterialButton(this).apply {
        text = label; textSize = 17f; isAllCaps = false; typeface = panelTypeface(true)
        setTextColor(Color.WHITE)
        background = gradient(intArrayOf(primaryBlue, navyBlue), 14)
        backgroundTintList = null
        cornerRadius = dp(14); insetTop = 0; insetBottom = 0
        layoutParams = lp(h = dp(56), top = top)
    }
    private fun outlinedButton(label: String, color: Int, top: Int = 12) = MaterialButton(this).apply {
        text = label; textSize = 16f; isAllCaps = false; typeface = panelTypeface(true)
        setTextColor(color)
        backgroundTintList = ColorStateList.valueOf(Color.WHITE)
        strokeColor = ColorStateList.valueOf(color); strokeWidth = dp(2)
        cornerRadius = dp(14); insetTop = 0; insetBottom = 0
        layoutParams = lp(h = dp(52), top = top)
    }
    private fun iconBadge(resId: Int, tint: Int, bg: Int): FrameLayout {
        val box = FrameLayout(this).apply {
            background = rounded(bg, 12)
            layoutParams = LinearLayout.LayoutParams(dp(42), dp(42))
        }
        box.addView(ImageView(this).apply {
            setImageResource(resId); setColorFilter(tint)
            layoutParams = FrameLayout.LayoutParams(dp(24), dp(24), Gravity.CENTER)
        })
        return box
    }
    private fun toast(s: String) = Toast.makeText(this, s, Toast.LENGTH_LONG).show()

    /** Gradient brand header + slate content area, rebuilt per screen. */
    private fun scaffold() {
        tickRunnable?.let { handler.removeCallbacks(it) }; tickRunnable = null
        codeInputRef = null
        root.removeAllViews()
        val backBar = LinearLayout(this).apply {
            orientation = LinearLayout.HORIZONTAL
            gravity = Gravity.CENTER_VERTICAL
            setBackgroundColor(navy)
            setPadding(dp(12), dp(10), dp(12), dp(4))
        }
        backBar.addView(TextView(this).apply {
            text = t("← Back to Dashboard", "← ড্যাশবোর্ডে ফিরুন")
            textSize = 13.5f
            setTextColor(Color.WHITE)
            typeface = panelTypeface(true)
            setPadding(dp(10), dp(6), dp(14), dp(6))
            background = rounded(Color.parseColor("#1EFFFFFF"), 999)
            setOnClickListener { showWebView() }
        })
        if (TunnelState.running) {
            backBar.addView(pill(t("Session Active", "সেশন চালু"), "good").apply {
                layoutParams = LinearLayout.LayoutParams(-2, -2).apply { marginStart = dp(10) }
            })
        }
        root.addView(backBar)
        val header = LinearLayout(this).apply {
            orientation = LinearLayout.HORIZONTAL; gravity = Gravity.CENTER_VERTICAL
            background = gradient(intArrayOf(navy, navyBlue))
            setPadding(dp(20), dp(22), dp(20), dp(22))
        }
        val logoBox = FrameLayout(this).apply {
            background = rounded(Color.parseColor("#27272A"), 14)
            layoutParams = LinearLayout.LayoutParams(dp(56), dp(56))
        }
        logoBox.addView(ImageView(this).apply {
            setImageResource(R.drawable.ic_header_logo)
            scaleType = ImageView.ScaleType.FIT_CENTER
            adjustViewBounds = true
            setPadding(dp(2), dp(2), dp(2), dp(2))
            layoutParams = FrameLayout.LayoutParams(dp(48), dp(48), Gravity.CENTER)
        })
        header.addView(logoBox)
        val titles = LinearLayout(this).apply {
            orientation = LinearLayout.VERTICAL
            layoutParams = LinearLayout.LayoutParams(0, -2, 1f).apply { marginStart = dp(14) }
        }
        titles.addView(text("Faz Care", 23f, Color.WHITE, bold = true))
        titles.addView(text(t("ISP Router Support", "ISP রাউটার সাপোর্ট"), 13.5f,
            Color.parseColor("#BFD3EA")))
        header.addView(titles)
        header.addView(MaterialButton(this).apply {
            text = if (bn) "EN" else "বাংলা"
            textSize = 13f; isAllCaps = false; setTextColor(Color.WHITE)
            background = GradientDrawable().apply {
                cornerRadius = dp(999).toFloat()
                setColor(Color.parseColor("#26FFFFFF"))
                setStroke(dp(1), Color.parseColor("#66FFFFFF"))
            }
            backgroundTintList = null
            cornerRadius = dp(999); insetTop = 0; insetBottom = 0
            minWidth = 0; minimumWidth = 0
            setPadding(dp(16), dp(6), dp(16), dp(6))
            layoutParams = LinearLayout.LayoutParams(-2, dp(36))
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
        root.addView(header)
        content = LinearLayout(this).apply {
            orientation = LinearLayout.VERTICAL
            setPadding(dp(16), dp(4), dp(16), dp(28))
        }
        root.addView(content)
    }

    /** Network diagnostics card: router Wi-Fi + internet, with pills. */
    private fun diagnosticsCard(): MaterialCardView {
        wifi = try { NetworkHelper.detect(this) } catch (_: Exception) { wifi }
        val (cardView, inner) = card()
        val titleRow = LinearLayout(this).apply {
            orientation = LinearLayout.HORIZONTAL; gravity = Gravity.CENTER_VERTICAL
        }
        titleRow.addView(text(t("Network diagnostics", "নেটওয়ার্ক অবস্থা"), 17f, ink, bold = true).apply {
            layoutParams = LinearLayout.LayoutParams(0, -2, 1f)
        })
        titleRow.addView(TextView(this).apply {
            text = t("Refresh", "আবার দেখুন"); textSize = 13.5f; setTextColor(primaryBlue)
            typeface = panelTypeface(true); setPadding(dp(10), dp(6), dp(2), dp(6))
            setOnClickListener {
                codeInputRef?.let { codeDraft = it.text.toString() }
                when (screen) {
                    "consent" -> showConsent(ispName)
                    "active" -> showActive()
                    else -> showCodeScreen()
                }
            }
        })
        inner.addView(titleRow)

        fun diagRow(icon: Int, label: String, value: String, pillLabel: String, kind: String) {
            val row = LinearLayout(this).apply {
                orientation = LinearLayout.HORIZONTAL; gravity = Gravity.CENTER_VERTICAL
                layoutParams = lp(top = 16)
            }
            row.addView(iconBadge(icon, primaryBlue, Color.parseColor("#F5F5F4")))
            val col = LinearLayout(this).apply {
                orientation = LinearLayout.VERTICAL
                layoutParams = LinearLayout.LayoutParams(0, -2, 1f).apply { marginStart = dp(14) }
            }
            col.addView(text(label, 15f, ink, bold = true))
            col.addView(text(value, 13f, muted).apply { layoutParams = lp(top = 2) })
            row.addView(col)
            row.addView(pill(pillLabel, kind))
            inner.addView(row)
        }

        val wifiName = when {
            wifi.ssid.isNotEmpty() -> wifi.ssid
            wifi.wifiConnected -> t("Connected", "যুক্ত আছে")
            else -> t("Not connected", "যুক্ত নেই")
        }
        val gatewayText = if (wifi.gatewayIp.isNotEmpty())
            t("Gateway ", "গেটওয়ে ") + wifi.gatewayIp
        else t("Gateway not detected", "গেটওয়ে পাওয়া যাচ্ছে না")
        val wifiReady = wifi.wifiConnected && NetworkHelper.isPrivateIpv4(wifi.gatewayIp)
        diagRow(R.drawable.ic_wifi, t("Router Wi-Fi", "রাউটার ওয়াই-ফাই"),
            "$wifiName  •  $gatewayText",
            when {
                wifiReady -> t("Ready", "প্রস্তুত")
                wifi.wifiConnected -> t("Action needed", "ব্যবস্থা নিন")
                else -> t("Offline", "অফলাইন")
            },
            when {
                wifiReady -> "ready"
                wifi.wifiConnected -> "warn"
                else -> "off"
            })

        val (netValue, netReady) = when {
            wifi.wifiHasInternet || wifi.upstream == "wifi" -> t("Ready via Wi-Fi", "ওয়াই-ফাই দিয়ে প্রস্তুত") to true
            wifi.upstream == "cellular" -> t("Ready via Mobile Data", "মোবাইল ডাটা দিয়ে প্রস্তুত") to true
            else -> t("Support server unreachable — turn on Wi-Fi or mobile data",
                "সাপোর্ট সার্ভারে সংযোগ নেই — ওয়াই-ফাই বা মোবাইল ডাটা চালু করুন") to false
        }
        diagRow(R.drawable.ic_signal, t("Support Server", "সাপোর্ট সার্ভার"), netValue,
            if (netReady) t("Ready", "প্রস্তুত") else t("Action needed", "ব্যবস্থা নিন"),
            if (netReady) "ready" else "warn")
        return cardView
    }

    private fun privacyCard(): MaterialCardView {
        val (cardView, inner) = card()
        val row = LinearLayout(this).apply {
            orientation = LinearLayout.HORIZONTAL; gravity = Gravity.CENTER_VERTICAL
        }
        row.addView(iconBadge(R.drawable.ic_shield, green, greenBg))
        row.addView(text(t("Privacy & trust", "গোপনীয়তা ও আস্থা"), 17f, ink, bold = true).apply {
            layoutParams = lp(start = 14)
        })
        inner.addView(row)
        inner.addView(text(t(
            "• Your ISP can open only your router settings page, for at most 30 minutes.\n" +
            "• No personal data is collected — your phone, photos, messages and other apps are never touched.\n" +
            "• You can disconnect anytime.\n" +
            "• Only enter a code your ISP gave you for this session. Never enter a code a stranger sent you.",
            "• আপনার ISP শুধু আপনার রাউটারের সেটিংস পেজ খুলতে পারবে, সর্বোচ্চ ৩০ মিনিটের জন্য।\n" +
            "• কোনো ব্যক্তিগত তথ্য নেওয়া হয় না — আপনার ফোন, ছবি, মেসেজ বা অন্য অ্যাপ কখনোই ছোঁয়া হবে না।\n" +
            "• যেকোনো সময় সংযোগ বিচ্ছিন্ন করতে পারবেন।\n" +
            "• শুধু এই সেশনের জন্য আপনার ISP-এর দেওয়া কোডই দিন। অপরিচিত কারো পাঠানো কোড কখনোই দেবেন না।"),
            14f, muted).apply { layoutParams = lp(top = 12); setLineSpacing(0f, 1.25f) })
        return cardView
    }

    /** Dynamic helpline row: shown once preview returns the tenant's
     *  configured support phone; 1-tap dial, never hardcoded. */
    private fun helplineCard(): MaterialCardView? {
        val number = helpline.trim()
        if (number.isEmpty()) return null
        val (cardView, inner) = card()
        val row = LinearLayout(this).apply {
            orientation = LinearLayout.HORIZONTAL; gravity = Gravity.CENTER_VERTICAL
        }
        row.addView(iconBadge(R.drawable.ic_phone, primaryBlue, Color.parseColor("#F5F5F4")))
        val col = LinearLayout(this).apply {
            orientation = LinearLayout.VERTICAL
            layoutParams = LinearLayout.LayoutParams(0, -2, 1f).apply { marginStart = dp(14) }
        }
        col.addView(text(t("Helpline", "হেল্পলাইন"), 15f, ink, bold = true))
        col.addView(text(number, 13.5f, muted).apply { layoutParams = lp(top = 2) })
        row.addView(col)
        row.addView(MaterialButton(this).apply {
            text = t("Call", "কল করুন"); textSize = 14f; isAllCaps = false
            setTextColor(Color.WHITE)
            background = gradient(intArrayOf(primaryBlue, navyBlue), 999)
            backgroundTintList = null
            cornerRadius = dp(999); insetTop = 0; insetBottom = 0
            minWidth = 0; minimumWidth = 0
            setPadding(dp(20), dp(8), dp(20), dp(8))
            layoutParams = LinearLayout.LayoutParams(-2, dp(40))
            setOnClickListener {
                val dial = number.filter { it.isDigit() || it == '+' }
                if (dial.isNotEmpty()) {
                    try { startActivity(Intent(Intent.ACTION_DIAL, android.net.Uri.parse("tel:$dial"))) }
                    catch (_: Exception) {}
                }
            }
        })
        inner.addView(row)
        return cardView
    }

    private fun showCodeScreen() {
        screen = "code"
        scaffold()
        content.addView(diagnosticsCard())

        val (codeCard, inner) = card()
        inner.addView(text(t("Support code", "সাপোর্ট কোড"), 17f, ink, bold = true))
        inner.addView(text(t("Enter the 6-digit code from your ISP",
            "আপনার ISP থেকে পাওয়া ৬ সংখ্যার কোড দিন"), 13.5f, muted).apply {
            layoutParams = lp(top = 4)
        })
        val codeInput = EditText(this).apply {
            hint = "------"
            setHintTextColor(Color.parseColor("#9FB0C3"))
            inputType = InputType.TYPE_CLASS_NUMBER
            filters = arrayOf(InputFilter.LengthFilter(6))
            textSize = 32f; gravity = Gravity.CENTER
            typeface = panelTypeface(true)
            setTextColor(ink)
            setPadding(dp(16), dp(16), dp(16), dp(16))
            background = rounded(Color.parseColor("#F8FAFC"), 14,
                Color.parseColor("#CBD5E1"), 1)
            layoutParams = lp(top = 16)
            setText(codeDraft)
            setSelection(text.length)
            setOnFocusChangeListener { _, focused ->
                background = if (focused)
                    rounded(Color.WHITE, 14, primaryBlue, 2)
                else
                    rounded(Color.parseColor("#F8FAFC"), 14, Color.parseColor("#CBD5E1"), 1)
            }
        }
        codeInputRef = codeInput
        inner.addView(codeInput)
        inner.addView(CheckBox(this).apply {
            text = t("I understand and agree", "আমি বুঝেছি এবং সম্মত আছি")
            textSize = 15f; setTextColor(ink); isChecked = consentChecked
            buttonTintList = ColorStateList.valueOf(primaryBlue)
            layoutParams = lp(top = 14)
            setOnCheckedChangeListener { _, checked -> consentChecked = checked }
        })
        inner.addView(primaryButton(t("Connect Support", "সংযোগ করুন")).apply {
            val idleLabel = t("Connect Support", "সংযোগ করুন")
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
                isEnabled = false
                text = t("Connecting…", "যুক্ত হচ্ছে…")
                preview {
                    isEnabled = true
                    text = idleLabel
                }
            }
        })
        content.addView(codeCard)
        helplineCard()?.let { content.addView(it) }
        content.addView(privacyCard())
    }

    /** Root helpline on the initial screen, before a code is entered;
     *  preview later replaces it with the session tenant's number. */
    private fun fetchStartupBranding() {
        pool.execute {
            try {
                NetworkHelper.canReachPanelOverWifi(this, force = true)
                NetworkHelper.awaitUpstream(this)
                val req = Request.Builder().url(server + "/api/remote-router/branding").get().build()
                NetworkHelper.upstreamClient(this).newCall(req).execute().use { r ->
                    val json = JSONObject(r.body?.string() ?: "{}")
                    val number = json.optString("helpline", json.optString("support_phone", ""))
                    if (r.isSuccessful && number.isNotEmpty()) {
                        handler.post {
                            if (helpline != number) {
                                helpline = number
                                if (screen == "code") {
                                    codeInputRef?.let { codeDraft = it.text.toString() }
                                    showCodeScreen()
                                }
                            }
                        }
                    } else if (screen == "code") {
                        handler.post { showCodeScreen() }
                    }
                    Unit
                }
            } catch (_: Exception) {}
        }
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
    private fun preview(onDone: (() -> Unit)? = null) {
        val body = JSONObject().put("code", code).put("wifi_ssid", wifi.ssid)
            .put("gateway_ip", wifi.gatewayIp).put("device_name", Build.MODEL)
        postJson("/api/remote-router/pair/preview", body) { json, err ->
            onDone?.invoke()
            if (json == null) { toast(err ?: "Error"); return@postJson }
            appSecret = json.optString("app_secret")
            ispName = json.optString("tenantName", "ISP")
            helpline = json.optString("helpline", json.optString("support_phone", ""))
            showConsent(ispName)
        }
    }
    private fun showConsent(isp: String) {
        screen = "consent"; ispName = isp
        scaffold()
        content.addView(diagnosticsCard())
        val (cardView, inner) = card()
        val row = LinearLayout(this).apply {
            orientation = LinearLayout.HORIZONTAL; gravity = Gravity.CENTER_VERTICAL
        }
        row.addView(iconBadge(R.drawable.ic_shield, green, greenBg))
        row.addView(text(t("Allow remote support?", "রিমোট সাপোর্টের অনুমতি দেবেন?"),
            18f, ink, bold = true).apply { layoutParams = lp(start = 14) })
        inner.addView(row)
        inner.addView(text(t("Your ISP: ", "আপনার ISP: ") + isp, 16f, ink, bold = true).apply {
            layoutParams = lp(top = 16)
        })
        inner.addView(text(t(
            "Your ISP can only open your router settings page for 30 minutes — never your phone, photos, or messages. You can disconnect anytime.",
            "আপনার ISP শুধু ৩০ মিনিট আপনার রাউটারের সেটিংস পেজ খুলতে পারবে — আপনার ফোন, ছবি বা মেসেজ কখনোই নয়। যেকোনো সময় সংযোগ বিচ্ছিন্ন করতে পারবেন।"),
            14.5f, muted).apply { layoutParams = lp(top = 8); setLineSpacing(0f, 1.25f) })
        inner.addView(primaryButton(t("Allow for 30 minutes", "৩০ মিনিটের জন্য অনুমতি দিন")).apply {
            val idleLabel = t("Allow for 30 minutes", "৩০ মিনিটের জন্য অনুমতি দিন")
            setOnClickListener {
                isEnabled = false
                text = t("Connecting…", "যুক্ত হচ্ছে…")
                allow {
                    isEnabled = true
                    text = idleLabel
                }
            }
        })
        inner.addView(outlinedButton(t("Cancel", "বাতিল"), muted).apply {
            setOnClickListener { showCodeScreen() }
        })
        content.addView(cardView)
        helplineCard()?.let { content.addView(it) }
    }
    private fun allow(onDone: (() -> Unit)? = null) {
        val body = JSONObject().put("code", code).put("app_secret", appSecret)
        postJson("/api/remote-router/pair/allow", body) { json, err ->
            onDone?.invoke()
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
        scaffold()
        val (cardView, inner) = card()
        val headRow = LinearLayout(this).apply {
            orientation = LinearLayout.HORIZONTAL; gravity = Gravity.CENTER_VERTICAL
        }
        headRow.addView(iconBadge(R.drawable.ic_shield, green, greenBg))
        headRow.addView(text(t("Remote support active", "রিমোট সাপোর্ট চালু আছে"),
            18f, ink, bold = true).apply {
            layoutParams = LinearLayout.LayoutParams(0, -2, 1f).apply { marginStart = dp(14) }
        })
        val statusPill = pill(t("Connecting…", "যুক্ত হচ্ছে…"), "warn")
        headRow.addView(statusPill)
        inner.addView(headRow)

        val timer = text("30:00", 44f, navy, bold = true).apply {
            gravity = Gravity.CENTER
            layoutParams = lp(top = 20)
        }
        inner.addView(timer)
        inner.addView(text(t("Time remaining", "বাকি সময়"), 13f, muted).apply {
            gravity = Gravity.CENTER; layoutParams = lp(top = 2)
        })
        val data = text("", 13.5f, muted).apply {
            gravity = Gravity.CENTER; layoutParams = lp(top = 10)
        }
        inner.addView(data)
        inner.addView(outlinedButton(t("Disconnect", "সংযোগ বিচ্ছিন্ন করুন"), red, top = 20).apply {
            setOnClickListener { stopSession() }
        })
        content.addView(cardView)
        helplineCard()?.let { content.addView(it) }
        content.addView(diagnosticsCard())

        val tick = object : Runnable {
            override fun run() {
                if (!TunnelState.running) { showCodeScreen(); return }
                val left = ((TunnelState.expiresAtMs - System.currentTimeMillis()) / 1000).coerceAtLeast(0)
                timer.text = "%02d:%02d".format(left / 60, left % 60)
                data.text = t("Data used: ", "ডাটা ব্যবহার: ") +
                    "%.1f MB".format(TunnelState.bytesUsed / 1048576.0)
                val connected = TunnelState.connected
                statusPill.text = if (connected) t("Connected", "যুক্ত আছে")
                    else t("Connecting…", "যুক্ত হচ্ছে…")
                statusPill.setTextColor(if (connected) green else amber)
                statusPill.background = rounded(if (connected) greenBg else amberBg, 999)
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
