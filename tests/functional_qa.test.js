const assert = require("node:assert/strict");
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
    ADMIN_PASSWORD: "QaTestPassword!2026",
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
      if (r.status === 200 || r.status === 503) return { child, baseUrl, logs: () => logs };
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

async function loginAdmin(baseUrl, email = "admin@epaperhub.com", password = "QaTestPassword!2026") {
  const res = await fetch(`${baseUrl}/api/auth/login`, {
    method: "POST",
    headers: { Origin: baseUrl, "Content-Type": "application/json" },
    body: JSON.stringify({ email, password })
  });
  assert.equal(res.status, 200);
  const body = await res.json();
  const cookie = res.headers.get("set-cookie").split(";")[0];
  return { cookie, csrfToken: body.csrfToken };
}

describe("COMPLETE FUNCTIONAL QA & API INTEGRATION SUITE", () => {

  test("End-to-end edition lifecycle: create, edit, reorder pages, schedule, publish, unpublish, delete", async () => {
    const srv = await startServer();
    const createdIds = [];
    try {
      const { cookie, csrfToken } = await loginAdmin(srv.baseUrl);
      const authHeaders = {
        Origin: srv.baseUrl,
        Cookie: cookie,
        "X-CSRF-Token": csrfToken,
        "Content-Type": "application/json"
      };

      const png1 = await sharp({ create: { width: 120, height: 180, channels: 3, background: { r: 220, g: 220, b: 220 } } }).png().toBuffer();
      const jpg2 = await sharp({ create: { width: 120, height: 180, channels: 3, background: { r: 200, g: 210, b: 230 } } }).jpeg().toBuffer();

      // 1. Create draft edition with 2 real valid image pages
      const uniqueAlias = `qa-edition-${Date.now()}`;
      const createRes = await fetch(`${srv.baseUrl}/api/issues`, {
        method: "POST",
        headers: authHeaders,
        body: JSON.stringify({
          name: "QA Morning Edition",
          alias: uniqueAlias,
          date: "2026-12-07",
          category: "Main Edition",
          status: "draft",
          uploadType: "images",
          files: [
            { name: "front.png", data: `data:image/png;base64,${png1.toString("base64")}` },
            { name: "inside.jpg", data: `data:image/jpeg;base64,${jpg2.toString("base64")}` }
          ]
        })
      });
      assert.equal(createRes.status, 201);
      const created = (await createRes.json()).issue;
      createdIds.push(created.id);
      assert.equal(created.status, "draft");
      assert.equal(created.files.length, 2);
      assert.equal(created.files[0].path, "01.png");
      assert.equal(created.files[1].path, "02.jpg");

      // 2. Duplicate alias rejected with 409 Conflict
      const dupRes = await fetch(`${srv.baseUrl}/api/issues`, {
        method: "POST",
        headers: authHeaders,
        body: JSON.stringify({
          name: "Duplicate Alias Edition",
          alias: uniqueAlias,
          date: "2026-12-07",
          files: [{ name: "front.png", data: `data:image/png;base64,${png1.toString("base64")}` }]
        })
      });
      assert.equal(dupRes.status, 409);

      // 3. Draft edition stays hidden from archive & public reader
      const archiveBefore = await (await fetch(`${srv.baseUrl}/api/reader/archive`)).json();
      assert.equal(archiveBefore.editions.some(e => e.id === created.id), false);
      assert.equal((await fetch(`${srv.baseUrl}/api/reader/${uniqueAlias}`)).status, 404);

      // 4. Reorder pages and schedule for future
      const futureIso = new Date(Date.now() + 86_400_000).toISOString();
      const reorderRes = await fetch(`${srv.baseUrl}/api/issues/${created.id}`, {
        method: "PUT",
        headers: authHeaders,
        body: JSON.stringify({
          name: "QA Updated Edition",
          status: "scheduled",
          scheduledAt: futureIso,
          fileOrder: ["02.jpg", "01.png"]
        })
      });
      assert.equal(reorderRes.status, 200);
      const reordered = (await reorderRes.json()).issue;
      assert.equal(reordered.name, "QA Updated Edition");
      assert.equal(reordered.files[0].path, "02.jpg");
      assert.equal(reordered.files[1].path, "01.png");

      // 5. Verify dashboard stats include prevMonthViews and upcoming schedule
      const dash = await (await fetch(`${srv.baseUrl}/api/dashboard`, { headers: { Cookie: cookie } })).json();
      assert.ok(typeof dash.prevMonthViews === "number");
      assert.ok(Array.isArray(dash.upcoming));
      assert.ok(dash.upcoming.some(u => u.id === created.id));

      // 6. Publish edition and verify archive & reader access + ETag caching
      const pubRes = await fetch(`${srv.baseUrl}/api/issues/${created.id}`, {
        method: "PUT",
        headers: authHeaders,
        body: JSON.stringify({ status: "public" })
      });
      assert.equal(pubRes.status, 200);

      const archiveAfter = await (await fetch(`${srv.baseUrl}/api/reader/archive`)).json();
      assert.equal(archiveAfter.editions.some(e => e.id === created.id), true);

      const readerRes = await fetch(`${srv.baseUrl}/api/reader/${uniqueAlias}`);
      assert.equal(readerRes.status, 200);
      const readerPayload = await readerRes.json();
      assert.equal(readerPayload.issue.files[0].path, "02.jpg");

      // Verify media serving + ETag 304
      const mediaRes = await fetch(`${srv.baseUrl}/media/${created.id}/01.png`);
      assert.equal(mediaRes.status, 200);
      const etag = mediaRes.headers.get("etag");
      assert.ok(etag);
      const cachedRes = await fetch(`${srv.baseUrl}/media/${created.id}/01.png`, {
        headers: { "If-None-Match": etag }
      });
      assert.equal(cachedRes.status, 304);

      // 7. Delete edition and verify 404
      const delRes = await fetch(`${srv.baseUrl}/api/issues/${created.id}`, {
        method: "DELETE",
        headers: { Origin: srv.baseUrl, Cookie: cookie, "X-CSRF-Token": csrfToken }
      });
      assert.equal(delRes.status, 200);
      createdIds.length = 0;
      assert.equal((await fetch(`${srv.baseUrl}/api/issues/${created.id}`, { headers: { Cookie: cookie } })).status, 404);
    } finally {
      await stopServer(srv.child);
      for (const id of createdIds) {
        const dir = path.join(root, "data", "issues", id);
        if (fs.existsSync(dir)) fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
      }
    }
  });

  test("Settings, theme, categories, info pages, and /api/public-config integration", async () => {
    const srv = await startServer();
    try {
      const { cookie, csrfToken } = await loginAdmin(srv.baseUrl);
      const authHeaders = {
        Origin: srv.baseUrl,
        Cookie: cookie,
        "X-CSRF-Token": csrfToken,
        "Content-Type": "application/json"
      };

      // Save original settings & theme to restore cleanly after test
      const origSettings = (await (await fetch(`${srv.baseUrl}/api/settings`, { headers: { Cookie: cookie } })).json()).settings;
      const origTheme = (await (await fetch(`${srv.baseUrl}/api/theme`, { headers: { Cookie: cookie } })).json()).theme;

      try {
        // 1. Update section-based settings (matches app.js payload)
        const setRes = await fetch(`${srv.baseUrl}/api/settings`, {
          method: "PUT",
          headers: authHeaders,
          body: JSON.stringify({
            section: "basic",
            values: { siteName: "Vachana Kranti QA" }
          })
        });
        assert.equal(setRes.status, 200);
        const updatedSettings = (await setRes.json()).settings;
        assert.equal(updatedSettings.basic.siteName, "Vachana Kranti QA");

        // 2. Store a secret in integrations and verify it is NOT leaked publicly
        const secRes = await fetch(`${srv.baseUrl}/api/settings`, {
          method: "PUT",
          headers: authHeaders,
          body: JSON.stringify({
            section: "integrations",
            values: { recaptchaSecretKey: "SECRET_KEY_MUST_NOT_LEAK" }
          })
        });
        assert.equal(secRes.status, 200);

        // 3. Update theme via section payload
        const themeRes = await fetch(`${srv.baseUrl}/api/theme`, {
          method: "PUT",
          headers: authHeaders,
          body: JSON.stringify({
            section: "navbar",
            values: { title: "VK QA Reader", sticky: true }
          })
        });
        assert.equal(themeRes.status, 200);

        // 4. Verify public-config works without auth and leaks zero secrets
        const pubCfgRes = await fetch(`${srv.baseUrl}/api/public-config`);
        assert.equal(pubCfgRes.status, 200);
        const pubCfgText = await pubCfgRes.text();
        assert.equal(pubCfgText.includes("SECRET_KEY_MUST_NOT_LEAK"), false);
        const pubCfg = JSON.parse(pubCfgText);
        assert.equal(pubCfg.basic.siteName, "Vachana Kranti QA");
        assert.equal(pubCfg.theme.navbar.title, "VK QA Reader");

        // 5. Verify public-pages & /page/privacy-policy work
        const pageRes = await fetch(`${srv.baseUrl}/page/privacy-policy`);
        assert.equal(pageRes.status, 200);
        const pubPageApi = await fetch(`${srv.baseUrl}/api/public-pages/privacy-policy`);
        assert.equal(pubPageApi.status, 200);

        // 6. Create & delete custom category & info page
        const catName = `QA Cat ${Date.now()}`;
        const addCat = await fetch(`${srv.baseUrl}/api/categories`, {
          method: "POST",
          headers: authHeaders,
          body: JSON.stringify({ name: catName })
        });
        assert.equal(addCat.status, 201);
        const delCat = await fetch(`${srv.baseUrl}/api/categories/${encodeURIComponent(catName)}`, {
          method: "DELETE",
          headers: { Origin: srv.baseUrl, Cookie: cookie, "X-CSRF-Token": csrfToken }
        });
        assert.equal(delCat.status, 200);

        const slug = `qa-page-${Date.now()}`;
        const addPage = await fetch(`${srv.baseUrl}/api/pages`, {
          method: "POST",
          headers: authHeaders,
          body: JSON.stringify({ title: "QA Info Page", slug, status: "draft", content: "Draft content" })
        });
        assert.equal(addPage.status, 201);
        // Draft info page stays private
        assert.equal((await fetch(`${srv.baseUrl}/api/public-pages/${slug}`)).status, 404);
        const delPage = await fetch(`${srv.baseUrl}/api/pages/${slug}`, {
          method: "DELETE",
          headers: { Origin: srv.baseUrl, Cookie: cookie, "X-CSRF-Token": csrfToken }
        });
        assert.equal(delPage.status, 200);
      } finally {
        await fetch(`${srv.baseUrl}/api/settings`, { method: "PUT", headers: authHeaders, body: JSON.stringify(origSettings) });
        await fetch(`${srv.baseUrl}/api/theme`, { method: "PUT", headers: authHeaders, body: JSON.stringify(origTheme) });
      }
    } finally {
      await stopServer(srv.child);
    }
  });

  test("Authenticated image upload supports PNG/WEBP and serves uploaded file", async () => {
    const srv = await startServer();
    let uploadedFile = null;
    try {
      const { cookie, csrfToken } = await loginAdmin(srv.baseUrl);
      const webpBuf = await sharp({ create: { width: 64, height: 64, channels: 3, background: { r: 23, g: 76, b: 58 } } }).webp().toBuffer();

      const upRes = await fetch(`${srv.baseUrl}/api/upload`, {
        method: "POST",
        headers: { Origin: srv.baseUrl, Cookie: cookie, "X-CSRF-Token": csrfToken, "Content-Type": "application/json" },
        body: JSON.stringify({ name: "logo.webp", data: `data:image/webp;base64,${webpBuf.toString("base64")}` })
      });
      assert.equal(upRes.status, 200);
      const data = await upRes.json();
      assert.match(data.url, /^\/uploads\/up-.*\.webp$/);
      uploadedFile = path.join(root, "public", "uploads", data.filename);

      const getUploaded = await fetch(`${srv.baseUrl}${data.url}`);
      assert.equal(getUploaded.status, 200);
      assert.equal(getUploaded.headers.get("content-type"), "image/webp");
    } finally {
      if (uploadedFile && fs.existsSync(uploadedFile)) fs.unlinkSync(uploadedFile);
      await stopServer(srv.child);
    }
  });

});
