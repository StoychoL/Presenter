// Auth guard + Firestore sync layer sitting on top of js/storage.js, loaded on every page except
// login.html. See CLAUDE.md's "Cloud sync (Firebase)" section for the full design rationale:
// localStorage stays the synchronous read path every page's render() already uses; this file's
// only job is to keep it hydrated from — and mirrored up to — the signed-in rep's private
// Firestore document (js/storage.js's saveState() calls CloudSync.pushState() on every save).
//
// Waits for js/firebase-config.js (an ES module, so it may finish after this classic script
// starts) to signal readiness via the "firebase-ready" event before touching window.FirebaseAuth.

// A safe no-op until Firebase is ready — storage.js may call this before hydration completes.
// `status` is read by js/nav.js's sidebar sync indicator; every change also fires a
// "cloud-sync-status" event on window so the indicator can update without polling.
//   state: "idle" (nothing pushed yet this page load) | "saving" | "synced" | "error"
window.CloudSync = {
  pushState: function () {},
  status: { state: "idle", pending: 0, lastError: null, lastSyncedAt: null }
};

function setSyncStatus(patch) {
  Object.assign(window.CloudSync.status, patch);
  window.dispatchEvent(new CustomEvent("cloud-sync-status", { detail: window.CloudSync.status }));
}

// A bug inside a page's render() must surface as that bug, not as a misleading "Could not load
// your saved data" from the Firestore promise chain it would otherwise reject.
function rerenderIfPossible() {
  if (typeof window.render !== "function") return;
  try {
    window.render();
  } catch (err) {
    console.error("render() failed after cloud update:", err);
  }
}

function subscribeLive(ref) {
  window.FirebaseDb.onSnapshot(ref, function (snap) {
    if (!snap.exists() || snap.metadata.hasPendingWrites) return; // hasPendingWrites = our own write echoing back
    Storage.hydrateFromCloud(snap.data());
    rerenderIfPossible();
  }, function (err) { console.error("Live sync error:", err); });
}

// First time this rep has ever signed in (no Firestore doc yet): if this device already has real
// saved data — and, per hydrateAndSubscribe's owner check below, that data is either unowned
// (legacy/never-tagged) or already this same account's — ask before adopting it as the new
// account's starting point. Otherwise the account starts from the same defaults a fresh install
// would use. uid is threaded through purely to stamp ownership once initialization succeeds.
function handleFirstLogin(ref, uid, email) {
  const importIt = Storage.hasSavedData() && confirm(
    "This device has saved data (prices/call file) from before you signed in. Import it into your new account?"
  );
  const local = Storage.loadState();
  const slice = importIt
    ? { prices: local.prices, pricesUpdatedAt: local.pricesUpdatedAt, targetCounts: local.targetCounts, callfile: local.callfile, cashCarry: local.cashCarry, ccLocations: local.ccLocations, repTerritory: local.repTerritory }
    : Storage.defaultPersistedSlice();
  // Not part of the local persisted-state shape at all (see storage.js) — stamped straight from
  // the auth user's email so a manager account listing every users/{uid} doc has a human-readable
  // label per rep (see manager-dashboard.html). firestore.rules requires it to equal the signed-in
  // account's own email, so it can't be forged.
  slice.repEmail = email;

  window.FirebaseDb.setDoc(ref, slice)
    .then(function () {
      Storage.hydrateFromCloud(slice);
      Storage.setOwnerUid(uid);
      setSyncStatus({ state: "synced", lastError: null, lastSyncedAt: new Date().toISOString() });
      rerenderIfPossible();
    })
    .catch(function (err) {
      console.error("Could not initialize your account:", err);
      setSyncStatus({ state: "error", lastError: err });
    });
}

function hydrateAndSubscribe(uid, email) {
  // This device's cached blob (if any) belongs to whichever uid last stamped it. A mismatch means
  // it's a *different* rep's data — wipe it before anything below can read it as "this account's
  // data", which is what let one rep's cache leak into another rep's brand-new account. No tag at
  // all (a device this code has never run on yet) is left alone here on purpose — that's the
  // legacy "adopt this device's pre-Firebase data" case handleFirstLogin still supports below.
  if (Storage.getOwnerUid() && Storage.getOwnerUid() !== uid) Storage.clearLocal();

  const ref = window.FirebaseDb.doc(window.FirebaseDb.db, "users", uid);

  window.FirebaseDb.getDoc(ref).then(function (snap) {
    if (snap.exists()) {
      const data = snap.data();
      // Did this device make a call-file change that never reached Firestore (offline, then the
      // app was closed before the queued write went out)? hydrateFromCloud keeps the newer local
      // copy in that case, but nothing would ever push it up until the next unrelated mutation —
      // so push it now. Firestore's persistent cache (js/firebase-config.js) normally replays such
      // writes itself; this covers the cases it can't (IndexedDB unavailable, cache evicted).
      const localBefore = Storage.loadState();
      const localAt = localBefore.callfile && localBefore.callfile.updatedAt;
      const cloudAt = data.callfile && data.callfile.updatedAt;
      const localCallfileNewer = !!localAt && (!cloudAt || localAt > cloudAt);
      // Same net for prices: a price set here whose write never reached Firestore is kept locally
      // by hydrateFromCloud (pricesUpdatedAt is newer) and must be pushed up now, or the cloud
      // would keep the stale copy until the next price edit.
      // Products whose price on this device is newer than (or a real price where the cloud has 0)
      // the cloud's — pushed back up product by product so the cloud heals.
      const pricesToHeal = Storage.mergePrices(localBefore, window.StateShape.sanitizePersistedSlice({ prices: data.prices || {}, pricesUpdatedAt: data.pricesUpdatedAt })).localWins;

      Storage.hydrateFromCloud(data);
      Storage.setOwnerUid(uid);
      rerenderIfPossible();
      // Backfills repEmail on a doc that predates that field (or whose stored email is stale) —
      // pushState() already unconditionally sets repEmail: user.email on every push, so this
      // reuses that existing pipeline rather than writing directly.
      if (localCallfileNewer || pricesToHeal.length || data.repEmail !== email) window.CloudSync.pushState(Storage.loadState(), localCallfileNewer, pricesToHeal);
    } else {
      handleFirstLogin(ref, uid, email);
    }
    subscribeLive(ref);
  }).catch(function (err) {
    console.error("Could not load your saved data:", err);
    setSyncStatus({ state: "error", lastError: err });
  });
}

function initCloudSync() {
  const auth = window.FirebaseAuth.auth;

  // prices/targetCounts are always pushed in full (accepted last-write-wins, see CLAUDE.md) —
  // callfile is only included when callfileChanged is true (the non-callfile mutators, e.g.
  // setPrice, pass nothing, so a save from a device holding a stale local copy of the call file
  // can't blindly overwrite the cloud's newer one just because it happened to save something
  // unrelated). mergeFields (rather than a plain {merge: true}) is what makes the callfile write
  // itself safe to send wholesale: it replaces the *entire* callfile field with what's given —
  // including dropping any store key no longer present locally — while {merge: true}'s recursive
  // deep-merge on nested maps would leave a locally-deleted store's key alive on the server.
  //
  // Every setDoc is handed to the Firestore SDK immediately. The SDK keeps one client's writes in
  // a single ordered queue and sends them to the server in the order they were issued, so a
  // Platinum store's 2nd visit can never be overtaken by the older 1st-visit write. That queue
  // lives in IndexedDB (persistentLocalCache), so a write survives a refresh or a closed tab.
  // These pushes used to be chained in page memory behind each previous write's server ack —
  // on patchy in-store signal the first write hung, every later one sat in that in-memory chain,
  // and a refresh discarded them: a rep who set several prices kept only the first one.
  //
  // The payload's key set must stay within firestore.rules' hasOnly() list for users/{uid}.
  //
  // Prices are NEVER pushed as a whole list. Only the products named in priceIds go up, each as
  // its own field path ("prices.<id>"), so the write touches that one product and nothing else.
  // Pushing the whole list on every save let any device holding an old list (a phone that was
  // offline while prices were set on the tablet) wipe every newer price when it next saved
  // anything at all. Catalog ids are plain identifiers, so they're safe as path segments.
  //
  // repTerritory goes up only when territoryChanged (Storage.setRepTerritory). It used to ride
  // along on every save, so a second device or browser still holding an old territory (E006)
  // wrote it back over the one just set (S006) the next time it saved anything — a quantity tap
  // was enough — and every deletion then failed the Team South sheet's territory check.
  window.CloudSync.pushState = function (state, callfileChanged, priceIds, territoryChanged) {
    const user = auth.currentUser;
    if (!user) return;
    // cashCarry is pushed unconditionally every save, same tier as targetCounts — unlike
    // callfile's callfileChanged gate, a single flat always-fully-overwritten draft has no
    // multi-writer race worth guarding against, so there's no need for a dirty flag.
    const payload = { targetCounts: state.targetCounts, cashCarry: state.cashCarry, ccLocations: state.ccLocations, repEmail: user.email };
    const fields = ["targetCounts", "cashCarry", "ccLocations", "repEmail"];
    if (territoryChanged) {
      payload.repTerritory = state.repTerritory;
      fields.push("repTerritory");
    }
    const ids = (priceIds || []).filter(function (id) { return /^[A-Za-z_][A-Za-z0-9_]*$/.test(id) && state.prices[id]; });
    if (ids.length) {
      payload.prices = {};
      ids.forEach(function (id) {
        payload.prices[id] = state.prices[id];
        fields.push("prices." + id);
      });
      payload.pricesUpdatedAt = state.pricesUpdatedAt;
      fields.push("pricesUpdatedAt");
    }
    if (callfileChanged) {
      payload.callfile = state.callfile;
      fields.push("callfile");
    }
    setSyncStatus({ state: "saving", pending: window.CloudSync.status.pending + 1 });
    window.FirebaseDb.setDoc(window.FirebaseDb.doc(window.FirebaseDb.db, "users", user.uid), payload, { mergeFields: fields }).then(function () {
      const pending = window.CloudSync.status.pending - 1;
      setSyncStatus({ state: pending > 0 ? "saving" : "synced", pending: pending, lastError: null, lastSyncedAt: new Date().toISOString() });
    }).catch(function (err) {
      console.error("Cloud save failed:", err);
      setSyncStatus({ state: "error", pending: window.CloudSync.status.pending - 1, lastError: err });
    });
  };

  window.FirebaseAuth.onAuthStateChanged(auth, function (user) {
    if (!user) { window.location.replace("login.html"); return; }
    hydrateAndSubscribe(user.uid, user.email);
  });
}

if (window.FirebaseAuth) {
  initCloudSync();
} else {
  window.addEventListener("firebase-ready", initCloudSync, { once: true });
}
