const { createHash } = require("node:crypto");
const { isDeepStrictEqual } = require("node:util");

const TASKS = "zms_tasks";
const SUBTASKS = "zms_subtasks";

const records = query => query.docs.map(doc => ({ ...doc.data(), id: doc.id }));
const snapshot = doc => doc.exists ? { ...doc.data(), id: doc.id } : null;
const utcDate = date => date.toISOString().slice(0, 10);
const changed = (before, after) => {
  const internal = new Set(["updatedAt", "syncedAt", "activity"]);
  return !isDeepStrictEqual(
    Object.fromEntries(Object.entries(before).filter(([key]) => !internal.has(key))),
    Object.fromEntries(Object.entries(after).filter(([key]) => !internal.has(key)))
  );
};

module.exports = function notifications(functions, admin, db) {
  async function recipients(task) {
    const assignees = Array.isArray(task.assignees) ? task.assignees : [];
    const ids = new Set([...assignees, task.createdByPersonId].filter(Boolean));
    const direct = task.createdByCloudUid;
    const profiles = db.collection("zms_auth_users");
    const project = task.projectId ? await db.collection("zms_projects").doc(task.projectId).get() : null;
    const manager = project?.data()?.managerId;
    if (manager) ids.add(manager);
    const matches = await Promise.all([...ids].map(personId => profiles.where("personId", "==", personId).get()));
    const users = new Map();
    for (const match of matches) {
      for (const profile of match.docs) {
        const user = profile.data();
        const isConcerned = assignees.includes(user.personId)
          || task.createdByPersonId === user.personId
          || (manager === user.personId && ["admin", "manager"].includes(user.role));
        if (user.active !== false && isConcerned) users.set(profile.id, user);
      }
    }
    if (direct) {
      const profile = await profiles.doc(direct).get();
      if (profile.exists && profile.data().active !== false) users.set(direct, profile.data());
    }
    return [...users.keys()];
  }

  async function push(uid, key) {
    const devices = await db.collection("zms_notification_devices").where("uid", "==", uid).get();
    for (const device of devices.docs) {
      try {
        // Keep task data inside the authenticated inbox, including on locked screens.
        await admin.messaging().send({ token: device.id, data: { kind: "zms-inbox", key } });
      } catch (error) {
        if (error.code === "messaging/registration-token-not-registered" || error.code === "messaging/invalid-registration-token") {
          await db.runTransaction(async tx => {
            const current = await tx.get(device.ref);
            if (current.exists && current.data().uid === uid) tx.delete(device.ref);
          });
        } else {
          console.warn("ZMS push delivery failed:", error.code || "unknown");
        }
      }
    }
  }

  async function notify(task, kind, eventId, details = {}) {
    const ids = await recipients(task);
    const key = createHash("sha256").update(JSON.stringify([eventId, task.id, kind])).digest("hex");
    await Promise.all(ids.map(async uid => {
      const ref = db.collection("zms_notification_inboxes").doc(uid).collection("items").doc(key);
      try {
        await ref.create({
          kind, taskId: task.id, title: task.title || "", read: false,
          createdAt: admin.firestore.FieldValue.serverTimestamp(), ...details
        });
      } catch (error) {
        if (error.code === 6 || error.code === "already-exists") return;
        throw error;
      }
      await push(uid, key).catch(error => console.warn("ZMS push lookup failed:", error.code || "unknown"));
    }));
  }

  async function network() {
    const [tasks, subtasks, statuses] = await Promise.all([
      db.collection(TASKS).get(), db.collection(SUBTASKS).get(), db.doc("zms_taskStatuses/data").get()
    ]);
    return { tasks: records(tasks), subtasks: records(subtasks), taskStatuses: statuses.data()?.items || [] };
  }

  function withRecord(data, collection, id, record) {
    const rows = data[collection].filter(row => row.id !== id);
    return { ...data, [collection]: record ? rows.concat(record) : rows };
  }

  async function notifyUnblocked(collection, change, eventId) {
    const engine = require("./dependency-engine").dependencies;
    const before = snapshot(change.before);
    const after = snapshot(change.after);
    const current = await network();
    const id = (before || after).id;
    const previous = withRecord(current, collection, id, before);
    const next = withRecord(current, collection, id, after);
    const previousTasks = new Map(previous.tasks.map(task => [task.id, task]));
    for (const task of next.tasks) {
      const old = previousTasks.get(task.id);
      if (!old || engine.isTaskDone(next, task) || !engine.predecessors(old).length) continue;
      if (engine.isBlocked(previous, old) && !engine.isBlocked(next, task)) {
        await notify(task, "unblocked", eventId);
      }
    }
  }

  return {
    taskInboxEvents: functions.runWith({ failurePolicy: true }).firestore.document(TASKS + "/{taskId}").onWrite(async (change, context) => {
      const before = snapshot(change.before);
      const after = snapshot(change.after);
      if (!before || !after) {
        await notify(after || before, after ? "added" : "deleted", context.eventId);
      } else if (changed(before, after)) {
        const kind = before.status === after.status ? "updated" : "statusChanged";
        await notify(after, kind, context.eventId, kind === "statusChanged" ? { status: after.status || "" } : {});
      }
      if (!before || !after || before.status !== after.status || !isDeepStrictEqual(before.dependencies, after.dependencies)
          || before.plannedSubtasks !== after.plannedSubtasks || before.parentTaskId !== after.parentTaskId) {
        await notifyUnblocked("tasks", change, context.eventId);
      }
    }),
    subtaskDependencyEvents: functions.runWith({ failurePolicy: true }).firestore.document(SUBTASKS + "/{subtaskId}").onWrite((change, context) => {
      const before = snapshot(change.before);
      const after = snapshot(change.after);
      if (before && after && before.status === after.status && before.taskId === after.taskId) return null;
      return notifyUnblocked("subtasks", change, context.eventId);
    }),
    overdueTaskInboxEvents: functions.pubsub.schedule("every 60 minutes").timeZone("Etc/UTC").onRun(async () => {
      const today = utcDate(new Date());
      const overdue = await db.collection(TASKS).where("dueDate", "<", today).get();
      for (const task of records(overdue)) {
        if (task.dueDate && task.status !== "done") await notify(task, "overdue", task.dueDate);
      }
    })
  };
};
