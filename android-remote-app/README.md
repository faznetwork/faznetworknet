# FAZ Care (Android) — v2.0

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
- Contract unchanged: POST /api/remote-router/pair/preview|allow|stop,
  socket.io namespace /ws/remote-router, auth {sessionToken},
  tunnel:request/response base64.
- Build: GitHub Actions workflow android-apk.yml → debug APK artifact.
  Local: gradle :app:assembleDebug (JDK 17, SDK 34). Release has R8
  minify + resource shrinking (`app/proguard-rules.pro`); no signing
  config in the repo, so assembleRelease output is unsigned until the
  release keystore is supplied.
