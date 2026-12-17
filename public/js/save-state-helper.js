"use strict";
/*
 * FazDirtySave — reusable dirty-state save button helper.
 *
 * Explicitly attach per form (never a blind global click/submit interceptor):
 *   const api = FazDirtySave.attach({ container, button, onSave, getSnapshot?, excludeIds? });
 *   api.refreshBaseline(); // after async load/hydrate
 *
 * States: clean = muted disabled "✓ Saved", dirty = solid green enabled
 * "Save changes", saving = inline spinner + "Saving…", error = stays dirty
 * with red border + real server error below the button. onSave must throw
 * (or return false) on failure; resolving means the server confirmed 200 OK.
 */
(function (root, factory) {
  const api = factory();
  if (typeof module !== "undefined" && module.exports) module.exports = api;
  if (root) root.FazDirtySave = api;
})(typeof window !== "undefined" ? window : null, function () {
  // ---- Pure dirty-state tracker (unit-testable without a DOM) ----
  function createTracker(options) {
    const getSnapshot = options.getSnapshot;
    const onState = typeof options.onState === "function" ? options.onState : function () {};
    let baseline = getSnapshot();
    let dirty = false;
    let saving = false;
    let error = null;

    function emit() {
      onState({ dirty: dirty, saving: saving, error: error, clean: !dirty && !saving });
    }
    function check() {
      if (saving) return dirty;
      dirty = getSnapshot() !== baseline;
      if (dirty) error = null;
      emit();
      return dirty;
    }
    function refreshBaseline() {
      baseline = getSnapshot();
      dirty = false;
      error = null;
      emit();
    }
    async function save(onSave) {
      if (saving) return false; // saving lock: never double-submit
      if (!dirty && getSnapshot() === baseline) { emit(); return false; }
      saving = true;
      error = null;
      emit();
      try {
        const result = await onSave();
        if (result === false) throw new Error("Save failed");
        baseline = getSnapshot(); // success: snapshot becomes the new baseline
        dirty = false;
        saving = false;
        emit();
        return true;
      } catch (e) {
        saving = false;
        dirty = true; // error: stay dirty so the user can retry
        error = e && e.message ? e.message : "Save failed";
        emit();
        return false;
      }
    }
    return {
      check: check,
      refreshBaseline: refreshBaseline,
      save: save,
      isDirty: function () { return dirty; },
      isSaving: function () { return saving; },
      getError: function () { return error; }
    };
  }

  // ---- DOM snapshot: every field value inside the container ----
  function snapshotContainer(container, excludeIds, excludeSelector) {
    const excluded = new Set(excludeIds || []);
    const parts = [];
    const fields = container.querySelectorAll("input, select, textarea");
    fields.forEach(function (field, index) {
      const type = String(field.type || "").toLowerCase();
      if (type === "file" || type === "button" || type === "submit" || type === "reset" || type === "image") return;
      if (field.id && excluded.has(field.id)) return;
      if (excludeSelector && field.matches && field.matches(excludeSelector)) return;
      const key = field.id || field.name || (field.className || "field") + "#" + index;
      if (type === "checkbox" || type === "radio") parts.push(key + "=" + (field.checked ? "1" : "0") + ":" + field.value);
      else parts.push(key + "=" + field.value);
    });
    return parts.join("\n");
  }

  function label(key, fallback) {
    if (typeof window !== "undefined" && window.FazI18n && typeof window.FazI18n.t === "function") {
      const value = window.FazI18n.t(key);
      if (value && value !== key) return value;
    }
    return fallback;
  }

  function ensureStyle() {
    if (document.getElementById("fazDirtySaveStyle")) return;
    const style = document.createElement("style");
    style.id = "fazDirtySaveStyle";
    style.textContent =
      ".faz-dirty-save-btn{min-width:170px;display:inline-flex;align-items:center;justify-content:center;gap:.5rem;font-weight:600;transition:opacity .2s ease,background-color .2s ease,border-color .2s ease,box-shadow .2s ease}" +
      ".faz-dirty-save-btn.is-clean{background-color:#6c757d!important;border-color:#6c757d!important;opacity:.65}" +
      ".faz-dirty-save-btn.is-dirty{background-color:#198754!important;border-color:#198754!important;opacity:1}" +
      ".faz-dirty-save-btn.is-saving{opacity:.8}" +
      ".faz-dirty-save-btn.is-error{border-color:#dc3545!important;box-shadow:0 0 0 .2rem rgba(220,53,69,.18)}" +
      ".faz-dirty-save-icon{display:inline-flex;align-items:center;justify-content:center;width:1rem;height:1rem;line-height:1}" +
      ".faz-dirty-save-spinner{width:1rem;height:1rem;border:.16em solid rgba(255,255,255,.35);border-top-color:#fff;border-radius:50%;animation:fazDirtySaveSpin .7s linear infinite}" +
      "@keyframes fazDirtySaveSpin{to{transform:rotate(360deg)}}" +
      ".faz-dirty-save-error{color:#dc3545;font-size:.875rem;margin-top:.5rem;text-align:right}";
    document.head.appendChild(style);
  }

  function resolve(value) {
    if (!value) return null;
    if (typeof value === "string") return document.querySelector(value);
    return value;
  }

  function attach(options) {
    const container = resolve(options.container);
    const button = resolve(options.button);
    if (!container || !button || typeof options.onSave !== "function") return null;
    if (button.dataset.fazDirtySaveBound) return button._fazDirtySaveApi || null;
    button.dataset.fazDirtySaveBound = "1";
    button.dataset.fazDirtySave = "1";
    ensureStyle();
    button.classList.add("faz-dirty-save-btn");
    button.innerHTML =
      '<span class="faz-dirty-save-icon" aria-hidden="true"></span>' +
      '<span class="faz-dirty-save-label"></span>';
    const icon = button.querySelector(".faz-dirty-save-icon");
    const text = button.querySelector(".faz-dirty-save-label");

    let errorBox = resolve(options.errorElement);
    if (!errorBox) {
      errorBox = document.createElement("div");
      errorBox.className = "faz-dirty-save-error d-none";
      errorBox.setAttribute("role", "alert");
      button.insertAdjacentElement("afterend", errorBox);
    }

    const getSnapshot = typeof options.getSnapshot === "function"
      ? options.getSnapshot
      : function () { return snapshotContainer(container, options.excludeIds, options.excludeSelector); };

    function render(state) {
      button.classList.toggle("is-clean", !state.dirty && !state.saving);
      button.classList.toggle("is-dirty", state.dirty && !state.saving);
      button.classList.toggle("is-saving", state.saving);
      button.classList.toggle("is-error", Boolean(state.error));
      button.disabled = state.saving || !state.dirty;
      if (state.saving) {
        icon.innerHTML = '<span class="faz-dirty-save-spinner"></span>';
        text.dataset.key = "saving";
        text.textContent = label("saving", "Saving…");
      } else if (state.dirty) {
        icon.innerHTML = '<i class="bi bi-save"></i>';
        text.dataset.key = "save_changes";
        text.textContent = label("save_changes", "Save changes");
      } else {
        icon.innerHTML = '<i class="bi bi-check-lg"></i>';
        text.dataset.key = "saved";
        text.textContent = label("saved", "Saved");
      }
      if (state.error) {
        errorBox.textContent = state.error;
        errorBox.classList.remove("d-none");
      } else {
        errorBox.textContent = "";
        errorBox.classList.add("d-none");
      }
    }

    const tracker = createTracker({ getSnapshot: getSnapshot, onState: render });
    render({ dirty: false, saving: false, error: null });

    container.addEventListener("input", function () { tracker.check(); });
    container.addEventListener("change", function () { tracker.check(); });
    // Buttons inside the form that change values programmatically
    // (steppers, add/remove rows) — re-check after their handlers run.
    container.addEventListener("click", function () {
      setTimeout(function () { tracker.check(); }, 0);
    });

    if (container.tagName === "FORM") {
      container.addEventListener("submit", function (event) {
        event.preventDefault();
        tracker.save(options.onSave);
      });
    } else {
      button.addEventListener("click", function () { tracker.save(options.onSave); });
    }

    const api = {
      refreshBaseline: tracker.refreshBaseline,
      check: tracker.check,
      save: function () { return tracker.save(options.onSave); },
      isDirty: tracker.isDirty,
      isSaving: tracker.isSaving
    };
    button._fazDirtySaveApi = api;
    return api;
  }

  return { attach: attach, createTracker: createTracker, snapshotContainer: snapshotContainer };
});
