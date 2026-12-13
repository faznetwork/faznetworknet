/* Plan entitlement lock badges: locked sidebar features get an Upgrade
   badge + prompt instead of a dead click. Safe default: any fetch failure
   or missing key leaves the UI untouched (feature enabled). */
(function () {
  "use strict";
  var MAP = [
    { feature: "olt", match: /\/admin\/network\/olt/ },
    { feature: "accounting", match: /\/admin\/accounts/ },
    { feature: "whatsapp", match: /whatsapp/i }
  ];
  function label() {
    var lang = localStorage.getItem("faz_preferred_lang") || "en";
    var dict = (window.FazI18n && window.FazI18n.dictionaries &&
      (window.FazI18n.dictionaries[lang] || window.FazI18n.dictionaries.en)) || {};
    return {
      badge: dict.entitlement_upgrade || "Upgrade",
      prompt: dict.entitlement_locked_prompt ||
        "This feature is not included in your current plan. Please upgrade your plan to use it."
    };
  }
  fetch("/api/entitlements", { credentials: "same-origin" })
    .then(function (r) { return r.ok ? r.json() : null; })
    .then(function (data) {
      if (!data || !data.features || data.isRoot) return;
      var text = label();
      document.querySelectorAll(".sidebar-menu a[href]").forEach(function (a) {
        var href = a.getAttribute("href") || "";
        var hit = MAP.find(function (m) { return m.match.test(href) && data.features[m.feature] === false; });
        if (!hit || a.querySelector(".entitlement-lock-badge")) return;
        var badge = document.createElement("span");
        badge.className = "entitlement-lock-badge";
        badge.textContent = "🔒 " + text.badge;
        badge.style.cssText = "margin-left:6px;padding:1px 7px;border-radius:999px;font-size:10px;font-weight:600;" +
          "background:var(--faz-warning-soft,#fef3c7);color:var(--faz-warning,#92400e);border:1px solid var(--faz-border,#e5e7eb)";
        a.appendChild(badge);
        a.addEventListener("click", function (ev) {
          ev.preventDefault();
          window.alert(text.prompt);
        });
      });
    })
    .catch(function () { /* fail open: leave UI as-is */ });
})();
