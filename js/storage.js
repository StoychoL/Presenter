// Shared localStorage layer for the Diageo Sales Presenter. Requires js/state-shape.js to be
// loaded first — every blob read here (localStorage or a Firestore snapshot) is shape-checked
// through window.StateShape before any page's render() sees it.
// Product identity/case-size comes from window.CATALOG; grouping from window.PRODUCTS_LAYOUT /
// window.PP_LAYOUT. Only prices (Products), target counts (PP), and the call file (stores +
// visit history) are user-edited and persisted; quantities/units/wholesaler/checked-state are
// session data cleared by the Reset buttons.

const STORAGE_KEY = "diageoPresenter";
const OWNER_KEY = "diageoPresenterUid";
const SCHEMA_VERSION = 9;

function defaultState() {
  const prices = {};
  Object.keys(window.CATALOG || {}).forEach(function (id) {
    prices[id] = { booker: 0, bestway: 0 };
  });

  const targetCounts = {};
  Object.keys(window.PP_LAYOUT || {}).forEach(function (tierKey) {
    targetCounts[tierKey] = window.PP_LAYOUT[tierKey].targetCount;
  });

  return {
    version: SCHEMA_VERSION,
    prices: prices,
    // Bumped by setPrice. Lets hydrateFromCloud keep newer local prices instead of letting a
    // stale cloud copy (a write that never reached Firestore) wipe them on the next page load.
    // Optional: a blob without it loads fine, so adding it needed no SCHEMA_VERSION bump (a bump
    // would have wiped the very local prices this protects).
    pricesUpdatedAt: null,
    targetCounts: targetCounts,
    productsSession: {
      quantities: {},
      units: {},
      activeWholesaler: "booker"
    },
    ppSession: {
      activeTier: "range",
      checked: {}
    },
    callfile: {
      fileName: null,
      uploadedAt: null,
      secondaryFileName: null,
      secondaryUploadedAt: null,
      updatedAt: null,
      stores: {},
      removed: {}
    },
    callfileSession: {
      activeGrade: (window.CALLFILE_GRADES && window.CALLFILE_GRADES[0]) || "Platinum"
    },
    // A single remembered draft of the Cash & Carry Form (js/cashcarry.js), fully persisted with
    // no session-only counterpart — unlike every other feature's session/persisted split, the
    // entire point here is that it survives indefinitely across visits, always pre-filling with
    // whatever was last saved until the rep changes it.
    cashCarry: {
      seName: "",
      territoryName: "",
      chain: null,
      otherChainText: "",
      postcode: "",
      depotName: "",
      region: null,
      productStatus: {},
      sendEmail: "",
      updatedAt: null
    },
    // Cash & Carry depot pins added from Call File ("Add Cash & Carry") and plotted permanently
    // on the Map in dark blue. Fully persisted with no session-only counterpart — like cashCarry
    // above, these survive indefinitely and no Reset button touches them. Unlike callfile.stores,
    // entries here have no grade/visits — they're just a name + postcode to place a pin.
    ccLocations: [],
    // The rep's territory, free text (e.g. "Territory 15" or "E006"), set via Call File's "Set Territory" button.
    // Purely a self-reported label today — no manager-side feature reads it yet — but it's synced
    // per-rep the same as cashCarry/ccLocations so a future manager dashboard can key off it.
    repTerritory: null
  };
}

function loadState() {
  try {
    const raw = localStorage.getItem(STORAGE_KEY);
    const base = defaultState();
    if (!raw) return base;
    const raw_parsed = JSON.parse(raw);
    if (!raw_parsed || raw_parsed.version !== SCHEMA_VERSION) return base;
    // Shape-check everything before any page's render() dereferences it — see js/state-shape.js.
    // A store missing its visits array (interrupted write, console edit, older shape) would
    // otherwise throw on every page load with no way for the rep to recover.
    const parsed = window.StateShape.sanitizePersistedSlice(raw_parsed);

    // base.prices/base.targetCounts are built from window.CATALOG/window.PP_LAYOUT. On a page that
    // didn't load those, filtering against the empty base would leave {} here — and the next
    // pushState would overwrite the rep's real cloud prices/targets with {}. Keep the saved copy.
    if (parsed.prices && !window.CATALOG) base.prices = parsed.prices;
    if (parsed.targetCounts && !window.PP_LAYOUT) base.targetCounts = parsed.targetCounts;
    if (parsed.prices && window.CATALOG) {
      Object.keys(base.prices).forEach(function (id) {
        if (parsed.prices[id]) base.prices[id] = parsed.prices[id];
      });
    }
    if ("pricesUpdatedAt" in parsed) base.pricesUpdatedAt = parsed.pricesUpdatedAt;
    // With PP_LAYOUT loaded, targets always come from the layout (base.targetCounts): the Range
    // list's target is simply its product count, and the old Partnership tier targets
    // (tier1/2/3) no longer mean anything — see js/layout-pp.js.
    base.productsSession = window.StateShape.sanitizeProductsSession(raw_parsed.productsSession);
    base.ppSession = window.StateShape.sanitizePpSession(raw_parsed.ppSession, Object.keys(window.PP_LAYOUT || {}), base.ppSession.activeTier);
    base.callfileSession = window.StateShape.sanitizeCallfileSession(raw_parsed.callfileSession, base.callfileSession.activeGrade);
    if (parsed.callfile) base.callfile = parsed.callfile;
    if (parsed.cashCarry) base.cashCarry = parsed.cashCarry;
    if (parsed.ccLocations) base.ccLocations = parsed.ccLocations;
    if ("repTerritory" in parsed) base.repTerritory = parsed.repTerritory;
    return base;
  } catch (e) {
    return defaultState();
  }
}

// callfileChanged (optional bool): whether this specific mutation touched state.callfile.
// CloudSync.pushState uses it to decide whether to include callfile in the push at all — see
// js/cloud-sync.js for why: without it, a second browser/device with a stale local cache pushing
// for an unrelated reason (e.g. a price edit) would blindly overwrite the cloud's newer call file
// with whatever it has cached. Mutators that don't touch callfile.stores (setPrice, toggleChecked,
// etc.) simply omit this argument.
// localStorage can refuse a write (quota exceeded, Safari private mode, storage disabled). That
// must never abort the mutation the rep just made: log it, and let the cloud push below still go
// out so at least Firestore has the change.
function writeLocal(key, value) {
  try {
    localStorage.setItem(key, value);
    return true;
  } catch (e) {
    console.warn("localStorage write failed for " + key + ":", e);
    return false;
  }
}

// priceIds (optional array): the products whose price this mutation changed. Prices are pushed
// per product, never as the whole list — see setPrice and CloudSync.pushState.
function saveState(state, callfileChanged, priceIds, territoryChanged) {
  writeLocal(STORAGE_KEY, JSON.stringify(state));
  // Mirrors the persisted slice up to the signed-in rep's Firestore doc in the background — see
  // js/cloud-sync.js. Every mutation already funnels through this one function, so this is the
  // only place cloud sync needs to hook in; localStorage stays the synchronous source of truth
  // every render() reads from, cloud sync is purely a background mirror on top.
  if (window.CloudSync) window.CloudSync.pushState(state, callfileChanged, priceIds, territoryChanged);
}

function hasSavedData() {
  return !!localStorage.getItem(STORAGE_KEY);
}

// Which signed-in account's data the cached blob above currently belongs to — the localStorage
// key itself is device-level (see saveState's header comment), so this is what stops one rep's
// cached prices/call file from being read as another rep's data on a shared device. No tag at
// all (a device that's never been through this code path, e.g. mid-migration from before this
// existed) is treated as "unknown owner", not "known to be foreign" — see cloud-sync.js.
function getOwnerUid() {
  return localStorage.getItem(OWNER_KEY);
}

function setOwnerUid(uid) {
  writeLocal(OWNER_KEY, uid);
}

// Wipes the device-level cache entirely — both the persisted slice and session state, unlike the
// page-level Reset buttons which deliberately leave session state alone. Used when the cached
// data turns out to belong to a different account (cloud-sync.js) and on explicit logout (nav.js),
// so a shared device never shows one rep's data, even momentarily, to whoever's signed in next.
function clearLocal() {
  localStorage.removeItem(STORAGE_KEY);
  localStorage.removeItem(OWNER_KEY);
}

// The subset of state that's mirrored to Firestore — prices/targetCounts/callfile/cashCarry,
// exactly the fields already documented as "persisted across resets" (session state never leaves
// the device).
function cloudSlice(state) {
  return {
    prices: state.prices,
    pricesUpdatedAt: state.pricesUpdatedAt,
    targetCounts: state.targetCounts,
    callfile: state.callfile,
    cashCarry: state.cashCarry,
    ccLocations: state.ccLocations,
    repTerritory: state.repTerritory
  };
}

function defaultPersistedSlice() {
  return cloudSlice(defaultState());
}

// A rep can have this account open in more than one browser/device at once (e.g. this same phone's
// Chrome and Safari), each with its own independent local cache. callfile.updatedAt (bumped by
// every mutator below) makes conflict resolution simple and predictable: whichever side — the
// whole local call file, or the whole incoming cloud one — was genuinely written more recently
// wins outright, never a per-store blend. A rep can navigate/switch browsers before a just-made
// change (e.g. logVisit) has actually finished pushing to Firestore — the next hydration read can
// then race that in-flight write and come back stale; comparing updatedAt is what stops that stale
// read from rolling back a newer local change.
//
// This is a deliberate simplification over a hypothetical true concurrent-edit case (editing
// *different* stores in two sessions within the same few seconds, before either syncs) — that
// case's loser would have its edit dropped rather than merged in. Accepted because actual usage is
// one rep checking one browser/device at a time, not simultaneous editing across two.

function liveStoreKeys(stores) {
  return Object.keys(stores || {});
}

function getLiveStore(stores, key) {
  return (stores || {})[key] || null;
}

// Overwrites just the cloud-synced slice from a Firestore snapshot, writing straight to
// localStorage (bypassing saveState/CloudSync.pushState) since this data came FROM the cloud —
// echoing it back up would be redundant. Used by cloud-sync.js on initial hydration and on every
// live update from another device. callfile is replaced wholesale only when the incoming copy is
// at least as new as what's already local (see callfile.updatedAt note above) — otherwise this
// hydration is racing a not-yet-committed local write, so local is kept as-is.
// True when the local timestamp is strictly newer than the cloud's (or the cloud has none).
// Each price entry carries its own `at` (ISO time of its last edit, set by setPrice). An entry
// from before that existed has none, so a real (non-zero) one falls back to its side's
// whole-list pricesUpdatedAt. An unstamped 0 is a product whose price was never set — it has no
// age at all and must never beat a real price.
function priceStamp(entry, listStamp) {
  if (!entry) return "";
  if (entry.at) return entry.at;
  if (priceValue(entry) === 0) return "";
  return listStamp || "";
}

function priceValue(entry) {
  return entry ? (entry.booker || 0) + (entry.bestway || 0) : 0;
}

// Merges a cloud price list into the local one product by product. The newer edit of each
// product wins; on a tie the cloud wins, except that a real local price beats a cloud 0 (a
// cleared/never-set cloud entry must not erase a price this device still holds). Returns the
// merged list plus localWins: products where this device's copy won AND differs from the cloud,
// which hydrateAndSubscribe pushes back up so the cloud heals.
//
// This replaced a whole-list comparison on pricesUpdatedAt. Every save from any page used to
// push the entire price list, so a second device holding an old list (a phone back online after
// a visit logged with no signal, say) overwrote every price set elsewhere — and logging out,
// which wipes the device copy, then made the loss permanent.
function mergePrices(localState, slice) {
  const local = localState.prices || {};
  const cloud = slice.prices || {};
  const merged = {};
  const localWins = [];
  Object.keys(local).concat(Object.keys(cloud)).forEach(function (id) {
    if (id in merged) return;
    const l = local[id], c = cloud[id];
    if (!c) { merged[id] = l; return; }
    if (!l) { merged[id] = c; return; }
    const ls = priceStamp(l, localState.pricesUpdatedAt);
    const cs = priceStamp(c, slice.pricesUpdatedAt);
    const localBetter = ls > cs || (ls === cs && priceValue(c) === 0 && priceValue(l) > 0);
    const winner = localBetter ? l : c;
    const stamp = localBetter ? ls : cs;
    // Freeze the fallback stamp onto the entry, so a later edit of some *other* product (which
    // bumps the list stamp) can't make this old price look newer than it is.
    merged[id] = (!winner.at && stamp) ? Object.assign({}, winner, { at: stamp }) : winner;
    if (localBetter && (l.booker !== c.booker || l.bestway !== c.bestway)) localWins.push(id);
  });
  return { prices: merged, localWins: localWins };
}

function hydrateFromCloud(rawSlice) {
  const state = loadState();
  // Same shape-check as loadState — a Firestore doc is just as capable of holding a malformed
  // store (a partial write from an older client, say) as localStorage is.
  const slice = window.StateShape.sanitizePersistedSlice(rawSlice);
  if (slice.prices) {
    // Per-product merge (see mergePrices): a price is replaced only by a newer edit of that same
    // product, never by some other device's whole stale list.
    state.prices = mergePrices(state, slice).prices;
  }
  // Targets come from js/layout-pp.js whenever it's loaded (see loadState); a cloud copy may
  // still carry the retired Partnership tier targets.
  if (slice.targetCounts && !window.PP_LAYOUT) state.targetCounts = slice.targetCounts;
  if (slice.callfile) {
    const localAt = state.callfile.updatedAt;
    const cloudAt = slice.callfile.updatedAt;
    // Every callfile saved before this whole-object model existed has no updatedAt at all. If
    // neither side has one yet, there's nothing to compare — do NOT treat that as a tie in the
    // cloud's favor (a bare "" >= "" comparison would make the cloud unconditionally win on every
    // single hydration until some mutation finally stamps a real timestamp on either side). The
    // one exception: a genuinely fresh device (nothing stored locally yet) has nothing to lose by
    // adopting whatever the cloud has, stamped or not — that's the normal first-sync case.
    const localHasStores = Object.keys(state.callfile.stores || {}).length > 0;
    if (!localAt && !cloudAt) {
      if (!localHasStores) state.callfile = slice.callfile;
    } else if (!localAt || (cloudAt && cloudAt >= localAt)) {
      state.callfile = slice.callfile;
    }
  }
  // Straight overwrite, no conflict-timestamp comparison needed — unlike callfile, this is a
  // single flat draft with no per-key deletions to protect (the whole object is always replaced
  // wholesale by every save), so plain last-write-wins is correct and simplest.
  if (slice.cashCarry) state.cashCarry = slice.cashCarry;
  if (slice.ccLocations) state.ccLocations = slice.ccLocations;
  // Presence check, not truthiness: a territory cleared back to null on another device must
  // propagate here too, not be ignored because null is falsy.
  if ("repTerritory" in slice) state.repTerritory = slice.repTerritory;
  writeLocal(STORAGE_KEY, JSON.stringify(state));
  return state;
}

// ---- Products mutations ----

function setPrice(id, wholesaler, price) {
  const state = loadState();
  if (!state.prices[id]) state.prices[id] = { booker: 0, bestway: 0 };
  const now = new Date().toISOString();
  // Freeze the current list stamp onto any older unstamped real price first — see priceStamp —
  // since bumping pricesUpdatedAt below would otherwise make those look as new as this edit.
  Object.keys(state.prices).forEach(function (k) {
    const e = state.prices[k];
    if (e && !e.at && priceValue(e) > 0 && state.pricesUpdatedAt) e.at = state.pricesUpdatedAt;
  });
  state.prices[id][wholesaler] = price;
  state.prices[id].at = now;
  state.pricesUpdatedAt = now;
  saveState(state, false, [id]);
  return state;
}

function setQty(id, qty) {
  const state = loadState();
  state.productsSession.quantities[id] = Math.max(0, qty);
  saveState(state);
  return state;
}

function setUnit(id, unit) {
  const state = loadState();
  state.productsSession.units[id] = unit;
  saveState(state);
  return state;
}

function setActiveWholesaler(wholesaler) {
  const state = loadState();
  state.productsSession.activeWholesaler = wholesaler;
  saveState(state);
  return state;
}

function resetProductsSession() {
  const state = loadState();
  state.productsSession = { quantities: {}, units: {}, activeWholesaler: state.productsSession.activeWholesaler };
  saveState(state);
  return state;
}

// ---- Partnership Program mutations ----

function toggleChecked(id) {
  const state = loadState();
  state.ppSession.checked[id] = !state.ppSession.checked[id];
  saveState(state);
  return state;
}

function setActiveTier(tierKey) {
  const state = loadState();
  state.ppSession.activeTier = tierKey;
  saveState(state);
  return state;
}

function setTierTarget(tierKey, targetCount) {
  const state = loadState();
  state.targetCounts[tierKey] = Math.max(1, targetCount);
  saveState(state);
  return state;
}

function selectAllTier(tierKey) {
  const state = loadState();
  const tier = window.PP_LAYOUT[tierKey];
  tier.sections.forEach(function (section) {
    section.items.forEach(function (id) { state.ppSession.checked[id] = true; });
  });
  saveState(state);
  return state;
}

function resetPPSession() {
  const state = loadState();
  state.ppSession.checked = {};
  saveState(state);
  return state;
}

// ---- Call File mutations ----
// Stores are keyed by a normalized "name|postcode" key (the callfile export has no stable id
// once DIAGEOID/TERRITORY etc. are dropped), so re-uploading the same store keeps its visit
// history and only genuinely new/removed rows change.

function storeKey(name, postcode) {
  return (name || "").trim().toLowerCase() + "|" + (postcode || "").trim().toLowerCase().replace(/\s+/g, "");
}

// Duplicate rows for the same name+postcode collapse to a single store — the last matching row
// in the file wins. There's no DIAGEOID to tell a true duplicate apart from two different accounts
// that coincidentally share a name+postcode, so this is a deliberate simplification: the caller is
// told how many rows collapsed (duplicateCount) so it isn't fully silent.
//
// Shared by importCallfile (opts.secondary = false) and importSecondaryCallfile (true). Each
// upload only replaces stores tagged with its own `secondary` value — stores from the *other*
// tier are carried forward untouched first, which is what lets a rep re-upload their normal call
// file without losing a temporarily-covered colleague's stores, and vice versa. A secondary row
// that collides (same name|postcode key) with an existing PRIMARY store is skipped outright —
// primary always wins — and counted in skippedPrimaryCollision so the caller can report it.
//
// `removed` (callfile.removed) lists stores the rep deleted with a reason (removeStore): a row for
// one of those is skipped and counted in removedSkipped, so a fresh export can't bring back a shop
// the rep already reported as closed / residential / etc.
function mergeRows(existing, rows, opts) {
  const secondary = !!opts.secondary;
  const removed = opts.removed || {};
  const next = {};
  let duplicateCount = 0;
  let skippedPrimaryCollision = 0;
  let removedSkipped = 0;

  Object.keys(existing).forEach(function (key) {
    const store = existing[key];
    if (!!store.secondary !== secondary) next[key] = store;
  });

  rows.forEach(function (row) {
    const key = storeKey(row.name, row.postcode);
    if (!key.replace("|", "")) return;
    if (removed[key]) { removedSkipped++; return; }
    if (secondary && next[key] && !next[key].secondary) {
      skippedPrimaryCollision++;
      return;
    }
    if (next[key] && !!next[key].secondary === secondary) duplicateCount++;
    const prior = getLiveStore(existing, key);
    next[key] = {
      name: row.name,
      grade: row.grade,
      postcode: row.postcode,
      lastVisitDate: prior ? prior.lastVisitDate : null,
      nextVisitDate: prior ? prior.nextVisitDate : null,
      visits: prior ? prior.visits.slice() : [],
      ppHistory: prior && prior.ppHistory ? prior.ppHistory.slice() : [],
      cbEvents: prior && prior.cbEvents ? prior.cbEvents.slice() : [],
      secondary: secondary
    };
    if (row.gradeLabel) next[key].gradeLabel = row.gradeLabel;
  });

  // A store that was present before this upload, tagged for this same tier, but isn't in the new
  // file is simply dropped — no separate tombstone needed under whole-callfile last-write-wins
  // (see hydrateFromCloud).

  return { next: next, duplicateCount: duplicateCount, skippedPrimaryCollision: skippedPrimaryCollision, removedSkipped: removedSkipped };
}

function importCallfile(fileName, rows) {
  const state = loadState();
  const result = mergeRows(state.callfile.stores, rows, { secondary: false, removed: state.callfile.removed });
  state.callfile.fileName = fileName;
  state.callfile.uploadedAt = new Date().toISOString();
  state.callfile.updatedAt = new Date().toISOString();
  state.callfile.stores = result.next;
  saveState(state, true);
  return { state: state, duplicateCount: result.duplicateCount, removedSkipped: result.removedSkipped };
}

// A rep temporarily covering a colleague's territory uploads that colleague's call file here
// instead — it's merged in additively (see mergeRows above) rather than replacing the rep's own
// call file, and every store it adds is tagged `secondary: true` so js/home.js's Dashboard panels
// can exclude it from the rep's own compliance stats while Call File/Map/Partnership keep showing
// it normally.
function importSecondaryCallfile(fileName, rows) {
  const state = loadState();
  const result = mergeRows(state.callfile.stores, rows, { secondary: true, removed: state.callfile.removed });
  state.callfile.secondaryFileName = fileName;
  state.callfile.secondaryUploadedAt = new Date().toISOString();
  state.callfile.updatedAt = new Date().toISOString();
  state.callfile.stores = result.next;
  saveState(state, true);
  return { state: state, duplicateCount: result.duplicateCount, skippedPrimaryCollision: result.skippedPrimaryCollision, removedSkipped: result.removedSkipped };
}

// Adding/editing a store via the Add/Edit modal (as opposed to importCallfile's bulk
// re-upload path). Both guard against colliding with a different existing store's key —
// silently merging into another store's key would destroy that store's visit history.

function addStore(name, grade, postcode) {
  const trimmedName = (name || "").trim();
  if (!trimmedName) return { error: "Enter a store name." };
  if (window.CALLFILE_GRADES.indexOf(grade) === -1) return { error: "Pick a grade." };

  const state = loadState();
  const key = storeKey(trimmedName, postcode);
  if (!key.replace("|", "")) return { error: "Enter a store name." };
  if (getLiveStore(state.callfile.stores, key)) return { error: "A store with this name and postcode already exists." };

  state.callfile.stores[key] = {
    name: trimmedName,
    grade: grade,
    postcode: (postcode || "").trim(),
    lastVisitDate: null,
    nextVisitDate: null,
    visits: [],
    ppHistory: [],
    cbEvents: [],
    secondary: false
  };
  // Adding a store by hand that was earlier deleted with a reason is a deliberate "it's back".
  if (state.callfile.removed) delete state.callfile.removed[key];
  state.callfile.updatedAt = new Date().toISOString();
  saveState(state, true);
  return { state: state };
}

function updateStore(oldKey, name, grade, postcode) {
  const trimmedName = (name || "").trim();
  if (!trimmedName) return { error: "Enter a store name." };
  if (window.CALLFILE_GRADES.indexOf(grade) === -1) return { error: "Pick a grade." };

  const state = loadState();
  const store = getLiveStore(state.callfile.stores, oldKey);
  if (!store) return { error: "That store no longer exists." };

  const newKey = storeKey(trimmedName, postcode);
  if (!newKey.replace("|", "")) return { error: "Enter a store name." };
  if (newKey !== oldKey && getLiveStore(state.callfile.stores, newKey)) {
    return { error: "A store with this name and postcode already exists." };
  }

  const updated = {
    name: trimmedName,
    grade: grade,
    postcode: (postcode || "").trim(),
    lastVisitDate: store.lastVisitDate,
    nextVisitDate: store.nextVisitDate,
    visits: store.visits,
    ppHistory: store.ppHistory,
    cbEvents: store.cbEvents || [],
    secondary: store.secondary
  };
  // The sheet's raw grade text ("Bronze BW") only still describes the store if the grade wasn't changed.
  if (store.gradeLabel && grade === store.grade) updated.gradeLabel = store.gradeLabel;

  // Renaming changes the key (name|postcode) — remove the old one, it's the same store under a
  // new key, not two stores.
  if (newKey !== oldKey) delete state.callfile.stores[oldKey];
  state.callfile.stores[newKey] = updated;
  state.callfile.updatedAt = new Date().toISOString();

  saveState(state, true);
  return { state: state, newKey: newKey };
}

function deleteStore(key) {
  const state = loadState();
  if (!getLiveStore(state.callfile.stores, key)) return state;
  delete state.callfile.stores[key];
  state.callfile.updatedAt = new Date().toISOString();
  saveState(state, true);
  return state;
}

// Delete with a reason (Map popup / Call File Edit -> Delete, via js/delete-store.js): drops the
// store like deleteStore, and remembers it in callfile.removed so a later upload skips it (see
// mergeRows). Returns the removed record, which js/delete-store.js logs to the Team South sheet.
function removeStore(key, reason, dateStr) {
  if (!window.StateShape.isDate(dateStr)) return { error: "Invalid date." };
  const state = loadState();
  const store = getLiveStore(state.callfile.stores, key);
  if (!store) return { error: "That store no longer exists." };
  const record = {
    name: store.name,
    postcode: store.postcode || "",
    grade: store.grade,
    gradeLabel: store.gradeLabel || store.grade,
    reason: String(reason || "").trim(),
    date: dateStr
  };
  delete state.callfile.stores[key];
  if (!state.callfile.removed) state.callfile.removed = {};
  state.callfile.removed[key] = record;
  state.callfile.updatedAt = new Date().toISOString();
  saveState(state, true);
  return { state: state, record: record };
}

// Undo for a mistaken removeStore: brings the store straight back (as a fresh store — its visit
// history went with the delete) and stops future uploads from skipping it.
function restoreRemovedStore(key) {
  const state = loadState();
  const record = state.callfile.removed && state.callfile.removed[key];
  if (!record) return { error: "That store isn't in the deleted list." };
  delete state.callfile.removed[key];
  if (!getLiveStore(state.callfile.stores, key) && window.CALLFILE_GRADES.indexOf(record.grade) !== -1) {
    state.callfile.stores[key] = {
      name: record.name,
      grade: record.grade,
      postcode: record.postcode,
      lastVisitDate: null,
      nextVisitDate: null,
      visits: [],
      ppHistory: [],
      cbEvents: [],
      secondary: false
    };
    if (record.gradeLabel && record.gradeLabel !== record.grade) state.callfile.stores[key].gradeLabel = record.gradeLabel;
  }
  state.callfile.updatedAt = new Date().toISOString();
  saveState(state, true);
  return { state: state };
}

// Cash & Carry depot pins — a flat, unkeyed list (unlike callfile.stores, no grade/visits, so no
// storeKey-style dedup identity). Not part of state.callfile, so these mutators don't pass
// callfileChanged to saveState.
function addCcLocation(name, postcode) {
  const trimmedName = (name || "").trim();
  const trimmedPostcode = (postcode || "").trim();
  if (!trimmedName) return { error: "Enter a name." };
  if (!trimmedPostcode) return { error: "Enter a postcode." };
  const state = loadState();
  state.ccLocations.push({
    id: "cc" + Date.now().toString(36) + Math.random().toString(36).slice(2, 8),
    name: trimmedName,
    postcode: trimmedPostcode,
    createdAt: new Date().toISOString()
  });
  saveState(state);
  return { state: state };
}

function deleteCcLocation(id) {
  const state = loadState();
  state.ccLocations = state.ccLocations.filter(function (loc) { return loc.id !== id; });
  saveState(state);
  return state;
}

// Fixed 2-week cadence, independent of CALLFILE_GRADE_CONFIG's per-grade cadences — C&C depots
// aren't call-file stores and don't have a grade. Only a single lastVisitDate/nextVisitDate pair
// is kept (overwritten on each log), not a visits history array like callfile stores.
const CC_VISIT_CADENCE_WEEKS = 2;

function logCcVisit(id, dateStr) {
  const state = loadState();
  const loc = state.ccLocations.find(function (l) { return l.id === id; });
  if (!loc || !window.StateShape.isDate(dateStr)) return state;
  loc.lastVisitDate = dateStr;
  const next = new Date(dateStr);
  next.setDate(next.getDate() + CC_VISIT_CADENCE_WEEKS * 7);
  loc.nextVisitDate = next.toISOString().slice(0, 10);
  saveState(state);
  return state;
}

// Snapshots the Partnership Program checklist state onto a store so a rep can compare visits.
// Keeps only the 2 most recent, newest first — there's no need for unlimited history here.
function savePPSnapshot(key, snapshot) {
  const state = loadState();
  const store = getLiveStore(state.callfile.stores, key);
  if (!store) return state;
  const history = (store.ppHistory || []).slice();
  history.unshift(snapshot);
  store.ppHistory = history.slice(0, 2);
  state.callfile.updatedAt = new Date().toISOString();
  saveState(state, true);
  return state;
}

// Overwrites an existing ppHistory entry in place (as opposed to savePPSnapshot's append+cap) —
// used when Save-ing over an already-saved range in Call File/Map's snapshot editor. index must
// be a valid existing ppHistory index; a store's first-ever range still goes through
// savePPSnapshot unchanged.
function updatePPSnapshot(key, index, snapshot) {
  const state = loadState();
  const store = getLiveStore(state.callfile.stores, key);
  if (!store || !Array.isArray(store.ppHistory) || index < 0 || index >= store.ppHistory.length) return state;
  store.ppHistory[index] = snapshot;
  state.callfile.updatedAt = new Date().toISOString();
  saveState(state, true);
  return state;
}

function setCallfileGrade(grade) {
  const state = loadState();
  state.callfileSession.activeGrade = grade;
  saveState(state);
  return state;
}

function logVisit(key, dateStr, cadenceWeeks) {
  const state = loadState();
  const store = getLiveStore(state.callfile.stores, key);
  // A non-ISO date would make the nextVisitDate math below throw (Invalid Date -> toISOString
  // RangeError) — refuse it outright rather than half-applying the visit.
  if (!store || !window.StateShape.isDate(dateStr)) return state;
  // Each tap is a distinct visit event — a Platinum store visited twice in one day must still
  // be recorded as 2 visits, so visits are never deduped by date.
  store.visits.push(dateStr);
  // A back-dated visit (older than one already logged) must not move "Last visit" backwards.
  if (store.lastVisitDate && store.lastVisitDate > dateStr) {
    state.callfile.updatedAt = new Date().toISOString();
    saveState(state, true);
    return state;
  }
  store.lastVisitDate = dateStr;
  const next = new Date(dateStr);
  next.setDate(next.getDate() + cadenceWeeks * 7);
  store.nextVisitDate = next.toISOString().slice(0, 10);
  state.callfile.updatedAt = new Date().toISOString();
  saveState(state, true);
  return state;
}

// Each CB save is a distinct dated entry (direct/influence/pos counts from one visit's Cycle
// Brief pop-out), never a running counter edited in place — mirrors logVisit's "never dedupe/
// merge, just append" approach. Quarterly totals (js/home.js) are summed fresh from these on
// every render, filtered to the current calendar quarter, so there's no explicit reset step —
// same "derived, not stored" pattern storeStatus() already uses for monthly visit compliance.
function logCycleBrief(key, dateStr, counts) {
  const state = loadState();
  const store = getLiveStore(state.callfile.stores, key);
  if (!store || !window.StateShape.isDate(dateStr)) return state;
  if (!store.cbEvents) store.cbEvents = [];
  store.cbEvents.push({
    date: dateStr,
    direct: counts.direct || 0,
    influence: counts.influence || 0,
    pos: counts.pos || 0
  });
  state.callfile.updatedAt = new Date().toISOString();
  saveState(state, true);
  return state;
}

function resetVisits(key) {
  const state = loadState();
  const store = getLiveStore(state.callfile.stores, key);
  if (!store) return state;
  store.visits = [];
  store.lastVisitDate = null;
  store.nextVisitDate = null;
  state.callfile.updatedAt = new Date().toISOString();
  saveState(state, true);
  return state;
}

// Overwrites the single remembered Cash & Carry Form draft in one atomic write — mirrors the
// Call File store-modal's shape (read every field at Save time, one mutator, no intermediate
// per-field setters) rather than 45 separate localStorage writes/Firestore pushes per Save.
// No history/array: this is a single mutable draft the rep edits in place, not a per-visit log.
function saveCashCarryDraft(fields) {
  const state = loadState();
  state.cashCarry = {
    seName: (fields.seName || "").trim(),
    territoryName: (fields.territoryName || "").trim(),
    chain: fields.chain || null,
    otherChainText: (fields.otherChainText || "").trim(),
    postcode: (fields.postcode || "").trim(),
    depotName: (fields.depotName || "").trim(),
    region: fields.region || null,
    productStatus: fields.productStatus || {},
    sendEmail: (fields.sendEmail || "").trim(),
    updatedAt: new Date().toISOString()
  };
  saveState(state);
  return state;
}

function setRepTerritory(code) {
  const state = loadState();
  // Kept as typed (trimmed, spaces collapsed, max 40 chars) — any format, e.g. "Territory 15".
  state.repTerritory = String(code || "").trim().replace(/\s+/g, " ").slice(0, 40) || null;
  // The only save that sends repTerritory to the cloud (see CloudSync.pushState).
  saveState(state, false, null, true);
  return state;
}

function resetAllVisits() {
  const state = loadState();
  liveStoreKeys(state.callfile.stores).forEach(function (key) {
    const store = state.callfile.stores[key];
    store.visits = [];
    store.lastVisitDate = null;
    store.nextVisitDate = null;
  });
  state.callfile.updatedAt = new Date().toISOString();
  saveState(state, true);
  return state;
}

// Wipes the whole call file — primary and secondary stores with all their visits, ranges and
// Cycle Brief entries — so a rep can start clean with a new upload. C&C locations and the rep's
// territory live outside `callfile` and are kept. The fresh updatedAt stamp is what stops the old
// stores coming back: hydrateFromCloud only adopts a cloud callfile at least this new.
function clearCallfile() {
  const state = loadState();
  state.callfile = {
    fileName: null,
    uploadedAt: null,
    secondaryFileName: null,
    secondaryUploadedAt: null,
    updatedAt: new Date().toISOString(),
    stores: {},
    // Deleted-with-a-reason stores stay deleted: they're facts about the shop, not the upload.
    removed: state.callfile.removed || {}
  };
  saveState(state, true);
  return state;
}

window.Storage = {
  loadState: loadState,
  clearCallfile: clearCallfile,
  saveState: saveState,
  setPrice: setPrice,
  setQty: setQty,
  setUnit: setUnit,
  setActiveWholesaler: setActiveWholesaler,
  resetProductsSession: resetProductsSession,
  toggleChecked: toggleChecked,
  setActiveTier: setActiveTier,
  setTierTarget: setTierTarget,
  selectAllTier: selectAllTier,
  resetPPSession: resetPPSession,
  storeKey: storeKey,
  liveStoreKeys: liveStoreKeys,
  getLiveStore: getLiveStore,
  importCallfile: importCallfile,
  importSecondaryCallfile: importSecondaryCallfile,
  addStore: addStore,
  updateStore: updateStore,
  deleteStore: deleteStore,
  removeStore: removeStore,
  restoreRemovedStore: restoreRemovedStore,
  addCcLocation: addCcLocation,
  deleteCcLocation: deleteCcLocation,
  logCcVisit: logCcVisit,
  setCallfileGrade: setCallfileGrade,
  logVisit: logVisit,
  logCycleBrief: logCycleBrief,
  resetVisits: resetVisits,
  resetAllVisits: resetAllVisits,
  savePPSnapshot: savePPSnapshot,
  updatePPSnapshot: updatePPSnapshot,
  saveCashCarryDraft: saveCashCarryDraft,
  setRepTerritory: setRepTerritory,
  hasSavedData: hasSavedData,
  getOwnerUid: getOwnerUid,
  setOwnerUid: setOwnerUid,
  clearLocal: clearLocal,
  defaultPersistedSlice: defaultPersistedSlice,
  hydrateFromCloud: hydrateFromCloud,
  mergePrices: mergePrices
};
