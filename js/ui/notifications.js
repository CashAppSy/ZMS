(function (PMS) {
  "use strict";

  var h = PMS.dom.h;
  var t = function (key) { return PMS.i18n.t("notifications." + key); };

  function available() {
    var user = PMS.auth.currentUser();
    return !!(user && user.cloudUid && PMS.cloudsync.isConfigured());
  }

  var dismissedFor = null;
  var changeInProgress = false;
  var promptCheck = 0;

  function supported() {
    return window.isSecureContext && "Notification" in window &&
      "serviceWorker" in navigator && "PushManager" in window;
  }

  function pushState() {
    if (!supported()) return Promise.resolve("unsupported");
    if (Notification.permission === "denied") return Promise.resolve("denied");
    var user = PMS.auth.currentUser();
    if (Notification.permission !== "granted" || !user || !PMS.cloudsync.inboxPushRegistered(user.cloudUid)) {
      return Promise.resolve("inactive");
    }
    return navigator.serviceWorker.getRegistration(new URL("./", document.baseURI).href).then(function (registration) {
      return registration ? registration.pushManager.getSubscription() : null;
    }).then(function (subscription) { return subscription ? "active" : "inactive"; });
  }

  function enablePush() {
    // Browsers require the permission request to originate in a button click.
    var permissionRequest = Notification.permission === "granted"
      ? Promise.resolve("granted") : Notification.requestPermission();
    return permissionRequest.then(function (permission) {
      if (permission !== "granted") return false;
      return PMS.cloudsync.enableInboxPush().then(function () { return true; });
    });
  }

  function pushFailure(error) {
    if (error && (error.code === "permission-denied" || error.code === "firestore/permission-denied")) return "deviceRegistrationDenied";
    if (error && error.message === "push-installation-auth") return "deviceInstallationAuthFailed";
    if (error && error.message === "push-worker-not-ready") return "pushWorkerNotReady";
    return Notification.permission === "granted" ? "deviceRegistrationFailed" : "pushError";
  }

  function settings() {
    var section = h("div.stack.notification-preferences");
    var status = h("p.u-muted", { attrs: { role: "status" } });
    var enable = action("enablePush", enablePush);
    var disable = action("disablePush", PMS.cloudsync.disableInboxPush);
    var actions = h("div.toolbar", [enable, disable]);
    section.appendChild(h("strong", { text: t("deviceSettings") }));
    section.appendChild(status);
    section.appendChild(actions);

    function action(label, handler) {
      return h("button.btn.btn-sm", { type: "button", disabled: true, text: t(label), on: { click: function () {
        if (changeInProgress) return;
        changeInProgress = true;
        enable.disabled = disable.disabled = true;
        status.textContent = t("loading");
        handler().then(function () {
          changeInProgress = false;
          if (label === "disablePush") dismissedFor = PMS.auth.currentUser()?.cloudUid;
          check();
          refreshPrompt();
        }, function (error) {
          changeInProgress = false;
          enable.disabled = disable.disabled = false;
          if (label === "enablePush") enable.textContent = t(Notification.permission === "granted" ? "finishRegistration" : "enablePush");
          status.textContent = t(label === "enablePush" ? pushFailure(error) : "pushError");
        });
      } } });
    }

    function check() {
      return pushState().then(function (state) {
        status.textContent = t(state === "unsupported" ? "unsupported" : state === "denied" ? "permissionBlocked"
          : state === "active" ? "deviceActive"
          : Notification.permission === "granted" ? "permissionGrantedNeedsRegistration" : "deviceInactive");
        enable.textContent = t(state === "inactive" && Notification.permission === "granted" ? "finishRegistration" : "enablePush");
        enable.disabled = changeInProgress || state === "unsupported" || state === "denied" || state === "active";
        disable.disabled = changeInProgress || !supported() ||
          (Notification.permission !== "granted" && !PMS.cloudsync.inboxPushRegistered(PMS.auth.currentUser()?.cloudUid));
      }).catch(function () { status.textContent = t("pushError"); });
    }

    check();
    return section;
  }

  function refreshPrompt() {
    var host = document.getElementById("notification-prompt");
    if (!host || changeInProgress) return;
    var request = ++promptCheck;
    var user = PMS.auth.currentUser();
    if (!available() || dismissedFor === user.cloudUid || !supported()) {
      host.replaceChildren();
      host.hidden = true;
      return;
    }
    pushState().then(function (state) {
      if (request !== promptCheck || !host.isConnected ||
          PMS.auth.currentUser()?.cloudUid !== user.cloudUid || dismissedFor === user.cloudUid) return;
      host.hidden = state === "active" || state === "unsupported";
      host.replaceChildren();
      if (host.hidden) return;
      var granted = Notification.permission === "granted";
      var status = h("span", { text: t(state === "denied" ? "permissionBlocked"
        : granted ? "permissionGrantedNeedsRegistration" : "enablePrompt"), attrs: { role: "status" } });
      host.appendChild(status);
      if (state !== "denied") host.appendChild(h("button.btn.btn-sm.btn-primary", {
        type: "button", text: t(granted ? "finishRegistration" : "enablePush"), on: { click: function (event) {
          if (changeInProgress) return;
          var button = event.currentTarget;
          button.disabled = changeInProgress = true;
          status.textContent = t("registeringDevice");
          enablePush().then(function (enabled) {
            changeInProgress = false;
            if (!enabled && Notification.permission === "default") {
              dismissedFor = user.cloudUid;
              host.hidden = true;
            } else refreshPrompt();
          }, function (error) {
            changeInProgress = false;
            button.disabled = false;
            button.textContent = t(Notification.permission === "granted" ? "finishRegistration" : "enablePush");
            status.textContent = t(pushFailure(error));
          });
        } }
      }));
      host.appendChild(h("button.btn.btn-sm", { type: "button", text: t("dismissPrompt"), on: { click: function () {
        dismissedFor = user.cloudUid;
        host.hidden = true;
      } } }));
    }).catch(function () { if (request === promptCheck) host.hidden = true; });
  }

  window.addEventListener("focus", refreshPrompt);
  document.addEventListener("visibilitychange", function () {
    if (!document.hidden) refreshPrompt();
  });
  PMS.bus.on("auth:logout", function () {
    dismissedFor = null;
    refreshPrompt();
  });

  function button() {
    return h("button.btn.btn-sm.btn-icon.notification-inbox", {
      text: "🔔",
      attrs: { type: "button", title: t("title"), "aria-label": t("title") },
      on: { click: open }
    });
  }

  function open() {
    var status = h("p.u-muted", { text: t("loading"), attrs: { role: "status" } });
    var list = h("div.stack.notification-list");
    var controls = h("div.toolbar");
    var stop = null;
    var showing = true;
    var closeOnLogout = PMS.bus.on("auth:logout", function () { PMS.modal.close(); });
    PMS.modal.open({
      title: t("title"),
      content: function () { return h("div.stack", [controls, status, list]); },
      onClose: function () {
        showing = false;
        closeOnLogout();
        if (stop) stop();
      }
    });

    controls.appendChild(settings());

    PMS.cloudsync.inboxAccess().then(function (access) {
      if (!showing) return;
      stop = access.items.orderBy("createdAt", "desc").limit(50).onSnapshot(function (snapshot) {
        status.textContent = snapshot.empty ? t("empty") : "";
        list.replaceChildren();
        snapshot.forEach(function (doc) {
          var item = doc.data();
          var text = h("div", [h("strong", { text: t(item.kind) }), h("div", { text: item.title })]);
          var itemTime = item.createdAt && item.createdAt.toDate();
          if (itemTime) text.appendChild(h("small.u-muted", { text: itemTime.toLocaleString(PMS.i18n.getLang()) }));
          var row = h("article.card.card-body.stack", [text]);
          if (!item.read) row.appendChild(h("button.btn.btn-sm", {
            text: t("markRead"),
            on: { click: function () { doc.ref.update({ read: true }).catch(function () { status.textContent = t("error"); }); } }
          }));
          if (item.kind !== "deleted" && PMS.repos.tasks.get(item.taskId)) row.appendChild(h("button.btn.btn-sm", {
            text: t("openTask"),
            on: { click: function () { PMS.taskDetail.open(item.taskId); } }
          }));
          list.appendChild(row);
        });
      }, function () { status.textContent = t("error"); });
    }).catch(function () { status.textContent = t("error"); });
  }

  PMS.notifications = { available: available, button: button, settings: settings, refreshPrompt: refreshPrompt };
})(window.PMS);
