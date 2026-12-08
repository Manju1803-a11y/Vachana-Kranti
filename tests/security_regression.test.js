const assert = require("node:assert/strict");
const crypto = require("node:crypto");
const fs = require("node:fs");
const http = require("node:http");
const path = require("node:path");
const { spawn } = require("node:child_process");
const { once } = require("node:events");
const { describe, test } = require("node:test");
const sharp = require("sharp");

const root = path.resolve(__dirname, "..");

async function getFreePort() {
  const srv = http.createServer();
  srv.listen(0, "127.0.0.1");
  await once(srv, "listening");
  const { port } = srv.address();
  await new Promise(r => srv.close(r));
  return port;
}

async function startServer(envOverrides = {}) {
  const port = await getFreePort();
  const env = {
    ...process.env,
    HOST: "127.0.0.1",
    PORT: String(port),
    ADMIN_EMAIL: "admin@epaperhub.com",
    ADMIN_PASSWORD: "SecTestPassword!2026",
    ...envOverrides
  };
  if (!Object.hasOwn(envOverrides, "DATABASE_URL")) delete env.DATABASE_URL;

  const child = spawn(process.execPath, [path.join(root, "server.js")], {
    cwd: root,
    env,
    stdio: ["ignore", "pipe", "pipe"]
  });

  let logs = "";
  child.stdout.on("data", c => { logs += c.toString(); });
  child.stderr.on("data", c => { logs += c.toString(); });

  const baseUrl = `http://127.0.0.1:${port}`;
  for (let i = 0; i < 80; i++) {
    if (child.exitCode !== null) throw new Error(`Server crashed:\n${logs}`);
    try {
      const r = await fetch(`${baseUrl}/api/health`, { signal: AbortSignal.timeout(500) });
      if (r.status === 200 || r.status === 503) return { child, baseUrl, port, logs: () => logs };
    } catch {
      await new Promise(r => setTimeout(r, 50));
    }
  }
  child.kill();
  throw new Error(`Server failed to start:\n${logs}`);
}

async function stopServer(child) {
  if (!child || child.exitCode !== null) return;
  child.kill();
  await Promise.race([once(child, "exit"), new Promise(r => setTimeout(r, 2000))]);
  if (child.exitCode === null) child.kill("SIGKILL");
}

async function loginAdmin(baseUrl, email = "admin@epaperhub.com", password = "SecTestPassword!2026") {
  const res = await fetch(`${baseUrl}/api/auth/login`, {
    method: "POST",
    headers: { Origin: baseUrl, "Content-Type": "application/json" },
    body: JSON.stringify({ email, password })
  });
  assert.equal(res.status, 200);
  const data = await res.json();
  return {
    cookie: res.headers.get("set-cookie").split(";")[0],
    csrfToken: data.csrfToken
  };
}

describe("DEFENSIVE CYBERSECURITY REGRESSION SUITE", () => {

  test("Default-deny authorization protects /api/upload, admin APIs, and admin static bypasses", async () => {
    const srv = await startServer();
    try {
      // Unauthenticated access to sensitive APIs
      for (const [method, endpoint] of [
        ["POST", "/api/upload"],
        ["GET", "/api/bootstrap"],
        ["GET", "/api/dashboard"],
        ["GET", "/api/issues"],
        ["POST", "/api/issues"],
        ["GET", "/api/settings"],
        ["PUT", "/api/settings"],
        ["GET", "/api/theme"],
        ["PUT", "/api/theme"],
        ["GET", "/api/categories"],
        ["GET", "/api/pages"],
        ["GET", "/api/nonexistent-admin-route"]
      ]) {
        const res = await fetch(`${srv.baseUrl}${endpoint}`, { method });
        assert.equal(res.status, 401, `${method} ${endpoint} must require authentication`);
      }

      // Case / double-slash bypass attempts on admin HTML & JS must NOT return 200 admin content
      for (const bypassPath of ["/INDEX.HTML", "/APP.JS", "//index.html", "/ADMIN"]) {
        const res = await fetch(`${srv.baseUrl}${bypassPath}`, { redirect: "manual" });
        assert.ok([302, 403, 404].includes(res.status), `${bypassPath} must not bypass admin gate (got ${res.status})`);
      }

      // Sensitive dotfile & config file exposure checks
      for (const secretPath of ["/.env", "/cookies.txt", "/package.json", "/server.js", "/..%2f.env"]) {
        const res = await fetch(`${srv.baseUrl}${secretPath}`);
        assert.ok([403, 404].includes(res.status), `${secretPath} must never be downloadable`);
      }
    } finally {
      await stopServer(srv.child);
    }
  });

  test("Draft editions and draft media remain strictly private from unauthenticated direct access", async () => {
    const srv = await startServer();
    let draftId = null;
    try {
      const { cookie, csrfToken } = await loginAdmin(srv.baseUrl);
      const pngBuf = await sharp({ create: { width: 80, height: 80, channels: 3, background: { r: 100, g: 120, b: 140 } } }).png().toBuffer();

      const createRes = await fetch(`${srv.baseUrl}/api/issues`, {
        method: "POST",
        headers: { Origin: srv.baseUrl, Cookie: cookie, "X-CSRF-Token": csrfToken, "Content-Type": "application/json" },
        body: JSON.stringify({
          name: "Private Draft Sec Test",
          date: "2026-12-07",
          status: "draft",
          files: [{ name: "secret.png", data: `data:image/png;base64,${pngBuf.toString("base64")}` }]
        })
      });
      assert.equal(createRes.status, 201);
      draftId = (await createRes.json()).issue.id;

      // Anonymous direct access to draft page, API, and raw/optimized media must fail with 404
      assert.equal((await fetch(`${srv.baseUrl}/paper/${draftId}`)).status, 404);
      assert.equal((await fetch(`${srv.baseUrl}/api/reader/${draftId}`)).status, 404);
      assert.equal((await fetch(`${srv.baseUrl}/media/${draftId}/01.png`)).status, 404);
      assert.equal((await fetch(`${srv.baseUrl}/media/${draftId}/optimized/01.webp`)).status, 404);

      // Authenticated admin can still preview draft media
      const adminMedia = await fetch(`${srv.baseUrl}/media/${draftId}/01.png`, { headers: { Cookie: cookie } });
      assert.equal(adminMedia.status, 200);
      await adminMedia.arrayBuffer();
    } finally {
      await stopServer(srv.child);
      if (draftId) {
        const dir = path.join(root, "data", "issues", draftId);
        if (fs.existsSync(dir)) fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
      }
    }
  });

  test("Fail-closed CSRF protection rejects missing, invalid, cross-origin, cross-port, cross-scheme, and forged headers", async () => {
    const srv = await startServer();
    try {
      const { cookie, csrfToken } = await loginAdmin(srv.baseUrl);

      // Missing Origin/Referer rejected on login & state-changing APIs
      const noOriginLogin = await fetch(`${srv.baseUrl}/api/auth/login`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ email: "admin@epaperhub.com", password: "SecTestPassword!2026" })
      });
      assert.equal(noOriginLogin.status, 403);

      const noOriginPut = await fetch(`${srv.baseUrl}/api/settings`, {
        method: "PUT",
        headers: { Cookie: cookie, "Content-Type": "application/json" },
        body: JSON.stringify({ section: "basic", values: { siteName: "Hacked" } })
      });
      assert.equal(noOriginPut.status, 403);

      // Malformed / null / cross-origin / cross-port / cross-scheme Origins rejected
      const badOrigins = [
        "not-a-valid-url",
        "null",
        "https://evil.example",
        `http://127.0.0.1:${srv.port + 1}`,
        `https://127.0.0.1:${srv.port}`,
        "http://localhost:3000"
      ];
      for (const badOrigin of badOrigins) {
        const res = await fetch(`${srv.baseUrl}/api/settings`, {
          method: "PUT",
          headers: { Origin: badOrigin, Cookie: cookie, "X-CSRF-Token": csrfToken, "Content-Type": "application/json" },
          body: JSON.stringify({ section: "basic", values: { siteName: "Hacked" } })
        });
        assert.equal(res.status, 403, `Origin ${badOrigin} must fail closed with 403`);
      }

      // Sec-Fetch-Site: cross-site rejected even with Origin header
      const crossSiteRes = await fetch(`${srv.baseUrl}/api/settings`, {
        method: "PUT",
        headers: { Origin: srv.baseUrl, "Sec-Fetch-Site": "cross-site", Cookie: cookie, "X-CSRF-Token": csrfToken, "Content-Type": "application/json" },
        body: JSON.stringify({ section: "basic", values: { siteName: "Hacked" } })
      });
      assert.equal(crossSiteRes.status, 403);

      // Invalid X-CSRF-Token rejected
      const badCsrfRes = await fetch(`${srv.baseUrl}/api/settings`, {
        method: "PUT",
        headers: { Origin: srv.baseUrl, Cookie: cookie, "X-CSRF-Token": "forged-token", "Content-Type": "application/json" },
        body: JSON.stringify({ section: "basic", values: { siteName: "Hacked" } })
      });
      assert.equal(badCsrfRes.status, 403);

      // Form Content-Type (application/x-www-form-urlencoded) rejected with 415
      const formCtRes = await fetch(`${srv.baseUrl}/api/settings`, {
        method: "PUT",
        headers: { Origin: srv.baseUrl, Cookie: cookie, "X-CSRF-Token": csrfToken, "Content-Type": "application/x-www-form-urlencoded" },
        body: "section=basic"
      });
      assert.equal(formCtRes.status, 415);
    } finally {
      await stopServer(srv.child);
    }
  });

  test("File upload security blocks SVG XSS, spoofed image extensions, corrupt images, and fake PDFs", async () => {
    const srv = await startServer();
    try {
      const { cookie, csrfToken } = await loginAdmin(srv.baseUrl);
      const headers = { Origin: srv.baseUrl, Cookie: cookie, "X-CSRF-Token": csrfToken, "Content-Type": "application/json" };

      // 1. SVG with embedded script must be rejected
      const svgPayload = Buffer.from('<svg xmlns="http://www.w3.org/2000/svg" onload="alert(1)"><script>alert(1)</script></svg>');
      const svgRes = await fetch(`${srv.baseUrl}/api/upload`, {
        method: "POST",
        headers,
        body: JSON.stringify({ name: "xss.svg", data: `data:image/svg+xml;base64,${svgPayload.toString("base64")}` })
      });
      assert.equal(svgRes.status, 400);

      // 2. HTML disguised as PNG must be rejected by sharp verification
      const fakePng = Buffer.from("<html><script>alert(1)</script></html>");
      const spoofRes = await fetch(`${srv.baseUrl}/api/upload`, {
        method: "POST",
        headers,
        body: JSON.stringify({ name: "payload.png", data: `data:image/png;base64,${fakePng.toString("base64")}` })
      });
      assert.equal(spoofRes.status, 400);

      // 3. Disguised JPEG on /api/issues rejected with 400 (no partial folder left behind)
      const issueSpoof = await fetch(`${srv.baseUrl}/api/issues`, {
        method: "POST",
        headers,
        body: JSON.stringify({
          name: "Spoof Test",
          date: "2026-12-07",
          files: [{ name: "evil.jpg", data: `data:image/jpeg;base64,${fakePng.toString("base64")}` }]
        })
      });
      assert.equal(issueSpoof.status, 400);

      // 4. Non-PDF bytes uploaded as .pdf rejected with 400
      const fakePdf = Buffer.from("NOT_A_PDF_HEADER");
      const pdfSpoof = await fetch(`${srv.baseUrl}/api/issues`, {
        method: "POST",
        headers,
        body: JSON.stringify({
          name: "Fake PDF",
          date: "2026-12-07",
          files: [{ name: "doc.pdf", data: `data:application/pdf;base64,${fakePdf.toString("base64")}` }]
        })
      });
      assert.equal(pdfSpoof.status, 400);
    } finally {
      await stopServer(srv.child);
    }
  });

  test("Rate limiting resists X-Forwarded-For IP spoofing and concurrent brute-force bursts", async () => {
    const srv = await startServer();
    try {
      // Fire 6 attempts with changing X-Forwarded-For headers — must NOT bypass rate limiter
      const statuses = [];
      for (let i = 0; i < 6; i++) {
        const res = await fetch(`${srv.baseUrl}/api/auth/login`, {
          method: "POST",
          headers: {
            Origin: srv.baseUrl,
            "Content-Type": "application/json",
            "X-Forwarded-For": `203.0.113.${10 + i}`
          },
          body: JSON.stringify({ email: "admin@epaperhub.com", password: `wrong-${i}` })
        });
        statuses.push(res.status);
      }
      assert.equal(statuses[5], 429, "Rotating X-Forwarded-For must not bypass local/rate limiter");
    } finally {
      await stopServer(srv.child);
    }
  });

  test("Input sanitization blocks unsafe javascript URLs, CSS script injection, and checks security headers & scrypt hash auth", async () => {
    const salt = crypto.randomBytes(16).toString("hex");
    const digest = crypto.scryptSync("HashedPass!2026", Buffer.from(salt, "hex"), 64, { N: 16384, r: 8, p: 1 }).toString("hex");
    const scryptHash = `$scrypt$${salt}$${digest}`;

    const srv = await startServer({
      ADMIN_PASSWORD: "",
      ADMIN_PASSWORD_HASH: scryptHash
    });
    try {
      const { cookie, csrfToken } = await loginAdmin(srv.baseUrl, "admin@epaperhub.com", "HashedPass!2026");
      const headers = { Origin: srv.baseUrl, Cookie: cookie, "X-CSRF-Token": csrfToken, "Content-Type": "application/json" };

      // Check security headers on public and auth endpoints
      const readerPage = await fetch(`${srv.baseUrl}/paper/demo`);
      assert.equal(readerPage.headers.get("x-content-type-options"), "nosniff");
      assert.equal(readerPage.headers.get("x-frame-options"), "DENY");
      assert.match(readerPage.headers.get("content-security-policy"), /frame-ancestors 'none'/);
      assert.ok(readerPage.headers.get("referrer-policy"));

      // Reject unsafe javascript: URL in settings
      const badUrlRes = await fetch(`${srv.baseUrl}/api/settings`, {
        method: "PUT",
        headers,
        body: JSON.stringify({ section: "basic", values: { logoUrl: "javascript:alert(1)" } })
      });
      assert.equal(badUrlRes.status, 400);

      // Reject CSS injection / script tag break-out in additionalCss
      const badCssRes = await fetch(`${srv.baseUrl}/api/theme`, {
        method: "PUT",
        headers,
        body: JSON.stringify({ section: "additionalCss", value: "</style><script>alert(1)</script>" })
      });
      assert.equal(badCssRes.status, 400);

      // Malformed JSON returns 400 instead of 500
      const malformedRes = await fetch(`${srv.baseUrl}/api/settings`, {
        method: "PUT",
        headers,
        body: "{bad json"
      });
      assert.equal(malformedRes.status, 400);

      // SQL injection payload in reader lookup handled safely with 404 (never 500)
      const sqliRes = await fetch(`${srv.baseUrl}/api/reader/${encodeURIComponent("' OR '1'='1")}`);
      assert.equal(sqliRes.status, 404);
    } finally {
      await stopServer(srv.child);
    }
  });

});
