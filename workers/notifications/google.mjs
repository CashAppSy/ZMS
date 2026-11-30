function base64url(bytes) {
  return btoa(String.fromCharCode(...bytes)).replaceAll("+", "-").replaceAll("/", "_").replace(/=+$/, "");
}

const utf8 = value => new TextEncoder().encode(value);

export async function googleAccessToken(env) {
  if (!env.GOOGLE_SERVICE_ACCOUNT_JSON) throw new Error("Google service account is missing");
  const account = JSON.parse(env.GOOGLE_SERVICE_ACCOUNT_JSON);
  if (account.project_id !== env.FIREBASE_PROJECT_ID || !account.client_email || !account.private_key) {
    throw new Error("Google service account does not match the configured project");
  }
  const now = Math.floor(Date.now() / 1000);
  const endpoint = "https://oauth2.googleapis.com/token";
  const jwt = [
    { alg: "RS256", typ: "JWT" },
    { iss: account.client_email, aud: endpoint, iat: now, exp: now + 3600,
      scope: "https://www.googleapis.com/auth/datastore https://www.googleapis.com/auth/firebase.messaging" }
  ].map(part => base64url(utf8(JSON.stringify(part)))).join(".");
  const pem = account.private_key.replace(/-----[^-]+-----|\s/g, "");
  const key = await crypto.subtle.importKey("pkcs8", Uint8Array.from(atob(pem), c => c.charCodeAt(0)),
    { name: "RSASSA-PKCS1-v1_5", hash: "SHA-256" }, false, ["sign"]);
  const signature = await crypto.subtle.sign("RSASSA-PKCS1-v1_5", key, utf8(jwt));
  const response = await fetch(endpoint, { method: "POST", body: new URLSearchParams({
    grant_type: "urn:ietf:params:oauth:grant-type:jwt-bearer",
    assertion: jwt + "." + base64url(new Uint8Array(signature))
  }) });
  if (!response.ok) throw new Error("Google OAuth failed: HTTP " + response.status);
  return (await response.json()).access_token;
}

export function decode(value) {
  if ("mapValue" in value) return Object.fromEntries(Object.entries(value.mapValue.fields || {}).map(([key, item]) => [key, decode(item)]));
  if ("arrayValue" in value) return (value.arrayValue.values || []).map(decode);
  if ("integerValue" in value) return Number(value.integerValue);
  return Object.values(value)[0];
}

function encode(value) {
  if (value === null) return { nullValue: null };
  if (typeof value === "boolean") return { booleanValue: value };
  if (typeof value === "number") return { doubleValue: value };
  if (typeof value === "string") return { stringValue: value };
  if (Array.isArray(value)) return { arrayValue: { values: value.map(encode) } };
  return { mapValue: { fields: fields(value) } };
}
const fields = value => Object.fromEntries(Object.entries(value).map(([key, item]) => [key, encode(item)]));
const row = doc => ({ ...decode({ mapValue: doc }), id: doc.name.split("/").at(-1), updateTime: doc.updateTime });

export function googleClients(project, token) {
  const base = "https://firestore.googleapis.com/v1/projects/" + project + "/databases/(default)/documents";
  const pathUrl = path => path.split("/").map(encodeURIComponent).join("/");
  async function request(url, options = {}) {
    return fetch(url, { ...options, headers: { Authorization: "Bearer " + token, "Content-Type": "application/json" } });
  }
  async function requireOk(response, operation) {
    if (!response.ok) throw new Error(operation + ": HTTP " + response.status);
    return response.json();
  }
  return {
    async list(collection) {
      const docs = [];
      let next;
      do {
        const params = new URLSearchParams({ pageSize: "300" });
        if (next) params.set("pageToken", next);
        const data = await requireOk(await request(base + "/" + pathUrl(collection) + "?" + params), "Firestore list " + collection);
        docs.push(...(data.documents || []).map(row));
        next = data.nextPageToken;
      } while (next);
      return docs;
    },
    async get(path) {
      const response = await request(base + "/" + pathUrl(path));
      return response.status === 404 ? null : row(await requireOk(response, "Firestore get"));
    },
    async getMany(paths) {
      if (!paths.length) return [];
      const prefix = "projects/" + project + "/databases/(default)/documents/";
      const data = await requireOk(await request(base + ":batchGet", {
        method: "POST", body: JSON.stringify({ documents: paths.map(path => prefix + path) })
      }), "Firestore lookup");
      return data.flatMap(entry => entry.found ? [row(entry.found)] : []);
    },
    async matching(collection, field, values) {
      const matches = [];
      for (let index = 0; index < values.length; index += 30) {
        const data = await requireOk(await request(base + ":runQuery", {
          method: "POST", body: JSON.stringify({ structuredQuery: {
            from: [{ collectionId: collection }],
            where: { fieldFilter: { field: { fieldPath: field }, op: "IN", value: encode(values.slice(index, index + 30)) } }
          } })
        }), "Firestore lookup " + collection);
        matches.push(...data.flatMap(entry => entry.document ? [row(entry.document)] : []));
      }
      return matches;
    },
    async createInboxItems(items) {
      const written = [];
      const resource = "projects/" + project + "/databases/(default)/documents/";
      for (let index = 0; index < items.length; index += 100) {
        const batch = items.slice(index, index + 100);
        const writes = batch.map(({ path, value }) => {
          const { createdAt, ...payload } = value;
          return {
            update: { name: resource + path, fields: { ...fields(payload), createdAt: { timestampValue: createdAt } } },
            currentDocument: { exists: false }
          };
        });
        const result = await requireOk(await request(base + ":batchWrite", {
          method: "POST", body: JSON.stringify({ writes })
        }), "Firestore inbox batch");
        result.status.forEach((status, position) => {
          if (!status.code) written.push(batch[position]);
          else if (status.code !== 6 && status.code !== 9) throw new Error("Inbox write failed: code " + status.code);
        });
      }
      return written;
    },
    async pendingEvents() {
      const params = new URLSearchParams({ pageSize: "100", orderBy: "createdAt" });
      const response = await requireOk(await request(base + "/zms_notification_events?" + params), "Firestore notification queue");
      return (response.documents || []).map(row);
    },
    async acknowledgeEvents(events) {
      if (!events.length) return;
      const resource = "projects/" + project + "/databases/(default)/documents/zms_notification_events/";
      const writes = events.map(event => ({ delete: resource + event.id }));
      await requireOk(await request(base + ":commit", {
        method: "POST", body: JSON.stringify({ writes })
      }), "Firestore acknowledge notification queue");
    },
    async checkpoint(path, previous, state, scan, snapshot) {
      const condition = previous ? { "currentDocument.updateTime": previous.updateTime } : { "currentDocument.exists": "false" };
      await requireOk(await request(base + "/" + pathUrl(path) + "?" + new URLSearchParams(condition), {
        method: "PATCH", body: JSON.stringify({ fields: fields({ state, scan, snapshot }) })
      }), "Firestore checkpoint");
    },
    async push(token, key) {
      const response = await request("https://fcm.googleapis.com/v1/projects/" + project + "/messages:send", {
        method: "POST", body: JSON.stringify({ message: { token, data: { kind: "zms-inbox", key } } })
      });
      if (response.ok) return;
      const body = await response.json();
      const invalid = body.error?.details?.some(detail => detail.errorCode === "UNREGISTERED");
      if (!invalid) throw new Error("FCM delivery failed: HTTP " + response.status);
      return false;
    },
    async removeDevice(device) {
      const condition = new URLSearchParams({ "currentDocument.updateTime": device.updateTime });
      const response = await request(base + "/zms_notification_devices/" + encodeURIComponent(device.id) + "?" + condition, { method: "DELETE" });
      if (![404, 409, 412].includes(response.status) && !response.ok) throw new Error("Device cleanup failed: HTTP " + response.status);
    }
  };
}
