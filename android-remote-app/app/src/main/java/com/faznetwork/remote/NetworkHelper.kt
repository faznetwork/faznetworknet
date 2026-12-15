package com.faznetwork.remote

import android.content.Context
import android.net.ConnectivityManager
import android.net.Network
import android.net.NetworkCapabilities
import android.net.wifi.WifiManager
import okhttp3.OkHttpClient
import java.util.concurrent.TimeUnit

data class WifiInfo(val ssid: String, val gatewayIp: String, val wifiHasInternet: Boolean, val onMobileData: Boolean)

object NetworkHelper {
    fun wifiNetwork(ctx: Context): Network? {
        val cm = ctx.getSystemService(ConnectivityManager::class.java)
        return cm.allNetworks.firstOrNull {
            cm.getNetworkCapabilities(it)?.hasTransport(NetworkCapabilities.TRANSPORT_WIFI) == true
        }
    }
    /** Network with real internet, preferring cellular when Wi-Fi has none. */
    fun internetNetwork(ctx: Context): Network? {
        val cm = ctx.getSystemService(ConnectivityManager::class.java)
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
    fun detect(ctx: Context): WifiInfo {
        val cm = ctx.getSystemService(ConnectivityManager::class.java)
        val wifi = wifiNetwork(ctx)
        var gateway = ""
        if (wifi != null) {
            val lp = cm.getLinkProperties(wifi)
            gateway = lp?.routes?.firstOrNull { it.isDefaultRoute && it.gateway != null }
                ?.gateway?.hostAddress ?: ""
            if (gateway.isEmpty()) { // DHCP fallback
                @Suppress("DEPRECATION")
                val dhcp = ctx.applicationContext.getSystemService(WifiManager::class.java)?.dhcpInfo
                if (dhcp != null && dhcp.gateway != 0) {
                    val g = dhcp.gateway
                    gateway = "${g and 0xff}.${g shr 8 and 0xff}.${g shr 16 and 0xff}.${g shr 24 and 0xff}"
                }
            }
        }
        var ssid = ""
        @Suppress("DEPRECATION")
        val info = ctx.applicationContext.getSystemService(WifiManager::class.java)?.connectionInfo
        if (info != null) ssid = (info.ssid ?: "").trim('"').takeUnless { it == "<unknown ssid>" } ?: ""
        val caps = wifi?.let { cm.getNetworkCapabilities(it) }
        val wifiInternet = caps?.hasCapability(NetworkCapabilities.NET_CAPABILITY_VALIDATED) == true
        val activeCaps = cm.activeNetwork?.let { cm.getNetworkCapabilities(it) }
        val mobile = activeCaps?.hasTransport(NetworkCapabilities.TRANSPORT_CELLULAR) == true
        return WifiInfo(ssid, gateway, wifiInternet, mobile)
    }
    /** HTTP client bound to Wi-Fi so 192.168.x.1 works with no router internet. */
    fun routerClient(ctx: Context): OkHttpClient {
        val b = OkHttpClient.Builder().connectTimeout(10, TimeUnit.SECONDS)
            .readTimeout(25, TimeUnit.SECONDS).followRedirects(false).followSslRedirects(false)
        wifiNetwork(ctx)?.let { b.socketFactory(it.socketFactory) }
        return b.build()
    }
    /** HTTP client bound to an internet network (cellular if Wi-Fi is offline). */
    fun internetClient(ctx: Context): OkHttpClient {
        val b = OkHttpClient.Builder().connectTimeout(15, TimeUnit.SECONDS).readTimeout(20, TimeUnit.SECONDS)
        internetNetwork(ctx)?.let { b.socketFactory(it.socketFactory) }
        return b.build()
    }
}
