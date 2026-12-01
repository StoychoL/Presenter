// Map page logic: plots every Call File store with a postcode as a colored pin on a UK map,
// colored by the same red/amber/green storeStatus() rule Call File uses (js/callfile-status.js).
// Postcode geocoding, the geocode cache, co-located-marker offsetting, and status-color resolution
// live in js/map-geocode.js (window.MapGeocode), shared with manager-map.js — see that file's
// header comment.

const mapState = {
  leaflet: null,        // the L.Map instance, created exactly once (see ensureMap)
  markerLayer: null,    // L.layerGroup(), cleared+rebuilt on every plot pass
  hasFitBounds: false,  // true after the first auto-fit, so later re-renders (cloud hydration,
                         // live onSnapshot updates) don't yank the rep's current pan/zoom
  plottedKeys: new Set(), // store keys ever included in a bounds fit/extend this page load — lets
                           // plotMarkers() notice markers appearing for the first time (e.g. a
                           // secondary upload's postcodes finishing geocoding after the initial
                           // fit already locked) and grow the view to include them, without
                           // re-fitting around stores the rep has already seen and may have
                           // panned away from
  inFlightPostcodes: new Set(), // normalized postcodes currently being geocoded, to dedupe
                                 // concurrent render() calls firing overlapping requests
  statusColors: null,    // resolved once from CSS custom properties (see resolveStatusColors)
  userLocationLayer: null, // L.layerGroup for the "you are here" dot + accuracy halo
  watchId: null,           // navigator.geolocation.watchPosition id, guards against double-starting
  lastUserLatLng: null,    // {lat, lng} from the most recent geolocation fix, for the locate button
  markersByKey: {},        // store key -> its current L.circleMarker, rebuilt each plotMarkers() call
  openPopupKey: null,       // store key whose popup was last opened, so it can be reopened after a
                             // logVisit-triggered marker rebuild (see reopenPopupIfNeeded)
  ccMarkerLayer: null,      // separate L.layerGroup() for permanent Cash & Carry pins — kept out of
                             // markerLayer entirely, since that layer is cleared+rebuilt on every
                             // plotMarkers() call (visits, cycle brief, range saves, geocoding...),
                             // which would otherwise wipe C&C pins constantly. C&C geocoding shares
                             // inFlightPostcodes above with store postcodes — it's just a Set of
                             // normalized postcode strings, no coupling to store shape.
  ccMarkersById: {},        // C&C location id -> its current L.circleMarker, mirrors markersByKey
  ccOpenPopupId: null        // C&C location id whose popup was last opened, mirrors openPopupKey —
                             // used to reopen it after a logCcVisit-triggered marker rebuild
};

// Session-only UI state (not persisted): which store's "Log a visit" date-picker modal is open,
// and which store's saved-range review modal is open (rangeIndex picks which of the up to 2 saved
// snapshots is shown). rangeEditing/rangeEditChecked/rangeNewTier back the range modal's edit
// mode, same meaning as callfileUi's fields. Mirrors callfileUi in js/callfile.js.
const mapUi = {
  logKey: null, rangeKey: null, rangeIndex: 0,
  rangeEditing: false, rangeEditChecked: null, rangeNewTier: null,
  cbKey: null, cbCounts: null,
  ccLogKey: null
};

const USER_LOCATION_COLOR = "#1a73e8"; // distinct from the red/amber/green status palette
const PLATINUM_RING_COLOR = "#1a1a1a";
const CC_LOCATION_COLOR = "#0b3d91"; // fixed dark blue for permanent Cash & Carry pins — not a
                                      // status color, so not resolved from CSS custom properties
                                      // like mapState.statusColors is

const UK_CENTER = [54.5, -3.5];
const UK_DEFAULT_ZOOM = 6;

function escAttr(str) {
  const div = document.createElement("div");
  div.textContent = str == null ? "" : String(str);
  return div.innerHTML.replace(/"/g, "&quot;");
}

function formatDateShort(iso) {
  if (!iso) return "—";
  const d = new Date(iso + "T00:00:00");
  return d.toLocaleDateString("en-GB", { day: "2-digit", month: "short" });
}

function formatDate(iso) {
  if (!iso) return "—";
  const d = new Date(iso + "T00:00:00");
  return d.toLocaleDateString("en-GB", { day: "2-digit", month: "short", year: "numeric" });
}

// Mirrors whichever grade tab was last active on Call File (state.callfileSession.activeGrade,
// shared device-local session state) so the two pages can't drift out of sync without any new
// persisted state of Map's own — "All" (the default) shows every grade, same as before this filter
// existed.
function collectStoreEntries(state) {
  const stores = state.callfile.stores;
  const activeGrade = state.callfileSession.activeGrade;
  return Storage.liveStoreKeys(stores)
    .map(function (key) { return { key: key, store: stores[key] }; })
    .filter(function (e) { return e.store.postcode && e.store.postcode.trim(); })
    .filter(function (e) { return activeGrade === "All" || e.store.grade === activeGrade; })
    // Sorted by key so co-located markers (see plotMarkers' offset grouping) always get assigned
    // the same relative position on every render, rather than whatever order Object.keys() happens
    // to return — which isn't guaranteed to survive a Firestore round-trip.
    .sort(function (a, b) { return a.key < b.key ? -1 : a.key > b.key ? 1 : 0; });
}

function ensureMap() {
  if (mapState.leaflet) return;
  mapState.statusColors = window.MapGeocode.resolveStatusColors();
  const map = L.map("map-container", { zoomControl: true }).setView(UK_CENTER, UK_DEFAULT_ZOOM);
  L.tileLayer("https://{s}.tile.openstreetmap.org/{z}/{x}/{y}.png", {
    maxZoom: 19,
    attribution: '&copy; <a href="https://www.openstreetmap.org/copyright">OpenStreetMap</a> contributors'
  }).addTo(map);
  mapState.markerLayer = L.layerGroup().addTo(map);
  mapState.userLocationLayer = L.layerGroup().addTo(map);
  mapState.ccMarkerLayer = L.layerGroup().addTo(map);
  mapState.leaflet = map;
  initLiveLocation();
}

function onLocationUpdate(pos) {
  const lat = pos.coords.latitude;
  const lng = pos.coords.longitude;
  mapState.lastUserLatLng = { lat: lat, lng: lng };
  mapState.userLocationLayer.clearLayers();
  L.circle([lat, lng], {
    radius: pos.coords.accuracy || 0,
    weight: 1,
    color: USER_LOCATION_COLOR,
    fillColor: USER_LOCATION_COLOR,
    fillOpacity: 0.12
  }).addTo(mapState.userLocationLayer);
  L.circleMarker([lat, lng], {
    radius: 7,
    weight: 2,
    color: "#fff",
    fillColor: USER_LOCATION_COLOR,
    fillOpacity: 1
  }).bindPopup("You are here").addTo(mapState.userLocationLayer);
}

function onLocationError(err) {
  console.error("Geolocation failed:", err);
}

function initLiveLocation() {
  if (mapState.watchId != null || !navigator.geolocation) return;
  mapState.watchId = navigator.geolocation.watchPosition(onLocationUpdate, onLocationError, {
    enableHighAccuracy: true,
    maximumAge: 10000,
    timeout: 20000
  });
}

// "Locate me" button: pans/zooms to the last known fix from the background watchPosition above.
// If that hasn't resolved yet (fresh page load, slow GPS fix), falls back to a one-off
// getCurrentPosition() rather than introducing a second geolocation code path.
function locateMe() {
  if (mapState.lastUserLatLng) {
    mapState.leaflet.setView([mapState.lastUserLatLng.lat, mapState.lastUserLatLng.lng], 15);
    return;
  }
  if (!navigator.geolocation) {
    alert("Location isn't available on this device/browser.");
    return;
  }
  navigator.geolocation.getCurrentPosition(
    function (pos) {
      onLocationUpdate(pos);
      mapState.leaflet.setView([pos.coords.latitude, pos.coords.longitude], 15);
    },
    function (err) {
      alert("Couldn't get your location: " + (err && err.message ? err.message : "permission denied or unavailable."));
    },
    { enableHighAccuracy: true, timeout: 10000 }
  );
}

function cbSummaryText(entry) {
  return "Last CB " + formatDateShort(entry.date) + " — Direct " + entry.direct +
    " · Influence " + entry.influence + " · Future Influence " + entry.pos;
}

function popupHtml(store, status, key) {
  const rangeBtn = '<button class="btn small secondary" data-action="range" data-key="' + escAttr(key) + '">Range</button>';
  const cbBtn = '<button class="btn small secondary" data-action="cb" data-key="' + escAttr(key) + '">CB</button>';
  const lastCb = lastCbEntry(store);
  const cbRow = lastCb ? '<div class="map-popup-row">' + cbSummaryText(lastCb) + "</div>" : "";
  return (
    '<div class="map-popup">' +
      '<div class="map-popup-name">' + escAttr(store.name) + "</div>" +
      '<div class="map-popup-row">' + escAttr(store.grade) + " &middot; " +
        '<span class="status-pill status-' + status + '-pill">' + statusLabel(status) + "</span>" +
        (store.secondary ? ' <span class="secondary-badge">Secondary</span>' : "") + "</div>" +
      '<div class="map-popup-row">' + escAttr(store.postcode) + "</div>" +
      '<div class="map-popup-row">Last visit: ' + formatDateShort(store.lastVisitDate) + "</div>" +
      '<div class="map-popup-row">Next visit: ' + formatDateShort(nextDueDate(store)) + "</div>" +
      cbRow +
      '<div class="map-popup-actions">' +
        rangeBtn +
        cbBtn +
        '<button class="btn small" data-action="log" data-key="' + escAttr(key) + '">Log visit</button>' +
        '<button class="btn small danger" data-action="delete" data-key="' + escAttr(key) + '">Delete</button>' +
      "</div>" +
    "</div>"
  );
}

// Shows last/next visit dates and a lock-a-date action, mirroring popupHtml()'s store popup —
// see plotCcMarkers() for the popupopen dispatch wiring this button needs.
function ccPopupHtml(loc) {
  return (
    '<div class="map-popup">' +
      '<div class="map-popup-name">' + escAttr(loc.name) + "</div>" +
      '<div class="map-popup-row">' + escAttr(loc.postcode) + "</div>" +
      '<div class="map-popup-row">Last visit: ' + formatDateShort(loc.lastVisitDate) + "</div>" +
      '<div class="map-popup-row">Next visit: ' + formatDateShort(loc.nextVisitDate) + "</div>" +
      '<div class="map-popup-actions">' +
        '<button class="btn small" data-action="cc-log" data-id="' + escAttr(loc.id) + '">🔒 Log visit</button>' +
      "</div>" +
    "</div>"
  );
}

function openVisitModal(key) {
  mapUi.logKey = key;
  renderVisitModal(Storage.loadState());
  const dateInput = document.getElementById("visit-date-input");
  dateInput.max = todayISO();
  dateInput.value = todayISO();
}

function closeVisitModal() {
  mapUi.logKey = null;
  renderVisitModal(Storage.loadState());
}

function renderVisitModal(state) {
  const modal = document.getElementById("visit-modal");
  const store = mapUi.logKey ? Storage.getLiveStore(state.callfile.stores, mapUi.logKey) : null;
  if (!store) {
    modal.classList.add("hidden");
    return;
  }
  document.getElementById("visit-modal-store").textContent =
    store.name + (store.postcode ? " · " + store.postcode : "");
  modal.classList.remove("hidden");
}

function openCcVisitModal(id) {
  mapUi.ccLogKey = id;
  renderCcVisitModal(Storage.loadState());
  const dateInput = document.getElementById("cc-visit-date-input");
  dateInput.max = todayISO();
  dateInput.value = todayISO();
}

function closeCcVisitModal() {
  mapUi.ccLogKey = null;
  renderCcVisitModal(Storage.loadState());
}

function renderCcVisitModal(state) {
  const modal = document.getElementById("cc-visit-modal");
  const loc = mapUi.ccLogKey
    ? (state.ccLocations || []).find(function (l) { return l.id === mapUi.ccLogKey; })
    : null;
  if (!loc) {
    modal.classList.add("hidden");
    return;
  }
  document.getElementById("cc-visit-modal-store").textContent =
    loc.name + (loc.postcode ? " · " + loc.postcode : "");
  modal.classList.remove("hidden");
}

const CB_CATEGORIES = ["direct", "influence", "pos"];

function openCbModal(key) {
  mapUi.cbKey = key;
  mapUi.cbCounts = { direct: 0, influence: 0, pos: 0 };
  renderCbModal(Storage.loadState());
}

function closeCbModal() {
  mapUi.cbKey = null;
  mapUi.cbCounts = null;
  renderCbModal(Storage.loadState());
}

function cbInc(cat) {
  mapUi.cbCounts[cat]++;
  renderCbModal(Storage.loadState());
}

function cbDec(cat) {
  mapUi.cbCounts[cat] = Math.max(0, mapUi.cbCounts[cat] - 1);
  renderCbModal(Storage.loadState());
}

function renderCbModal(state) {
  const modal = document.getElementById("cb-modal");
  const store = mapUi.cbKey ? Storage.getLiveStore(state.callfile.stores, mapUi.cbKey) : null;
  if (!store) {
    modal.classList.add("hidden");
    return;
  }
  document.getElementById("cb-modal-store").textContent =
    store.name + (store.postcode ? " · " + store.postcode : "");
  const lastCb = lastCbEntry(store);
  document.getElementById("cb-last-summary").textContent = lastCb
    ? "Last saved " + formatDateShort(lastCb.date) + " — Direct Sale NPDs " + lastCb.direct +
      " · Influence Sales NPDs " + lastCb.influence + " · Future Influence Sales NPDs " + lastCb.pos
    : "No Cycle Brief saved yet for this store.";
  CB_CATEGORIES.forEach(function (cat) {
    document.getElementById("cb-qty-" + cat).textContent = mapUi.cbCounts[cat];
  });
  modal.classList.remove("hidden");
}

function openRangeModal(key) {
  mapUi.rangeKey = key;
  mapUi.rangeIndex = 0;
  mapUi.rangeEditing = false;
  mapUi.rangeEditChecked = null;
  mapUi.rangeNewTier = null;
  renderRangeModal(Storage.loadState());
}

function closeRangeModal() {
  mapUi.rangeKey = null;
  mapUi.rangeEditing = false;
  mapUi.rangeEditChecked = null;
  mapUi.rangeNewTier = null;
  renderRangeModal(Storage.loadState());
}

function selectRangeTab(index) {
  mapUi.rangeIndex = index;
  mapUi.rangeEditing = false;
  mapUi.rangeEditChecked = null;
  renderRangeModal(Storage.loadState());
}

function startRangeEditExisting(snapshot) {
  mapUi.rangeEditing = true;
  mapUi.rangeEditChecked = new Set(snapshot.checkedIds);
  renderRangeModal(Storage.loadState());
}

function startRangeNewTier(tierKey) {
  mapUi.rangeNewTier = tierKey;
  mapUi.rangeEditing = true;
  mapUi.rangeEditChecked = new Set();
  renderRangeModal(Storage.loadState());
}

function toggleRangeChecked(id) {
  if (mapUi.rangeEditChecked.has(id)) mapUi.rangeEditChecked.delete(id);
  else mapUi.rangeEditChecked.add(id);
  renderRangeModal(Storage.loadState());
}

// historyLen lets Cancel know whether to fall back to the tier picker (from-scratch flow, no
// snapshot to return to) or the read-only view of the snapshot that was being edited.
function cancelRangeEdit(historyLen) {
  mapUi.rangeEditing = false;
  mapUi.rangeEditChecked = null;
  if (historyLen === 0) mapUi.rangeNewTier = null;
  renderRangeModal(Storage.loadState());
}

function saveRangeEdit(store, history) {
  const state = Storage.loadState();
  if (history.length === 0) {
    const tierKey = mapUi.rangeNewTier;
    const target = state.targetCounts[tierKey] || window.PP_LAYOUT[tierKey].targetCount || 1;
    const snapshot = window.PPStats.buildSnapshot(tierKey, Array.from(mapUi.rangeEditChecked), target, todayISO());
    Storage.savePPSnapshot(mapUi.rangeKey, snapshot);
    mapUi.rangeIndex = 0;
    mapUi.rangeNewTier = null;
  } else {
    const snapshot = history[mapUi.rangeIndex];
    const target = state.targetCounts[snapshot.tierKey] || window.PP_LAYOUT[snapshot.tierKey].targetCount || 1;
    // Date is deliberately preserved (same date, same index) — this overwrites the existing
    // snapshot in place rather than creating a new dated entry.
    const updated = window.PPStats.buildSnapshot(snapshot.tierKey, Array.from(mapUi.rangeEditChecked), target, snapshot.date);
    Storage.updatePPSnapshot(mapUi.rangeKey, mapUi.rangeIndex, updated);
  }
  mapUi.rangeEditing = false;
  mapUi.rangeEditChecked = null;
  renderRangeModal(Storage.loadState());
}

function renderRangeModal(state) {
  const modal = document.getElementById("range-modal");
  const store = mapUi.rangeKey ? Storage.getLiveStore(state.callfile.stores, mapUi.rangeKey) : null;
  if (!store) {
    modal.classList.add("hidden");
    return;
  }
  const history = store.ppHistory || [];
  document.getElementById("range-modal-store").textContent = store.name;
  const detail = document.getElementById("range-snapshot-detail");

  if (history.length === 0) {
    document.getElementById("range-snapshot-tabs").innerHTML = "";
    if (!mapUi.rangeEditing) {
      detail.innerHTML =
        '<p class="range-snapshot-summary">No saved range yet for this store.</p>' +
        '<div class="tier-tabs range-tier-picker">' +
          Object.keys(window.PP_LAYOUT).map(function (tierKey) {
            return '<button type="button" data-action="range-new-tier" data-tier="' + tierKey + '">' +
              "Start range</button>";
          }).join("") +
        "</div>";
    } else {
      const tierKey = mapUi.rangeNewTier;
      const tier = window.PP_LAYOUT[tierKey];
      const target = state.targetCounts[tierKey] || window.PP_LAYOUT[tierKey].targetCount || 1;
      const stats = window.PPStats.tierStats(tier, target, mapUi.rangeEditChecked);
      const unlockedTag = "";
      detail.innerHTML =
        '<p class="range-snapshot-summary">' + escAttr(tier.label) + " &middot; " +
          stats.checkedCount + "/" + stats.target + " (" + stats.pct + "%)" + unlockedTag + "</p>" +
        '<div class="range-modal-actions">' +
          '<button type="button" class="btn secondary small" data-action="range-cancel">Cancel</button>' +
          '<button type="button" class="btn small" data-action="range-save">Save</button>' +
        "</div>" +
        window.PPSnapshot.sectionsHtml(tierKey, Array.from(mapUi.rangeEditChecked), { editable: true });
    }
    modal.classList.remove("hidden");
    return;
  }

  const index = Math.min(mapUi.rangeIndex, history.length - 1);
  const snapshot = history[index];
  const tier = window.PP_LAYOUT[snapshot.tierKey];

  document.getElementById("range-snapshot-tabs").innerHTML = history.map(function (snap, i) {
    return '<button type="button" class="' + (i === index ? "active" : "") + '" data-action="range-tab" data-index="' + i + '">' +
      formatDateShort(snap.date) + "</button>";
  }).join("");

  if (mapUi.rangeEditing) {
    const target = state.targetCounts[snapshot.tierKey] || window.PP_LAYOUT[snapshot.tierKey].targetCount || 1;
    const stats = window.PPStats.tierStats(tier, target, mapUi.rangeEditChecked);
    const unlockedTag = "";
    detail.innerHTML =
      '<p class="range-snapshot-summary">' + escAttr(tier.label) + " &middot; " +
        stats.checkedCount + "/" + stats.target + " (" + stats.pct + "%)" + unlockedTag + "</p>" +
      '<div class="range-modal-actions">' +
        '<button type="button" class="btn secondary small" data-action="range-cancel">Cancel</button>' +
        '<button type="button" class="btn small" data-action="range-save">Save</button>' +
      "</div>" +
      window.PPSnapshot.sectionsHtml(snapshot.tierKey, Array.from(mapUi.rangeEditChecked), { editable: true });
  } else {
    const unlockedTag = "";
    // Recounted against today's Range list, so a range saved under the old Partnership tiers
    // (e.g. 18/20) reads as its ticks out of the full product list.
    const viewStats = window.PPStats.tierStats(tier, tier.targetCount || snapshot.target, new Set(snapshot.checkedIds));
    detail.innerHTML =
      '<p class="range-snapshot-summary">' + escAttr(tier.label) + " &middot; " + formatDate(snapshot.date) + " &middot; " +
        viewStats.checkedCount + "/" + viewStats.target + " (" + viewStats.pct + "%)" + unlockedTag + "</p>" +
      '<div class="range-modal-actions"><button type="button" class="btn secondary small" data-action="range-edit">Edit</button></div>' +
      window.PPSnapshot.sectionsHtml(snapshot.tierKey, snapshot.checkedIds, { editable: false });
  }
  modal.classList.remove("hidden");
}

// Reopens the popup for the store the rep was just looking at, after a logVisit-triggered
// render() has cleared+rebuilt every marker (see plotMarkers). Deliberately only called from that
// one flow, not from render() itself, so an unrelated background render() (cloud hydration,
// onSnapshot, geocode resolution) never uninvitedly pops a popup back open.
function reopenPopupIfNeeded() {
  const marker = mapState.openPopupKey ? mapState.markersByKey[mapState.openPopupKey] : null;
  if (marker) marker.openPopup();
}

function plotMarkers(entries, cache) {
  mapState.markerLayer.clearLayers();
  mapState.markersByKey = {};
  const bounds = [];
  const newPoints = [];
  const unplacedEntries = [];
  const placeable = [];
  const groups = new Map();

  entries.forEach(function (e) {
    const pc = window.MapGeocode.normalizePostcode(e.store.postcode);
    const geo = cache.entries[pc];
    if (!geo || geo.found === false || geo.lat == null) { unplacedEntries.push(e); return; }
    const item = { e: e, geo: geo };
    placeable.push(item);
    const groupKey = geo.lat.toFixed(5) + "," + geo.lng.toFixed(5);
    if (!groups.has(groupKey)) groups.set(groupKey, []);
    groups.get(groupKey).push(item);
  });

  // entries (and therefore placeable/groups) are already sorted by store key in
  // collectStoreEntries(), so index-within-group is stable across renders.
  groups.forEach(function (group) {
    group.forEach(function (item, i) {
      const offset = window.MapGeocode.offsetForIndex(i, group.length, item.geo.lat);
      item.plotLat = item.geo.lat + offset.dLat;
      item.plotLng = item.geo.lng + offset.dLng;
    });
  });

  placeable.forEach(function (item) {
    const e = item.e;
    const status = storeStatus(e.store);
    const isPlatinum = e.store.grade === "Platinum";
    const marker = L.circleMarker([item.plotLat, item.plotLng], {
      radius: 9,
      weight: isPlatinum ? 3 : 2,
      color: isPlatinum ? PLATINUM_RING_COLOR : "#fff",
      fillColor: mapState.statusColors[status],
      fillOpacity: 0.95
    }).bindPopup(popupHtml(e.store, status, e.key));

    marker.on("popupopen", function () {
      mapState.openPopupKey = e.key;
      const popupEl = marker.getPopup().getElement();
      // Assignment (not addEventListener) so a marker whose popup is closed and reopened without
      // an intervening render() doesn't accumulate duplicate listeners on the same DOM node.
      popupEl.onclick = function (evt) {
        const logBtn = evt.target.closest('button[data-action="log"]');
        if (logBtn) { openVisitModal(logBtn.dataset.key); return; }
        const rangeBtn = evt.target.closest('button[data-action="range"]');
        if (rangeBtn) { openRangeModal(rangeBtn.dataset.key); return; }
        const cbBtn = evt.target.closest('button[data-action="cb"]');
        if (cbBtn) { openCbModal(cbBtn.dataset.key); return; }
        // Delete with a reason (js/delete-store.js) — straight from the map, for a pin that turns
        // out to be a closed shop, a house, etc. The popup closes and the pin goes on re-render.
        const delBtn = evt.target.closest('button[data-action="delete"]');
        if (delBtn) {
          window.DeleteStore.open(delBtn.dataset.key, function () {
            mapState.openPopupKey = null;
            marker.closePopup();
            render();
          });
        }
      };
    });

    marker.addTo(mapState.markerLayer);
    mapState.markersByKey[e.key] = marker;
    bounds.push([item.plotLat, item.plotLng]);
    if (!mapState.plottedKeys.has(e.key)) newPoints.push([item.plotLat, item.plotLng]);
    mapState.plottedKeys.add(e.key);
  });

  updateNotice(unplacedEntries);

  if (bounds.length && !mapState.hasFitBounds) {
    mapState.leaflet.fitBounds(bounds, { padding: [24, 24], maxZoom: 12 });
    mapState.hasFitBounds = true;
  } else if (newPoints.length) {
    // Markers appearing for the first time after the view was already locked — e.g. a
    // secondary-territory upload's postcodes finishing geocoding after the first paint already
    // fit bounds around the primary set. Grow the current view to include them rather than
    // leaving them off-screen, without re-centering away from stores the rep has already seen
    // and may have panned away from.
    const grown = L.latLngBounds(mapState.leaflet.getBounds());
    newPoints.forEach(function (p) { grown.extend(p); });
    mapState.leaflet.fitBounds(grown, { padding: [24, 24], maxZoom: 12 });
  }
}

// A simpler sibling of plotMarkers() for permanent Cash & Carry depot pins: fixed dark-blue
// color (no status), no popup actions, and deliberately doesn't participate in
// bounds/hasFitBounds/plottedKeys — the map's auto-fit behavior stays driven only by store
// markers, C&C pins just sit on whatever view is already showing.
function plotCcMarkers(ccLocations, cache) {
  mapState.ccMarkerLayer.clearLayers();
  mapState.ccMarkersById = {};
  const placeable = [];
  const groups = new Map();

  ccLocations.forEach(function (loc) {
    const pc = window.MapGeocode.normalizePostcode(loc.postcode);
    const geo = cache.entries[pc];
    if (!geo || geo.found === false || geo.lat == null) return;
    const item = { loc: loc, geo: geo };
    placeable.push(item);
    const groupKey = geo.lat.toFixed(5) + "," + geo.lng.toFixed(5);
    if (!groups.has(groupKey)) groups.set(groupKey, []);
    groups.get(groupKey).push(item);
  });

  groups.forEach(function (group) {
    group.forEach(function (item, i) {
      const offset = window.MapGeocode.offsetForIndex(i, group.length, item.geo.lat);
      item.plotLat = item.geo.lat + offset.dLat;
      item.plotLng = item.geo.lng + offset.dLng;
    });
  });

  placeable.forEach(function (item) {
    const loc = item.loc;
    const marker = L.circleMarker([item.plotLat, item.plotLng], {
      radius: 9,
      weight: 2,
      color: "#fff",
      fillColor: CC_LOCATION_COLOR,
      fillOpacity: 0.95
    }).bindPopup(ccPopupHtml(loc));

    marker.on("popupopen", function () {
      mapState.ccOpenPopupId = loc.id;
      const popupEl = marker.getPopup().getElement();
      // Assignment (not addEventListener), same reasoning as the store marker's popupopen handler
      // above — avoids accumulating duplicate listeners on reopen without an intervening render().
      popupEl.onclick = function (evt) {
        const logBtn = evt.target.closest('button[data-action="cc-log"]');
        if (logBtn) openCcVisitModal(logBtn.dataset.id);
      };
    });

    marker.addTo(mapState.ccMarkerLayer);
    mapState.ccMarkersById[loc.id] = marker;
  });
}

// Reopens the popup for the C&C pin the rep was just looking at, after a logCcVisit-triggered
// renderCcMarkers() has cleared+rebuilt the layer. Mirrors reopenPopupIfNeeded() for store markers.
function reopenCcPopupIfNeeded() {
  const marker = mapState.ccOpenPopupId ? mapState.ccMarkersById[mapState.ccOpenPopupId] : null;
  if (marker) marker.openPopup();
}

// Self-contained geocode-and-plot flow for C&C locations, called unconditionally at the top of
// render() (before any of the store-related empty-state early returns) so C&C pins always attempt
// to plot regardless of whether a call file has been uploaded. Kept separate from render()'s
// store-postcode geocode batch rather than merging into it, to avoid restructuring that function's
// several early-return branches — the tradeoff is a second small network batch when both store and
// C&C postcodes are missing at once, which is fine given C&C locations are typically few.
function renderCcMarkers(state) {
  const ccLocations = state.ccLocations || [];
  const cache = window.MapGeocode.loadGeocodeCache();
  plotCcMarkers(ccLocations, cache); // paint whatever's already cached immediately

  const missing = [];
  const seen = new Set();
  ccLocations.forEach(function (loc) {
    const pc = window.MapGeocode.normalizePostcode(loc.postcode);
    if (cache.entries[pc] || seen.has(pc) || mapState.inFlightPostcodes.has(pc)) return;
    seen.add(pc);
    missing.push(pc);
  });
  if (!missing.length) return;

  missing.forEach(function (pc) { mapState.inFlightPostcodes.add(pc); });
  window.MapGeocode.geocodeMissing(missing)
    .then(function (results) {
      // Re-read the cache fresh before merging, same lost-update-safe pattern render() uses for
      // store postcodes below — an overlapping render() call's own fetch cycle could otherwise
      // overwrite what this one just wrote (or vice versa).
      const latestCache = window.MapGeocode.loadGeocodeCache();
      Object.assign(latestCache.entries, results);
      window.MapGeocode.saveGeocodeCache(latestCache);
      missing.forEach(function (pc) { mapState.inFlightPostcodes.delete(pc); });
      plotCcMarkers(Storage.loadState().ccLocations || [], latestCache);
    })
    .catch(function (err) {
      missing.forEach(function (pc) { mapState.inFlightPostcodes.delete(pc); });
      console.error("C&C postcode lookup failed:", err);
    });
}

function showEmpty(msg) {
  const el = document.getElementById("map-empty");
  el.textContent = msg;
  el.classList.remove("hidden");
}

function hideEmpty() {
  document.getElementById("map-empty").classList.add("hidden");
}

function updateNotice(unplacedEntries) {
  const el = document.getElementById("map-notice");
  if (!unplacedEntries.length) { el.classList.add("hidden"); el.innerHTML = ""; return; }

  const count = unplacedEntries.length;
  const rows = unplacedEntries.map(function (e) {
    return (
      '<div class="map-notice-store">' +
        '<span class="map-notice-store-name">' + escAttr(e.store.name) + "</span>" +
        '<span class="map-notice-store-postcode">' + escAttr(e.store.postcode) + "</span>" +
        '<a class="map-notice-edit-link" href="callfile.html?edit=' + encodeURIComponent(e.key) + '">Edit</a>' +
      "</div>"
    );
  }).join("");

  el.innerHTML =
    '<div class="map-notice-heading">' + count + " store" + (count === 1 ? "" : "s") +
      " couldn't be placed on the map (postcode not recognized):</div>" +
    '<div class="map-notice-list">' + rows + "</div>";
  el.classList.remove("hidden");
}

function showFetchErrorNotice() {
  const el = document.getElementById("map-notice");
  el.textContent = "Couldn't reach the postcode lookup service — some stores may be missing from the map. Check your connection and reopen this tab to retry.";
  el.classList.remove("hidden");
}

function render() {
  const state = Storage.loadState();
  const activeGrade = state.callfileSession.activeGrade;
  const allStoreKeys = Storage.liveStoreKeys(state.callfile.stores);
  const gradeStoreCount = activeGrade === "All"
    ? allStoreKeys.length
    : allStoreKeys.filter(function (key) { return state.callfile.stores[key].grade === activeGrade; }).length;
  const entries = collectStoreEntries(state);

  document.getElementById("map-meta").textContent = gradeStoreCount
    ? entries.length + " of " + gradeStoreCount + " stores have a postcode"
    : "";

  ensureMap();
  renderCcMarkers(state);

  if (!allStoreKeys.length) {
    showEmpty("Upload a call file (on the Call File tab) to see stores on the map.");
    mapState.markerLayer.clearLayers();
    updateNotice([]);
    return;
  }
  if (!gradeStoreCount) {
    showEmpty("No " + activeGrade + " stores in your uploaded call file.");
    mapState.markerLayer.clearLayers();
    updateNotice([]);
    return;
  }
  if (!entries.length) {
    const label = activeGrade === "All" ? "your uploaded stores" : "your uploaded " + activeGrade + " stores";
    showEmpty("None of " + label + " have a postcode to place on the map.");
    mapState.markerLayer.clearLayers();
    updateNotice([]);
    return;
  }
  hideEmpty();

  const cache = window.MapGeocode.loadGeocodeCache();
  const missing = [];
  const seen = new Set();
  entries.forEach(function (e) {
    const pc = window.MapGeocode.normalizePostcode(e.store.postcode);
    if (cache.entries[pc] || seen.has(pc) || mapState.inFlightPostcodes.has(pc)) return;
    seen.add(pc);
    missing.push(pc);
  });

  plotMarkers(entries, cache); // paint whatever's already cached immediately, don't block on network

  if (missing.length) {
    missing.forEach(function (pc) { mapState.inFlightPostcodes.add(pc); });
    window.MapGeocode.geocodeMissing(missing)
      .then(function (results) {
        // Re-read the cache fresh right before merging, rather than reusing the closured `cache`
        // loaded at the top of this render() call — render() runs multiple times per page load
        // (initial, post-hydration, onSnapshot echoes), and each one's fetch-then-save cycle can
        // overlap. Saving the stale closured snapshot here would blindly overwrite whatever an
        // overlapping cycle already wrote in the meantime, silently losing its newly-geocoded
        // postcodes (this is what made a random subset of stores disappear from the map on every
        // reload — not a network failure, a lost update between two concurrent cache saves).
        const latestCache = window.MapGeocode.loadGeocodeCache();
        Object.assign(latestCache.entries, results);
        window.MapGeocode.saveGeocodeCache(latestCache);
        missing.forEach(function (pc) { mapState.inFlightPostcodes.delete(pc); });
        // Re-derive entries from current state rather than reusing the closured ones above —
        // an overlapping render() call (cloud hydration, onSnapshot) can resolve its own newer
        // paint before this fetch (kicked off by an earlier, possibly pre-hydration render())
        // finishes; repainting with stale closured data would silently overwrite that newer paint.
        plotMarkers(collectStoreEntries(Storage.loadState()), latestCache);
      })
      .catch(function (err) {
        missing.forEach(function (pc) { mapState.inFlightPostcodes.delete(pc); });
        console.error("Postcode lookup failed:", err);
        showFetchErrorNotice();
      });
  }
}

document.addEventListener("DOMContentLoaded", function () {
  render();

  // Leaflet fills this page, so a zoomed-in page viewport has nowhere left to pinch back
  // out from — see js/map-zoom-guard.js.
  installPageZoomGuard();

  document.getElementById("locate-btn").addEventListener("click", locateMe);

  document.getElementById("visit-modal-close").addEventListener("click", closeVisitModal);
  document.getElementById("visit-cancel-btn").addEventListener("click", closeVisitModal);

  document.getElementById("visit-modal").addEventListener("click", function (e) {
    if (e.target.id === "visit-modal") closeVisitModal();
  });

  document.getElementById("visit-confirm-btn").addEventListener("click", function () {
    const key = mapUi.logKey;
    if (!key) return;
    const dateVal = document.getElementById("visit-date-input").value;
    if (!dateVal) { alert("Pick a date first."); return; }
    const state = Storage.loadState();
    const store = Storage.getLiveStore(state.callfile.stores, key);
    if (!store) { closeVisitModal(); return; }
    const cfg = window.CALLFILE_GRADE_CONFIG[store.grade] || { cadenceWeeks: 4 };
    Storage.logVisit(key, dateVal, cfg.cadenceWeeks);
    mapUi.logKey = null;
    renderVisitModal(Storage.loadState());
    render();
    reopenPopupIfNeeded();
  });

  document.getElementById("cc-visit-modal-close").addEventListener("click", closeCcVisitModal);
  document.getElementById("cc-visit-cancel-btn").addEventListener("click", closeCcVisitModal);

  document.getElementById("cc-visit-modal").addEventListener("click", function (e) {
    if (e.target.id === "cc-visit-modal") closeCcVisitModal();
  });

  document.getElementById("cc-visit-confirm-btn").addEventListener("click", function () {
    const id = mapUi.ccLogKey;
    if (!id) return;
    const dateVal = document.getElementById("cc-visit-date-input").value;
    if (!dateVal) { alert("Pick a date first."); return; }
    Storage.logCcVisit(id, dateVal);
    mapUi.ccLogKey = null;
    renderCcVisitModal(Storage.loadState());
    renderCcMarkers(Storage.loadState());
    reopenCcPopupIfNeeded();
  });

  document.getElementById("cb-modal-close").addEventListener("click", closeCbModal);
  document.getElementById("cb-cancel-btn").addEventListener("click", closeCbModal);

  document.getElementById("cb-modal").addEventListener("click", function (e) {
    if (e.target.id === "cb-modal") closeCbModal();
    const stepBtn = e.target.closest("button[data-action='cb-inc'], button[data-action='cb-dec']");
    if (!stepBtn) return;
    if (stepBtn.dataset.action === "cb-inc") cbInc(stepBtn.dataset.cat);
    else cbDec(stepBtn.dataset.cat);
  });

  document.getElementById("cb-confirm-btn").addEventListener("click", function () {
    const key = mapUi.cbKey;
    if (!key) return;
    Storage.logCycleBrief(key, todayISO(), mapUi.cbCounts);
    mapUi.cbKey = null;
    mapUi.cbCounts = null;
    renderCbModal(Storage.loadState());
  });

  document.getElementById("range-modal-close").addEventListener("click", closeRangeModal);

  document.getElementById("range-modal").addEventListener("click", function (e) {
    if (e.target.id === "range-modal") closeRangeModal();
  });

  document.getElementById("range-snapshot-tabs").addEventListener("click", function (e) {
    const btn = e.target.closest('button[data-action="range-tab"]');
    if (!btn) return;
    selectRangeTab(parseInt(btn.dataset.index, 10) || 0);
  });

  document.getElementById("range-snapshot-detail").addEventListener("click", function (e) {
    const state = Storage.loadState();
    const store = mapUi.rangeKey ? Storage.getLiveStore(state.callfile.stores, mapUi.rangeKey) : null;
    if (!store) return;
    const history = store.ppHistory || [];

    const tierBtn = e.target.closest('button[data-action="range-new-tier"]');
    if (tierBtn) { startRangeNewTier(tierBtn.dataset.tier); return; }

    const editBtn = e.target.closest('button[data-action="range-edit"]');
    if (editBtn) { startRangeEditExisting(history[Math.min(mapUi.rangeIndex, history.length - 1)]); return; }

    const cancelBtn = e.target.closest('button[data-action="range-cancel"]');
    if (cancelBtn) { cancelRangeEdit(history.length); return; }

    const saveBtn = e.target.closest('button[data-action="range-save"]');
    if (saveBtn) { saveRangeEdit(store, history); return; }

    const row = e.target.closest('.tick-row[data-action="range-toggle"]');
    if (row) { e.preventDefault(); toggleRangeChecked(row.dataset.id); }
  });

  document.addEventListener("keydown", function (e) {
    if (e.key === "Escape" && mapUi.logKey) closeVisitModal();
    if (e.key === "Escape" && mapUi.rangeKey) closeRangeModal();
    if (e.key === "Escape" && mapUi.cbKey) closeCbModal();
    if (e.key === "Escape" && mapUi.ccLogKey) closeCcVisitModal();
  });
});
