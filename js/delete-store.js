// Delete-a-store-with-a-reason, shared by Call File (Edit -> Delete store) and Map (popup Delete).
// Two steps: pick why the store is going (closed / doesn't exist / no alcohol / residential), then
// confirm. Confirming calls Storage.removeStore (which also stops later uploads bringing the store
// back) and logs the deletion as a row in the "Team South Call file adjustments" Google Sheet, on
// the rep's own tab, via a Google Apps Script web app (apps-script/delete-log.gs).
//
// Sending to the sheet is a background job with a durable outbox: reps delete stores standing
// outside them, often with no signal, so each log entry is saved to localStorage first
// (diageoDeleteLogOutbox — separate from the diageoPresenter blob, like map-geocode's cache) and
// removed only once the script has confirmed the row. The outbox is retried after every delete,
// on page load once the rep is signed in, and when the browser comes back online. Each entry has
// its own id; the script ignores an id it has already written, so a retry whose first attempt
// actually landed can't produce a second row. Entries carry the uid that made them and are only
// ever sent with that same rep's sign-in token.
//
// Loaded on callfile.html and map.html, after storage.js and callfile-status.js (todayISO).

window.DeleteStore = (function () {
  // Apps Script web app URL (Deploy -> Web app -> URL ending in /exec). Empty = not set up yet:
  // stores still delete normally and log entries wait in the outbox until a URL is configured.
  const SHEET_LOG_URL = "https://script.google.com/macros/s/AKfycby88mYDwEpUTEJkTcokVqjKX7xMpjM1xbGnRa4zI0pWnozEZywVhZQSOMC9SENVI5TipQ/exec";

  const OUTBOX_KEY = "diageoDeleteLogOutbox";
  const REASONS = ["Shop closed", "Shop doesn't exist", "Doesn't sell alcohol", "Residential", "No cycle brief", "Duplicate"];

  const ui = { key: null, step: 1, reason: null, onDone: null };
  let flushing = false;
  let flushAgain = false; // a delete made mid-flush: run once more when the current pass ends

  function escHtml(s) {
    const div = document.createElement("div");
    div.textContent = s == null ? "" : String(s);
    return div.innerHTML.replace(/"/g, "&quot;");
  }

  // ---------- outbox ----------
  function loadOutbox() {
    try {
      const list = JSON.parse(localStorage.getItem(OUTBOX_KEY) || "[]");
      return Array.isArray(list) ? list.filter(function (e) { return e && e.id && e.uid && e.payload; }) : [];
    } catch (e) {
      return [];
    }
  }
  function saveOutbox(list) {
    try { localStorage.setItem(OUTBOX_KEY, JSON.stringify(list)); } catch (e) { console.warn("Could not save the delete-log outbox:", e); }
  }
  function enqueue(entry) {
    const list = loadOutbox();
    list.push(entry);
    saveOutbox(list);
  }
  function dropFromOutbox(id) {
    // Re-read rather than reuse a snapshot: another tab or an overlapping flush may have changed it.
    saveOutbox(loadOutbox().filter(function (e) { return e.id !== id; }));
  }

  // Store keys whose deletion hasn't reached the sheet yet — Call File's "Deleted stores" list
  // shows these as "Waiting to send".
  function pendingKeys() {
    const keys = {};
    loadOutbox().forEach(function (e) { keys[e.storeKey] = true; });
    return keys;
  }

  function currentUser() {
    return window.FirebaseAuth && window.FirebaseAuth.auth ? window.FirebaseAuth.auth.currentUser : null;
  }

  async function sendOne(entry, token) {
    // text/plain keeps this a "simple" request: Apps Script web apps can't answer a CORS
    // preflight, which a JSON content type would trigger.
    const res = await fetch(SHEET_LOG_URL, {
      method: "POST",
      headers: { "Content-Type": "text/plain;charset=utf-8" },
      body: JSON.stringify({ id: entry.id, token: token, entry: entry.payload })
    });
    if (!res.ok) throw new Error("Sheet log HTTP " + res.status);
    const data = await res.json();
    if (!data || (data.status !== "ok" && data.status !== "duplicate")) {
      throw new Error("Sheet log refused: " + (data && data.error ? data.error : "unknown response"));
    }
  }

  async function flush() {
    if (!SHEET_LOG_URL) return;
    if (flushing) { flushAgain = true; return; }
    if (typeof navigator !== "undefined" && navigator.onLine === false) return;
    const user = currentUser();
    if (!user) return;
    const mine = loadOutbox().filter(function (e) { return e.uid === user.uid; });
    if (!mine.length) return;
    flushing = true;
    let ok = true;
    try {
      const token = await user.getIdToken();
      for (const entry of mine) {
        await sendOne(entry, token);
        dropFromOutbox(entry.id);
      }
    } catch (e) {
      // Left in the outbox; the next delete, page load or "online" event tries again.
      ok = false;
      console.warn("Delete log not sent yet:", e);
    } finally {
      flushing = false;
    }
    if (flushAgain) {
      flushAgain = false;
      if (ok) flush();
    }
  }

  // ---------- modal ----------
  function ensureModal() {
    let modal = document.getElementById("delete-store-modal");
    if (modal) return modal;
    modal = document.createElement("div");
    modal.className = "modal-backdrop hidden";
    modal.id = "delete-store-modal";
    modal.innerHTML =
      '<div class="modal-card modal-card-narrow">' +
        '<button class="modal-close" data-del-action="close" aria-label="Close">&times;</button>' +
        '<div id="delete-store-body"></div>' +
      "</div>";
    document.body.appendChild(modal);
    modal.addEventListener("click", function (e) {
      if (e.target === modal) { close(); return; }
      const btn = e.target.closest("[data-del-action]");
      if (!btn) return;
      const action = btn.dataset.delAction;
      if (action === "close" || action === "cancel") close();
      else if (action === "reason") pickReason(btn.dataset.reason);
      else if (action === "back") { ui.step = 1; render(); }
      else if (action === "confirm") confirmDelete();
    });
    document.addEventListener("keydown", function (e) {
      if (e.key === "Escape" && ui.key) close();
    });
    return modal;
  }

  function render() {
    const modal = ensureModal();
    if (!ui.key) { modal.classList.add("hidden"); return; }
    const state = Storage.loadState();
    const store = Storage.getLiveStore(state.callfile.stores, ui.key);
    if (!store) { close(); return; }
    const body = document.getElementById("delete-store-body");

    if (ui.step === 1) {
      const needsTerritory = !state.repTerritory;
      body.innerHTML =
        "<h2>Delete store</h2>" +
        '<p class="modal-store-name">' + escHtml(store.name) + (store.postcode ? " &middot; " + escHtml(store.postcode) : "") + "</p>" +
        (needsTerritory
          ? '<label class="field-label" for="delete-territory-input">Your territory</label>' +
            '<p class="field-hint delete-hint">Needed once, so the deletion goes on your tab of the Team South sheet.</p>' +
            '<input type="text" id="delete-territory-input" class="date-input" maxlength="40" placeholder="S006" />'
          : "") +
        '<p class="delete-question">Why are you deleting it?</p>' +
        '<div class="delete-reasons">' +
          REASONS.map(function (r) {
            return '<button type="button" class="btn danger full delete-reason-btn" data-del-action="reason" data-reason="' + escHtml(r) + '">' + escHtml(r) + "</button>";
          }).join("") +
        "</div>" +
        '<button type="button" class="btn secondary full delete-cancel-btn" data-del-action="cancel">Cancel</button>';
    } else {
      body.innerHTML =
        "<h2>Delete " + escHtml(store.name) + "?</h2>" +
        '<p class="delete-summary"><strong>Reason:</strong> ' + escHtml(ui.reason) + "</p>" +
        '<p class="delete-summary">It will be removed from your call file and map, and logged to the Team South call file adjustments sheet. Later uploads will skip it.</p>' +
        '<div class="modal-actions">' +
          '<button type="button" class="btn secondary" data-del-action="back">Back</button>' +
          '<button type="button" class="btn delete-confirm-btn" data-del-action="confirm">Delete</button>' +
        "</div>";
    }
    modal.classList.remove("hidden");
  }

  function pickReason(reason) {
    const input = document.getElementById("delete-territory-input");
    if (input) {
      const value = input.value.trim();
      if (!value) { alert("Enter your territory code first, e.g. S006."); input.focus(); return; }
      Storage.setRepTerritory(value);
    }
    ui.reason = reason;
    ui.step = 2;
    render();
  }

  function newId() {
    return "del-" + Date.now().toString(36) + "-" + Math.random().toString(36).slice(2, 10);
  }

  function confirmDelete() {
    const key = ui.key;
    const reason = ui.reason;
    const onDone = ui.onDone;
    const result = Storage.removeStore(key, reason, todayISO());
    if (result.error) { alert(result.error); return; }
    const user = currentUser();
    if (user) {
      const r = result.record;
      enqueue({
        id: newId(),
        uid: user.uid,
        storeKey: key,
        payload: {
          storeName: r.name,
          postcode: r.postcode,
          tier: r.gradeLabel || r.grade,
          reason: r.reason,
          date: r.date,
          territory: result.state.repTerritory || "",
          repEmail: user.email || ""
        }
      });
      flush();
    }
    close();
    if (typeof onDone === "function") onDone(result.record);
  }

  function open(key, onDone) {
    ui.key = key;
    ui.step = 1;
    ui.reason = null;
    ui.onDone = onDone || null;
    render();
  }

  function close() {
    ui.key = null;
    ui.onDone = null;
    render();
  }

  // ---------- background retries ----------
  function watchAuth() {
    window.FirebaseAuth.onAuthStateChanged(window.FirebaseAuth.auth, function (user) {
      if (user) flush();
    });
  }
  if (window.FirebaseAuth) watchAuth();
  else window.addEventListener("firebase-ready", watchAuth);
  window.addEventListener("online", flush);

  return { open: open, flush: flush, pendingKeys: pendingKeys, REASONS: REASONS };
})();
