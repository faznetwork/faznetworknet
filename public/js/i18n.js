"use strict";
/**
 * FazNetwork centralized i18n helper (Phase 4A — Easy Bengali Mode).
 *
 * - Dictionaries live in /locales/en.json and /locales/bn.json (single source of truth).
 * - Selected language persists in localStorage as `faz_lang` ('en' | 'bn').
 *   The legacy admin key `faz_preferred_lang` is migrated once and kept in sync.
 * - Applies translations to [data-key] (text), [data-placeholder-key] (placeholder)
 *   and [data-i18n-title] (title attribute) elements, including nodes added later
 *   (MutationObserver), so dynamically rendered admin/reseller content is covered.
 * - Syncs <html lang="..."> and every language control (#langSelect, [data-lang-select],
 *   buttons with [data-set-lang]).
 * - Exposes window.FazI18n { getLang, setLang, t, apply, dictionaries, ready }.
 * - Compatibility: window.updateLanguage = setLang and window.translations points at
 *   the same dictionaries object, so existing admin.ejs code keeps working.
 * - Never throws: a failed locale fetch simply leaves the default (English) text in place.
 */
(function () {
  var STORAGE_KEY = "faz_lang";
  var LEGACY_KEY = "faz_preferred_lang";
  var SUPPORTED = ["en", "bn"];
  var DEFAULT_LANG = "en";

  // Stable object reference: admin.ejs holds `const translations = FazI18n.dictionaries`
  // and reads translations[lang][key] from it, so the fetch must MUTATE this object
  // (never replace it) for those readers to see the loaded dictionaries.
  var dictionaries = { en: {}, bn: {} };
  var loaded = { en: false, bn: false };
  var currentLang = DEFAULT_LANG;
  var readyResolve = null;
  var ready = new Promise(function (resolve) { readyResolve = resolve; });

  function normalizeLang(value) {
    return SUPPORTED.indexOf(value) !== -1 ? value : DEFAULT_LANG;
  }

  function readStoredLang() {
    try {
      var stored = window.localStorage.getItem(STORAGE_KEY);
      if (SUPPORTED.indexOf(stored) !== -1) return stored;
      // One-time migration from the legacy admin key.
      var legacy = window.localStorage.getItem(LEGACY_KEY);
      if (SUPPORTED.indexOf(legacy) !== -1) {
        window.localStorage.setItem(STORAGE_KEY, legacy);
        return legacy;
      }
    } catch (e) { /* storage unavailable (private mode, etc.) — fall through */ }
    return DEFAULT_LANG;
  }

  function persistLang(lang) {
    try {
      window.localStorage.setItem(STORAGE_KEY, lang);
      // Keep the legacy key in sync for any older code that still reads it.
      window.localStorage.setItem(LEGACY_KEY, lang);
    } catch (e) { /* storage unavailable — language still applies for this page */ }
  }

  function t(key) {
    var lang = currentLang;
    if (dictionaries[lang] && dictionaries[lang][key]) return dictionaries[lang][key];
    if (dictionaries.en && dictionaries.en[key]) return dictionaries.en[key];
    return key;
  }

  function setElementText(el, value) {
    // Values that carry markup (e.g. the voucher instructions span) are rendered
    // as HTML; plain values are set as text so no markup can leak in.
    if (/<[a-z][^>]*>/i.test(value)) {
      el.innerHTML = value;
    } else if (el.textContent !== value) {
      el.textContent = value;
    }
  }

  function applyToElement(el, lang) {
    var key;
    if (el.hasAttribute("data-key")) {
      key = el.getAttribute("data-key");
      var value = dictionaries[lang] && dictionaries[lang][key];
      if (value) setElementText(el, value);
    }
    if (el.hasAttribute("data-placeholder-key")) {
      key = el.getAttribute("data-placeholder-key");
      var ph = dictionaries[lang] && dictionaries[lang][key];
      if (ph) el.placeholder = ph;
    }
    if (el.hasAttribute("data-i18n-title")) {
      key = el.getAttribute("data-i18n-title");
      var title = dictionaries[lang] && dictionaries[lang][key];
      if (title) el.title = title;
    }
  }

  function apply(lang) {
    lang = normalizeLang(lang || currentLang);
    var nodes = document.querySelectorAll("[data-key], [data-placeholder-key], [data-i18n-title]");
    for (var i = 0; i < nodes.length; i++) applyToElement(nodes[i], lang);
  }

  function syncControls(lang) {
    var selects = document.querySelectorAll("#langSelect, [data-lang-select]");
    for (var i = 0; i < selects.length; i++) {
      if (selects[i].value !== lang) selects[i].value = lang;
    }
    var buttons = document.querySelectorAll("[data-set-lang]");
    for (var j = 0; j < buttons.length; j++) {
      var btnLang = buttons[j].getAttribute("data-set-lang");
      var isActive = btnLang === lang;
      buttons[j].setAttribute("aria-pressed", isActive ? "true" : "false");
      if (buttons[j].classList) buttons[j].classList.toggle("active", isActive);
    }
  }

  function loadDictionary(lang) {
    if (loaded[lang]) return Promise.resolve(dictionaries[lang]);
    return fetch("/locales/" + lang + ".json", { cache: "no-store" })
      .then(function (res) {
        if (!res.ok) throw new Error("locale " + lang + " HTTP " + res.status);
        return res.json();
      })
      .then(function (data) {
        // Mutate (do not replace) so existing references see the data.
        dictionaries[lang] = data || {};
        loaded[lang] = true;
        return dictionaries[lang];
      })
      .catch(function (err) {
        if (window.console && console.warn) console.warn("[FazI18n] Could not load " + lang + " dictionary:", err);
        loaded[lang] = false;
        return dictionaries[lang];
      });
  }

  function setLang(lang, options) {
    lang = normalizeLang(lang);
    var changed = lang !== currentLang;
    currentLang = lang;
    if (document.documentElement) document.documentElement.lang = lang;
    persistLang(lang);
    syncControls(lang);
    // Apply now if the dictionary is already loaded; otherwise load then apply.
    if (loaded[lang]) {
      apply(lang);
      return Promise.resolve(lang);
    }
    return loadDictionary(lang).then(function () {
      apply(lang);
      return lang;
    });
  }

  function observeDynamicContent() {
    if (!window.MutationObserver || !document.body) return;
    var observer = new MutationObserver(function (mutations) {
      for (var i = 0; i < mutations.length; i++) {
        var added = mutations[i].addedNodes;
        for (var j = 0; j < added.length; j++) {
          var node = added[j];
          if (node.nodeType !== 1) continue;
          if (node.matches && node.matches("[data-key], [data-placeholder-key], [data-i18n-title]")) {
            applyToElement(node, currentLang);
          }
          if (node.querySelectorAll) {
            var nested = node.querySelectorAll("[data-key], [data-placeholder-key], [data-i18n-title]");
            for (var k = 0; k < nested.length; k++) applyToElement(nested[k], currentLang);
          }
        }
      }
    });
    observer.observe(document.body, { childList: true, subtree: true });
  }

  function bindControls() {
    document.addEventListener("change", function (event) {
      var target = event.target;
      if (target && (target.id === "langSelect" || target.hasAttribute("data-lang-select"))) {
        setLang(target.value);
      }
    });
    document.addEventListener("click", function (event) {
      var target = event.target && event.target.closest ? event.target.closest("[data-set-lang]") : null;
      if (target) setLang(target.getAttribute("data-set-lang"));
    });
  }

  function init() {
    currentLang = readStoredLang();
    if (document.documentElement) document.documentElement.lang = currentLang;
    syncControls(currentLang);
    bindControls();
    // Load both dictionaries up front so switching is instant and t() can fall back to English.
    Promise.all([loadDictionary("en"), loadDictionary(currentLang)]).then(function () {
      apply(currentLang);
      syncControls(currentLang);
      observeDynamicContent();
      if (readyResolve) readyResolve(currentLang);
    });
  }

  var api = {
    getLang: function () { return currentLang; },
    setLang: setLang,
    t: t,
    apply: apply,
    dictionaries: dictionaries,
    ready: ready,
  };

  window.FazI18n = api;
  // Compatibility shims for existing admin.ejs code.
  window.updateLanguage = function (lang) { return setLang(lang); };
  window.translations = dictionaries;

  if (document.readyState === "loading") {
    document.addEventListener("DOMContentLoaded", init);
  } else {
    init();
  }
})();
