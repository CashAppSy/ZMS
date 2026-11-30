const statusPath = "/_zms/maintenance";
const noCache = { "Cache-Control": "no-store" };

function escapeHtml(text) {
  const entities = { "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" };
  return text.replace(/[&<>"']/g, character => entities[character]);
}

function maintenancePage(message) {
  const details = message
    ? '<p class="message" dir="auto">' + escapeHtml(message) + '</p>'
    : '<p dir="rtl">يرجى المحاولة مرة أخرى لاحقًا.</p><p>Please try again later.</p>';
  return `<!doctype html>
<html lang="ar" dir="rtl">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="robots" content="noindex, nofollow">
<title>الموقع تحت الصيانة · ZMS</title>
<style>
  * { box-sizing: border-box; }
  body { margin: 0; min-height: 100vh; display: grid; place-items: center; padding: 20px;
    background: #f1f6f7; color: #142629; font: 1rem/1.6 system-ui, sans-serif; }
  main { width: min(100%, 36rem); padding: clamp(1.5rem, 5vw, 3rem); background: white;
    border: 1px solid #c7dcde; border-radius: 1rem; }
  h1 { margin-block: 0.5rem; line-height: 1.3; }
  .message { white-space: pre-wrap; overflow-wrap: anywhere; }
  a { display: inline-block; margin-top: .5rem; color: #065c65; font-weight: 700; }
</style>
</head>
<body><main>
<strong lang="en" dir="ltr">ZMS · Digital Program</strong>
<h1>الموقع تحت الصيانة حاليًا</h1>
<p lang="en" dir="ltr">The site is under maintenance.</p>
${details}
<a href="/">إعادة المحاولة · Retry</a>
</main></body>
</html>`;
}

export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    const active = String(env.ZMS_MAINTENANCE || "").trim().toLowerCase() === "true";
    const message = active ? String(env.ZMS_MAINTENANCE_MESSAGE || "").trim().slice(0, 2000) : "";
    if (url.pathname === statusPath) {
      const headers = { ...noCache, Vary: "Origin" };
      if (request.headers.get("Origin") === "https://cashappsy.github.io") {
        headers["Access-Control-Allow-Origin"] = "https://cashappsy.github.io";
      }
      return Response.json({ active, message }, { headers });
    }
    if (!active) return env.ASSETS.fetch(request);
    return new Response(request.method === "HEAD" ? null : maintenancePage(message), {
      status: 503,
      headers: { ...noCache, "Content-Type": "text/html; charset=utf-8", "X-Robots-Tag": "noindex" }
    });
  }
};
