'use strict';
// customerFormHelpers.js — pure helpers shared by the Add Customer form
// (admin.ejs, customer-profile.ejs) and Node tests. No DOM, no network.
// UMD: window.CustomerFormHelpers in the browser, module.exports in Node.
(function (root, factory) {
  var api = factory();
  if (typeof module !== "undefined" && module.exports) module.exports = api;
  root.CustomerFormHelpers = api;
})(typeof window !== "undefined" ? window : globalThis, function () {

  // ---- Bangladesh phone numbers ----
  // Canonical form is the 880 international form, the same form the
  // server-side verification flow uses (normalizeVerificationPhone).
  function canonicalBdPhone880(value) {
    var digits = String(value || "").replace(/[^0-9]/g, "");
    if (/^8801[3-9]\d{8}$/.test(digits)) return digits;
    if (/^01[3-9]\d{8}$/.test(digits)) return "88" + digits;
    if (/^1[3-9]\d{8}$/.test(digits)) return "880" + digits;
    return "";
  }

  // ---- Name similarity (Levenshtein) ----
  var NAME_TITLES = ["md", "mohammad", "mohammed", "muhammad", "mohd", "mr", "mrs", "ms", "dr", "eng", "alhaj", "alhaji", "haji", "sheikh", "khan"];
  function normalizeName(value) {
    return String(value || "")
      .toLowerCase()
      .replace(/[^\u0980-\u09FFa-z0-9\s]/g, " ")
      .split(/\s+/)
      .filter(function (w) { return w && NAME_TITLES.indexOf(w) === -1; })
      .join(" ");
  }
  function levenshtein(a, b) {
    var m = a.length, n = b.length;
    if (!m) return n;
    if (!n) return m;
    var prev = [], cur = [], i, j;
    for (j = 0; j <= n; j++) prev[j] = j;
    for (i = 1; i <= m; i++) {
      cur[0] = i;
      for (j = 1; j <= n; j++) {
        cur[j] = Math.min(prev[j] + 1, cur[j - 1] + 1, prev[j - 1] + (a[i - 1] === b[j - 1] ? 0 : 1));
      }
      var tmp = prev; prev = cur; cur = tmp;
    }
    return prev[n];
  }
  // 0..1. 1 = same name after normalisation. 0 = nothing in common.
  function nameSimilarity(a, b) {
    var x = normalizeName(a), y = normalizeName(b);
    if (!x && !y) return 1;
    if (!x || !y) return 0;
    if (x === y) return 1;
    var max = Math.max(x.length, y.length);
    return 1 - levenshtein(x, y) / max;
  }
  // Below this, a typed Full Name "differs significantly" from the NID name.
  var NID_NAME_MISMATCH_THRESHOLD = 0.6;

  // ---- NID OCR text parsing ----
  // Bangladesh NID front: "Name" (English) + Bengali name under "নাম".
  // Back: address in Bengali under "ঠিকানা". Never invents a value:
  // returns "" for anything it cannot recognise.
  var NAME_STOP_WORDS = ["date of birth", "dob", "father", "mother", "sex", "blood", "nid", "signature", "address", "জন্ম", "পিতা", "মাতা", "ঠিকানা", "রক্ত", "স্বাক্ষর"];
  var ADDRESS_STOP = /^(?:রক্তের গ্রুপ|blood group|জন্ম|জন্ম তারিখ|date of birth|dob|nid|id no|signature|স্বাক্ষর)/i;
  function cleanNameCandidate(value) {
    var v = String(value || "").replace(/\s+/g, " ").trim();
    // Drop anything after a trailing label separator, e.g. "KARIM Date of Birth".
    var lower = v.toLowerCase();
    NAME_STOP_WORDS.forEach(function (w) {
      var idx = lower.indexOf(" " + w);
      if (idx > 0) { v = v.slice(0, idx).trim(); lower = v.toLowerCase(); }
    });
    return v.replace(/[:;|]+$/g, "").trim();
  }
  function isPlausibleName(value) {
    var v = cleanNameCandidate(value);
    if (!v || v.length < 3 || v.length > 60) return "";
    var bn = /[\u0980-\u09FF]/.test(v);
    if (bn) {
      if (!/^[\u0980-\u09FF][\u0980-\u09FF\s.'\-]{2,59}$/.test(v)) return "";
    } else {
      if (!/^[A-Za-z][A-Za-z\s.'\-]{2,59}$/.test(v)) return "";
    }
    var words = v.split(/\s+/).filter(Boolean);
    if (words.length < 1) return "";
    return v;
  }
  function parseNidText(rawText, side) {
    var lines = String(rawText || "").replace(/\r/g, "\n").split("\n")
      .map(function (l) { return l.replace(/\s+/g, " ").trim(); })
      .filter(Boolean);
    var name = "", address = "";
    var i, line, m, value, next;
    var nameLabel = /^(?:name|full name)\s*[:\-–—]?\s*(.*)$/i;
    var nameLabelBn = /^(?:নাম)\s*[:ঃ\-–—]?\s*(.*)$/;
    var addrLabel = /^(?:ঠিকানা|address|present address|permanent address)\s*[:ঃ\-–—]?\s*(.*)$/i;
    for (i = 0; i < lines.length; i++) {
      line = lines[i];
      if (!name) {
        m = line.match(nameLabel) || line.match(nameLabelBn);
        if (m) {
          value = cleanNameCandidate(m[1] || "");
          if (!value && i + 1 < lines.length) value = cleanNameCandidate(lines[i + 1]);
          name = isPlausibleName(value);
        }
      }
      if (!address) {
        m = line.match(addrLabel);
        if (m) {
          var parts = [];
          value = String(m[1] || "").trim();
          if (value) parts.push(value);
          var j = i + 1;
          while (parts.join(", ").length < 200 && j < lines.length && parts.length < 3 && !ADDRESS_STOP.test(lines[j])) {
            parts.push(lines[j]);
            j++;
          }
          var joined = parts.join(", ").replace(/\s+/g, " ").trim().slice(0, 500);
          if (joined.length >= 6) address = joined;
        }
      }
      if (name && address) break;
    }
    // Side is only a hint for the caller (front carries the name, back the
    // address); the parser itself returns whatever it could recognise.
    void side;
    return { name: name, address: address };
  }

  // ---- Google Maps input parsing ----
  function isValidCoordinate(lat, lng) {
    var la = Number(lat), ln = Number(lng);
    return Number.isFinite(la) && Number.isFinite(ln) && la >= -90 && la <= 90 && ln >= -180 && ln <= 180;
  }
  function parseLatLngPair(text) {
    var m = String(text || "").trim().match(/^(-?\d{1,3}(?:\.\d+)?)\s*,\s*(-?\d{1,3}(?:\.\d+)?)$/);
    if (!m) return null;
    var lat = Number(m[1]), lng = Number(m[2]);
    return isValidCoordinate(lat, lng) ? { latitude: lat, longitude: lng } : "range";
  }
  function coordsFromGoogleUrl(url) {
    var pair = null;
    var q = url.searchParams.get("q") || url.searchParams.get("query") || "";
    if (q) pair = parseLatLngPair(q);
    if (!pair || pair === "range") {
      var ll = url.searchParams.get("ll") || "";
      if (ll) pair = parseLatLngPair(ll);
    }
    if (!pair || pair === "range") {
      var at = url.pathname.match(/@(-?\d{1,3}(?:\.\d+)?),(-?\d{1,3}(?:\.\d+)?)/);
      if (at) pair = parseLatLngPair(at[1] + "," + at[2]);
    }
    if (pair === "range") return "range";
    return pair;
  }
  // Accepts "lat,lng" or a Google Maps link. Returns
  // { latitude, longitude, locationUrl } or { error }.
  function parseMapsInput(value) {
    var raw = String(value || "").trim();
    if (!raw) return { error: "Enter coordinates or a Google Maps link." };
    var pair = parseLatLngPair(raw);
    if (pair === "range") return { error: "Coordinates are out of range (latitude -90 to 90, longitude -180 to 180)." };
    if (pair) return { latitude: pair.latitude, longitude: pair.longitude, locationUrl: null };
    var url;
    try { url = new URL(raw); } catch (_) { return { error: "Paste a Google Maps link or coordinates like 23.8103, 90.4125." }; }
    var host = url.hostname.toLowerCase();
    if (host === "goo.gl" || host === "maps.app.goo.gl") {
      return { error: "Short Google Maps links cannot be read here. Open the link in Google Maps, then paste the full link or the coordinates." };
    }
    if (host !== "maps.google.com" && host !== "www.google.com" && host !== "google.com" && !host.endsWith(".google.com")) {
      return { error: "Paste a Google Maps link or coordinates like 23.8103, 90.4125." };
    }
    if (!/^\/maps(\/|$)/.test(url.pathname) && url.pathname !== "/maps" && url.searchParams.get("api") !== "1" && !url.searchParams.get("q") && !url.searchParams.get("query") && !/@-?\d/.test(url.pathname)) {
      return { error: "That link does not look like a Google Maps location. Open it in Google Maps and paste the location link." };
    }
    var found = coordsFromGoogleUrl(url);
    if (found === "range") return { error: "Coordinates in that link are out of range." };
    if (found) return { latitude: found.latitude, longitude: found.longitude, locationUrl: url.toString() };
    // A Google Maps place link without coordinates: the link itself still
    // opens the place, so save it as the location URL.
    return { latitude: null, longitude: null, locationUrl: url.toString() };
  }
  function buildGoogleMapsUrl(lat, lng) {
    if (!isValidCoordinate(lat, lng)) return "";
    return "https://www.google.com/maps/search/?api=1&query=" + Number(lat) + "," + Number(lng);
  }
  function customerMapsUrl(customer) {
    var c = customer || {};
    var saved = String(c.location_url || c.locationUrl || "").trim();
    if (saved) return saved;
    var lat = c.latitude, lng = c.longitude;
    if (lat !== null && lat !== undefined && lng !== null && lng !== undefined && isValidCoordinate(lat, lng)) {
      return buildGoogleMapsUrl(lat, lng);
    }
    return "";
  }

  return {
    canonicalBdPhone880: canonicalBdPhone880,
    normalizeName: normalizeName,
    nameSimilarity: nameSimilarity,
    NID_NAME_MISMATCH_THRESHOLD: NID_NAME_MISMATCH_THRESHOLD,
    parseNidText: parseNidText,
    isValidCoordinate: isValidCoordinate,
    parseMapsInput: parseMapsInput,
    buildGoogleMapsUrl: buildGoogleMapsUrl,
    customerMapsUrl: customerMapsUrl
  };
});
