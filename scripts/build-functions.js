const fs = require("node:fs");
const path = require("node:path");
const root = path.resolve(__dirname, "..");
const files = ["js/services/program-progress.js", "js/services/dependencies.js"];
const scripts = files.map(file => fs.readFileSync(path.join(root, file), "utf8"));
fs.writeFileSync(path.join(root, "functions", "dependency-engine.js"),
  "const window = { PMS: {} };\n" + scripts.join("\n;\n") + "\nmodule.exports = window.PMS;\n");
