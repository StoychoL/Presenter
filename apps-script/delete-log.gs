/**
 * Team South Call file adjustments — deletion log for the Diageo Sales Presenter app.
 * This is the exact code deployed as the sheet's Apps Script web app.
 *
 * Sheet: https://docs.google.com/spreadsheets/d/15INQ5wTo78ScVeh7M3GtAlnx_4uiCJoIqxs3Fvw-zRg/edit
 * Web app (= SHEET_LOG_URL in js/delete-store.js):
 *   https://script.google.com/macros/s/AKfycby88mYDwEpUTEJkTcokVqjKX7xMpjM1xbGnRa4zI0pWnozEZywVhZQSOMC9SENVI5TipQ/exec
 *
 * When a rep deletes a store in the app with a reason, the app POSTs { id, token, entry } here. The
 * script checks the rep's Firebase sign-in token (Identity Toolkit accounts:lookup, sending the
 * app's URL as Referer because the browser key is referrer-restricted), finds the rep's tab from the
 * territory number via the "Team" tab (Territory | SE Name — the SE name is also the tab name), and
 * appends one row, filling columns by HEADER NAME (unknown headers stay blank). A repeated id is
 * answered "duplicate" and not written again, so the app's retries are safe.
 *
 * To change it: edit in the Apps Script editor, Save, then Deploy -> Manage deployments -> pencil ->
 * Version "New version" -> Deploy (keeps the same URL). Keep this file in sync with what's deployed.
 */

var DEFAULT_FIREBASE_API_KEY = "AIzaSyA2fL4vnHQN-WdK0I9BnqlLM_ykQIl6sHc";
var DEFAULT_APP_REFERER = "https://presenter-indol.vercel.app/";
var SHEET_ID = "15INQ5wTo78ScVeh7M3GtAlnx_4uiCJoIqxs3Fvw-zRg";
var TEAM_TAB = "Team";
var DEFAULT_HEADERS = ["Territory", "Date", "Store Name", "Postcode", "Tier", "Territory", "SE Name", "On Edge", "On Trax Y/N", "Not Convenience Store Y/N", "Duplicate Y/N", "Notes"];

function book_() { return SpreadsheetApp.openById(SHEET_ID); }

function doGet() { return json_({ status: "ok", service: "Team South deletion log" }); }

function doPost(e) {
  var lock = LockService.getScriptLock();
  lock.waitLock(20000);
  try {
    var body = JSON.parse((e && e.postData && e.postData.contents) || "{}");
    var user = verifyToken_(body.token);
    if (!user) return json_({ status: "error", error: "Not signed in" });
    var id = String(body.id || "");
    if (!/^del-[a-z0-9-]{6,60}$/.test(id)) return json_({ status: "error", error: "Bad id" });
    var props = PropertiesService.getScriptProperties();
    if (props.getProperty("log:" + id)) return json_({ status: "duplicate" });
    var entry = body.entry || {};
    var num = territoryNumber_(entry.territory);
    if (!num) return json_({ status: "error", error: "No territory set in the app" });
    var seName = seNameForTerritory_(num);
    if (!seName) return json_({ status: "error", error: "Territory " + num + " is not in the Team tab" });
    var sheet = tabFor_(seName);
    var headers = sheet.getRange(1, 1, 1, Math.max(sheet.getLastColumn(), 1)).getValues()[0];
    sheet.appendRow(headers.map(function (h) { return valueFor_(String(h), entry, num, seName, user); }));
    props.setProperty("log:" + id, new Date().toISOString());
    return json_({ status: "ok", tab: seName });
  } catch (err) {
    return json_({ status: "error", error: String(err && err.message ? err.message : err) });
  } finally {
    lock.releaseLock();
  }
}

function json_(obj) {
  return ContentService.createTextOutput(JSON.stringify(obj)).setMimeType(ContentService.MimeType.JSON);
}

function verifyToken_(token) {
  if (!token || typeof token !== "string") return null;
  var res = UrlFetchApp.fetch("https://identitytoolkit.googleapis.com/v1/accounts:lookup?key=" + DEFAULT_FIREBASE_API_KEY, {
    method: "post", contentType: "application/json", payload: JSON.stringify({ idToken: token }),
    headers: { Referer: DEFAULT_APP_REFERER }, muteHttpExceptions: true
  });
  if (res.getResponseCode() !== 200) return null;
  var users = JSON.parse(res.getContentText()).users;
  return users && users.length ? users[0] : null;
}

function territoryNumber_(value) {
  var m = String(value || "").match(/(\d+)/);
  return m ? parseInt(m[1], 10) : null;
}

function seNameForTerritory_(num) {
  var team = book_().getSheetByName(TEAM_TAB);
  if (!team || team.getLastRow() < 2) return null;
  var rows = team.getRange(2, 1, team.getLastRow() - 1, 2).getValues();
  for (var i = 0; i < rows.length; i++) {
    if (territoryNumber_(rows[i][0]) === num && String(rows[i][1]).trim()) return String(rows[i][1]).trim();
  }
  return null;
}

function tabFor_(seName) {
  var ss = book_();
  var sheet = ss.getSheetByName(seName) || ss.insertSheet(seName);
  if (sheet.getLastRow() === 0) {
    sheet.getRange(1, 1, 1, DEFAULT_HEADERS.length).setValues([DEFAULT_HEADERS]).setFontWeight("bold").setFontColor("#ffffff").setBackground("#000000");
  }
  return sheet;
}

function ukDate_(iso) {
  var m = String(iso || "").match(/^(\d{4})-(\d{2})-(\d{2})$/);
  return m ? m[3] + "/" + m[2] + "/" + m[1] : String(iso || "");
}

function valueFor_(header, entry, num, seName, user) {
  var h = header.toLowerCase().replace(/\s+/g, " ").trim();
  if (!h) return "";
  if (h.indexOf("not convenience") !== -1) return "YES";
  if (h.indexOf("se name") !== -1) return seName;
  if (h.indexOf("territory") !== -1) return "Territory " + num;
  if (h.indexOf("postcode") !== -1) return String(entry.postcode || "");
  if (h.indexOf("tier") !== -1) return String(entry.tier || "");
  if (h.indexOf("note") !== -1) return String(entry.reason || "Deleted") + " — deleted in app " + ukDate_(entry.date) + " by " + (user.email || "unknown");
  if (h.indexOf("date") !== -1) return ukDate_(entry.date);
  if (h.indexOf("store") !== -1) return String(entry.storeName || "");
  return "";
}
