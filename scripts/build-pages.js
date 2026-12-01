const { createHash } = require("node:crypto");
const fs = require("node:fs");
const path = require("node:path");

const root = path.resolve(__dirname, "..");
const output = path.join(root, "dist");
const github = process.argv.includes("--github");
const staging = fs.mkdtempSync(path.join(root, ".pages-build-"));

try {
  for (const entry of ["index.html", "manifest.webmanifest", "service-worker.js", "offline.html", "assets", "css", "fonts", "js"]) {
    fs.cpSync(path.join(root, entry), path.join(staging, entry), { recursive: true });
  }
  if (github) {
    const status = JSON.parse(fs.readFileSync(path.join(root, "maintenance.json"), "utf8"));
    if (typeof status?.active !== "boolean" || typeof status.message !== "string" || status.message.length > 500) {
      throw new Error("maintenance.json must contain a boolean active and a message of at most 500 characters");
    }
    fs.writeFileSync(path.join(staging, "maintenance.json"), JSON.stringify({ active: status.active, message: status.message }) + "\n");
  } else {
    fs.copyFileSync(path.join(root, "workers/pages/maintenance.mjs"), path.join(staging, "_worker.js"));
    fs.writeFileSync(path.join(staging, "_routes.json"), JSON.stringify({
      version: 1,
      include: ["/*"],
      exclude: ["/assets/*", "/css/*", "/fonts/*", "/js/*", "/manifest.webmanifest", "/offline.html", "/service-worker.js"]
    }, null, 2));
  }
  // The published site uses HTTPS Firebase endpoints. Local development serves the source tree.
  const index = path.join(staging, "index.html");
  const html = fs.readFileSync(index, "utf8");
  const scripts = [...html.matchAll(/<script src="(js\/[^"?]+\.js)(?:\?[^"]*)?"><\/script>/g)];
  if (scripts.length === 0) throw new Error("No application scripts found in index.html");

  // Preserve the dependency order from index.html in a single deferred request.
  const bundle = scripts.map(([, file]) => fs.readFileSync(path.join(root, file), "utf8")).join("\n;\n");
  const version = createHash("sha256").update(bundle).digest("hex").slice(0, 16);
  const bundleName = `js/app-${version}.js`;
  fs.writeFileSync(path.join(staging, bundleName), bundle);

  const webPushKey = process.env.ZMS_WEB_PUSH_KEY || "";
  if (webPushKey && !/^[A-Za-z0-9_-]+$/.test(webPushKey)) throw new Error("Invalid ZMS Web Push public key");
  const runtimeAttributes = [
    github && 'data-zms-github-pages="true"',
    process.env.ZMS_ENABLE_NOTIFICATIONS === "true" && 'data-zms-notification-journal="true"',
    webPushKey && `data-zms-web-push-key="${webPushKey}"`
  ].filter(Boolean).join(" ");
  const configuredHtml = runtimeAttributes ? html.replace("<html ", `<html ${runtimeAttributes} `) : html;
  const hostedHtml = (github
    ? configuredHtml.replace("frame-ancestors 'none'; ", "")
    : configuredHtml).replace(/ http:\/\/(?:localhost|127\.0\.0\.1):(?:8085|9099)\b/g, "");
  const scriptStart = scripts[0].index;
  const lastScript = scripts.at(-1);
  const scriptEnd = lastScript.index + lastScript[0].length;
  const scriptBlock = html.slice(scriptStart, scriptEnd);
  if (scriptBlock.replace(/<!--[\s\S]*?-->|<script src="js\/[^"]+"><\/script>/g, "").trim()) {
    throw new Error("Unexpected markup between application scripts");
  }
  fs.writeFileSync(index, hostedHtml.replace(scriptBlock, `<script defer src="${bundleName}"></script>`));
  fs.rmSync(output, { recursive: true, force: true });
  fs.renameSync(staging, output);
} finally {
  fs.rmSync(staging, { recursive: true, force: true });
}
