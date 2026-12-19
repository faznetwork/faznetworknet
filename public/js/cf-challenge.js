// Cloudflare challenge HTML on /api/ calls: detect + loop-safe reload once.
(function () {
  window.isCloudflareChallenge = function (status, text) {
    return (status === 403 || status === 503) && typeof text === "string" &&
      (/challenges\.cloudflare\.com/i.test(text) || /<title>\s*Just a moment/i.test(text));
  };
  window.handleCloudflareChallenge = function () {
    try {
      var last = Number(sessionStorage.getItem("cfChallengeReloadAt") || 0);
      if (Date.now() - last < 60000) return false;
      sessionStorage.setItem("cfChallengeReloadAt", String(Date.now()));
    } catch (e) { return false; }
    window.location.reload();
    return true;
  };
  window.cfChallengeMessage = "Connection check in progress. Reloading…";
})();
