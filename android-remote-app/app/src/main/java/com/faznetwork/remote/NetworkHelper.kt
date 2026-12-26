package com.faznetwork.remote

import android.content.Context
import android.content.pm.PackageManager
import android.net.ConnectivityManager
import android.net.Network
import android.net.NetworkCapabilities
import android.net.NetworkRequest
import android.net.wifi.WifiManager
import android.os.Build
import okhttp3.ConnectionPool
import okhttp3.Dispatcher
import okhttp3.Dns
import okhttp3.OkHttpClient
import java.net.Inet4Address
import java.net.InetAddress
import java.net.UnknownHostException
import java.security.MessageDigest
import java.security.SecureRandom
import java.security.cert.X509Certificate
import java.util.concurrent.TimeUnit
import javax.net.ssl.SSLContext
import javax.net.ssl.TrustManager
import javax.net.ssl.X509TrustManager

/**
 * @param upstream "cellular", "wifi" or "none": which network would carry
 *                 traffic to the panel right now.
 * @param gatewaySource "route", "dhcp", "subnet" or "": how [gatewayIp]
 *                 was detected (diagnostics only).
 */
data class WifiInfo(
    val ssid: String,
    val gatewayIp: String,
    val wifiConnected: Boolean,
    val wifiHasInternet: Boolean,
    val upstream: String,
    val gatewaySource: String
)

object NetworkHelper {
    /**
     * The one and only panel server. Hardcoded on purpose: the customer
     * never types a server address, so there is no input to phish or
     * misdirect. Every pairing request and the tunnel socket go here.
     */
    const val PANEL_BASE_URL = "https://faznetwork.com"

    /**
     * Certificate pinning for [PANEL_BASE_URL] is intentionally DISABLED.
     * No real SPKI pin for faznetwork.com is known to this codebase, and
     * inventing one would brick every installed copy the moment the
     * server certificate rotates. Upstream TLS is still strict: system
     * trust anchors only (see res/xml/network_security_config.xml, which
     * also carries the commented-out pin-set placeholder), no cleartext,
     * no user-installed CAs.
     *
     * To enable later: obtain the real pin from the live certificate
     * (openssl s_client -connect faznetwork.com:443 | openssl x509
     * -pubkey -noout | openssl pkey -pubin -outform der | openssl dgst
     * -sha256 -binary | openssl enc -base64), add a backup pin, fill the
     * pin-set in network_security_config.xml, and flip this to true.
     */
    const val CERT_PINNING_ENABLED = false

    private fun cm(ctx: Context) =
        try { ctx.getSystemService(ConnectivityManager::class.java) } catch (_: Exception) { null }

    // Networks handed to us by requestNetwork callbacks. Holding the
    // requests keeps both legs alive at once: the router Wi-Fi (which may
    // have no internet) and cellular (which reaches the panel). Without
    // this Android may drop the no-internet Wi-Fi or keep mobile data off
    // while Wi-Fi is connected, and one leg of the tunnel dies.
    @Volatile private var heldWifi: Network? = null
    @Volatile private var heldCellular: Network? = null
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
        if (Build.VERSION.SDK_INT >= 30) {
            wifiRequest.removeCapability(NetworkCapabilities.NET_CAPABILITY_INTERNET)
            wifiRequest.removeCapability(NetworkCapabilities.NET_CAPABILITY_VALIDATED)
        }
        val requests = listOf(
            wifiRequest.build() to true,
            // Cellular with internet, for reaching the panel.
            NetworkRequest.Builder()
                .addTransportType(NetworkCapabilities.TRANSPORT_CELLULAR)
                .addCapability(NetworkCapabilities.NET_CAPABILITY_INTERNET)
                .build() to false
        )
        for ((req, isWifi) in requests) {
            val cb = object : ConnectivityManager.NetworkCallback() {
                override fun onAvailable(network: Network) {
                    if (isWifi) heldWifi = network else heldCellular = network
                }
                override fun onLost(network: Network) {
                    if (isWifi) { if (heldWifi == network) heldWifi = null }
                    else if (heldCellular == network) heldCellular = null
                }
            }
            try { cm.requestNetwork(req, cb); heldCallbacks += cb } catch (_: Exception) {}
        }
    }

    @Synchronized
    fun releaseNetworks(ctx: Context) {
        val cm = cm(ctx)
        for (cb in heldCallbacks) try { cm?.unregisterNetworkCallback(cb) } catch (_: Exception) {}
        heldCallbacks.clear()
        heldWifi = null
        heldCellular = null
    }

    private fun caps(ctx: Context, net: Network?): NetworkCapabilities? =
        if (net == null) null else try { cm(ctx)?.getNetworkCapabilities(net) } catch (_: Exception) { null }

    private fun scanNetwork(ctx: Context, transport: Int): Network? {
        val cm = cm(ctx) ?: return null
        @Suppress("DEPRECATION") // allNetworks: fallback scan, callback-held network is primary
        val nets = try { cm.allNetworks } catch (_: Exception) { return null }
        return nets.firstOrNull {
            try { cm.getNetworkCapabilities(it)?.hasTransport(transport) == true }
            catch (_: Exception) { false }
        }
    }

    fun wifiNetwork(ctx: Context): Network? =
        heldWifi?.takeIf { caps(ctx, it)?.hasTransport(NetworkCapabilities.TRANSPORT_WIFI) == true }
            ?: scanNetwork(ctx, NetworkCapabilities.TRANSPORT_WIFI)

    fun cellularNetwork(ctx: Context): Network? =
        heldCellular?.takeIf { caps(ctx, it)?.hasTransport(NetworkCapabilities.TRANSPORT_CELLULAR) == true }
            ?: scanNetwork(ctx, NetworkCapabilities.TRANSPORT_CELLULAR)

    private fun validated(ctx: Context, net: Network?): Boolean {
        val c = caps(ctx, net) ?: return false
        return c.hasCapability(NetworkCapabilities.NET_CAPABILITY_INTERNET) &&
            c.hasCapability(NetworkCapabilities.NET_CAPABILITY_VALIDATED)
    }

    private fun hasInternetCap(ctx: Context, net: Network?): Boolean =
        caps(ctx, net)?.hasCapability(NetworkCapabilities.NET_CAPABILITY_INTERNET) == true

    @Volatile private var wifiPanelReachable: Boolean? = null
    @Volatile private var wifiPanelCheckedAt: Long = 0L

    /**
     * Probes PANEL_BASE_URL directly over the Wi-Fi network (2.5s timeout,
     * cached 10s). On Rescue DHCP Walled-Garden Wi-Fi, Android marks the
     * link unvalidated (NET_CAPABILITY_VALIDATED == false), yet faznetwork.com
     * is directly reachable without Mobile Data.
     */
    fun canReachPanelOverWifi(ctx: Context, force: Boolean = false): Boolean {
        val wifi = wifiNetwork(ctx) ?: run {
            wifiPanelReachable = false
            return false
        }
        val now = System.currentTimeMillis()
        val cached = wifiPanelReachable
        if (!force && cached != null && now - wifiPanelCheckedAt < 10_000L) {
            return cached
        }
        if (android.os.Looper.myLooper() == android.os.Looper.getMainLooper()) {
            return cached ?: false
        }
        val reachable = try {
            val client = OkHttpClient.Builder()
                .connectTimeout(2500, TimeUnit.MILLISECONDS)
                .readTimeout(2500, TimeUnit.MILLISECONDS)
                .socketFactory(wifi.socketFactory)
                .dns(object : Dns {
                    override fun lookup(hostname: String): List<InetAddress> =
                        wifi.getAllByName(hostname).toList()
                })
                .build()
            val req = okhttp3.Request.Builder()
                .url("$PANEL_BASE_URL/api/remote-router/branding")
                .get()
                .build()
            client.newCall(req).execute().use { it.isSuccessful }
        } catch (_: Exception) {
            false
        }
        wifiPanelReachable = reachable
        wifiPanelCheckedAt = System.currentTimeMillis()
        return reachable
    }

    /**
     * Network that carries traffic to the panel: Wi-Fi first when validated
     * OR when faznetwork.com is directly reachable (Rescue DHCP Walled Garden),
     * then cellular fallback, then any internet-capable network / activeNetwork.
     */
    fun upstreamNetwork(ctx: Context): Network? {
        val wifi = wifiNetwork(ctx)
        val cellular = cellularNetwork(ctx)
        return when {
            validated(ctx, wifi) -> wifi
            wifi != null && canReachPanelOverWifi(ctx) -> wifi
            validated(ctx, cellular) -> cellular
            hasInternetCap(ctx, cellular) -> cellular
            hasInternetCap(ctx, wifi) -> wifi
            else -> try { cm(ctx)?.activeNetwork } catch (_: Exception) { null }
        }
    }

    /**
     * Wait briefly for an upstream network. Returns immediately (0ms stall)
     * when Wi-Fi is validated or can reach faznetwork.com directly (e.g.
     * Rescue DHCP Walled Garden with Mobile Data OFF). Blocking: call from
     * a background thread only.
     */
    fun awaitUpstream(ctx: Context, timeoutMs: Long = 8000): Network? {
        val wifi = wifiNetwork(ctx)
        if (validated(ctx, wifi) || (wifi != null && canReachPanelOverWifi(ctx))) {
            return wifi
        }
        val deadline = System.currentTimeMillis() + timeoutMs
        while (true) {
            if (validated(ctx, cellularNetwork(ctx)) || validated(ctx, wifiNetwork(ctx))) {
                return upstreamNetwork(ctx)
            }
            if (System.currentTimeMillis() >= deadline) return upstreamNetwork(ctx)
            try { Thread.sleep(250) } catch (_: InterruptedException) {
                Thread.currentThread().interrupt(); return upstreamNetwork(ctx)
            }
        }
    }

    /** Strict dotted-quad RFC1918 check: 10/8, 172.16/12, 192.168/16. */
    fun isPrivateIpv4(ip: String): Boolean {
        val parts = ip.split(".")
        if (parts.size != 4) return false
        val octets = IntArray(4)
        for (i in 0..3) {
            val p = parts[i]
            if (p.isEmpty() || p.length > 3 || !p.all { it.isDigit() }) return false
            if (p.length > 1 && p[0] == '0') return false // no octal-looking forms
            octets[i] = p.toIntOrNull() ?: return false
            if (octets[i] > 255) return false
        }
        return when (octets[0]) {
            10 -> true
            172 -> octets[1] in 16..31
            192 -> octets[1] == 168
            else -> false
        }
    }

    fun detect(ctx: Context): WifiInfo =
        try { detectInner(ctx) } catch (_: Exception) { WifiInfo("", "", false, false, "none", "") }

    private fun detectInner(ctx: Context): WifiInfo {
        val cm = cm(ctx) ?: return WifiInfo("", "", false, false, "none", "")
        val wifi = wifiNetwork(ctx)
        var gateway = ""
        var source = ""
        if (wifi != null) {
            val lp = try { cm.getLinkProperties(wifi) } catch (_: Exception) { null }
            // 1) Default route gateway from LinkProperties.
            gateway = lp?.routes?.firstOrNull {
                it.isDefaultRoute && isPrivateIpv4(it.gateway?.hostAddress ?: "")
            }?.gateway?.hostAddress ?: ""
            if (gateway.isNotEmpty()) source = "route"
            // 2) Any route gateway on the Wi-Fi link (some ROMs omit the
            //    default-route flag on a no-internet network).
            if (gateway.isEmpty()) {
                gateway = lp?.routes?.firstOrNull {
                    isPrivateIpv4(it.gateway?.hostAddress ?: "")
                }?.gateway?.hostAddress ?: ""
                if (gateway.isNotEmpty()) source = "route"
            }
            // 3) DHCP info from WifiManager.
            if (gateway.isEmpty()) {
                @Suppress("DEPRECATION")
                val dhcp = try {
                    ctx.applicationContext.getSystemService(WifiManager::class.java)?.dhcpInfo
                } catch (_: Exception) { null }
                if (dhcp != null && dhcp.gateway != 0) {
                    val g = dhcp.gateway
                    val candidate =
                        "${g and 0xff}.${g shr 8 and 0xff}.${g shr 16 and 0xff}.${g shr 24 and 0xff}"
                    if (isPrivateIpv4(candidate)) { gateway = candidate; source = "dhcp" }
                }
            }
            // 4) Last resort: first host of the phone's own Wi-Fi subnet
            //    (network address + 1, derived from the real link address
            //    and prefix length — never a hardcoded 192.168.x.1).
            if (gateway.isEmpty() && lp != null) {
                for (link in lp.linkAddresses) {
                    val addr = link.address as? Inet4Address ?: continue
                    val host = addr.hostAddress ?: continue
                    if (!isPrivateIpv4(host)) continue
                    val prefix = link.prefixLength
                    if (prefix !in 8..30) continue
                    val ipInt = addr.address.fold(0) { acc, b -> (acc shl 8) or (b.toInt() and 0xff) }
                    val mask = -1 shl (32 - prefix)
                    val candidateInt = (ipInt and mask) or 1
                    if (candidateInt == ipInt) continue // phone itself is .1; do not guess
                    val candidate = listOf(24, 16, 8, 0)
                        .joinToString(".") { ((candidateInt shr it) and 0xff).toString() }
                    if (isPrivateIpv4(candidate)) { gateway = candidate; source = "subnet"; break }
                }
            }
        }
        // SSID needs location/nearby-Wi-Fi permission on modern Android.
        // This app deliberately does not ask for it (zero unnecessary
        // permissions), so the SSID is usually blank and the UI shows
        // "connected" instead. Gateway detection does not need it.
        var ssid = ""
        @Suppress("DEPRECATION")
        val info = try {
            ctx.applicationContext.getSystemService(WifiManager::class.java)?.connectionInfo
        } catch (_: Exception) { null }
        if (info != null) ssid = (info.ssid ?: "").trim('"').takeUnless { it == "<unknown ssid>" } ?: ""
        val wifiInternet = validated(ctx, wifi) || (wifi != null && wifiPanelReachable == true)
        val cellular = cellularNetwork(ctx)
        val upstream = when {
            wifiInternet -> "wifi"
            validated(ctx, cellular) -> "cellular"
            hasInternetCap(ctx, cellular) -> "cellular"
            hasInternetCap(ctx, wifi) -> "wifi"
            else -> "none"
        }
        return WifiInfo(ssid, gateway, wifi != null, wifiInternet, upstream, source)
    }

    // Shared pools + cached clients: a router page reload fires HTML, CSS,
    // JS and images concurrently, and building a fresh OkHttpClient per
    // asset threw away connection reuse (new TCP/TLS handshake per file,
    // the main cause of slow/partial page loads). Clients are cached per
    // gateway + scheme + Wi-Fi network; the pool keeps up to 16 idle
    // connections so parallel assets reuse warm sockets.
    private val routerPool = ConnectionPool(16, 5, TimeUnit.MINUTES)
    private val upstreamPool = ConnectionPool(8, 5, TimeUnit.MINUTES)
    private val routerClients = mutableMapOf<String, OkHttpClient>()

    private fun parallelDispatcher(): Dispatcher = Dispatcher().apply {
        // OkHttp's default maxRequestsPerHost is 5, which queues the rest
        // of a page's assets behind each other. A router page easily
        // requests 20+ files at once on reload.
        maxRequests = 64
        maxRequestsPerHost = 32
    }

    /**
     * HTTP client bound to Wi-Fi so the gateway works with no router
     * internet. Requests are restricted to [gatewayIp], which must be a
     * detected private (RFC1918) address: DNS resolution is disabled
     * outright (IP literal only) and redirects are never followed, so a
     * tunnel request cannot be bounced to another host.
     *
     * [insecureTls] is only for the https attempt to that same LAN
     * gateway: home routers present self-signed certs for a private IP,
     * so normal validation can never pass, and the plain-http fallback
     * is no safer. The trust-all manager exists only inside this client
     * instance and the hostname verifier accepts only [gatewayIp]; the
     * panel client below always uses strict platform TLS.
     */
    fun routerClient(ctx: Context, gatewayIp: String, insecureTls: Boolean = false): OkHttpClient {
        require(isPrivateIpv4(gatewayIp)) { "Router gateway is not a private IP" }
        val wifi = wifiNetwork(ctx)
        val cacheKey = gatewayIp + "|" + insecureTls + "|" + (wifi?.toString() ?: "default")
        synchronized(routerClients) { routerClients[cacheKey]?.let { return it } }
        val b = OkHttpClient.Builder()
            .connectTimeout(15, TimeUnit.SECONDS)
            .readTimeout(25, TimeUnit.SECONDS)
            .writeTimeout(25, TimeUnit.SECONDS)
            .connectionPool(routerPool)
            .dispatcher(parallelDispatcher())
            .followRedirects(false)
            .followSslRedirects(false)
            // A form post to the router must never be silently resubmitted.
            .retryOnConnectionFailure(false)
            .dns(object : Dns {
                override fun lookup(hostname: String): List<InetAddress> =
                    throw UnknownHostException("Router requests use the gateway IP only")
            })
        wifi?.let { b.socketFactory(it.socketFactory) }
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
            b.hostnameVerifier { hostname, _ -> hostname == gatewayIp }
        }
        val client = b.build()
        synchronized(routerClients) {
            if (routerClients.size > 4) routerClients.clear()
            routerClients[cacheKey] = client
        }
        return client
    }

    /**
     * HTTP client for the panel, bound to the upstream network (cellular
     * via requestNetwork, validated Wi-Fi fallback). Both the socket
     * factory and DNS resolution go through that network
     * (Network.getAllByName), so name resolution cannot leak onto the
     * dead router Wi-Fi. TLS is strict platform validation; see
     * [CERT_PINNING_ENABLED] for the pinning placeholder.
     */
    fun upstreamClient(ctx: Context): OkHttpClient {
        val b = OkHttpClient.Builder()
            .connectTimeout(15, TimeUnit.SECONDS)
            .readTimeout(25, TimeUnit.SECONDS)
            .writeTimeout(25, TimeUnit.SECONDS)
            // WebSocket keepalive: a ping every 15s (matching the
            // server's socket.io pingInterval) keeps the tunnel alive
            // through mobile-data NAT timeouts instead of silently
            // dying and surfacing as a session timeout on reload.
            .pingInterval(15, TimeUnit.SECONDS)
            .connectionPool(upstreamPool)
            .dispatcher(parallelDispatcher())
            .retryOnConnectionFailure(false)
        upstreamNetwork(ctx)?.let { network ->
            b.socketFactory(network.socketFactory)
            b.dns(object : Dns {
                override fun lookup(hostname: String): List<InetAddress> =
                    network.getAllByName(hostname).toList()
            })
        }
        return b.build()
    }

    @Volatile private var cachedIntegrity: String? = null

    /**
     * Value for the X-App-Integrity header sent on pairing requests:
     * "sha256:<hex SHA-256 of the APK signing certificate>". Lets the
     * server tell a genuine signed build from a repackaged one once it
     * allowlists the release (and, during development, debug) cert
     * hashes. Informational until the server enforces it; never blocks
     * pairing if it cannot be computed.
     */
    fun appIntegrityHeader(ctx: Context): String? {
        cachedIntegrity?.let { return it }
        return try {
            val pm = ctx.packageManager
            val signatures = if (Build.VERSION.SDK_INT >= 28) {
                @Suppress("DEPRECATION")
                pm.getPackageInfo(ctx.packageName, PackageManager.GET_SIGNING_CERTIFICATES)
                    .signingInfo?.apkContentsSigners
            } else {
                @Suppress("DEPRECATION")
                pm.getPackageInfo(ctx.packageName, PackageManager.GET_SIGNATURES).signatures
            }
            val cert = signatures?.firstOrNull()?.toByteArray() ?: return null
            val hex = MessageDigest.getInstance("SHA-256").digest(cert)
                .joinToString("") { "%02x".format(it) }
            ("sha256:$hex").also { cachedIntegrity = it }
        } catch (_: Exception) { null }
    }
}
