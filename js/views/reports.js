/* ==========================================================================
   Reports view - runs registered reports, renders tables + charts,
   exports CSV/JSON, printable.
   Route: /reports
   New reports = one PMS.reports.register() call (see report-engine.js).
   ========================================================================== */
(function (PMS) {
  "use strict";

  var h = PMS.dom.h;
  var t = function (k, v) { return PMS.i18n.t(k, v); };

  var weeklyProject = "";

  function render(container) {
    container.innerHTML = "";
    var header = h("div.page-header");
    header.appendChild(h("h1", { text: t("reports.title") }));
    var actions = h("div.actions");
    actions.appendChild(h("button.btn.btn-ghost", { text: t("reports.exportJson"), on: { click: PMS.exportService.exportAllJSON } }));
    actions.appendChild(h("button.btn.btn-ghost", { text: t("common.print"), on: { click: function () { window.print(); } } }));
    header.appendChild(actions);
    container.appendChild(header);

    // the scoped count, not the raw store: a member with no visible task must
    // not be told the database is empty (and must never be offered the seeder)
    if (!PMS.repos.tasks.all().length) {
      var hint = h("div.card", { style: { marginBlockEnd: "16px" } });
      var hintBody = [h("p.u-muted", { text: t("reports.empty") })];
      if (PMS.auth ? PMS.auth.can("data.manage") : true) hintBody.push(h("button.btn.btn-sm", { text: t("settings.seedData"), on: { click: function () { PMS.auth.confirmSensitive(function () { PMS.editors.loadSampleData(); }); } } }));
      hint.appendChild(h("div.card-body", hintBody));
      container.appendChild(hint);
    }

    container.appendChild(weeklyReport(container));

    PMS.reports.all().forEach(function (def) {
      container.appendChild(reportCard(def));
    });
  }

  function weeklyReport(container) {
    var data = PMS.repos.scopedData();
    var today = PMS.utils.todayISO();
    var end = new Date(today + "T12:00:00");
    end.setDate(end.getDate() + 7);
    var endDate = PMS.utils.toISODate(end);
    var project = h("select.select", { attrs: { "aria-label": t("tasks.project") } });
    project.appendChild(h("option", { value: "", text: t("reports.allProjects") }));
    data.projects.forEach(function (item) {
      project.appendChild(h("option", { value: item.id, text: item.name }));
    });
    project.value = weeklyProject;
    if (project.value !== weeklyProject) weeklyProject = "";
    project.addEventListener("change", function () { weeklyProject = project.value; render(container); });

    var groups = [
      { key: "weeklyDone", matches: function (task) { return task.status === "done" && task.dueDate >= today && task.dueDate <= endDate; } },
      { key: "weeklyLate", matches: function (task) { return task.status !== "done" && task.dueDate && task.dueDate < today; } },
      { key: "weeklyBlocked", matches: function (task) { return task.status !== "done" && PMS.dependencies.isBlocked(data, task); } }
    ];
    var tasks = data.tasks.filter(function (task) {
      return !task.parentTaskId && (!weeklyProject || task.projectId === weeklyProject);
    });
    var rows = [];
    var summary = h("dl.weekly-summary");
    groups.forEach(function (group) {
      var matches = tasks.filter(group.matches);
      summary.appendChild(h("div.weekly-summary-metric", [
        h("dt", { text: t("reports." + group.key) }),
        h("dd.weekly-summary-value", { text: String(matches.length) })
      ]));
      matches.forEach(function (task) {
        var pillar = data.projects.find(function (item) { return item.id === task.projectId; });
        rows.push({ category: t("reports." + group.key), task: task.title, project: pillar ? pillar.name : "", due: task.dueDate || "" });
      });
    });
    var exportButton = h("button.btn.btn-sm", { text: t("reports.exportCsv"), on: { click: function () {
      PMS.exportService.downloadCSV("weekly-tasks-" + today + ".csv", rows,
        ["category", "task", "project", "due"],
        { category: t("common.status"), task: t("tasks.title"), project: t("tasks.project"), due: t("tasks.dueDate") });
    } } });
    return h("section.card.report-card", [
      h("div.card-header.weekly-summary-header", [
        h("h2.card-title", { text: t("reports.weeklySummary") }),
        h("div.report-toolbar.weekly-summary-actions", [project, exportButton])
      ]),
      h("div.card-body", [summary])
    ]);
  }

  function reportCard(def) {
    // scoped: report totals must not count records the reader may not see
    var data = PMS.repos.scopedData();
    var result = PMS.reports.generate(def.id, data, {});
    if (!result) return h("div");

    var card = h("div.card.report-card");
    var head = h("div.card-header");
    head.appendChild(h("div.u-grow.report-row-head", [
      h("div.card-title", { text: t(def.titleKey) }),
      h("span.u-muted", { text: t("reports.count") + ": " + result.rows.length })
    ]));
    var toolbar = h("div.report-toolbar");
    toolbar.appendChild(h("button.btn.btn-sm.btn-ghost", { text: t("reports.exportCsv"), on: { click: function () {
      PMS.exportService.downloadCSV(def.id + ".csv", result.rows, result.columns);
    } } }));
    head.appendChild(toolbar);
    card.appendChild(head);

    var body = h("div.card-body");

    // chart
    if (result.chart && result.chart.type === "donut") {
      var d = result.chart;
      var items = d.values.map(function (r) {
        var key = r && r.key !== undefined ? r.key : r[d.label];
        return { label: r[d.label], value: r[d.value], color: d.colorMap ? d.colorMap[key] : PMS.utils.colorForSeed(r[d.label]) };
      });
      var chartRow = h("div.u-flex", [PMS.charts.donut(items, { size: 130, thickness: 22 })]);
      body.appendChild(chartRow);
    }

    // table
    if (result.rows.length) {
      var tbl = h("table.tbl");
      var thead = h("thead");
      var hr = h("tr");
      result.columns.forEach(function (c) { hr.appendChild(h("th", { text: c })); });
      thead.appendChild(hr);
      tbl.appendChild(thead);
      var tbody = h("tbody");
      result.rows.forEach(function (r) {
        var tr = h("tr");
        result.columns.forEach(function (c) {
          var val = r[c];
          if (result.cellTypes && result.cellTypes[c] === "money") val = PMS.utils.money(val, PMS.store.data.settings.currency, PMS.i18n);
          tr.appendChild(h("td", { text: val === undefined || val === null ? "" : String(val) }));
        });
        tbody.appendChild(tr);
      });
      tbl.appendChild(tbody);
      var wrap = h("div.tbl-wrap", [tbl]);
      body.appendChild(wrap);
    } else {
      body.appendChild(h("div.u-muted", { text: t("reports.empty") }));
    }

    card.appendChild(body);
    return card;
  }

  var view = {
    id: "reports",
    path: "/reports",
    titleKey: "nav.reports",
    icon: "📊",
    nav: true,
    render: function (container, params) {
      render(container);
      var off = PMS.bus.on("store:changed", function () { if (PMS.router.current === "/reports") render(container); });
      return function () { off(); };
    }
  };
  PMS.registry.registerView(view);
  PMS.router.register("/reports", "reports");
})(window.PMS);