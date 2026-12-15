# FAZ Remote Router (Android)
Customer app for Phase 1 tunnel (PR #390). Flow: 6-digit code -> preview consent -> Allow 30 min -> foreground tunnel -> Stop Now.
Dual network: router HTTP bound to Wi-Fi Network socketFactory; API/socket.io bound to internet network (cellular when Wi-Fi has no internet).
Contract: POST /api/remote-router/pair/preview|allow|stop, socket.io namespace /ws/remote-router, auth {sessionToken}, tunnel:request/response base64.
Build: GitHub Actions workflow android-apk.yml -> artifact faz-remote-router-apk. Local: gradle :app:assembleDebug (JDK 17, SDK 34).
