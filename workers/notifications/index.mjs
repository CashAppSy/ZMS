import { googleAccessToken, googleClients } from "./google.mjs";
import engine from "../../functions/dependency-engine.js";

const checkpointPath = "zms_notification_worker/checkpoint";

function stable(value) {
  if (Array.isArray(value)) return value.map(stable);
  if (value && typeof value === "object") return Object.fromEntries(Object.keys(value).sort().map(key => [key, stable(value[key])]));
  return value;
}

async function digest(value) {
  const bytes = new TextEncoder().encode(JSON.stringify(stable(value)));
  return Array.from(new Uint8Array(await crypto.subtle.digest("SHA-256", bytes)), byte => byte.toString(16).padStart(2, "0")).join("");
}

function taskSummary(task) {
  const { title, status, dueDate, projectId, assignees, createdByCloudUid, createdByPersonId } = task;
  return { title: title || "", status: status || "todo", dueDate: dueDate || "", projectId: projectId || "",
    assignees: Array.isArray(assignees) ? assignees : [], createdByCloudUid: createdByCloudUid || "", createdByPersonId: createdByPersonId || "" };
}

function scanChanges(workspace, baseline) {
  const journal = workspace?.syncJournal;
  if (!baseline || !journal?.revision || journal.clock !== workspace.updatedAt || !Array.isArray(journal.batches)) return null;
  let revision = baseline;
  const changes = { tasks: new Set(), subtasks: new Set(), taskStatuses: new Set() };
  for (const batch of journal.batches) {
    if (batch?.previous !== revision) continue;
    if (typeof batch.revision !== "string" || !batch.changes) return null;
    revision = batch.revision;
    for (const [collection, ids] of Object.entries(changes)) {
      if (!(collection in batch.changes)) continue;
      const touched = batch.changes[collection];
      if (!Array.isArray(touched) || touched.some(id => typeof id !== "string" || !id || id.includes("/"))) return null;
      touched.forEach(id => ids.add(id));
    }
  }
  if (revision !== journal.revision || changes.tasks.has("data") || changes.subtasks.has("data") ||
      changes.tasks.size + changes.subtasks.size > 200) return null;
  return changes;
}

async function updateRows(db, collection, rows, ids) {
  if (!ids.size) return rows;
  const changed = await db.getMany([...ids].map(id => collection + "/" + id));
  return rows.filter(row => !ids.has(row.id)).concat(changed);
}

export async function cycle(db, now) {
  const [prior, workspace] = await Promise.all([db.get(checkpointPath), db.get("zms_meta/state")]);
  const today = now.toISOString().slice(0, 10);
  const revision = workspace?.updateTime;
  // Recheck at the UTC date boundary for deadlines. A periodic full scan
  // also covers older clients whose task write did not publish the clock.
  if (revision && prior?.scan?.revision === revision && prior.scan.day === today &&
      now.getTime() - prior.scan.fullAt < 6 * 60 * 60 * 1000) return;

  const changes = now.getTime() - (prior?.scan?.fullAt || 0) < 6 * 60 * 60 * 1000
    ? scanChanges(workspace, prior.scan.journal) : null;
  const baseline = changes && prior.snapshot ? JSON.parse(prior.snapshot) : null;
  const [tasks, subtasks, taskStatuses] = baseline ? await Promise.all([
    updateRows(db, "zms_tasks", baseline.tasks, changes.tasks),
    updateRows(db, "zms_subtasks", baseline.subtasks, changes.subtasks),
    changes.taskStatuses.size ? db.get("zms_taskStatuses/data").then(row => row?.items || []) : baseline.taskStatuses
  ]) : await Promise.all([
    db.list("zms_tasks"), db.list("zms_subtasks"), db.get("zms_taskStatuses/data").then(row => row?.items || [])
  ]);
  const data = { tasks, subtasks, taskStatuses };
  const previous = new Map(prior ? JSON.parse(prior.state) : []);
  const current = new Map();
  const events = [];
  for (const task of tasks) {
    const old = previous.get(task.id);
    const summary = { ...taskSummary(task),
      blocked: !!task.dependencies?.length && engine.dependencies.isBlocked(data, task) };
    current.set(task.id, summary);
    if (old?.blocked && !summary.blocked && !engine.dependencies.isTaskDone(data, task)) {
      events.push([task.id, summary, "unblocked", prior.updateTime]);
    }
    if (summary.dueDate && summary.dueDate < today && !engine.dependencies.isTaskDone(data, task)) {
      // Once per deadline. Revisit when the due date changes, or a completed task reopens.
      if (!old || old.dueDate !== summary.dueDate || old.status === "done" || !old.overdue) {
        events.push([task.id, summary, "overdue", summary.dueDate]);
      }
      summary.overdue = true;
    }
  }
  const state = JSON.stringify([...current]);
  if (new TextEncoder().encode(state).byteLength > 900000) throw new Error("Notification checkpoint exceeds supported size");

  await deliver(db, now, events);

  const snapshot = JSON.stringify(data);
  const canKeepSnapshot = new TextEncoder().encode(state + snapshot).byteLength <= 900000;
  await db.checkpoint(checkpointPath, prior, state, {
    revision: revision || "", journal: workspace?.syncJournal?.revision || "",
    day: today, fullAt: baseline ? prior.scan.fullAt : now.getTime()
  }, canKeepSnapshot ? snapshot : "");
}

async function deliver(db, now, events) {
  if (!events.length) return;
  const tasks = events.map(([, task]) => task);
  const unique = values => [...new Set(values.filter(Boolean))];
  const projectIds = unique(tasks.map(task => task.projectId));
  const projects = await db.getMany(projectIds.map(id => "zms_projects/" + id));
  const managers = new Map(projects.map(project => [project.id, project.managerId]));
  const people = unique(tasks.flatMap(task => [...task.assignees, task.createdByPersonId, managers.get(task.projectId)]));
  const authors = unique(tasks.map(task => task.createdByCloudUid));
  // A batch touching many people can be cheaper as a single collection read
  // and must leave room for delivery within the Free Worker request limit.
  const users = people.length > 120 ? await db.list("zms_auth_users") :
    [...new Map((await Promise.all([
      db.getMany(authors.map(uid => "zms_auth_users/" + uid)),
      db.matching("zms_auth_users", "personId", people)
    ])).flat().map(user => [user.id, user])).values()];
  const items = [];
  for (const [taskId, task, kind, revision, occurredAt] of events) {
    const manager = managers.get(task.projectId);
    const key = await digest([taskId, kind, revision]);
    for (const user of users) {
      if (user.active === false) continue;
      const person = user.personId;
      const author = task.createdByCloudUid === user.id || (person && task.createdByPersonId === person);
      const assignee = person && task.assignees.includes(person);
      const owner = person && person === manager && ["admin", "manager"].includes(user.role);
      if (!author && !assignee && !owner) continue;
      items.push({
        uid: user.id, key,
        path: "zms_notification_inboxes/" + user.id + "/items/" + key,
        value: { kind, taskId, title: task.title, read: false, createdAt: occurredAt || now.toISOString(),
          ...(kind === "statusChanged" ? { status: task.status } : {}) }
      });
    }
  }
  const created = await db.createInboxItems(items);
  const newestByUser = new Map(created.map(item => [item.uid, item.key]));
  const uids = [...newestByUser.keys()];
  const targets = uids.length > 120
    ? (await db.list("zms_notification_devices")).filter(device => newestByUser.has(device.uid))
    : await db.matching("zms_notification_devices", "uid", uids);
  // One device signal covers all inbox items for that user in a scan.
  // The small cap leaves room under the free per-invocation subrequest limit.
  for (const device of targets.slice(0, 12)) {
    try {
      if (await db.push(device.id, newestByUser.get(device.uid)) === false) await db.removeDevice(device);
    } catch (error) {
      console.warn("Optional device delivery failed:", error.message);
    }
  }
  if (targets.length > 12) console.warn("Device delivery limit reached; all inbox items were kept.");
}

export async function processEvents(db, now) {
  const rows = await db.pendingEvents();
  const seen = new Set();
  const events = [];
  for (const event of rows) {
    const identity = JSON.stringify([event.taskId, event.kind, event.createdAt]);
    if (seen.has(identity)) continue;
    seen.add(identity);
    events.push([event.taskId, taskSummary(event.task), event.kind, event.createdAt, event.createdAt]);
  }
  await deliver(db, now, events);
  await db.acknowledgeEvents(rows);
}

export default {
  async scheduled(controller, env) {
    const token = await googleAccessToken(env);
    const db = googleClients(env.FIREBASE_PROJECT_ID, token);
    const now = new Date(controller.scheduledTime);
    await processEvents(db, now);
    if (now.getUTCMinutes() === 0) await cycle(db, now);
  }
};
