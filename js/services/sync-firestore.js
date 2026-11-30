/* ==========================================================================
   PMS.cloudsync - automatic cloud synchronization via Firebase Firestore.

   Keeps the whole dataset shared across every device that enables the same
   Firebase project, so the team works on one copy with no export/import.

   DATA MODEL (ZMS-RT-05/06, round-4 per-record layout):
   - departments, people, taskStatuses, projectStatuses, priorities,
     customFieldDefs, savedFilters still live as ONE whole-dataset doc per
     collection (zms_<name>/data) because they are small, shared-by-everyone
     reference data that changes rarely (the 1MiB single-doc limit applies).
   - projects and tasks live PER RECORD (zms_projects/<id>, zms_tasks/<id>)
     so authorization can be checked per document at the server:
       * the project's manager (project.managerId == the caller's personId)
         may create/update that project and ANY task inside it;
       * the assignees of a task (the caller's personId inside assignees) may
         change only the STATUS of that task (status/progress/activity/
         updatedAt — the exact fields the status UI writes);
        * everything else on projects/tasks stays admin-only, and deleting a
          project/task record is ALWAYS admin-only.
    - MEETINGS are also per record (zms_meetings/<id>), written by admins and
      managers (the same roles that may create/edit a meeting in the UI) and
      deleted by admins or their manager creator. Members query only meetings
      they attend or created; Firestore enforces that scope independently of UI.
      Flat subtasks sync per record and inherit their parent task visibility.
   - The global ACTIVITY LOG (round 6) is a per-record append-only collection
     (zms_activities/<id>): any ACTIVE user may create an entry (recording
     their own action), everyone reads it, only admins delete (e.g. clearing
     the log). The push uploads entries the local mirror has not seen yet and
     never re-writes existing ones.
   - A "state" doc (zms_meta/state) is a last-writer-wins clock. Members'
     status changes may bump ONLY the clock (updatedAt) so other devices
     notice; they cannot touch schemaVersion/hasData/writer.
   - Round-3 clouds (zms_projects/data, zms_tasks/data whole-documents) are
     still read: the pull re-expands their items into per-record rows, and an
     admin's next push deletes the legacy wrapper once it is fully mirrored.

   - Accounts (users[]) and device preferences (settings) are NOT synced:
     each browser keeps its own local accounts, matching the local-access
     design. Only project data is shared.
   - The Firebase SDK is loaded dynamically from the Google CDN only when
     the feature is enabled, so the app keeps working fully offline and the
     test harness never touches the network.
   - Connection settings come from PMS.cloudConfig (js/cloud-config.js,
     committed with the site). That makes sync automatic: every device that
     opens the deployed site connects to the same cloud with no per-device
     setup. A per-device localStorage override is optional for power users.

   SECURITY: shared data requires an ACTIVE cloud profile (see firestore.rules).
   Members may change ONLY the status of tasks assigned to them (pushed as a
   targeted status-only update); managers/admins — or the bootstrap first
   account — may push the reference datasets and full per-record documents.
   ========================================================================== */
(function (PMS) {
  "use strict";

  var CONFIG_KEY = "pms-cloud-config";
  var MIRROR_KEY = "pms-cloud-mirror";
  var APP_NAME = "pms-cloud";
  var SDK_VERSION = "10.12.2";
  var INTERVAL = 60000;       // poll interval for remote changes
  var COOLDOWN = 3000;        // min gap between pulls
  var RECONCILE_INTERVAL = 6 * 60 * 60000; // recover record writes whose clock update was interrupted
  var PUSH_DEBOUNCE = 500;    // debounce between a local edit and its upload
  // How long the cloud must be quiet before the NEXT edit is treated as a
  // single deliberate action and uploaded immediately instead of debounced.
  var PUSH_SETTLE = 1500;

  // Reference datasets: one whole-document per collection (round-3 layout).
  var WHOLE_COLS = ["departments", "people", "taskStatuses", "projectStatuses",
    "priorities", "customFieldDefs", "savedFilters"];
  // Per-record collections (round-4 layout): one document PER project/task.
  // MEETINGS live here too: they are shared team data, so they must travel
  // with everything else. They used to be absent from this list entirely,
  // which kept every meeting locked to the browser that created it.
  var RECORD_COLS = ["projects", "tasks", "meetings", "subtasks"];
  // Append-only per-record collections (round-6 layout): the global activity
  // log. Entries are only ever created (any active user) and deleted (admin,
  // e.g. clearing the log) — a push uploads new local entries the mirror has
  // not seen yet and never re-writes an existing entry.
  var APPEND_COLS = ["activities"];
  var COLLECTIONS = WHOLE_COLS.concat(RECORD_COLS).concat(APPEND_COLS);
  // Only user-authored collections count as "real data": built-in statuses etc.
  // are present on every fresh device and must never be mistaken for content
  // to share (that is how a new empty browser used to wipe the shared cloud).
  var USER_COLS = ["departments", "people", "projects", "tasks"];

  var PAGE_ID = null;

  var firestore = null;
  var enabled = false;
  var applying = false;   // true while we apply a pulled dataset (no echo push)
  var debounce = null;
  var timer = null;
  var lastPulled = 0;
  var lastReconciled = 0;
  var lastPushed = 0;
  var lastPushAt = 0;   // when the last push STARTED, for the settle check

  var unsubChanged = null;
  var unsubSaved = null;
  var onFocus = null;
  var onVisibility = null;
  var onBeforeUnload = null;
  var onPageHide = null;
  var lastError = null;
  var lastPushError = null;
  var lastPullError = null;
  // Persist quota cooldown across reloads. Local saves continue during it.
  var quotaUntil = 0;
  function quotaKey() { var c = config(); return "pms-cloud-quota-" + (c && c.projectId || ""); }
  function quotaBlocked() {
    try { return Math.max(quotaUntil, Number(window.localStorage.getItem(quotaKey()) || 0)) > Date.now(); }
    catch (e) { return quotaUntil > Date.now(); }
  }
  function noteQuota(error) {
    if (!error || !/(^|\/)resource-exhausted$/.test(error.code || "")) return;
    quotaUntil = Date.now() + 30 * 60000;
    try { window.localStorage.setItem(quotaKey(), String(quotaUntil)); } catch (e) {}
    PMS.bus.emit("cloud:state", { error: "resource-exhausted" });
  }
  var polling = false;
  var pendingClock = false;
  var recentState = null;
  var recentStateAt = 0;
  var journalRevision = null;
  var pendingJournal = {};
  var journalSequence = 0;

  function rememberJournal(patches) {
    Object.keys(patches).forEach(function (cname) {
      Object.keys(patches[cname]).forEach(function (id) {
        if (!pendingJournal[cname]) pendingJournal[cname] = {};
        pendingJournal[cname][id] = true;
      });
    });
  }
  // Bounded change hints, without task contents or user names. A transaction
  // preserves concurrent writers; interrupted/older clients force a full pull.
  function publishClock(sharedWrite) {
    if (!sharedWrite) return stateRef().set({ updatedAt: now() }, { merge: true });
    var revision = PAGE_ID + ":" + Date.now() + ":" + (++journalSequence);
    return firestore.runTransaction(function (tx) {
      return tx.get(stateRef()).then(function (snap) {
        var state = snap.exists ? snap.data() : {};
        var old = state.syncJournal;
        var valid = old && old.clock === state.updatedAt && Array.isArray(old.batches);
        var changes = {};
        Object.keys(pendingJournal).forEach(function (cname) { changes[cname] = Object.keys(pendingJournal[cname]); });
        var clock = now();
        var batches = valid ? old.batches.slice() : [];
        batches.push({ previous: valid ? old.revision : null, revision: revision, changes: changes });
        while (batches.length > 20 || (batches.length > 1 && JSON.stringify(batches).length > 180000)) batches.shift();
        var journal = JSON.stringify(batches).length <= 180000 ? { revision: revision, clock: clock, batches: batches } : null;
        tx.set(stateRef(), { updatedAt: clock, schemaVersion: PMS.schema.VERSION, writer: PAGE_ID, hasData: true, syncJournal: journal }, { merge: true });
      });
    });
  }

  function deltaChanges(state) {
    var journal = state.syncJournal;
    if (!journalRevision || !journal || journal.clock !== state.updatedAt || !Array.isArray(journal.batches)) return null;
    if (journal.revision === journalRevision) return {};
    if (journal.batches.length > 20 || journal.batches.some(function (batch) {
      return !batch || typeof batch.revision !== "string" || !batch.changes || Object.keys(batch.changes).some(function (cname) {
        return !Array.isArray(batch.changes[cname]) || batch.changes[cname].some(function (id) { return typeof id !== "string" || !id || id.indexOf("/") !== -1; });
      });
    })) return null;
    var revision = journalRevision, found = false, changes = {};
    journal.batches.forEach(function (batch) {
      if (batch.previous !== revision) return;
      found = true; revision = batch.revision;
      Object.keys(batch.changes || {}).forEach(function (cname) {
        if (COLLECTIONS.indexOf(cname) === -1) return;
        if (!changes[cname]) changes[cname] = {};
        batch.changes[cname].forEach(function (id) { changes[cname][id] = true; });
      });
    });
    return found && revision === journal.revision ? changes : null;
  }

  function readDelta(changes, remoteUpdated) {
    var obj = { schemaVersion: PMS.schema.VERSION, meta: { updatedAt: remoteUpdated } };
    // Rebuild from acknowledged remote baselines, never from pending local edits.
    COLLECTIONS.forEach(function (cname) {
      var mirror = mirrorFor(cname);
      obj[cname] = APPEND_COLS.indexOf(cname) !== -1
        ? (PMS.store.data[cname] || []).filter(function (row) { return mirror[row.id]; }).map(function (row) { return PMS.utils.deepClone(row); })
        : Object.keys(mirror).map(function (id) { return PMS.utils.deepClone(mirror[id].snapshot); });
    });
    if (COLLECTIONS.some(function (cname) { return obj[cname].length !== Object.keys(mirrorFor(cname)).length || obj[cname].some(function (row) { return !row || !row.id; }); })) return Promise.resolve(null);
    if (Object.keys(changes).some(function (cname) { return WHOLE_COLS.indexOf(cname) === -1 && changes[cname].data; })) return Promise.resolve(null);
    return Promise.all(Object.keys(changes).map(function (cname) {
      if (WHOLE_COLS.indexOf(cname) !== -1) {
        return colRef(cname).get().then(function (snap) { obj[cname] = snap.exists && Array.isArray(snap.data().items) ? snap.data().items : []; });
      }
      return Promise.all(Object.keys(changes[cname]).map(function (id) {
        return recordRef(cname, id).get().then(function (snap) {
          obj[cname] = obj[cname].filter(function (row) { return row.id !== id; });
          if (snap.exists) obj[cname].push(snap.data());
        });
      }));
    })).then(function () { return obj; });
  }
  var unavailableCollections = {};
  function permissionDenied(error) {
    return !!(error && /(^|\/)permission-denied$/.test(error.code || ""));
  }
  function optionalSubtasksRead(read) {
    return Promise.resolve().then(read).then(function (result) {
      delete unavailableCollections.subtasks; return result;
    }).catch(function (error) {
      if (!permissionDenied(error)) throw error;
      unavailableCollections.subtasks = true;
      console.warn("[cloudsync] subtask sync unavailable; update Firestore rules");
      return null;
    });
  }

  var functionsReady = null; // backend availability memo (null = unknown)

  function now() { return new Date().toISOString(); }

  function config() {
    // Per-device override (saved from the Settings UI) wins when present,
    // otherwise fall back to the embedded build config so that a deployed
    // site connects automatically on every device with zero setup.
    var local = null;
    try { local = JSON.parse(window.localStorage.getItem(CONFIG_KEY) || "null"); }
    catch (e) { local = null; }
    if (local && local.projectId) return local;
    var emb = window.PMS.cloudConfig || {};
    if (emb.projectId) return emb;
    return local;
  }

  function embedded() { return window.PMS.cloudConfig || {}; }

  function saveConfig(c) {
    try { window.localStorage.setItem(CONFIG_KEY, JSON.stringify(c)); } catch (e) {}
  }

  function clearConfig() {
    try { window.localStorage.removeItem(CONFIG_KEY); } catch (e) {}
  }

  function status() {
    var c = config();
    return {
      enabled: enabled,
      projectId: c ? c.projectId : null,
      config: c,
      realtime: enabled,
      error: lastError || (quotaBlocked() ? "resource-exhausted" : null),
      pending: enabled && hasPendingLocalChanges(PMS.store.data),
      unavailableCollections: Object.keys(unavailableCollections),
      lastSyncAt: lastPushed && lastPulled ? (lastPushed > lastPulled ? lastPushed : lastPulled) : (lastPushed || lastPulled || null)
    };
  }

  function isConfigured() { return !!config(); }
  function isEnabled() { return enabled; }

  /* ---------------- shared backups (zms_backups) ---------------------
     Admin-only, per record. The app used to keep snapshots in localStorage
     only, so every device had a private history that a cleared browser erased
     and a new device could not inherit. saveBackup/loadBackup/deleteBackup
     mirror PMS.backup, which keeps a local cache for offline restores and
     treats the cloud as the shared source of truth.
     -------------------------------------------------------------------- */
  function backupsCol() { return firestore.collection("zms_backups"); }
  function backupRef(id) { return firestore.collection("zms_backups").doc(id); }

  // The snapshot must survive on the shared side even if the generic push
  // fails, so this is intentionally independent of push().
  function saveBackup(b) {
    if (!b || !b.id || !cloudUidIsAdminish()) return Promise.resolve(false);
    return waitForSignedIn().then(function (ok) { return ok ? ensureReady() : null; })
      .then(function () {
        if (!firestore) return false;
        return backupRef(b.id).set({
          id: b.id,
          createdAt: b.createdAt || now(),
          updatedAt: now(),
          data: b.data || {}
        }).then(function () { return true; });
      })
      .catch(function (e) {
        console.warn("[cloudsync] saveBackup failed:", e);
        return false;
      });
  }

  function listBackups() {
    if (!cloudUidIsAdminish()) return Promise.resolve([]);
    return waitForSignedIn().then(function (ok) { return ok ? ensureReady() : null; })
      .then(function () {
        if (!firestore) return [];
        return backupsCol().get().then(function (qs) {
          var rows = [];
          qs.forEach(function (ds) { if (ds.exists) rows.push(ds.data() || {}); });
          return rows.sort(function (a, b) { return String(b.createdAt || "").localeCompare(String(a.createdAt || "")); });
        });
      })
      .catch(function (e) {
        console.warn("[cloudsync] listBackups failed:", e);
        return [];
      });
  }

  function loadBackup(id) {
    if (!id || !cloudUidIsAdminish()) return Promise.resolve(null);
    return waitForSignedIn().then(function (ok) { return ok ? ensureReady() : null; })
      .then(function () {
        if (!firestore) return null;
        return backupRef(id).get().then(function (s) { return s.exists ? (s.data() || null) : null; });
      })
      .catch(function (e) {
        console.warn("[cloudsync] loadBackup failed:", e);
        return null;
      });
  }

  function deleteBackup(id) {
    if (!id || !cloudUidIsAdminish()) return Promise.resolve(false);
    return waitForSignedIn().then(function (ok) { return ok ? ensureReady() : null; })
      .then(function () {
        if (!firestore) return false;
        return backupRef(id).delete().then(function () { return true; });
      })
      .catch(function (e) {
        console.warn("[cloudsync] deleteBackup failed:", e);
        return false;
      });
  }

  // Keep only the newest `max` snapshots in the shared history. Deleting the
  // rest is what makes retention a real limit instead of unbounded growth.
  function trimBackups(max) {
    if (!cloudUidIsAdminish()) return Promise.resolve(false);
    var keep = Math.max(1, Number(max) || 10);
    return listBackups().then(function (rows) {
      if (rows.length <= keep) return false;
      var drop = rows.slice(keep).map(function (r) { return r.id; }).filter(Boolean);
      return Promise.all(drop.map(function (id) { return backupRef(id).delete(); }))
        .then(function () { return true; });
    }).catch(function (e) {
      console.warn("[cloudsync] trimBackups failed:", e);
      return false;
    });
  }

  // Backups and the audit trail are admin-only by design; the Firestore rules
  // enforce it, and this keeps a member from even issuing the read.
  function cloudUidIsAdminish() {
    var u = (PMS.auth && PMS.auth.currentUser) ? PMS.auth.currentUser() : null;
    return !!(u && u.role === "admin");
  }

  /* ---------------- account audit trail: read side --------------------
     The Activity log view (admin-only) shows the local `activities` array AND
     these account events, so an admin sees one timeline covering project data
     and account/security data. They are read straight from the cloud and
     CACHED in PMS.store.data.accountEvents (never pushed back by the generic
     push, which does not know this collection) so the view has something to
     render immediately and offline.
     -------------------------------------------------------------------- */
  var accountEventsFetched = false;
  var accountReadAt = 0, accountReadOwner = null, accountReadPending = null;

  function isAdminReader() {
    var u = PMS.auth && PMS.auth.currentUser ? PMS.auth.currentUser() : null;
    return !!(u && u.role === "admin");
  }

  function cacheAccountEvents(rows) {
    if (!PMS.store || !PMS.store.data) return;
    PMS.store.data.accountEvents = rows || [];
    // flush() does NOT emit "store:changed", so this can never be mistaken
    // for a user edit and echo itself back to the cloud.
    if (PMS.store.flush) { try { PMS.store.flush(); } catch (e) {} }
  }

  // Resolves with the newest-first event list. Admin-only by design: the rules
  // deny these documents to everyone else, and a non-admin simply gets the
  // local cache rather than a failed read.
  function accountEvents() {
    if (!isAdminReader()) return Promise.resolve([]);
    var cached = (PMS.store.data && PMS.store.data.accountEvents) || [];
    if (!enabled || quotaBlocked()) return Promise.resolve(cached);
    var owner = identity().cloudUid;
    if (accountReadOwner === owner) {
      if (accountReadPending) return accountReadPending;
      if (accountReadAt && Date.now() - accountReadAt < 60000) return Promise.resolve(cached);
    }
    accountReadOwner = owner; accountReadAt = Date.now();
    var request = waitForSignedIn().then(function (ok) {
      if (!ok) return null;
      return ensureReady().then(function () { return accountEventsCol().get(); });
    }).then(function (qs) {
      if (!qs || identity().cloudUid !== owner || !isAdminReader()) return cached;
      var rows = [];
      qs.forEach(function (ds) { if (ds.exists) rows.push(ds.data() || {}); });
      rows.sort(function (a, b) { return String(b.at || "").localeCompare(String(a.at || "")); });
      accountEventsFetched = true;
      cacheAccountEvents(rows);
      return rows;
    }).catch(function (e) {
      noteQuota(e);
      console.warn("[cloudsync] account events unavailable:", e);
      return cached;
    }).finally(function () { if (accountReadPending === request) accountReadPending = null; });
    accountReadPending = request;
    return request;
  }

  /* ---------------- Firebase SDK loader (dynamic) ---------------- */
  function injectScript(url) {
    return new Promise(function (resolve, reject) {
      var s = document.createElement("script");
      s.src = url;
      s.async = false;
      s.onload = function () { resolve(); };
      s.onerror = function () { s.remove(); reject(new Error("cdn:" + url.split("/").pop())); };
      (document.head || document.documentElement).appendChild(s);
    });
  }

  function loadSDK() {
    if (window.firebase && window.firebase.firestore && window.firebase.auth) return Promise.resolve();
    var urls = [
      "https://www.gstatic.com/firebasejs/" + SDK_VERSION + "/firebase-app-compat.js",
      "https://www.gstatic.com/firebasejs/" + SDK_VERSION + "/firebase-firestore-compat.js",
      "https://www.gstatic.com/firebasejs/" + SDK_VERSION + "/firebase-auth-compat.js"
    ];
    var chain = Promise.resolve();
    urls.forEach(function (url) {
      chain = chain.then(function () {
        if (window.firebase && window.firebase.firestore && window.firebase.auth) return undefined;
        return injectScript(url);
      });
    });
    return chain;
  }

  function loadFunctionsSDK() {
    return loadSDK().then(function () {
      if (window.firebase && window.firebase.functions) return undefined;
      return injectScript("https://www.gstatic.com/firebasejs/" + SDK_VERSION + "/firebase-functions-compat.js");
    });
  }

  function ensureReady() {
    if (firestore) return Promise.resolve(firestore);
    var c = config();
    if (!window.firebase || !window.firebase.firestore) return Promise.reject(new Error("missing-config"));
    var existing = window.firebase.apps && window.firebase.apps.find(function (a) { return a.name === APP_NAME; });
    if (existing) { try { existing.delete(); } catch (e) {} }
    var app = window.firebase.initializeApp(c, APP_NAME);
    firestore = window.firebase.firestore(app);
    return Promise.resolve(firestore);
  }

  function docRef(path) {
    return firestore.doc(path);
  }
  // standard whole-dataset document: zms_<name>/data
  function colRef(name) { return docRef("zms_" + name + "/data"); }
  // per-record collection / document
  function recordCol(name) { return firestore.collection("zms_" + name); }
  function recordRef(name, id) { return firestore.collection("zms_" + name).doc(id); }
  function stateRef() { return docRef("zms_meta/state"); }
  function probeRef() { return docRef("zms_meta/probe"); }

  /* ---------------- shared cloud login (Firebase Auth) ---------------- */
  // One email + password per person works on every device. Roles live in
  // Firestore (zms_auth_users/<uid> + a zms_auth/bootstrap doc recording the
  // first admin). The app still keeps a slim local record through the
  // PMS.auth bridge so existing role gates and person linking keep working.
  function authx() {
    return loadSDK().then(function () {
      if (!window.firebase || !window.firebase.auth) return Promise.reject(new Error("missing-auth-sdk"));
      return ensureReady().then(function () {
        return window.firebase.auth(window.firebase.app(APP_NAME));
      });
    });
  }
  function bootRef() { return docRef("zms_auth/bootstrap"); }
  function cloudUserRef(uid) { return docRef("zms_auth_users/" + uid); }

  /* ---------------- account audit trail (admin visibility) -------------
     Everything that touches an ACCOUNT (not a project record) has to be
     visible to an admin on every device. These events are not part of the
     local `activities` array: the accounts themselves live in Firebase Auth
     and never pass through PMS.store, so there is no local record to append
     to and nothing would reach the other devices. They are written straight
     to zms_account_events/<id> instead.

     Each document carries the ACTING user (who did it) and, when relevant, the
     AFFECTED user (whose account it was). That distinction matters: an admin
     demoting a member, and a member changing their own password, both have to
     be attributable.
     -------------------------------------------------------------------- */
  function accountEventsCol() { return firestore.collection("zms_account_events"); }

  // Never throws and never rejects: an audit write must not break the action
  // the user actually asked for. A failed event is logged loudly instead.
  function recordAccountEvent(kind, target, detail, actingUser) {
    try {
      if (!firestore) return Promise.resolve(false);
      var idn = identity();
      if (actingUser) idn = {user: actingUser, cloudUid: actingUser.cloudUid, role: actingUser.role};
      var rec = {
        id: PMS.ids.uuid(),
        at: now(), updatedAt: now(), ts: Date.now(),
        kind: kind,
        actor: idn.user ? (idn.user.name || idn.user.username || idn.user.email || "") : "",
        actorId: idn.user ? idn.user.id : null,
        actorUid: idn.cloudUid || null,
        actorRole: idn.role || null,
        target: target || null,
        detail: detail || ""
      };
      return accountEventsCol().doc(rec.id).set(rec).then(function () { return true; },
        function (e) {
          console.error("[cloudsync] account event \"" + kind + "\" not recorded:", e);
          return false;
        });
    } catch (e) {
      console.error("[cloudsync] account event \"" + kind + "\" not recorded:", e);
      return Promise.resolve(false);
    }
  }

  // The hardened rules require a SIGNED-IN Firebase user (with an active
  // profile) for every read/write. Firebase Auth restores the session
  // asynchronously after a reload, so any pull/push before that resolves
  // arrives as request.auth == null and is rejected with "Missing or
  // insufficient permissions". This waits for the auth state (with a timeout)
  // and resolves true only when a user is actually signed in — pulling/pushing
  // while signed out is skipped quietly instead of spamming rule denials.
  var signedInKnown = false;
  var signedInCache = false;
  var authStateTimer = null;
  function waitForSignedIn() {
    return authx().then(function (a) {
      if (a.currentUser) { signedInKnown = true; signedInCache = true; return true; }
      if (signedInKnown) return signedInCache; // already resolved as signed-out
      return new Promise(function (resolve) {
        var done = false;
        var finish = function (v) { if (done) return; done = true; clearTimeout(authStateTimer); authStateTimer = null; signedInKnown = true; signedInCache = v; resolve(v); };
        authStateTimer = setTimeout(function () { finish(false); }, 6000);
        var off = a.onAuthStateChanged(function (u) { if (u) { try { off(); } catch (e) {} finish(true); } });
      });
    }).catch(function () { signedInKnown = true; signedInCache = false; return false; });
  }

  function hasCloudAdmin() {
    return loadSDK().then(function () {
      return ensureReady().then(function () {
        return bootRef().get();
      });
    }).then(function (snap) { return !!(snap && snap.exists); });
  }

  // The account recorded in zms_auth/bootstrap.firstUid may still WRITE shared
  // data even when its stored role predates the elevated roles (migration
  // guard). Read once and cache it so push() does not re-read per keystroke.
  var cachedBootstrapOwner = null;
  var bootstrapOwnerLoaded = false;
  function bootstrapOwnerUid() {
    if (bootstrapOwnerLoaded) return Promise.resolve(cachedBootstrapOwner);
    return ensureReady().then(function () {
      return bootRef().get();
    }).then(function (snap) {
      cachedBootstrapOwner = (snap && snap.exists && snap.data().firstUid) || null;
      bootstrapOwnerLoaded = true;
      return cachedBootstrapOwner;
    }).catch(function () { bootstrapOwnerLoaded = true; return null; });
  }

  // True when THIS signed-in cloud user may push the shared datasets.
  // Mirrors the Firestore rules (ZMS-RT-01/06): only a manager OR admin — or
  // the bootstrap owner (firstUid migration) — may write the whole-dataset
  // reference collections; plain members can only ever touch the STATUS of
  // tasks assigned to them (handled separately in buildRecordOps).
  function canWriteShared() {
    var u = (PMS.auth && PMS.auth.currentUser) ? PMS.auth.currentUser() : null;
    if (!u || !u.cloudUid) return Promise.resolve(false);
    if (u.role === "admin" || u.role === "manager") return Promise.resolve(true);
    if (u.role !== "member") return Promise.resolve(false);
    return bootstrapOwnerUid().then(function (first) { return !!first && u.cloudUid === first; });
  }

  // Identity + personId of the current local user (mirror of the cloud
  // profile; personId is propagated by Settings -> Accounts).
  function identity() {
    var u = (PMS.auth && PMS.auth.currentUser) ? PMS.auth.currentUser() : null;
    return {
      user: u,
      cloudUid: u ? (u.cloudUid || null) : null,
      role: u ? (u.role || "member") : "member",
      personId: u ? (u.personId || null) : null,
      isAdmin: !!(u && u.role === "admin")
    };
  }

  function authErrorMessage(e) {
    var code = e && e.code || "";
    switch (code) {
      case "auth/wrong-password":
      case "auth/user-not-found":
      case "auth/invalid-email":
      case "auth/invalid-login-credentials":
      case "auth/invalid-credential":
        return "invalid";
      case "auth/email-already-in-use":
        return "duplicate";
      case "auth/weak-password":
        return "weak";
      case "auth/network-request-failed":
        return "network";
      case "auth/operation-not-allowed":
        return "authNotEnabled";
      case "auth/unauthorized-domain":
        return "domainNotAllowed";
      case "auth/api-not-activated":
        return "apiNotActivated";
      default:
        return "generic";
    }
  }

  // Decides which role may be written for a NEW cloud account.
  //  - while the bootstrap admin record does not exist yet, the very first
  //    account becomes the ADMIN (the client cannot choose this; the resolver
  //    decides strictly from server-visible state),
  //  - once the bootstrap exists every further signup is ALWAYS "member" —
  //    no client input, not even an admin caller, may mint an elevated role
  //    for a later account (promotion is an admin update / adminSetRole).
  // This mirrors what the Firestore rules enforce.
  function resolveSignupRole(role, bootstrapExists) {
    if (!bootstrapExists) return "admin";
    return "member";
  }

  // ZMS-R06: signup no longer accepts a role from the client at all. Whatever
  // the caller submits is ignored; the role comes only from the resolver above
  // (bootstrap admin for the very first account, member otherwise).
  function signUpWithPassword(opts) {
    if (!opts || !opts.email || !opts.password) return Promise.reject(new Error("bad-input"));
    return authx().then(function (a) {
      return a.createUserWithEmailAndPassword(opts.email, opts.password);
    }).then(function (cred) {
      var uid = cred.user.uid;
      // Claim the first administrator atomically: concurrent signups cannot
      // both receive admin profiles or write an unrelated bootstrap owner.
      return firestore.runTransaction(function (tx) {
        return tx.get(bootRef()).then(function (b) {
          var role = resolveSignupRole("member", b.exists);
          var rec = {
            email: opts.email, role: role, displayName: opts.name || "",
            personId: role === "admin" ? (opts.personId || null) : null,
            active: true, createdAt: now()
          };
          tx.set(cloudUserRef(uid), rec);
          if (!b.exists) tx.set(bootRef(), { firstUid: uid, updatedAt: now() });
          return { uid: uid, email: opts.email, role: role, displayName: rec.displayName,
            personId: rec.personId, isAdmin: role === "admin" };
        });
      }).then(function (res) {
        if (res.isAdmin) cachedBootstrapOwner = uid;
        if (PMS.cloudBridge && PMS.cloudBridge.markVerified) PMS.cloudBridge.markVerified(uid);
        return res;
      });
      }).then(function (res) {
        return recordAccountEvent("account.created", opts.email, "created " + res.role).then(function () { return res; });
      }).catch(function (e) { e.userCode = authErrorMessage(e); throw e; });
  }

  function signInWithPassword(opts) {
    if (!opts || !opts.email || !opts.password) return Promise.reject(new Error("bad-input"));
    return authx().then(function (a) {
      return a.signInWithEmailAndPassword(opts.email, opts.password);
    }).then(function (cred) {
      var uid = cred.user.uid;
      if (PMS.cloudBridge && PMS.cloudBridge.markVerified) PMS.cloudBridge.markVerified(uid);
      return cloudUserRef(uid).get().then(function (s) {
        var d = s.exists && s.data() ? s.data() : {};
        return {
          uid: uid, email: cred.user.email || opts.email,
          role: d.role === "admin" || d.role === "manager" || d.role === "member" ? d.role : "member",
          displayName: d.displayName || "",
          personId: d.personId || null,
          active: d.active !== false
        };
      });
    }).then(function (res) {
      // Identity is not adopted into PMS.auth yet at this point, so the event
      // is attributed to the account being signed into rather than to
      // "unknown". If the local session is already the same user, identity()
      // resolves the real name anyway.
      return recordAccountEvent("account.signin", res.email, "signed in as " + res.role,
        {cloudUid: res.uid, email: res.email, name: res.displayName || res.email, role: res.role})
        .then(function () { return res; });
    }).catch(function (e) {
      // A FAILED sign-in is recorded too: repeated failures against one account
      // are exactly what an admin needs to see. Only the target email and the
      // reason are written — never the attempted password.
      if (!e || e.userCode !== "invalid") { e.userCode = authErrorMessage(e); throw e; }
      return recordAccountEvent("account.signin.failed", opts.email, "rejected: wrong credentials or unknown account")
        .then(function () { throw e; }, function () { throw e; });
    });
  }

  function signOut() {
    return recordAccountEvent("account.signout", (PMS.auth && PMS.auth.currentUser) ? (PMS.auth.currentUser() || {}).username : null, "signed out")
      .then(function () { return authx(); })
      .then(function (a) { return a.signOut(); })
      .catch(function () { return null; });
  }

  function resetPassword(email) {
    if (!email) return Promise.reject(new Error("bad-input"));
    return authx().then(function (a) { return a.sendPasswordResetEmail(email); })
      .then(function () {
        return recordAccountEvent("account.password", email, "password reset email sent");
      })
      .then(function () { return true; });
  }

  // Keep role changes made in Settings mirrored to the cloud so the next
  // device sign-in sees the same role.
  // SECURITY (ZMS-R07): authorized role changes run through the trusted
  // backend FIRST — the HTTPS callable "adminSetRole" (see functions/) checks
  // the caller's uid against zms_auth_users and only then writes the role.
  // The direct Firestore write is kept ONLY as a fallback for deployments
  // without the Cloud Functions (self-hosted/dev): it stays admin-gated in the
  // client and is additionally blocked for non-admins by the Firestore rules.
  function setRoleViaBackend(uid, role) {
    if (functionsReady === false) return Promise.resolve(false);
    return loadFunctionsSDK().then(function () {
      if (!window.firebase || !window.firebase.functions) { functionsReady = false; return false; }
      var fn = window.firebase.functions(window.firebase.app(APP_NAME)).httpsCallable("adminSetRole");
      return fn({ uid: uid, role: role }).then(function () { functionsReady = true; return true; }, function () { functionsReady = false; return false; });
    }, function () { functionsReady = false; return false; });
  }

  function setCloudRole(uid, role) {
    if (!uid || ["admin", "manager", "member"].indexOf(role) === -1) return Promise.resolve(false);
    if (!PMS.auth || !PMS.auth.isAdmin || !PMS.auth.isAdmin()) return Promise.resolve(false);
    return cloudUserRef(uid).get().then(function (s) {
      var prev = (s.exists && s.data() && s.data().role) || null;
      return setRoleViaBackend(uid, role).then(function (done) {
        if (!done) {
          // fallback: no deployed function — direct write (rules are the real gate)
          return ensureReady().then(function () {
            return cloudUserRef(uid).set({ role: role }, { merge: true });
          }).then(function () { return true; }).catch(function () { return false; });
        }
        return true;
      }).then(function (ok) {
        if (!ok) return false;
        return recordAccountEvent("account.role", uid, (prev || "none") + " → " + role)
          .then(function () { return true; });
      });
    });
  }

  // Mirror a linked PERSON (personId) to the cloud profile. The per-record
  // authorization model (managerId/assignees comparison) requires the cloud
  // profile to know which person the account is, so this must be written to
  // zms_auth_users/<uid> whenever Settings links/unlinks a person. Rules keep
  // it admin-only for all users; personId is an authorization field.
  function setCloudPersonId(uid, personId) {
    if (!uid) return Promise.resolve(false);
    if (!PMS.auth || !PMS.auth.isAdmin || !PMS.auth.isAdmin()) return Promise.resolve(false);
    return ensureReady().then(function () {
      return cloudUserRef(uid).get();
    }).then(function (s) {
      var prev = (s.exists && s.data() && s.data().personId) || null;
      return cloudUserRef(uid).set({ personId: personId || null }, { merge: true })
        .then(function () {
          return recordAccountEvent("account.person", uid, (prev || "none") + " → " + (personId || "none"));
        })
        .then(function () { return true; }).catch(function () { return false; });
    }).catch(function () { return false; });
  }

  // ZMS-R05: removing a shared cloud account must NOT be a client-side write.
  // It is done by the trusted backend callable "adminDeleteUser" (it verifies
  // the caller is an admin from Firestore, then deletes the account record).
  // Without deployed functions the operation is refused — there is no direct
  // browser fallback for deletions.
  function deleteCloudAccount(uid) {
    if (!uid) return Promise.reject(new Error("bad-input"));
    if (!PMS.auth || !PMS.auth.isAdmin || !PMS.auth.isAdmin()) return Promise.reject({ userCode: "forbidden" });
    if (functionsReady === false) return Promise.reject({ userCode: "backendRequired" });
    return loadFunctionsSDK().then(function () {
      if (!window.firebase || !window.firebase.functions) throw { userCode: "backendRequired" };
      return window.firebase.functions(window.firebase.app(APP_NAME)).httpsCallable("adminDeleteUser")({ uid: uid });
    }).then(function () {
      functionsReady = true;
      // recorded AFTER the delete, while this session is still authenticated
      return recordAccountEvent("account.deleted", uid, "deleted");
    }).then(function () { return true; });
  }

  // Create a cloud MEMBER account for a person via the trusted admin callable
  // "adminCreateUser" (it verifies the caller is an admin from Firestore, then
  // creates the Firebase Authentication identity with a random temporary
  // password). Doing this server-side means the admin's browser is never
  // signed in as the new user (client-side createUserWithEmailAndPassword
  // would hijack the session). The caller still sends the password-reset
  // email invite through PMS.cloudsync.resetPassword. Resolves
  // { uid } on success, rejects { userCode } otherwise.
  function createMemberAccount(opts) {
    var email = opts && opts.email ? String(opts.email).trim().toLowerCase() : "";
    if (!email) return Promise.reject({ userCode: "invalid" });
    if (!PMS.auth || !PMS.auth.isAdmin || !PMS.auth.isAdmin()) return Promise.reject({ userCode: "forbidden" });
    if (functionsReady === false) return Promise.reject({ userCode: "backendRequired" });
    return loadFunctionsSDK().then(function () {
      if (!window.firebase || !window.firebase.functions) throw { userCode: "backendRequired" };
      return window.firebase.functions(window.firebase.app(APP_NAME)).httpsCallable("adminCreateUser")({
        email: email,
        name: opts.name || email,
        personId: opts.personId || null,
        active: opts.active !== false
      });
    }).then(function (res) {
      functionsReady = true;
      var uid = res && res.data && res.data.uid;
      if (uid && PMS.cloudBridge && PMS.cloudBridge.register) {
        PMS.cloudBridge.register({
          username: email,
          cloudUid: uid,
          role: "member",
          name: opts.name || email,
          personId: opts.personId || null,
          active: opts.active !== false
        });
      }
      return { uid: uid };
    }).then(function (out) {
      return recordAccountEvent("account.created", out.uid, "created member").then(function () { return out; });
    });
  }

  // Enable/disable a cloud account (mirrors the person's active status) via
  // the trusted admin callable "adminSetActive". Resolves true on success,
  // rejects { userCode } otherwise. No direct-browser fallback — exactly like
  // deleteCloudAccount/setCloudEmail.
  function setCloudActive(uid, active) {
    if (!uid) return Promise.reject({ userCode: "invalid" });
    if (!PMS.auth || !PMS.auth.isAdmin || !PMS.auth.isAdmin()) return Promise.reject({ userCode: "forbidden" });
    if (functionsReady === false) return Promise.reject({ userCode: "backendRequired" });
    return loadFunctionsSDK().then(function () {
      if (!window.firebase || !window.firebase.functions) throw { userCode: "backendRequired" };
      return window.firebase.functions(window.firebase.app(APP_NAME)).httpsCallable("adminSetActive")({ uid: uid, active: active !== false });
    }).then(function () {
      functionsReady = true;
      return recordAccountEvent("account.active", uid, active !== false ? "enabled" : "disabled");
    }).then(function () { return true; });
  }
  // Change a cloud account's SIGN-IN email (Firebase Authentication). The
  // web SDK can never rewrite another account's email (even Firestore writes
  // only touch the profile doc), so this runs through the trusted admin
  // callable "adminUpdateEmail" — there is deliberately NO direct-browser
  // fallback, exactly like deleteCloudAccount. Resolves true on success,
  // rejects { userCode } otherwise.
  function setCloudEmail(uid, email) {
    if (!uid || !email) return Promise.reject({ userCode: "invalid" });
    if (!PMS.auth || !PMS.auth.isAdmin || !PMS.auth.isAdmin()) return Promise.reject({ userCode: "forbidden" });
    if (functionsReady === false) return Promise.reject({ userCode: "backendRequired" });
    var clean = String(email).trim().toLowerCase();
    return loadFunctionsSDK().then(function () {
      if (!window.firebase || !window.firebase.functions) throw { userCode: "backendRequired" };
      return window.firebase.functions(window.firebase.app(APP_NAME)).httpsCallable("adminUpdateEmail")({ uid: uid, email: clean });
    }).then(function () {
      functionsReady = true;
      return recordAccountEvent("account.email", uid, "email changed");
    }).then(function () { return true; });
  }

  /* ---------------- per-record change tracking (local mirror) ---------------- */
  // The per-record model writes individual documents, so we must know what we
  // LAST wrote (or last pulled) per record to avoid re-uploading unchanged data
  // and to detect local edits vs. deletions. The mirror is persisted per
  // device in localStorage and refreshed from every successful push/pull.
  // A record is considered CHANGED when its updatedAt differs from the mirror
  // (repositories.update() bumps updatedAt on every edit). For assignee
  // status-only updates we additionally compare status/progress/activity.

  var conflicts = {};
  function rememberConflict(cname, id, local, remote, base, error) {
    var key = cname + "/" + id;
    var fresh = !conflicts[key];
    conflicts[key] = { key: key, owner: identity().cloudUid || (identity().user && identity().user.id), collection: cname, id: id, local: PMS.utils.deepClone(local),
      remote: PMS.utils.deepClone(remote), base: PMS.utils.deepClone(base), fields: error.fields || [] };
    if (fresh && PMS.toast) PMS.toast.show(PMS.i18n.t("cloud.conflictHint"), "error");
    PMS.bus.emit("cloud:conflict", { key: key });
    return error;
  }
  function listConflicts() {
    var owner = identity().cloudUid || (identity().user && identity().user.id);
    return PMS.utils.deepClone(Object.keys(conflicts).map(function (key) { return conflicts[key]; })
      .filter(function (conflict) { return owner && conflict.owner === owner; }));
  }
  function resolveConflict(key, keepLocal) {
    var conflict = conflicts[key];
    var owner = identity().cloudUid || (identity().user && identity().user.id);
    if (!conflict || !owner || conflict.owner !== owner) return false;
    var cname = conflict.collection, id = conflict.id;
    var current = (PMS.store.data[cname] || []).find(function (row) { return row.id === id; });
    var remote = conflict.remote, base = conflict.base || remote || {};
    var next = remote ? PMS.utils.deepClone(remote) : null;
    if (keepLocal && current && remote) {
      next = PMS.utils.deepClone(remote);
      Object.keys(Object.assign({}, base, current)).forEach(function (field) {
        if (field === "updatedAt" || mirrorStore.equal(base[field], current[field])) return;
        if (current[field] === undefined) delete next[field];
        else next[field] = PMS.utils.deepClone(current[field]);
      });
      next.updatedAt = now();
    } else if (keepLocal) next = current ? PMS.utils.deepClone(current) : null;
    var mirror = PMS.utils.deepClone(mirrorFor(cname));
    if (remote) mirror[id] = recordTrack(cname, remote);
    else delete mirror[id];
    setMirrorFor(cname, mirror);
    delete conflicts[key];
    PMS.store.commit(function (data) {
      data[cname] = (data[cname] || []).filter(function (row) { return row.id !== id; });
      if (next) data[cname].push(next);
    }, "resolve-sync-conflict");
    PMS.bus.emit("cloud:conflict", { resolved: true });
    return true;
  }

  var mirrorStore = PMS.syncMirror.create(MIRROR_KEY);
  var mirrorFor = mirrorStore.forCollection;
  var setMirrorFor = mirrorStore.setCollection;
  var statusTrack = mirrorStore.statusTrack;
  var statusEquals = mirrorStore.statusEquals;
  var recordTrack = mirrorStore.recordTrack;
  var statusFieldEquals = mirrorStore.statusFieldEquals;

  // A whole-dataset replacement (load demo data, restore a backup, replace
  // import, erase all data) swaps the store wholesale without going through
  // repositories.update(), so the mirror still describes the PREVIOUS dataset.
  // Left alone, the next push would read the mirror as "these records used to
  // be there" and delete them from the cloud. Forget the mirror first, then
  // upload the new dataset.
  function dataReplaced() {
    clearTimeout(debounce);
    debounce = null;
    try { window.localStorage.removeItem(MIRROR_KEY); } catch (e) {}
    conflicts = {};
    lastPulled = 0;
    lastPushAt = 0;
    if (!enabled || applying || quotaBlocked()) return Promise.resolve(false);
    return push();
  }

  // Per-record models (create/update per document) cover both the mutable
  // projects/tasks and the append-only activities collection.
  function isRecordCol(cname) {
    return RECORD_COLS.indexOf(cname) !== -1 || APPEND_COLS.indexOf(cname) !== -1;
  }

  // The managerId of the project a task belongs to (personId match drives the
  // task authorization model).
  function projectManagerOf(d, projectId) {
    if (!projectId) return null;
    var list = Array.isArray(d && d.projects) ? d.projects : [];
    for (var i = 0; i < list.length; i++) {
      if (list[i].id === projectId) return list[i].managerId || null;
    }
    return null;
  }

  function writeRecord(cname, rec, snap, mirrorUpdates, statusOnly) {
    var ref = recordRef(cname, rec.id);
    return firestore.runTransaction(function (tx) {
      return tx.get(ref).then(function (remoteSnap) {
        var remote = remoteSnap.exists ? remoteSnap.data() : null;
        if (!snap) {
          if (remote && !mirrorStore.equal(remote, rec)) throw rememberConflict(cname, rec.id, rec, remote, remote,
            new Error("sync-conflict: " + rec.id + " already exists"));
          if (!remote) tx.set(ref, PMS.utils.deepClone(rec));
          return remote || rec;
        }
        if (!remote) throw rememberConflict(cname, rec.id, rec, null, snap.snapshot,
          new Error("sync-conflict: " + rec.id + " was deleted remotely"));
        var base = snap.snapshot;
        if (!base) {
          // Upgrade old mirrors safely: a stale clock is not a field baseline.
          if (remote.updatedAt !== snap.updatedAt) throw rememberConflict(cname, rec.id, rec, remote, null,
            new Error("sync-conflict: reload cloud baseline for " + rec.id));
          base = PMS.utils.deepClone(remote);
          ["status", "progress", "activity"].forEach(function (key) { if (snap[key] !== undefined) base[key] = snap[key]; });
        }
        var local = rec;
        if (statusOnly) {
          local = PMS.utils.deepClone(base);
          ["status", "progress", "activity", "updatedAt"].forEach(function (key) {
            if (rec[key] !== undefined) local[key] = PMS.utils.deepClone(rec[key]);
          });
        }
        var merged;
        try { merged = mirrorStore.mergeRecord(base, local, remote); }
        catch (error) { throw rememberConflict(cname, rec.id, rec, remote, base, error); }
        if (statusOnly) {
          var payload = { updatedAt: merged.updatedAt || now() };
          merged.updatedAt = payload.updatedAt;
          ["status", "progress", "activity"].forEach(function (key) {
            if (!mirrorStore.equal(merged[key], remote[key])) payload[key] = merged[key];
          });
          tx.update(ref, payload);
        } else tx.set(ref, merged);
        return merged;
      });
    }).then(function (merged) {
      mirrorUpdates[rec.id] = recordTrack(cname, merged);
      // Fold remote-only edits into the local row, but preserve edits made
      // while this network request was running.
      var current = (PMS.store.data[cname] || []).find(function (row) { return row.id === rec.id; });
      if (current) {
        var currentMerged;
        try { currentMerged = mirrorStore.mergeRecord(rec, current, merged); }
        catch (error) { throw rememberConflict(cname, rec.id, current, merged, rec, error); }
        applying = true;
        try { PMS.store.commit(function (data) {
          var index = data[cname].findIndex(function (row) { return row.id === rec.id; });
          if (index !== -1) data[cname][index] = currentMerged;
        }, "cloud-merge"); } finally { applying = false; }
      }
    });
  }

  function deleteRecord(cname, id, baseline) {
    var ref = recordRef(cname, id);
    return firestore.runTransaction(function (tx) {
      return tx.get(ref).then(function (snap) {
        if (!snap.exists) return;
        if (snap.data().updatedAt !== baseline.updatedAt) throw rememberConflict(cname, id, null, snap.data(), baseline.snapshot,
          new Error("sync-conflict: edited remotely before deletion " + id));
        tx.delete(ref);
      });
    });
  }

  // Reference data still uses one Firestore document, but must merge within
  // a transaction: a stale client changing a task must not erase new people,
  // departments or status definitions written by another user.
  function referenceRows(cname, rows) {
    if (cname !== "savedFilters") return rows;
    // Older clients stored unselected task filter controls as undefined.
    return rows.map(function (row) {
      var query = row.query;
      if (!query || !Object.keys(query).some(function (key) { return query[key] === undefined; })) return row;
      query = Object.assign({}, query);
      Object.keys(query).forEach(function (key) {
        if (query[key] === undefined) delete query[key];
      });
      return Object.assign({}, row, {query: query});
    });
  }
  function referenceUnchanged(cname, rows) {
    var baseline = mirrorFor(cname);
    return Object.keys(baseline).length === rows.length && referenceRows(cname, rows).every(function (row) {
      return baseline[row.id] && baseline[row.id].snapshot && mirrorStore.equal(baseline[row.id].snapshot, row);
    });
  }
  function writeWholeCollection(cname, localRows, mirrorUpdates, t) {
    var ref = colRef(cname), baseline = mirrorFor(cname), merged;
    // A task edit must not read and rewrite all seven reference documents.
    if (referenceUnchanged(cname, localRows)) return Promise.resolve();
    localRows = referenceRows(cname, localRows);
    return firestore.runTransaction(function (tx) {
      return tx.get(ref).then(function (snap) {
        var remoteRows = snap.exists && Array.isArray(snap.data().items) ? snap.data().items : [];
        var localById = {}, remoteById = {}, ids = {};
        localRows.forEach(function (row) { localById[row.id] = row; ids[row.id] = true; });
        remoteRows.forEach(function (row) { remoteById[row.id] = row; ids[row.id] = true; });
        merged = [];
        Object.keys(ids).forEach(function (id) {
          var local = localById[id], remote = remoteById[id], base = baseline[id] && baseline[id].snapshot;
          try {
            if (base) {
              if (!local || !remote) {
                var survivor = local || remote;
                if (survivor && !mirrorStore.equal(base, survivor)) throw new Error('sync-conflict: edited record was deleted');
                return;
              }
              merged.push(mirrorStore.mergeRecord(base, local, remote));
            } else if (local && remote && !mirrorStore.equal(local, remote)) {
              throw new Error('sync-conflict: no baseline for differing reference record');
            } else merged.push(local || remote);
          } catch (error) { throw rememberConflict(cname, id, local || null, remote || null, base, error); }
        });
        tx.set(ref, {items: merged, updatedAt: t});
      });
    }).then(function () {
      Object.keys(baseline).forEach(function (id) { mirrorUpdates[id] = null; });
      merged.forEach(function (row) { mirrorUpdates[row.id] = recordTrack(cname, row); });
      // Preserve newer local changes made while the request was running.
      var currentRows = referenceRows(cname, PMS.store.data[cname] || []);
      if (mirrorStore.equal(currentRows, localRows)) {
        applying = true;
        try { PMS.store.commit(function (data) { data[cname] = PMS.utils.deepClone(merged); }, 'cloud-merge'); }
        finally { applying = false; }
      } else {
        // A newer local edit cannot make remote-only additions look deleted
        // on the next upload. Fold cloud fields into each still-present row.
        currentRows = PMS.utils.deepClone(currentRows);
        var mergeError = null;
        merged.forEach(function (remote) {
          var original = localRows.find(function (row) { return row.id === remote.id; });
          var index = currentRows.findIndex(function (row) { return row.id === remote.id; });
          if (index === -1) {
            if (!original) currentRows.push(PMS.utils.deepClone(remote));
            else if (!mirrorStore.equal(original, remote)) mergeError = rememberConflict(cname, remote.id, null, remote, original,
              new Error('sync-conflict: deleted during an in-flight remote edit'));
          } else if (original) {
            try { currentRows[index] = mirrorStore.mergeRecord(original, currentRows[index], remote); }
            catch (error) { mergeError = rememberConflict(cname, remote.id, currentRows[index], remote, original, error); }
          } else if (!mirrorStore.equal(currentRows[index], remote)) {
            mergeError = rememberConflict(cname, remote.id, currentRows[index], remote, null,
              new Error('sync-conflict: concurrent reference creation'));
          }
        });
        // Apply remote deletions only to rows untouched since upload began.
        currentRows = currentRows.filter(function (row) {
          var original = localRows.find(function (item) { return item.id === row.id; });
          if (!original || merged.some(function (item) { return item.id === row.id; })) return true;
          if (!mirrorStore.equal(original, row)) {
            mergeError = rememberConflict(cname, row.id, row, null, original,
              new Error('sync-conflict: edited during an in-flight remote deletion'));
            return true;
          }
          return false;
        });
        applying = true;
        try { PMS.store.commit(function (data) { data[cname] = currentRows; }, 'cloud-merge'); }
        finally { applying = false; }
        if (mergeError) throw mergeError;
      }
    });
  }

  // Builds every operation needed to push ONE record collection (projects or
  // tasks) from local state to the cloud, honoring the per-record rules:
  //  - admin: full set() for every changed record, delete for locally-deleted
  //  - project manager (by personId): full set() for records of their projects
  //  - task assignee (by personId): targeted update() with ONLY the status
  //    fields, never create/delete
  // Returns { ops, mirror } where mirror maps record id -> new mirror entry
  // (or null to drop it) so the mirror is only persisted after the write set
  // succeeded.
  function buildRecordOps(cname, d, idn, t) {
    var ops = [];
    var mirrorUpdates = {};
    var mirror = mirrorFor(cname);
    var local = Array.isArray(d && d[cname]) ? d[cname] : [];
    var have = {};
    local.forEach(function (rec) { if (rec && rec.id) have[rec.id] = true; });

    // Deletions. An admin may delete any record; a manager may delete only a
    // record they created (rules: canDeleteRecord). The creator is read from
    // the MIRROR, because the local record is already gone by the time this
    // runs — and the mirror carries createdByPersonId exactly for this reason.
    Object.keys(mirror).forEach(function (id) {
      if (have[id]) return;
      if (!idn.isAdmin) {
        if (!canDeleteMirroredRecord(mirror[id], idn)) return;
      }
      ops.push(deleteRecord(cname, id, mirror[id]).then(function () { mirrorUpdates[id] = null; }));
    });

    // Records this device is not allowed to write. They stay local and will be
    // dropped by the next pull's merge heuristic, which is what made a skipped
    // task look like it "vanished". Collecting them lets push() say so out loud
    // instead of reporting success while quietly leaving data behind.
    var skipped = [];

    local.forEach(function (rec) {
      if (!rec || !rec.id) return;
      var allow = false;
      var statusOnly = false;
      if (cname === "projects") {
        // admin pushes any project; otherwise only the project whose managerId
        // matches the caller's personId
        allow = idn.isAdmin || (idn.role === "manager" && idn.personId && rec.managerId && rec.managerId === idn.personId);
      } else if (cname === "subtasks") {
        var parent = (d.tasks || []).find(function (task) { return task.id === rec.taskId; });
        allow = idn.isAdmin || (idn.role === "manager" && parent && idn.personId && projectManagerOf(d, parent.projectId) === idn.personId);
        if (!allow && parent && idn.personId && (parent.assignees || []).indexOf(idn.personId) !== -1) {
          allow = true; statusOnly = true;
        }
      } else if (cname === "meetings") {
        // Meetings are created and edited by admins AND managers
        // (auth.js canCreateMeeting/canEditMeeting) and are read-only for
        // members, so a plain member never emits a write here. isAdmin alone
        // is NOT enough: a manager is a legitimate meeting editor but is not
        // an admin, and must still be able to publish their meetings.
        // Deletions stay admin-only (handled in the loop above).
        allow = idn.isAdmin || idn.role === "manager";
      } else {
        // tasks. CREATE and UPDATE have different rights, so they are decided
        // separately: `snap` below tells a brand-new record from an existing
        // one. Checking them together was what silently dropped a task.
        //  - CREATE: an admin anywhere, and a manager in ANY pillar
        //    (auth.js canCreateTask), because an unassigned task belongs to
        //    nobody and must be creatable from every pillar.
        //  - UPDATE: an admin anywhere, the manager OF THAT PILLAR in full, or
        //    an assignee for the status fields only.
        // A manager who creates a task in someone else's pillar may not
        // therefore rewrite it afterwards; that stays with the pillar manager.
        if (idn.isAdmin) allow = true;
        else if (idn.role === "manager" && !mirror[rec.id]) allow = true;
        else if (!allow && idn.role === "manager" && idn.personId && projectManagerOf(d, rec.projectId) === idn.personId) allow = true;
        else if (!allow && idn.personId && Array.isArray(rec.assignees) && rec.assignees.indexOf(idn.personId) !== -1) { allow = true; statusOnly = true; }
      }
      if (!allow) { skipped.push(rec.id); return; }

      var snap = mirror[rec.id];
      if (!snap) {
        if (statusOnly) return;
      } else if (snap.snapshot) {
        if (mirrorStore.equal(snap.snapshot, rec)) return;
      } else if (snap.updatedAt === rec.updatedAt) return;
      ops.push(writeRecord(cname, PMS.utils.deepClone(rec), snap, mirrorUpdates, statusOnly));
    });

    return { ops: ops, mirror: mirrorUpdates, skipped: skipped };
  }

  // Builds the ops to push an append-only collection (the global activity
  // log): create every local entry the mirror has not seen yet, and (admin
  // only) delete mirrored entries no longer present locally — e.g. when an
  // admin clears the log. Entries are immutable once created, so an update
  // is never emitted. Returns { ops, mirror } where mirror maps id -> true
  // (present in cloud) or null (dropped).
  function buildAppendOps(cname, d, idn, t) {
    var ops = [];
    var mirrorUpdates = {};
    var mirror = mirrorFor(cname);
    var local = Array.isArray(d && d[cname]) ? d[cname] : [];
    var have = {};
    local.forEach(function (rec) { if (rec && rec.id) have[rec.id] = true; });

    // Only an explicit clear may delete history. Missing cached rows must
    // never become a cloud deletion (old clients capped the local log at 500).
    (d.activityDeletedIds || []).forEach(function (id) {
      if (!idn.isAdmin) return;
      ops.push(recordRef(cname, id).delete().then(function () { mirrorUpdates[id] = null; }));
    });

    local.forEach(function (rec) {
      if (!rec || !rec.id) return;
      if (mirror[rec.id]) return;
      ops.push(recordRef(cname, rec.id).set(PMS.utils.deepClone(rec)).then(function () { mirrorUpdates[rec.id] = true; }));
    });

    return { ops: ops, mirror: mirrorUpdates };
  }

  // Round-3 clouds stored projects/tasks as whole-doc items inside
  // zms_projects/data / zms_tasks/data. The pull already re-expands those
  // items into per-record rows. Here an ADMIN removes the legacy wrapper doc
  // once every item it holds is present locally (so nothing is lost), leaving
  // per-record documents as the only source of truth.
  function legacyCleanupOps(idn) {
    if (!idn.isAdmin) return Promise.resolve([]);
    return Promise.all(RECORD_COLS.filter(function (cname) { return cname !== "subtasks"; }).map(function (cname) {
      return colRef(cname).get().then(function (s) {
        if (!s.exists || !s.data() || !Array.isArray(s.data().items)) return [];
        var items = s.data().items || [];
        var localIds = {};
        var local = PMS.store.data && PMS.store.data[cname];
        if (Array.isArray(local)) local.forEach(function (it) { if (it && it.id) localIds[it.id] = true; });
        var mirrored = items.every(function (it) { return it && it.id && localIds[it.id]; });
        if (!mirrored) return [];
        return Promise.all(items.map(function (item) { return recordRef(cname, item.id).get(); })).then(function (records) {
          if (!records.every(function (record) { return record.exists; })) return [];
          return [colRef(cname).delete().then(function () {
            if (!pendingJournal[cname]) pendingJournal[cname] = {};
            pendingJournal[cname].data = true;
          })];
        });
      });
    })).then(function (groups) {
      var out = [];
      groups.forEach(function (g) { out = out.concat(g); });
      return out;
    });
  }

  /* ---------------- push (local -> cloud) ---------------- */
  var pushQueue = Promise.resolve();
  function push() {
    var request = pushQueue.then(pushNow, pushNow);
    pushQueue = request.catch(function () {});
    return request;
  }
  function pushNow() {
    if (!enabled || applying || quotaBlocked()) return Promise.resolve(false);
    // An acknowledged write may conflict with an edit made while in flight.
    // Keep both versions pending until the existing resolution dialog decides.
    if (listConflicts().length) return Promise.resolve(false);
    var d = PMS.store.data;
    // Never share/clobber an empty device dataset — refuse to push when there
    // is no real user content at all.
    var hasContent = USER_COLS.some(function (c) { return Array.isArray(d && d[c]) && d[c].length > 0; });
    var hasRecordBaseline = RECORD_COLS.some(function (cname) { return Object.keys(mirrorFor(cname)).length > 0; });
    var hasActivity = (d.activities || []).length || (d.activityDeletedIds || []).length;
    if (!hasContent && !hasRecordBaseline && !hasActivity && !pendingClock) return Promise.resolve(false);
    lastPushAt = Date.now();
    PMS.bus.emit("cloud:inflight", { busy: true, op: "push" });
    return waitForSignedIn().then(function (ok) {
      if (!ok) return false;
      return ensureReady().then(function () {
        var idn = identity();
        if (!idn.cloudUid) return false;
        var t = now();
        return canWriteShared().then(function (sharedWrite) {
          // An activity-only device must not overwrite reference datasets.
          sharedWrite = sharedWrite && hasContent;
          var ops = [], mirrorPatches = {};
          // whole-dataset reference collections: only manager/admin (+bootstrap)
          if (sharedWrite) {
            WHOLE_COLS.forEach(function (cname) {
              if (Array.isArray(d[cname]) && !referenceUnchanged(cname, d[cname])) {
                mirrorPatches[cname] = {};
                ops.push(writeWholeCollection(cname, PMS.utils.deepClone(d[cname]), mirrorPatches[cname], t));
              }
            });
          }
          // per-record collections (projects/tasks)
          var skippedByCol = {};
          RECORD_COLS.forEach(function (cname) {
            if (unavailableCollections[cname]) return;
            var built = buildRecordOps(cname, d, idn, t);
            ops = ops.concat(built.ops);
            if (built.mirror) mirrorPatches[cname] = built.mirror;
            if (built.skipped && built.skipped.length) skippedByCol[cname] = built.skipped;
          });
          // append-only per-record collections (activity log)
          APPEND_COLS.forEach(function (cname) {
            var built = buildAppendOps(cname, d, idn, t);
            ops = ops.concat(built.ops);
            if (built.mirror) mirrorPatches[cname] = built.mirror;
          });
          // legacy round-3 wrapper cleanup (admin only)
          // Observe writes immediately, including failures while the legacy
          // probe is still pending. Probe failure cannot hide successful writes.
          var writesSettled = Promise.allSettled(ops);
          var legacySettled = legacyCleanupOps(idn).then(function (legacyOps) {
            return Promise.allSettled(legacyOps);
          }, function (error) { return [{status: "rejected", reason: error}]; });
          return Promise.all([writesSettled, legacySettled]).then(function (groups) {
            var results = groups[0].concat(groups[1]);
            if (!results.length && !pendingClock) return false;
            return Promise.resolve().then(function () {
              var failure = results.find(function (result) { return result.status === "rejected"; });
              var succeeded = results.some(function (result) { return result.status === "fulfilled"; });
              if (!succeeded && failure) throw failure.reason;
              // Track acknowledged document writes BEFORE publishing the
              // shared clock. A clock failure must not replay immutable events.
              Object.keys(mirrorPatches).forEach(function (cname) {
                var next = PMS.utils.deepClone(mirrorFor(cname));
                Object.keys(mirrorPatches[cname]).forEach(function (id) {
                  var v = mirrorPatches[cname][id];
                  if (v === null) delete next[id];
                  else next[id] = v;
                });
                setMirrorFor(cname, next);
              });
              if (idn.isAdmin) PMS.store.data.activityDeletedIds = (PMS.store.data.activityDeletedIds || []).filter(function (id) {
                return !(mirrorPatches.activities && mirrorPatches.activities[id] === null);
              });
              pendingClock = true;
              rememberJournal(mirrorPatches);
              return publishClock(sharedWrite).then(function () { pendingClock = false; pendingJournal = {}; recentState = null; return failure; });
            }).then(function (failure) {
              // Successful records remain tracked even if a different record
              // failed, so a retry cannot mistake our own write for a conflict.
              if (failure) throw failure.reason;
              // align the in-memory clock with what we uploaded (and persist
              // it) so the next poll/reboot does not re-import our own data
              // back onto this device. flush() does not emit "store:changed",
              // so this cannot loop.
              var dd = PMS.store.data;
              if (dd && dd.meta) {
                dd.meta.updatedAt = t;
                PMS.store.flush();
              }
              lastPushed = Date.now();
              lastPushError = null;
              lastError = lastPullError;
              PMS.bus.emit("cloud:state", { pushed: true });
              var summarized = {};
              COLLECTIONS.forEach(function (cname) { if (Array.isArray(d[cname])) summarized[cname] = d[cname].length; });
              console.info("[cloudsync] push ok", summarized);
              // Never let a refused write pass as a clean push. These records
              // are still only local, and the next pull will drop them as if a
              // remote writer had deleted them, so surface the reason now.
              if (Object.keys(skippedByCol).length) {
                console.warn("[cloudsync] not uploaded (no write right for this account):", skippedByCol);
                PMS.bus.emit("cloud:skipped", { collections: skippedByCol });
              }
              return true;
            });
          });
        });
      });
    }).catch(function (e) {
      noteQuota(e);
      console.error("[cloudsync] push failed:", e);
      lastError = (e && (e.code || e.message)) || String(e);
      lastPushError = lastError;
      PMS.bus.emit("cloud:state", { error: e && e.message ? e.message : String(e) });
      return false;
    }).then(function (r) {
      PMS.bus.emit("cloud:inflight", { busy: false, op: "push" });
      return r;
    });
  }

  /* ---------------- pull (cloud -> local) ---------------- */
  // mode: undefined (only when remote is newer) | "replace" | "merge"
  function pull(mode) {
    var omitted = {}, pulledJournal = null, fullPull = false;
    if (!enabled || quotaBlocked()) return Promise.resolve(false);
    PMS.bus.emit("cloud:inflight", { busy: true, op: "pull" });
    return waitForSignedIn().then(function (ok) {
      if (!ok) return null;
      return ensureReady().then(function () { return stateRef().get(); });
    }).then(function (snap) {
      if (!snap) return null;
      recentState = snap; recentStateAt = Date.now();
      if (!snap.exists) return null;
      var state = snap.data();
      var remoteUpdated = state.updatedAt;
      pulledJournal = state.syncJournal && state.syncJournal.clock === remoteUpdated ? state.syncJournal.revision : null;
      var localData = PMS.store.data;
      var localUpdated = localData.meta && localData.meta.updatedAt;
      var localEmpty = USER_COLS.every(function (c) { return !Array.isArray(localData[c]) || localData[c].length === 0; });
      if (mode !== "replace" && mode !== "merge") {
        // automatic pull: apply when the remote is newer, or whenever this
        // device has no real content yet (fresh browser) so it adopts the
        // shared dataset regardless of clocks. An empty local store must never
        // be treated as "ahead" of a populated cloud.
        if (!remoteUpdated) return null;
        if (!localEmpty && localUpdated && remoteUpdated === localUpdated
          && (!pulledJournal || pulledJournal === journalRevision) && !lastPullError && !Object.keys(unavailableCollections).length) return null;
      }
      var delta = mode !== "merge" && mode !== "replace" && identity().role !== "member"
        && !lastPullError && !Object.keys(unavailableCollections).length ? deltaChanges(state) : null;
      var incremental = delta ? readDelta(delta, remoteUpdated) : Promise.resolve(null);
      return incremental.then(function (partial) {
        if (partial) return partial;
        fullPull = true;
        return Promise.all(COLLECTIONS.map(function (cname) {
        if (cname === "subtasks" && identity().role === "member") return Promise.resolve([]);
        if (isRecordCol(cname)) {
          // per-record collection: read every doc. A legacy whole-doc
          // zms_<c>/data (round-3) is re-expanded into its items so existing
          // clouds stay readable until the admin's push migrates them.
          var idn = identity();
          if (idn.role === "member" && cname === "activities") return Promise.resolve([]);
          var queries;
          if (idn.role === "member" && (cname === "tasks" || cname === "meetings")) {
            var field = cname === "tasks" ? "assignees" : "attendees";
            queries = idn.personId ? [recordCol(cname).where(field, "array-contains", idn.personId).get(),
              recordCol(cname).where("createdByPersonId", "==", idn.personId).get()] : [];
            if (idn.cloudUid) queries.push(recordCol(cname).where("createdByCloudUid", "==", idn.cloudUid).get());
          } else queries = [cname === "subtasks" ? optionalSubtasksRead(function () { return recordCol(cname).get(); }) : recordCol(cname).get()];
          return Promise.all(queries).then(function (snapshots) {
            if (cname === "subtasks" && snapshots[0] === null) { omitted.subtasks = true; return null; }
            var seen = {};
            var qs = { forEach: function (fn) { snapshots.forEach(function (snapshot) {
              snapshot.forEach(function (doc) { if (!seen[doc.id]) { seen[doc.id] = true; fn(doc); } });
            }); } };
            var items = [], legacyItems = [];
            qs.forEach(function (ds) {
              if (!ds.exists) return;
              var dd = ds.data() || {};
              if (ds.id === "data" && Array.isArray(dd.items)) {
                dd.items.forEach(function (it) { if (it && it.id) legacyItems.push(it); });
              } else if (ds.id === "data") {
                // empty legacy wrapper: nothing to expand
              } else {
                items.push(dd);
              }
            });
            // Individual records are authoritative. A stale legacy wrapper
            // must never override them merely because its doc sorts later.
            var modernIds = {};
            items.forEach(function (item) { if (item && item.id) modernIds[item.id] = true; });
            return items.concat(legacyItems.filter(function (item) { return !modernIds[item.id]; }));
          });
        }
        return colRef(cname).get().then(function (s) {
          return (s.exists && s.data() && Array.isArray(s.data().items)) ? s.data().items : [];
        });
      })).then(function (snaps) {
        var obj = {
          schemaVersion: PMS.schema.VERSION,
          departments: [], people: [], projects: [], tasks: [], meetings: [],
          taskStatuses: [], projectStatuses: [], priorities: [],
          customFieldDefs: [], savedFilters: [],
          meta: { updatedAt: remoteUpdated }
        };
        snaps.forEach(function (items, i) {
          obj[COLLECTIONS[i]] = items || [];
        });
        if (identity().role !== "member") return obj;
        var tasks = obj.tasks || [];
        if (!tasks.length) return obj;
        return optionalSubtasksRead(function () {
          return Promise.all(tasks.map(function (task) {
            return recordCol("subtasks").where("taskId", "==", task.id).get();
          }));
        }).then(function (snapshots) {
          if (snapshots === null) omitted.subtasks = true;
          else snapshots.forEach(function (qs) { qs.forEach(function (doc) { obj.subtasks.push(doc.data()); }); });
          return obj;
        });
      });
      });
    }).then(function (obj) {
      if (!obj) return false;
      // Capture the RAW remote rows (before merging) so the per-record mirror
      // reflects what the CLOUD holds. Local edits kept by a merge must still
      // look "ahead" on the next push; a mirror built from the merged dataset
      // would swallow them as "unchanged" and they would never upload.
      var rawRemote = PMS.utils.deepClone(obj);
      // Replace is destructive (whole dataset is overwritten by the remote
      // copy). Automatic / merge pulls UNION by id, so a slow device whose
      // pushes failed (e.g. editing before cloud rules were ready) keeps its
      // local additions instead of silently losing them to a newer clock.
      if (mode !== "replace") obj = mergeWithLocal(obj, omitted);
      if (omitted.subtasks) {
        var allowedTasks = (obj.tasks || []).map(function (task) { return task.id; });
        obj.subtasks = PMS.utils.deepClone((PMS.store.data.subtasks || []).filter(function (subtask) {
          return identity().role !== "member" || allowedTasks.indexOf(subtask.taskId) !== -1;
        }));
      }
      // accounts + per-device preferences never come from the cloud
      obj.accountEvents = PMS.utils.deepClone((PMS.store.data && PMS.store.data.accountEvents) || []);
      obj.users = PMS.utils.deepClone((PMS.store.data && PMS.store.data.users) || []);
      obj.settings = PMS.utils.deepClone((PMS.store.data && PMS.store.data.settings) || PMS.schema.defaultData().settings);
      applying = true;
      PMS.store.setData(obj);
      // per-record mirror = the RAWH remote snapshot (a fresh device adopts the
      // cloud as its baseline; a local edit made before/after still differs).
      // Projects/tasks track status fields; append-only collections (activity
      // log) just track which entry ids the cloud already holds.
      COLLECTIONS.forEach(function (cname) {
        if (omitted[cname]) return;
        var map = {};
        (rawRemote[cname] || []).forEach(function (rec) {
          if (rec && rec.id) map[rec.id] = APPEND_COLS.indexOf(cname) === -1 ? recordTrack(cname, rec) : true;
        });
        setMirrorFor(cname, map);
      });
      // accountEvents is a CLOUD-ONLY, admin-read cache: it is not part of
      // COLLECTIONS, so it is neither pushed nor merged here. Keep whatever the
      // local cache already holds instead of letting the wholesale replacement
      // drop it (setData() replaces the store, and this key is not rebuilt
      // from a pull). It is refreshed explicitly by accountEvents().
      if (rawRemote.accountEvents) cacheAccountEvents(rawRemote.accountEvents);
      applying = false;
      lastPulled = Date.now();
      if (fullPull) lastReconciled = lastPulled;
      journalRevision = pulledJournal;
      lastPullError = null;
      if (!hasPendingLocalChanges(PMS.store.data)) lastPushError = null;
      lastError = lastPushError;
      PMS.bus.emit("cloud:state", { pulled: true });
      return true;
    }).catch(function (e) {
      lastError = (e && (e.code || e.message)) || String(e);
      noteQuota(e);
      lastPullError = lastError;
      PMS.bus.emit("cloud:state", { error: e && e.message ? e.message : String(e) });
      return false;
    }).then(function (r) {
      PMS.bus.emit("cloud:inflight", { busy: false, op: "pull" });
      return r;
    });
  }

  // Returns true when `a` is newer than `b`. ISO-8601 timestamps compare
  // lexicographically, so a plain string comparison is correct.
  function isNewer(a, b) {
    if (!a || !b) return false;
    return String(a) > String(b);
  }

  // Per-record collections use the last cloud snapshot for three-way field
  // merges. Overlapping edits and edit/delete conflicts remain local until the
  // user resolves them. Never-uploaded records survive a remote pull.
  // Legacy reference datasets retain their per-item timestamp merge policy.
  function mergeWithLocal(remoteObj, omitted) {
    omitted = omitted || {};
    var merged = PMS.utils.deepClone(PMS.store.data);
    var remoteAt = remoteObj.meta && remoteObj.meta.updatedAt;
    COLLECTIONS.forEach(function (cname) {
      if (omitted[cname]) return;
      var incoming = remoteObj[cname] || [];
      var existing = referenceRows(cname, merged[cname] || []);
      // Per-record collections carry a mirror of every id this device has
      // actually published, so "not in the mirror" means "the cloud has never
      // seen this record". Such a record must never be judged by the
      // remote-clock heuristic below: that heuristic is meant to detect a
      // record a remote writer DELETED, and treating a never-uploaded local
      // record that way destroys work silently (a task a manager created in a
      // pillar they do not manage was lost exactly this way).
      var recMirror = APPEND_COLS.indexOf(cname) === -1 ? mirrorFor(cname) : null;
      incoming.forEach(function (item) {
        var idx = -1;
        for (var i = 0; i < existing.length; i++) {
          if (existing[i].id === item.id) { idx = i; break; }
        }
        if (idx === -1) {
          var deletedBase = recMirror && recMirror[item.id];
          if (deletedBase) {
            var unchanged = deletedBase.snapshot ? mirrorStore.equal(deletedBase.snapshot, item) : deletedBase.updatedAt === item.updatedAt;
            if (!unchanged) throw rememberConflict(cname, item.id, null, item, deletedBase.snapshot,
              new Error("sync-conflict: locally deleted record was edited remotely " + item.id));
            return; // Keep the local deletion pending until its upload.
          }
          existing.push(item); return;
        }
        var baseline = recMirror && recMirror[item.id] && recMirror[item.id].snapshot;
        if (baseline) {
          try { existing[idx] = mirrorStore.mergeRecord(baseline, existing[idx], item); }
          catch (error) { throw rememberConflict(cname, item.id, existing[idx], item, baseline, error); }
        }
        else if (!isNewer(existing[idx].updatedAt, item.updatedAt)) existing[idx] = item;
      });
      if (identity().role === "member" && cname === "activities") {
        var activityMirror = mirrorFor(cname), ownId = identity().user && identity().user.id;
        existing = existing.filter(function (entry) { return (entry.actorUid ? entry.actorUid === identity().cloudUid : ownId && entry.actorId === ownId) && !activityMirror[entry.id]; });
      }
      merged[cname] = existing.filter(function (e) {
        if (APPEND_COLS.indexOf(cname) !== -1) {
          if (identity().isAdmin && (merged.activityDeletedIds || []).indexOf(e.id) !== -1) return false;
          // An unpublished action survives even if its device clock is older.
          return !mirrorFor(cname)[e.id] || incoming.some(function (row) { return row.id === e.id; });
        }
        if (identity().role === "member" && (cname === "tasks" || cname === "meetings" || cname === "subtasks")) {
          return incoming.some(function (row) { return row.id === e.id; });
        }
        if (recMirror) {
          var baseline = recMirror[e.id];
          if (!baseline) return true; // never published -> keep
          if (incoming.some(function (row) { return row.id === e.id; })) return true;
          // Old clients stored only a timestamp/status mirror, without the
          // acknowledged cloud snapshot. Its absence remotely cannot prove a
          // deletion: preserve the local record for explicit reconciliation.
          if (!baseline.snapshot) throw rememberConflict(cname, e.id, e, null, null,
            new Error("sync-conflict: legacy mirror cannot verify remote deletion " + e.id));
          var changed = baseline.snapshot ? !mirrorStore.equal(baseline.snapshot, e) : baseline.updatedAt !== e.updatedAt;
          if (changed) throw rememberConflict(cname, e.id, e, null, baseline.snapshot,
            new Error("sync-conflict: locally edited record was deleted remotely " + e.id));
          return false;
        }
        if (!(remoteAt && e.updatedAt && String(e.updatedAt) <= String(remoteAt))) return true;
        return incoming.some(function (r) { return r.id === e.id; });
      });
    });
    merged.meta = { updatedAt: remoteObj.meta.updatedAt };
    return merged;
  }

  /* ---------------- wiring ---------------- */
  function teardown() {
    if (timer) { clearInterval(timer); timer = null; }
    if (unsubChanged) { unsubChanged(); unsubChanged = null; }
    if (unsubSaved) { unsubSaved(); unsubSaved = null; }
    if (onFocus) { window.removeEventListener("focus", onFocus); onFocus = null; }
    if (onVisibility) { document.removeEventListener("visibilitychange", onVisibility); onVisibility = null; }
    clearTimeout(debounce);
    debounce = null;
    if (onBeforeUnload) { window.removeEventListener("beforeunload", onBeforeUnload); onBeforeUnload = null; }
    if (onPageHide) { window.removeEventListener("pagehide", onPageHide); onPageHide = null; }
    if (window.firebase && window.firebase.apps) {
      var app = window.firebase.apps.find(function (a) { return a.name === APP_NAME; });
      if (app) { try { app.delete(); } catch (e) {} }
    }
    firestore = null;
    journalRevision = null; recentState = null;
  }
  function onChange() {
    if (applying || !enabled) return;
    // A lone, deliberate action (a click, a drag, a save) uploads right away
    // rather than waiting out the debounce. Only a burst of edits - typing in
    // a field, ticking several checklist boxes - waits, so those still land as
    // one write instead of one write per keystroke.
    if (!debounce && Date.now() - lastPushAt >= PUSH_SETTLE) {
      push();
      return;
    }
    clearTimeout(debounce);
    debounce = setTimeout(function () { debounce = null; push(); }, PUSH_DEBOUNCE);
  }

  function tick() {
    if (!enabled || applying || polling || document.hidden || quotaBlocked()) return;
    if (!PMS.store.initialized) return;
    var t = Date.now();
    if (t - lastPulled < COOLDOWN) return;
    lastPulled = t;
    polling = true;
    return pull(t - lastReconciled >= RECONCILE_INTERVAL ? "merge" : undefined).then(function (changed) {
      if (changed && PMS.router && PMS.router.handle) PMS.router.handle();
      // A successful read does not upload pending edits. Retry them even when
      // the shared clock matches, without waiting for another user action.
      return pushIfLocalIsAhead();
    }).catch(function () {}).finally(function () { polling = false; });
  }

  function startPoller() {
    if (timer) clearInterval(timer);
    timer = setInterval(tick, INTERVAL);
    onFocus = tick;
    onVisibility = function () { if (!document.hidden) tick(); };
    window.addEventListener("focus", onFocus);
    document.addEventListener("visibilitychange", onVisibility);
    unsubSaved = PMS.bus.on("save:done", function () { setTimeout(tick, 1500); });
  }

  function attachAutosave() {
    unsubChanged = PMS.bus.on("store:changed", onChange);
    attachUnloadFlush();
  }

  // Closing or reloading the tab inside the debounce window used to drop the
  // pending upload: the local save is debounced too, so a change made a moment
  // before the tab went away could be lost from BOTH sides. Flush both on the
  // way out. The cloud write may not complete, but it gets the chance, and the
  // next device's poll will pull whatever did land.
  function attachUnloadFlush() {
    if (onBeforeUnload) return;
    onBeforeUnload = function () {
      if (debounce) { clearTimeout(debounce); debounce = null; }
      if (PMS.store.flush) { try { PMS.store.flush(); } catch (e) {} }
      if (enabled && !applying) { try { push(); } catch (e) {} }
    };
    onPageHide = onBeforeUnload;
    window.addEventListener("beforeunload", onBeforeUnload);
    window.addEventListener("pagehide", onPageHide);
  }

  // Push local data only when the cloud is empty or strictly older — so
  // enabling on a fresh device seeds the cloud, but never clobbers newer
  // changes another device already uploaded.
  function canDeleteMirroredRecord(baseline, idn) {
    if (idn.isAdmin) return true;
    if (idn.role !== "manager" || !baseline) return false;
    return !!((idn.personId && baseline.createdByPersonId === idn.personId)
      || (idn.cloudUid && baseline.snapshot && baseline.snapshot.createdByCloudUid === idn.cloudUid));
  }

  function recordChangeIsWritable(cname, record, baseline, local, idn) {
    var full = idn.isAdmin, statusOnly = false;
    if (!full && cname === "meetings") full = idn.role === "manager";
    if (!full && cname === "projects") full = idn.role === "manager" && idn.personId && record.managerId === idn.personId;
    if (!full && (cname === "tasks" || cname === "subtasks")) {
      var parent = cname === "tasks" ? record : (local.tasks || []).find(function (task) { return task.id === record.taskId; });
      if (!parent) return false;
      full = idn.role === "manager" && ((cname === "tasks" && !baseline)
        || (idn.personId && projectManagerOf(local, parent.projectId) === idn.personId));
      statusOnly = !full && !!(idn.personId && (parent.assignees || []).indexOf(idn.personId) !== -1);
    }
    if (!full && !statusOnly) return false;
    if (!baseline) return !!full;
    if (statusOnly) return ["status", "progress", "activity"].some(function (key) {
      return !statusFieldEquals(key, record, baseline.snapshot ? statusTrack(baseline.snapshot) : baseline);
    });
    return baseline.snapshot ? !mirrorStore.equal(baseline.snapshot, record) : baseline.updatedAt !== record.updatedAt;
  }

  function hasPendingLocalChanges(local) {
    if (!local) return false;
    if (pendingClock || (identity().isAdmin && (local.activityDeletedIds || []).length)) return true;
    var hasContent = USER_COLS.some(function (cname) { return (local[cname] || []).length; });
    var idn = identity();
    return COLLECTIONS.some(function (cname) {
      if (unavailableCollections[cname]) return false;
      if (WHOLE_COLS.indexOf(cname) !== -1 && (!hasContent || identity().role === "member")) return false;
      var mirror = mirrorFor(cname), rows = referenceRows(cname, local[cname] || []);
      if (APPEND_COLS.indexOf(cname) === -1 && Object.keys(mirror).some(function (id) {
        if (RECORD_COLS.indexOf(cname) !== -1 && !canDeleteMirroredRecord(mirror[id], idn)) return false;
        return !rows.some(function (record) { return record.id === id; });
      })) return true;
      return rows.some(function (record) {
        var baseline = mirror[record.id];
        if (RECORD_COLS.indexOf(cname) !== -1) return recordChangeIsWritable(cname, record, baseline, local, idn);
        return !baseline || (APPEND_COLS.indexOf(cname) === -1 && (baseline.snapshot ? !mirrorStore.equal(baseline.snapshot, record) : baseline.updatedAt !== record.updatedAt));
      });
    });
  }

  function pushIfLocalIsAhead() {
    if (quotaBlocked()) return Promise.resolve(false);
    var local = PMS.store.data;
    var hasLocal = USER_COLS.concat(APPEND_COLS).some(function (c) { return Array.isArray(local[c]) && local[c].length > 0; });
    if ((local.activityDeletedIds || []).length || pendingClock) hasLocal = true;
    if (RECORD_COLS.some(function (cname) { return Object.keys(mirrorFor(cname)).length > 0; })) hasLocal = true;
    if (!hasLocal) return Promise.resolve(false);
    return waitForSignedIn().then(function (ok) {
      if (!ok) return false;
      // Reconciliation updates the dataset clock, but unpublished rows and
      // offline edits must still upload independently of that shared clock.
      var pending = hasPendingLocalChanges(local);
      if (pending || pendingClock || (local.activityDeletedIds || []).length) return push();
      return canWriteShared().then(function (can) {
        if (!can) return false;
        return (recentState && Date.now() - recentStateAt < 3000 ? Promise.resolve(recentState) : stateRef().get()).then(function (s) {
        if (!s.exists) return hasLocal ? push() : false;
        var d = s.data() || {};
        // a cloud whose last push carried no real data (hasData:false) is hollow —
        // repopulate it from this device when it actually has content
        if (d.hasData === false) return hasLocal ? push() : false;
        var remote = d.updatedAt;
        if (!remote) return hasLocal ? push() : false;
        var localAt = local.meta && local.meta.updatedAt;
        if (localAt && remote < localAt) return hasLocal ? push() : false;
        return false;
      });
    });
    });
  }

  /* ---------------- API ---------------- */
  function enable(cfg) {
    if (cfg && cfg.projectId) saveConfig(cfg);
    var c = config();
    if (!c || !c.projectId) return Promise.reject(new Error("bad-config"));
    if (PAGE_ID === null) PAGE_ID = PMS.ids.uuid();
    return loadSDK().then(function () {
      return ensureReady().then(function () {
        return waitForSignedIn().then(function (ok) {
          if (!ok || quotaBlocked()) return null; // skip probes during quota cooldown
          return probeRef().get(); // connectivity check (doc may not exist)
        });
      });
    }).then(function () {
      enabled = true;
      attachAutosave();
      startPoller();
      // pull the shared state immediately, then seed it with local data when
      // the cloud is empty or older than this device
      return pull("merge").then(function () {
        return pushIfLocalIsAhead();
      });
    }).then(function () {
      PMS.bus.emit("cloud:state", { enabled: true, connected: true });
      return true;
    }).catch(function (e) {
      enabled = false;
      teardown();
      PMS.bus.emit("cloud:state", { error: e && e.message ? e.message : String(e) });
      return Promise.reject(e);
    });
  }

  function disable() {
    enabled = false;
    teardown();
    PMS.bus.emit("cloud:state", { disabled: true, enabled: false });
    return Promise.resolve();
  }

  // Called after login on every load: resurrects the saved connection and
  // pulls any newer remote data without blocking the UI.
  function boot() {
    if (!isConfigured()) return Promise.resolve(false);
    if (PAGE_ID === null) PAGE_ID = PMS.ids.uuid();
    PMS.bus.emit("cloud:inflight", { busy: true, op: "boot" });
    return loadSDK().then(function () {
      return ensureReady();
    }).then(function () {
      enabled = true;
      attachAutosave();
      startPoller();
      // wait for the (possibly still-restoring) Firebase Auth session; when
      // nobody is signed in yet the pull is skipped quietly instead of being
      // rejected by the rules as "Missing or insufficient permissions".
      return waitForSignedIn().then(function (ok) {
        if (!ok) return false;
        // Reconcile all collections once on startup, even if a previous
        // partial write left the shared clock unchanged.
        return pull("merge");
      });
    }).then(function (changed) {
      // seed the cloud with this device's data when it is empty or older, so
      // other devices can pull a real dataset from the very first load
      return pushIfLocalIsAhead().then(function (pushed) {
        return !!(changed || pushed);
      });
    }).then(function (synced) {
      if (synced && PMS.toast) PMS.toast.show(PMS.i18n.t("cloud.synced"), "success");
      if (synced && PMS.router && PMS.router.handle) PMS.router.handle();
      PMS.bus.emit("cloud:state", { booted: true });
      PMS.bus.emit("cloud:inflight", { busy: false, op: "boot" });
      return synced;
    }).catch(function (e) {
      // Diagnostics for the "Missing or insufficient permissions" case: report
      // the signed-in Firebase uid so we can verify it matches a profile doc
      // in zms_auth_users. Captured BEFORE teardown() which deletes the app.
      var diagUid = null, diagEmail = null;
      try {
        if (window.firebase && window.firebase.apps) {
          var app = window.firebase.apps.find(function (a) { return a.name === APP_NAME; });
          if (app) {
            var cu = window.firebase.auth(app).currentUser;
            diagUid = cu && cu.uid; diagEmail = cu && cu.email;
          }
        }
      } catch (diagErr) { console.warn("[cloudsync] boot diagnostics unavailable", diagErr); }
      if (diagUid) {
        ensureReady().then(function () {
          return cloudUserRef(diagUid).get();
        }).then(function (s) {
          console.warn("[cloudsync] probe OWN zms_auth_users ->", s.exists ? "DOC FOUND" : "DOC MISSING", s.exists ? s.data() : "(read allowed, but doc does not exist)");
          return stateRef().get();
        }).then(function () {
          console.warn("[cloudsync] probe zms_meta/state -> allowed");
        }).catch(function (pe) {
          console.warn("[cloudsync] probe DENIED:", pe && pe.message ? pe.message : String(pe));
        }).then(function () {
          // granular matrix: which rule-paths deny? bootstrap uses a trivial
          // rule (request.auth != null); probe + meta use isActiveUser; the
          // datasets use isTeamMember && isActiveUser. This separates a broken
          // isActiveUser/exists() from a broken signupCanRead.
          var probes = [
            ["zms_diag/auth (request.auth != null)", function () { return docRef("zms_diag/auth"); }],
            ["zms_diag/get (literal get() role==admin)", function () { return docRef("zms_diag/get"); }],
            ["zms_diag/exists (literal exists())", function () { return docRef("zms_diag/exists"); }],
            ["zms_diag/active (literal get().data.active != false)", function () { return docRef("zms_diag/active"); }],
            ["zms_diag/activeNeg (!(get().data.active == false))", function () { return docRef("zms_diag/activeNeg"); }],
            ["zms_diag/activeIn (guard with 'active' in)", function () { return docRef("zms_diag/activeIn"); }],
            ["zms_diag/hasrole (hasRole call)", function () { return docRef("zms_diag/hasrole"); }],
            ["zms_auth/bootstrap (signupCanRead)", bootRef],
            ["zms_meta/probe (isActiveUser)", probeRef],
            ["zms_meta/state (isActiveUser)", stateRef],
            ["zms_tasks/<id> (record collection list)", function () { return recordCol("tasks").get(); }]
          ];
          ensureReady().then(function () {
            return probes.reduce(function (chain, p) {
              return chain.then(function () {
                return p[1]().get();
              }).then(function () {
                console.warn("[cloudsync] probe", p[0], "-> allowed");
              }).catch(function (pe) {
                console.warn("[cloudsync] probe", p[0], "-> DENIED:", pe && pe.message ? pe.message : String(pe));
              });
            }, Promise.resolve());
          }).then(function () {
            enabled = false;
            teardown();
            if (PMS.toast) PMS.toast.show(PMS.i18n.t("cloud.bootFailed"), "error");
            console.error("[cloudsync] boot failed", e);
            PMS.bus.emit("cloud:inflight", { busy: false, op: "boot" });
            return false;
          });
        });
        return; // handled async above
      }
      enabled = false;
      teardown();
      if (PMS.toast) PMS.toast.show(PMS.i18n.t("cloud.bootFailed"), "error");
      console.error("[cloudsync] boot failed", e);
      console.warn("[cloudsync] boot diagnostics uid=", diagUid, "email=", diagEmail);
      PMS.bus.emit("cloud:inflight", { busy: false, op: "boot" });
      return false;
    });
  }

  PMS.cloudsync = {
    conflicts: listConflicts,
    resolveConflict: resolveConflict,
    enable: enable,
    disable: disable,
    boot: boot,
    push: push,
    dataReplaced: dataReplaced,
    pull: pull,
    accountEvents: accountEvents,
    saveBackup: saveBackup,
    listBackups: listBackups,
    loadBackup: loadBackup,
    deleteBackup: deleteBackup,
    trimBackups: trimBackups,
    status: status,
    config: config,
    saveConfig: saveConfig,
    clearConfig: clearConfig,
    embedded: embedded,
    isConfigured: isConfigured,
    isEnabled: isEnabled,
    auth: authx,
    hasCloudAdmin: hasCloudAdmin,
    canWriteShared: canWriteShared,
    signUpWithPassword: signUpWithPassword,
    signInWithPassword: signInWithPassword,
    signOut: signOut,
    resetPassword: resetPassword,
    setCloudRole: setCloudRole,
    setCloudPersonId: setCloudPersonId,
    setCloudEmail: setCloudEmail,
    createMemberAccount: createMemberAccount,
    setCloudActive: setCloudActive,
    deleteCloudAccount: deleteCloudAccount,
    // Backend (Cloud Functions) availability memo: true after any callable
    // succeeds, false after one fails as unavailable, null while unknown.
    backendAvailable: function () { return functionsReady; },
    authErrorMessage: authErrorMessage
  };
  // ZMS-RT-03: test-only helpers are reachable only under the test harness
  // (window.__ZMS_TEST__ is set by tests/, never by a real browser) so
  // window.PMS.cloudsync carries no internal bridge/test surface in the app.
  if (typeof window !== "undefined" && window.__ZMS_TEST__) {
    PMS.cloudsync._mergeForTest = mergeWithLocal;
    PMS.cloudsync._resolveSignupRoleForTest = resolveSignupRole;
    PMS.cloudsync._getMirrorForTest = mirrorFor;
    PMS.cloudsync._setMirrorForTest = setMirrorFor;
  }
})(window.PMS);
