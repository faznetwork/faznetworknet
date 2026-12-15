package com.faznetwork.remote

import android.content.Context
import android.net.ConnectivityManager
import android.net.Network
import android.net.NetworkCapabilities
import android.net.NetworkRequest
import android.net.wifi.WifiManager
import okhttp3.OkHttpClient
import java.security.SecureRandom
import java.security.cert.X509Certificate
import java.util.concurrent.TimeUnit
import javax.net.ssl.SSLContext
import javax.net.ssl.TrustManager
import javax.net.ssl.X509TrustManager

data class WifiInfo(val ssid: String, val gatewayIp: String, val wifiHasInternet: Boolean, val onMobileData: Boolean)

object NetworkHelper {
    private fun cm(ctx: Context) = try { ctx.getSystemService(ConnectivityManager::class.java) } catch (_: Exception) { null }

    // Held network requests: without these Android may drop the no-internet
    // router Wi-Fi (or keep mobile data off) and one of the two legs of the
    // tunnel dies. Requesting both keeps Wi-Fi (router) + cellular (panel)
    // alive at the same time.
    private val heldCallbacks = mutableListOf<ConnectivityManager.NetworkCallback>()
    @Synchronized
    fun ensureNetworks(ctx: Context) {
        if (heldCallbacks.isNotEmpty()) return
        val cm = cm(ctx) ?: return
        val wifiRequest = NetworkRequest.Builder()
            .addTransportType(NetworkCapabilities.TRANSPORT_WIFI)
        // Router Wi-Fi, explicitly without requiring internet on it.
        // removeCapability is API 30+; on older Android the request keeps
        // the default INTERNET capability (previous behaviour).
        if (android.os.Build.VERSION.SDK_INT >= 30) {
            wifiRequest.removeCapability(NetworkCapabilities.NET_CAPABILITY_INTERNET)
        }
        val requests = listOf(
            wifiRequest.build(),
            // Cellular with internet, for reaching the panel.
            NetworkRequest.Builder()
                .addTransportType(NetworkCapabilities.TRANSPORT_CELLULAR)
                .addCapability(NetworkCapabilities.NET_CAPABILITY_INTERNET)
                .build()
        )
        for (req in requests) {
            val cb = object : ConnectivityManager.NetworkCallback() {}
            try { cm.requestNetwork(req, cb); heldCallbacks += cb } catch (_: Exception) {}
        }
    }
    @Synchronized
    fun releaseNetworks(ctx: Context) {
        val cm = cm(ctx)
        for (cb in heldCallbacks) try { cm?.unregisterNetworkCallback(cb) } catch (_: Exception) {}
        heldCallbacks.clear()
    }
    fun wifiNetwork(ctx: Context): Network? {
        val cm = cm(ctx) ?: return null
        return try { cm.allNetworks } catch (_: Exception) { return null }.firstOrNull {
            cm.getNetworkCapabilities(it)?.hasTransport(NetworkCapabilities.TRANSPORT_WIFI) == true
        }
    }
    /** Network with real internet, preferring cellular when Wi-Fi has none. */
    fun internetNetwork(ctx: Context): Network? {
        val cm = cm(ctx) ?: return null
        val nets = cm.allNetworks.filter {
            val c = cm.getNetworkCapabilities(it)
            c?.hasCapability(NetworkCapabilities.NET_CAPABILITY_INTERNET) == true &&
                c.hasCapability(NetworkCapabilities.NET_CAPABILITY_VALIDATED)
        }
        val wifi = wifiNetwork(ctx)
        val wifiOk = wifi != null && nets.contains(wifi)
        if (!wifiOk) {
            nets.firstOrNull {
                cm.getNetworkCapabilities(it)?.hasTransport(NetworkCapabilities.TRANSPORT_CELLULAR) == true
            }?.let { return it }
        }
        return nets.firstOrNull() ?: cm.activeNetwork
    }
    fun detect(ctx: Context): WifiInfo = try { detectInner(ctx) } catch (_: Exception) { WifiInfo("", "", false, false) }
    private fun detectInner(ctx: Context): WifiInfo {
        val cm = cm(ctx) ?: return WifiInfo("", "", false, false)
        val wifi = wifiNetwork(ctx)
        var gateway = ""
        if (wifi != null) {
            val lp = cm.getLinkProperties(wifi)
            gateway = lp?.routes?.firstOrNull { it.isDefaultRoute && it.gateway != null }
                ?.gateway?.hostAddress ?: ""
            if (gateway.isEmpty()) { // DHCP fallback
                @Suppress("DEPRECATION")
                val dhcp = try { ctx.applicationContext.getSystemService(WifiManager::class.java)?.dhcpInfo } catch (_: Exception) { null }
                if (dhcp != null && dhcp.gateway != 0) {
                    val g = dhcp.gateway
                    gateway = "${g and 0xff}.${g shr 8 and 0xff}.${g shr 16 and 0xff}.${g shr 24 and 0xff}"
                }
            }
        }
        var ssid = ""
        @Suppress("DEPRECATION")
        val info = try { ctx.applicationContext.getSystemService(WifiManager::class.java)?.connectionInfo } catch (_: Exception) { null }
        if (info != null) ssid = (info.ssid ?: "").trim('"').takeUnless { it == "<unknown ssid>" } ?: ""
        val caps = wifi?.let { cm.getNetworkCapabilities(it) }
        val wifiInternet = caps?.hasCapability(NetworkCapabilities.NET_CAPABILITY_VALIDATED) == true
        val activeCaps = cm.activeNetwork?.let { cm.getNetworkCapabilities(it) }
        val mobile = activeCaps?.hasTransport(NetworkCapabilities.TRANSPORT_CELLULAR) == true
        return WifiInfo(ssid, gateway, wifiInternet, mobile)
    }
    /**
     * HTTP client bound to Wi-Fi so the gateway works with no router internet.
     * insecureTls is only for the https attempt to the LAN gateway itself:
     * home routers present self-signed certs for a private IP, so normal
     * validation can never pass; the plain-http fallback is no safer.
     */
    fun routerClient(ctx: Context, insecureTls: Boolean = false): OkHttpClient {
        val b = OkHttpClient.Builder().connectTimeout(6, TimeUnit.SECONDS)
            .readTimeout(25, TimeUnit.SECONDS).followRedirects(false).followSslRedirects(false)
        wifiNetwork(ctx)?.let { b.socketFactory(it.socketFactory) }
        if (insecureTls) {
            val trustAll = object : X509TrustManager {
                override fun checkClientTrusted(chain: Array<out X509Certificate>?, authType: String?) {}
                override fun checkServerTrusted(chain: Array<out X509Certificate>?, authType: String?) {}
                override fun getAcceptedIssuers(): Array<X509Certificate> = emptyArray()
            }
            val ssl = SSLContext.getInstance("TLS").apply {
                init(null, arrayOf<TrustManager>(trustAll), SecureRandom())
            }
            b.sslSocketFactory(ssl.socketFactory, trustAll)
            b.hostnameVerifier { _, _ -> true }
        }
        return b.build()
    }
    /** HTTP client bound to an internet network (cellular if Wi-Fi is offline). */
    fun internetClient(ctx: Context): OkHttpClient {
        val b = OkHttpClient.Builder().connectTimeout(15, TimeUnit.SECONDS).readTimeout(20, TimeUnit.SECONDS)
        internetNetwork(ctx)?.let { b.socketFactory(it.socketFactory) }
        return b.build()
    }
}
