# FAZ Care (Android) — v2.4

Customer app for the remote-router tunnel (Phase 1, PR #390). The customer
reads the consent text (Bangla/English) on the main screen, ticks
"I understand and agree", enters the 6-digit code from their ISP, reviews
who is asking, taps Allow for 30 minutes, and can Stop Now anytime.
Status lines (Wi-Fi / gateway / upstream / tunnel) are shown throughout.

- Server is hardcoded `https://faznetwork.com` — there is no server input.
- Dual network: router HTTP bound to the Wi-Fi Network socketFactory;
  panel API + socket.io bound to the upstream network — cellular held via
  `requestNetwork` (socketFactory + `Network.getAllByName` DNS), falling
  back to validated Wi-Fi.
- Gateway is detected dynamically, never hardcoded: LinkProperties default
  route → any route gateway → DhcpInfo → subnet network+1. Router requests
  go only to that detected private (RFC1918) gateway, redirects and DNS
  disabled; https with the router's self-signed cert is scoped to that
  exact gateway, with plain-http fallback on connect/handshake failure.
- Pairing requests carry `X-App-Integrity: sha256:<signing-cert hash>`.
  Informational until the server allowlists the release cert hash (debug
  builds hash differently).
- Upstream TLS is strict (system trust anchors only, no cleartext to the
  panel — see `res/xml/network_security_config.xml`). Certificate pinning
  is a documented, disabled placeholder: no real SPKI pin is known, and an
  invented pin would break every install on cert rotation. Instructions to
  enable it are in `NetworkHelper.CERT_PINNING_ENABLED`.
- Permissions are minimal: internet/network-state/Wi-Fi-state,
  change-network-state (requestNetwork), notifications + foreground
  service. No location, no nearby-Wi-Fi (SSID is optional display text).
- v2.1 reload fixes: relay requests run concurrently in
  `CoroutineScope(Dispatchers.IO)` with a shared OkHttp connection pool
  (15s connect / 25s read, dispatcher 64/32 instead of the default
  5-per-host queue); hop-by-hop/gzip headers are stripped in both
  directions (OkHttp decompresses, Express sets exact Content-Length);
  multiple router Set-Cookie headers are preserved and the router's
  cookies round-trip (only panel cookies are stripped), so reload no
  longer lands on the router's session-timeout page; the scheme that
  worked (https/http) is cached per session; WebSocket ping is 15s on
  both ends, the app auto-reconnects with the same sessionToken, and
  the server holds the tunnel through a 20s reconnect grace window,
  re-sending in-flight GET/HEAD requests (never a form post). Server
  socket.io buffer is 16MB so a large router asset cannot kill the
  socket. Launcher icon is the FM + Wi-Fi mark cropped from the FAZ
  NETWORK logo with the wordmark removed, on deep navy.
- v2.4: Authorization/X-Requested-With/cache validators relayed
  (401 Basic/Digest login loop fixed, Digest uri rewritten),
  launcher foreground inset 12.5%, cropped header logo, bundled
  Inter + Hind Siliguri typography, helpline on the initial screen
  from GET /api/remote-router/branding.
- v2.3: launcher logo inside the 66dp adaptive-icon safe zone,
  clean sans-serif typography matching the web panel (no monospace),
  dynamic Helpline row with 1-tap dial from the pairing API (tenant
  support phone from Settings, never hardcoded).
- v2.2: Material 3 branded UI (navy gradient header with FM+Wi-Fi
  logo, EN/বাংলা pill toggle, slate background, 18dp elevated cards,
  network diagnostics with Ready/Action-needed/Offline pills, large
  monospace 6-digit code input, active-session card with live 30:00
  countdown and red-outlined Disconnect, privacy & trust card).
  Networking/security logic unchanged. Router-bound headers are a
  strict whitelist in both the Express proxy and the Android relay
  (embedded routers 400 on Cloudflare/browser header bulk), and router
  cookies are namespaced rr_<sessionId>_ in the admin browser so
  panel/Cloudflare cookies never reach the router.
- Contract unchanged: POST /api/remote-router/pair/preview|allow|stop,
  socket.io namespace /ws/remote-router, auth {sessionToken},
  tunnel:request/response base64.
- Build: GitHub Actions workflow android-apk.yml → debug APK artifact.
  Local: gradle :app:assembleDebug (JDK 17, SDK 34). Release has R8
  minify + resource shrinking (`app/proguard-rules.pro`); no signing
  config in the repo, so assembleRelease output is unsigned until the
  release keystore is supplied.
