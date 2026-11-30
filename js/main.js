/* ==========================================================================
   main.js - bootstrap. Waits for store init, then either shows the login /
   first-run admin setup, or starts the app shell when a session is valid.
   ========================================================================== */
(function (PMS) {
  "use strict";

  // Any failure between signing in and the first paint used to leave the page
  // blank until a manual refresh. Report it in place instead, and try again
  // once, so the app always ends up usable.
  function fatal(where, err) {
    console.error("[boot] " + where + " failed:", err);
    var host = document.getElementById("view-root") || document.getElementById("auth-root");
    if (!host) return;
    var msg = String((err && err.message) || err);
    var existing = host.querySelector(".boot-error");
    if (existing) existing.querySelector("p").textContent = msg;
    else {
      var box = document.createElement("div");
      box.className = "empty-state boot-error";
      box.innerHTML =
        "<div class='empty-icon'>⚠️</div>" +
        "<h3>" + PMS.utils.escapeHtml(PMS.i18n.t("errors.startFailed")) + "</h3>" +
        "<p></p>";
      box.querySelector("p").textContent = msg;
      var btn = document.createElement("button");
      btn.className = "btn btn-primary";
      btn.textContent = PMS.i18n.t("common.retry");
      btn.addEventListener("click", function () { window.location.reload(); });
      box.appendChild(btn);
      host.appendChild(box);
    }
  }

  function startApp() {
    if (PMS.cloudsync && PMS.cloudsync.requiresCloudConfirmation && PMS.cloudsync.requiresCloudConfirmation()) {
      PMS.app.openWorkspace();
      return;
    }
    try {
      PMS.authUI.hide();
      PMS.app.init();
    } catch (e) {
      fatal("opening the app", e);
      return;
    }
    // resurrect the cloud connection (if previously configured) without
    // blocking the shell; pulls any newer shared data.
    if (PMS.cloudsync && PMS.cloudsync.boot) {
      try {
        var p = PMS.cloudsync.boot();
        if (p && p.catch) p.catch(function (e) { console.error("[boot] cloud boot rejected:", e); });
      } catch (e) { console.error("[boot] cloud boot threw:", e); }
    }
  }

  var githubPages = document.documentElement.dataset.zmsGithubPages === "true";
  var maintenanceEndpoint = githubPages
    ? (document.documentElement.dataset.zmsMaintenance === "true" ? "https://zms-original.pages.dev/_zms/maintenance" : null)
    : "/_zms/maintenance";

  function maintenanceStatus() {
    return fetch(maintenanceEndpoint, { cache: "no-store" }).then(function (response) {
      if (!response.ok || !(response.headers.get("content-type") || "").includes("application/json")) {
        throw new Error("maintenance-status-unavailable");
      }
      return response.json();
    }).then(function (status) {
      if (!status || typeof status.active !== "boolean") throw new Error("maintenance-status-invalid");
      return status;
    });
  }

  function showMaintenance(status) {
    if (PMS.cloudsync && PMS.cloudsync.disable) PMS.cloudsync.disable();
    var h = PMS.dom.h;
    var root = document.getElementById("auth-root");
    document.getElementById("app-shell").style.display = "none";
    root.style.display = "flex";
    root.replaceChildren(h("section.card.card-body.stack", [
      h("h1", { text: status ? "الموقع تحت الصيانة حاليًا · Site under maintenance"
        : "تعذّر التحقق من توفر الموقع · Could not check site availability" }),
      h("p", { text: status && status.message ? status.message : "يرجى المحاولة لاحقًا · Please try again later.", attrs: { dir: "auto" } }),
      h("button.btn.btn-primary", { text: "إعادة المحاولة · Retry", on: { click: function () { window.location.reload(); } } })
    ]));
  }

  function watchMaintenance() {
    if (!maintenanceEndpoint || window.location.protocol !== "https:") return;
    var lastCheck = 0;
    var checking = false;
    function check() {
      if (document.hidden || checking || Date.now() - lastCheck < 60000) return;
      lastCheck = Date.now();
      checking = true;
      maintenanceStatus().then(function (status) {
        if (!status.active) return;
        if (githubPages) {
          window.location.reload();
          return;
        }
        if (PMS.cloudsync && PMS.cloudsync.disable) PMS.cloudsync.disable();
        window.location.replace("/");
      }).catch(function () {}).finally(function () { checking = false; });
    }
    setInterval(check, 2 * 60000);
    window.addEventListener("focus", check);
    document.addEventListener("visibilitychange", check);
  }

  function boot() {
    if (!githubPages || !maintenanceEndpoint) { start(); return; }
    maintenanceStatus().then(function (status) {
      if (status.active) showMaintenance(status);
      else start();
    }).catch(function () { showMaintenance(null); });
  }

  function start() {
    watchMaintenance();
    if (window.isSecureContext && "serviceWorker" in navigator) {
      navigator.serviceWorker.register(new URL("service-worker.js", document.baseURI).href).catch(function (error) {
        console.warn("[pwa] service worker registration failed:", error);
      });
    }
    PMS.store.init().then(function () {
      if (!PMS.auth.configured()) {
        // first run ever: create the admin account first
        PMS.authUI.show(startApp);
      } else if (!PMS.auth.currentUser()) {
        // accounts exist but no valid session -> login
        PMS.authUI.show(startApp);
      } else {
        startApp();
      }
    }).catch(function (err) {
      console.error("Store init failed", err);
      fatal("reading the saved data", err);
    });
  }

  if (document.readyState === "loading") document.addEventListener("DOMContentLoaded", boot);
  else boot();
})(window.PMS);