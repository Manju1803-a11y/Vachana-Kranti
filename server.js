// server.js – Vachana Kranti e‑paper platform (Production & Render‑ready)
const http = require("node:http");
const fs = require("node:fs");
const path = require("node:path");
const crypto = require("node:crypto");
const {
  createDatabasePool,
  databaseErrorDetails,
  getDatabaseConfig,
  retryDatabaseConnection,
  runMigrations
} = require("./database");
const {
  processPageImage,
  resolveImageVariant,
  initIssueImageDirectories,
  validateImageBuffer
} = require("./imagePipeline");

// ── Configuration ───────────────────────────────────────────────────────
const ROOT = __dirname;
if (process.env.NODE_ENV !== "production" && (process.env.ADMIN_EMAIL === undefined || (process.env.ADMIN_PASSWORD === undefined && process.env.ADMIN_PASSWORD_HASH === undefined))) {
  const envPath = path.join(ROOT, ".env");
  if (fs.existsSync(envPath)) {
    try {
      const parsed = require("dotenv").parse(fs.readFileSync(envPath));
      if (process.env.ADMIN_EMAIL === undefined && parsed.ADMIN_EMAIL) {
        process.env.ADMIN_EMAIL = parsed.ADMIN_EMAIL;
      }
      if (process.env.ADMIN_PASSWORD === undefined && parsed.ADMIN_PASSWORD) {
        process.env.ADMIN_PASSWORD = parsed.ADMIN_PASSWORD;
      }
      if (process.env.ADMIN_PASSWORD_HASH === undefined && parsed.ADMIN_PASSWORD_HASH) {
        process.env.ADMIN_PASSWORD_HASH = parsed.ADMIN_PASSWORD_HASH;
      }
    } catch {}
  }
}

const PORT = Number(process.env.PORT) || 3000;
const HOST = process.env.HOST || "0.0.0.0";
const PUBLIC_DIR = path.join(ROOT, "public");
const DATA_DIR = path.join(ROOT, "data", "issues");
const CATEGORIES_FILE = path.join(ROOT, "data", "categories.json");
const SETTINGS_FILE = path.join(ROOT, "data", "settings.json");
const THEME_FILE = path.join(ROOT, "data", "theme.json");
const PAGES_FILE = path.join(ROOT, "data", "pages.json");

const MAX_REQUEST_BYTES = 70 * 1024 * 1024;
const MAX_UPLOAD_JSON_BYTES = 8 * 1024 * 1024;
const MAX_AUTH_JSON_BYTES = 64 * 1024;
const MAX_FILE_BYTES = 50 * 1024 * 1024;
const MAX_FILES_PER_ISSUE = 30;
const STORAGE_LIMIT_BYTES = 10 * 1024 * 1024 * 1024;
const ADMIN_SESSION_COOKIE = "vk_admin_session";
const ADMIN_SESSION_LIFETIME = 8 * 60 * 60 * 1000;
const REMEMBERED_SESSION_LIFETIME = 30 * 24 * 60 * 60 * 1000;
const LOGIN_ATTEMPT_WINDOW = 15 * 60 * 1000;
const MAX_LOGIN_ATTEMPTS = 5;
const MAX_LOGIN_ACCOUNT_ATTEMPTS = 10;
const MAX_RATE_LIMIT_ENTRIES = 5000;
const MAX_MEMORY_SESSIONS = 1000;
const TRUST_PROXY = process.env.NODE_ENV === "production" || process.env.TRUST_PROXY === "1";

function cleanEnvValue(value) {
  if (typeof value !== "string") return "";
  return value.trim().replace(/^["']|["']$/g, "").trim();
}

function getAdminEmail() {
  return cleanEnvValue(process.env.ADMIN_EMAIL);
}

function getAdminPassword() {
  if (typeof process.env.ADMIN_PASSWORD !== "string") return "";
  return process.env.ADMIN_PASSWORD.replace(/^["']|["']$/g, "");
}

function getAdminPasswordHash() {
  return cleanEnvValue(process.env.ADMIN_PASSWORD_HASH);
}

function isAdminConfigured() {
  return Boolean(getAdminEmail() && (getAdminPassword() || getAdminPasswordHash()));
}

const scryptHashCache = new Map();
const SCRYPT_PARAMS = { N: 16384, r: 8, p: 1 };

function verifyScryptDigest(provided, saltHex, expectedDigestHex) {
  try {
    const derived = crypto.scryptSync(provided, Buffer.from(saltHex, "hex"), 64, SCRYPT_PARAMS);
    const expected = Buffer.from(expectedDigestHex, "hex");
    if (derived.length !== expected.length) return false;
    return crypto.timingSafeEqual(derived, expected);
  } catch {
    return false;
  }
}

function verifyAdminPassword(providedPassword) {
  if (typeof providedPassword !== "string" || !providedPassword) return false;

  const configuredHash = getAdminPasswordHash();
  if (configuredHash) {
    const parts = configuredHash.split("$");
    // Format: $scrypt$<saltHex>$<digestHex>
    if (parts.length === 4 && parts[1] === "scrypt") {
      return verifyScryptDigest(providedPassword, parts[2], parts[3]);
    }
    return false;
  }

  const expectedPassword = getAdminPassword();
  if (!expectedPassword) return false;

  // Derive and cache an in-memory scrypt hash keyed by HMAC-SHA256 fingerprint
  // so plaintext password comparisons run in constant time via memory-hard KDF.
  const cacheKey = crypto.createHash("sha256").update(expectedPassword).digest("hex");
  let entry = scryptHashCache.get(cacheKey);
  if (!entry) {
    const salt = crypto.randomBytes(16);
    const derived = crypto.scryptSync(expectedPassword, salt, 64, SCRYPT_PARAMS);
    entry = { saltHex: salt.toString("hex"), digestHex: derived.toString("hex") };
    if (scryptHashCache.size > 16) scryptHashCache.clear();
    scryptHashCache.set(cacheKey, entry);
  }
  return verifyScryptDigest(providedPassword, entry.saltHex, entry.digestHex);
}

const databaseConfig = getDatabaseConfig();
const databaseConfigured = databaseConfig.mode === "postgres";
const localFileStorageEnabled = databaseConfig.mode === "local-file";
let databaseInitializationError = null;

class StorageUnavailableError extends Error {
  constructor(operation, cause) {
    super(`Persistent storage operation failed: ${operation}`, { cause });
    this.name = "StorageUnavailableError";
    this.code = "STORAGE_UNAVAILABLE";
  }
}

// Ensure local data directories exist
fs.mkdirSync(DATA_DIR, { recursive: true });

const DEMO_ISSUE_ID = "9cec51df7a48";

function getDemoIssue() {
  const demoImgPath = path.join(PUBLIC_DIR, "demo-page.jpg");
  const size = fs.existsSync(demoImgPath) ? fs.statSync(demoImgPath).size : 8306211;
  const pages = [1, 2, 3, 4, 5, 6, 7, 8].map(i => ({
    name: `Page ${i}`,
    path: `0${i}.jpg`,
    type: "image/jpeg",
    size
  }));
  return {
    id: DEMO_ISSUE_ID,
    name: "Main Edition",
    title: "Main Edition",
    date: new Date().toISOString().slice(0, 10),
    createdAt: "2026-10-26T07:05:56.549Z",
    publishedAt: new Date().toISOString(),
    category: "Main Edition",
    status: "public",
    uploadType: "images",
    alias: "demo",
    metaTitle: "ವಚನ ಕ್ರಾಂತಿ — ePaper",
    metaDescription: "Read today's Vachana Kranti ePaper digital edition.",
    files: pages,
    views: 120,
    viewsByMonth: {
      [new Date().toISOString().slice(0, 7)]: 120
    }
  };
}

function ensureDemoIssueOnDisk() {
  try {
    const demoDir = path.join(DATA_DIR, DEMO_ISSUE_ID);
    fs.mkdirSync(demoDir, { recursive: true });
    const issueFile = path.join(demoDir, "issue.json");
    if (!fs.existsSync(issueFile)) {
      fs.writeFileSync(issueFile, JSON.stringify(getDemoIssue(), null, 2));
    }
    const demoSrc = path.join(PUBLIC_DIR, "demo-page.jpg");
    if (fs.existsSync(demoSrc)) {
      for (let i = 1; i <= 8; i++) {
        const imgDest = path.join(demoDir, `0${i}.jpg`);
        if (!fs.existsSync(imgDest)) {
          fs.copyFileSync(demoSrc, imgDest);
        }
      }
    }
  } catch (err) {
    console.warn("Could not seed demo issue on disk:", err.message);
  }
}

// Ensure demo issue is always available on disk
ensureDemoIssueOnDisk();

// ── In‑memory caches ────────────────────────────────────────────────────
const adminSessions = new Map();
const loginAttempts = new Map();
const accountLoginAttempts = new Map();

// ── MIME helpers ────────────────────────────────────────────────────────
const MIME_BY_EXTENSION = {
  ".pdf": "application/pdf",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".png": "image/png",
  ".webp": "image/webp",
  ".gif": "image/gif"
};

// ── PostgreSQL & Local Storage State ─────────────────────────────────────
let useDb = false;
const pool = createDatabasePool(databaseConfig);
if (databaseConfig.mode === "unavailable") {
  databaseInitializationError = new Error(databaseConfig.error);
}
let databaseInitializationPromise = null;
let databaseRetryTimer = null;

// ── Database bootstrap ──────────────────────────────────────────────────
async function initDb() {
  if (!pool) {
    if (!localFileStorageEnabled) {
      console.error("⚠️ PostgreSQL is unavailable.", { reason: databaseConfig.error || "Database pool could not be initialized." });
      return;
    }
    console.log("ℹ️ Running in local file storage mode (./data).");
    useDb = false;
    return;
  }

  try {
    await retryDatabaseConnection(pool);
    await runMigrations(pool);

    const defaults = {
      categories: ["Main Edition", "Special Edition", "Supplement"],
      settings: {
        basic: { siteName: "Vachana Kranti", country: "India", timezone: "Asia/Kolkata", language: "kn", credit: "Vachana Kranti", faviconUrl: "/logo.png", logoUrl: "/logo.png" },
        seo: { title: "Vachana Kranti — E‑paper", description: "Read the latest Vachana Kranti digital editions.", keywords: "Vachana Kranti, epaper, Kannada news", canonicalUrl: "", robots: "index,follow" },
        social: { facebook: "", instagram: "", youtube: "", whatsapp: "", x: "" },
        push: { enabled: false, publicKey: "", vapidSubject: "" },
        watermark: { enabled: false, text: "Vachana Kranti", opacity: 35, position: "bottom-right" },
        integrations: { googleAnalyticsId: "", googleSiteVerification: "", recaptchaSiteKey: "", recaptchaSecretKey: "", facebookPixelId: "", heatmapSiteId: "" },
        pwa: { enabled: true, appName: "Vachana Kranti", shortName: "ePaper", themeColor: "#174c3a", backgroundColor: "#f4f6f2" },
        comments: { enabled: false, requireApproval: true, provider: "local" }
      },
      theme: {
        navbar: { title: "Vachana Kranti", tagline: "Digital edition", sticky: true },
        appearance: { primaryColor: "#174c3a", accentColor: "#d8ac5b", backgroundColor: "#f2f3ef", pageWidth: "900", font: "DM Sans", showCategory: true },
        additionalCss: ""
      },
      pages: [
        { slug: "privacy-policy", title: "Privacy Policy", content: "Privacy information for Vachana Kranti readers.", status: "public", createdAt: new Date().toISOString(), updatedAt: new Date().toISOString() },
        { slug: "disclaimer", title: "Disclaimer", content: "Information in Vachana Kranti editions is provided for general reading.", status: "public", createdAt: new Date().toISOString(), updatedAt: new Date().toISOString() },
        { slug: "terms-and-conditions", title: "Terms and Conditions", content: "Terms for using the Vachana Kranti e‑paper site.", status: "public", createdAt: new Date().toISOString(), updatedAt: new Date().toISOString() }
      ]
    };

    for (const [key, value] of Object.entries(defaults)) {
      await pool.query(
        `INSERT INTO app_data(key, value) VALUES($1, $2) ON CONFLICT(key) DO NOTHING`,
        [key, JSON.stringify(value)]
      );
    }

    // Create security session table if not already present (idempotent, preserves existing tables)
    await pool.query(`
      CREATE TABLE IF NOT EXISTS admin_sessions (
        token_hash TEXT PRIMARY KEY,
        csrf_token TEXT NOT NULL,
        expires_at TIMESTAMPTZ NOT NULL,
        created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
      )
    `);
    await pool.query(`DELETE FROM admin_sessions WHERE expires_at <= NOW()`).catch(() => {});

    // Seed demo edition into PostgreSQL if issues table is empty
    const { rows: countRows } = await pool.query(`SELECT COUNT(*) AS total FROM issues`);
    if (Number(countRows[0].total) === 0) {
      console.log("ℹ️ Seeding default demo edition into PostgreSQL...");
      const demo = getDemoIssue();
      await pool.query(
        `INSERT INTO issues(id, data) VALUES($1, $2) ON CONFLICT(id) DO UPDATE SET data=EXCLUDED.data`,
        [demo.id, JSON.stringify(demo)]
      );
      const demoImgPath = path.join(PUBLIC_DIR, "demo-page.jpg");
      if (fs.existsSync(demoImgPath)) {
        const buf = fs.readFileSync(demoImgPath);
        await pool.query(
          `INSERT INTO issue_files(issue_id, sort_order, name, file_path, type, size, data)
           VALUES($1, $2, $3, $4, $5, $6, $7)
           ON CONFLICT DO NOTHING`,
          [demo.id, 0, "kranti 26.jpg", "01.jpg", "image/jpeg", buf.length, buf]
        );
      }
    }
    useDb = true;
    databaseInitializationError = null;
    console.log("✅ PostgreSQL schema ready – database active.");
  } catch (err) {
    console.error("⚠️ PostgreSQL initialization failed.", databaseErrorDetails(err));
    databaseInitializationError = err;
    if (databaseConfigured) {
      if (process.env.NODE_ENV === "production" && databaseConfig.connectionString) {
        try {
          const parsedUrl = new URL(databaseConfig.connectionString);
          if (["localhost", "127.0.0.1", "::1"].includes(parsedUrl.hostname)) {
            console.error("❌ DATABASE_URL points to localhost in production. Cloud containers (such as Render) cannot reach local databases. Please configure the Internal Database URL from your Render PostgreSQL instance.");
          }
        } catch {}
      }
      console.warn("➡️ Database is configured but unavailable; falling back to local file storage for read operations.");
    } else {
      console.warn("➡️ Falling back to local file storage.");
    }
    useDb = false;
  }
}

let dbRetryAttempts = 0;
const MAX_DB_RETRY_ATTEMPTS = 5;

function initializeDatabase() {
  if (databaseInitializationPromise) return databaseInitializationPromise;
  databaseInitializationPromise = initDb().finally(() => {
    databaseInitializationPromise = null;
    if (databaseConfigured && !useDb && !databaseRetryTimer && dbRetryAttempts < MAX_DB_RETRY_ATTEMPTS) {
      dbRetryAttempts++;
      const delay = Math.min(1000 * Math.pow(2, dbRetryAttempts - 1), 30_000);
      databaseRetryTimer = setTimeout(() => {
        databaseRetryTimer = null;
        initializeDatabase();
      }, delay);
      databaseRetryTimer.unref();
    }
  });
  return databaseInitializationPromise;
}

function assertStorageAvailable(operation) {
  if (databaseConfig.mode === "unavailable") {
    throw new StorageUnavailableError(operation, databaseInitializationError || new Error(databaseConfig.error || "Storage unavailable"));
  }
  if (databaseConfigured && !useDb) {
    throw new StorageUnavailableError(operation, databaseInitializationError || new Error("PostgreSQL is configured but unavailable"));
  }
  if (!useDb && !fs.existsSync(DATA_DIR)) {
    fs.mkdirSync(DATA_DIR, { recursive: true });
  }
}

// ── Helper: app_data (categories, settings, theme, pages) ───────────────
async function getAppData(key) {
  assertStorageAvailable(`read ${key}`);
  if (useDb && pool) {
    try {
      const { rows } = await pool.query(`SELECT value FROM app_data WHERE key=$1`, [key]);
      if (rows.length) return rows[0].value;
    } catch (err) {
      throw new StorageUnavailableError(`read ${key}`, err);
    }
  }
  const fileMap = { categories: CATEGORIES_FILE, settings: SETTINGS_FILE, theme: THEME_FILE, pages: PAGES_FILE };
  const target = fileMap[key];
  if (target && fs.existsSync(target)) {
    try { return JSON.parse(fs.readFileSync(target, "utf-8")); } catch {}
  }
  return null;
}

async function setAppData(key, value) {
  if (databaseConfigured && !useDb) {
    throw new StorageUnavailableError(`write ${key}`, databaseInitializationError);
  }
  assertStorageAvailable(`write ${key}`);
  if (useDb && pool) {
    try {
      await pool.query(
        `INSERT INTO app_data(key, value) VALUES($1,$2)
         ON CONFLICT(key) DO UPDATE SET value=EXCLUDED.value`,
        [key, JSON.stringify(value)]
      );
      return;
    } catch (err) {
      throw new StorageUnavailableError(`write ${key}`, err);
    }
  }
  const fileMap = { categories: CATEGORIES_FILE, settings: SETTINGS_FILE, theme: THEME_FILE, pages: PAGES_FILE };
  const target = fileMap[key];
  if (target) {
    fs.mkdirSync(path.dirname(target), { recursive: true });
    fs.writeFileSync(target, JSON.stringify(value, null, 2));
  }
}

async function getCategories() { return (await getAppData("categories")) || ["Main Edition", "Special Edition", "Supplement"]; }
async function getSettings()   { return (await getAppData("settings"))   || {}; }
async function getTheme()      { return (await getAppData("theme"))      || {}; }
async function getPages()      { return (await getAppData("pages"))      || []; }

// ── Issue helpers ───────────────────────────────────────────────────────
async function dbListIssues() {
  assertStorageAvailable("list editions");
  if (useDb && pool) {
    try {
      const { rows } = await pool.query(`SELECT id, data FROM issues ORDER BY data->>'date' DESC, data->>'createdAt' DESC`);
      return rows.map(r => ({ ...r.data, id: String(r.id).trim() }));
    } catch (err) {
      throw new StorageUnavailableError("list editions", err);
    }
  }
  ensureDemoIssueOnDisk();
  if (!fs.existsSync(DATA_DIR)) return [getDemoIssue()];
  const entries = fs.readdirSync(DATA_DIR, { withFileTypes: true });
  const list = [];
  for (const ent of entries) {
    if (ent.isDirectory() && /^[a-f0-9]{12,16}$/.test(ent.name)) {
      const issueFile = path.join(DATA_DIR, ent.name, "issue.json");
      if (fs.existsSync(issueFile)) {
        try {
          const data = JSON.parse(fs.readFileSync(issueFile, "utf-8"));
          list.push({ ...data, id: ent.name });
        } catch (err) {
          if (err.code !== "ENOENT") throw new StorageUnavailableError("read edition metadata", err);
        }
      }
    }
  }
  if (list.length === 0) {
    list.push(getDemoIssue());
  }
  return list.sort((a, b) => (b.date || "").localeCompare(a.date || "") || (b.createdAt || "").localeCompare(a.createdAt || ""));
}

async function dbGetIssue(id) {
  if (!/^[a-f0-9]{12,16}$/.test(id)) return null;
  assertStorageAvailable("read edition");
  if (useDb && pool) {
    try {
      const { rows } = await pool.query(`SELECT id, data FROM issues WHERE id=$1`, [id]);
      return rows.length ? { ...rows[0].data, id: String(rows[0].id).trim() } : null;
    } catch (err) {
      throw new StorageUnavailableError("read edition", err);
    }
  }
  const issueFile = path.join(DATA_DIR, id, "issue.json");
  try {
    const data = JSON.parse(fs.readFileSync(issueFile, "utf-8"));
    return { ...data, id };
  } catch (err) {
    if (err.code === "ENOENT") {
      if (id === DEMO_ISSUE_ID || id === "ec22a9d0bbbd5") {
        return getDemoIssue();
      }
      return null;
    }
    throw new StorageUnavailableError("read edition metadata", err);
  }
}

async function dbSaveIssue(issue) {
  if (databaseConfigured && !useDb) {
    throw new StorageUnavailableError("save edition", databaseInitializationError);
  }
  assertStorageAvailable("save edition");
  const { id, ...data } = issue;
  if (useDb && pool) {
    try {
      await pool.query(
        `INSERT INTO issues(id, data) VALUES($1,$2) ON CONFLICT(id) DO UPDATE SET data=EXCLUDED.data`,
        [id, JSON.stringify(data)]
      );
      return;
    } catch (err) {
      throw new StorageUnavailableError("save edition", err);
    }
  }
  const dir = path.join(DATA_DIR, id);
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, "issue.json"), JSON.stringify(data, null, 2));
}

async function dbDeleteIssue(id) {
  if (databaseConfigured && !useDb) {
    throw new StorageUnavailableError("delete edition", databaseInitializationError);
  }
  assertStorageAvailable("delete edition");
  if (useDb && pool) {
    try {
      await pool.query(`DELETE FROM issues WHERE id=$1`, [id]);
    } catch (err) {
      throw new StorageUnavailableError("delete edition", err);
    }
  }
  const dir = path.join(DATA_DIR, id);
  if (fs.existsSync(dir)) {
    await fs.promises.rm(dir, { recursive: true, force: true, maxRetries: 8, retryDelay: 50 });
  }
}

function cleanStalePageFiles(dir) {
  try {
    for (const sub of ["", "original", "optimized", "thumbnails"]) {
      const target = sub ? path.join(dir, sub) : dir;
      if (!fs.existsSync(target)) continue;
      for (const entry of fs.readdirSync(target, { withFileTypes: true })) {
        if (entry.isFile() && entry.name !== "issue.json") {
          fs.unlinkSync(path.join(target, entry.name));
        }
      }
    }
  } catch {}
}

/**
 * Atomically persists an issue and optionally replaces its files.
 * Ensures `issues` row exists BEFORE `issue_files` insertion to honor PostgreSQL FK constraint.
 */
async function dbPersistIssueAndFiles(issue, decodedFiles = null, replaceExistingFiles = false) {
  if (databaseConfigured && !useDb) {
    throw new StorageUnavailableError("save edition", databaseInitializationError);
  }
  assertStorageAvailable("save edition");

  const { id, ...dataWithoutId } = issue;
  const dir = path.join(DATA_DIR, id);
  let savedMeta = issue.files || [];

  if (decodedFiles && decodedFiles.length > 0) {
    savedMeta = decodedFiles.map((file, i) => ({
      name: file.name,
      path: `${String(i + 1).padStart(2, "0")}${file.extension}`,
      type: file.type,
      size: file.size
    }));
  }

  const issuePayload = { ...dataWithoutId, files: savedMeta };

  if (useDb && pool) {
    const client = await pool.connect();
    try {
      await client.query("BEGIN");
      await client.query(
        `INSERT INTO issues(id, data) VALUES($1,$2) ON CONFLICT(id) DO UPDATE SET data=EXCLUDED.data`,
        [id, JSON.stringify(issuePayload)]
      );
      if (decodedFiles && decodedFiles.length > 0) {
        if (replaceExistingFiles) {
          await client.query(`DELETE FROM issue_files WHERE issue_id=$1`, [id]);
        }
        for (let i = 0; i < decodedFiles.length; i++) {
          const file = decodedFiles[i];
          const fileName = savedMeta[i].path;
          await client.query(
            `INSERT INTO issue_files(issue_id, sort_order, name, file_path, type, size, data)
             VALUES($1,$2,$3,$4,$5,$6,$7)`,
            [id, i, file.name, fileName, file.type, file.size, file.buffer]
          );
        }
      }
      await client.query("COMMIT");
    } catch (err) {
      try { await client.query("ROLLBACK"); } catch {}
      throw new StorageUnavailableError("save edition with files", err);
    } finally {
      client.release();
    }
  } else {
    fs.mkdirSync(dir, { recursive: true });
    if (decodedFiles && decodedFiles.length > 0 && replaceExistingFiles) {
      cleanStalePageFiles(dir);
    }
    if (decodedFiles && decodedFiles.length > 0) {
      for (let i = 0; i < decodedFiles.length; i++) {
        const file = decodedFiles[i];
        const fileName = savedMeta[i].path;
        fs.writeFileSync(path.join(dir, fileName), file.buffer);
      }
    }
    fs.writeFileSync(path.join(dir, "issue.json"), JSON.stringify(issuePayload, null, 2));
  }

  // Generate optimized WebP and thumbnail variants asynchronously on disk for image pages
  if (decodedFiles && decodedFiles.length > 0) {
    fs.mkdirSync(dir, { recursive: true });
    for (let i = 0; i < decodedFiles.length; i++) {
      const file = decodedFiles[i];
      if (file.extension !== ".pdf") {
        const fileName = savedMeta[i].path;
        processPageImage(file.buffer, dir, fileName).catch(err => {
          console.warn(`Variant generation for ${fileName} failed:`, err.message);
        });
      }
    }
  }

  return { ...issuePayload, id };
}

async function dbReorderIssueFiles(issue, fileOrder) {
  if (!Array.isArray(fileOrder) || !issue.files || fileOrder.length !== issue.files.length) {
    return null;
  }
  const byPath = new Map(issue.files.map(f => [f.path, f]));
  if (new Set(fileOrder).size !== issue.files.length) return null;
  const reordered = [];
  for (const p of fileOrder) {
    const found = byPath.get(p);
    if (!found) return null;
    reordered.push(found);
  }
  issue.files = reordered;
  issue.updatedAt = new Date().toISOString();

  if (useDb && pool) {
    const client = await pool.connect();
    try {
      await client.query("BEGIN");
      const { id, ...dataWithoutId } = issue;
      await client.query(
        `INSERT INTO issues(id, data) VALUES($1,$2) ON CONFLICT(id) DO UPDATE SET data=EXCLUDED.data`,
        [id, JSON.stringify(dataWithoutId)]
      );
      for (let i = 0; i < reordered.length; i++) {
        await client.query(
          `UPDATE issue_files SET sort_order=$1 WHERE issue_id=$2 AND file_path=$3`,
          [i, id, reordered[i].path]
        );
      }
      await client.query("COMMIT");
    } catch (err) {
      try { await client.query("ROLLBACK"); } catch {}
      throw new StorageUnavailableError("reorder edition files", err);
    } finally {
      client.release();
    }
  } else {
    await dbSaveIssue(issue);
  }
  return issue;
}

async function dbSaveFiles(issueId, decodedFiles) {
  if (databaseConfigured && !useDb) {
    throw new StorageUnavailableError("save edition files", databaseInitializationError);
  }
  assertStorageAvailable("save edition files");
  const dir = path.join(DATA_DIR, issueId);
  fs.mkdirSync(dir, { recursive: true });
  const savedMeta = [];

  if (useDb && pool) {
    const client = await pool.connect();
    try {
      await client.query("BEGIN");
      await client.query(`DELETE FROM issue_files WHERE issue_id=$1`, [issueId]);
      for (let i = 0; i < decodedFiles.length; i++) {
        const file = decodedFiles[i];
        const fileName = `${String(i + 1).padStart(2, "0")}${file.extension}`;
        await client.query(
          `INSERT INTO issue_files(issue_id, sort_order, name, file_path, type, size, data)
           VALUES($1,$2,$3,$4,$5,$6,$7)`,
          [issueId, i, file.name, fileName, file.type, file.size, file.buffer]
        );
        savedMeta.push({ name: file.name, path: fileName, type: file.type, size: file.size });
      }
      await client.query("COMMIT");
    } catch (err) {
      try { await client.query("ROLLBACK"); } catch {}
      throw new StorageUnavailableError("save edition files", err);
    } finally {
      client.release();
    }
    return savedMeta;
  }

  for (let i = 0; i < decodedFiles.length; i++) {
    const file = decodedFiles[i];
    const fileName = `${String(i + 1).padStart(2, "0")}${file.extension}`;
    fs.writeFileSync(path.join(dir, fileName), file.buffer);
    if (file.extension !== ".pdf") {
      processPageImage(file.buffer, dir, fileName).catch(err => {
        console.warn(`Variant generation for ${fileName} failed:`, err.message);
      });
    }
    savedMeta.push({ name: file.name, path: fileName, type: file.type, size: file.size });
  }
  return savedMeta;
}

async function dbGetFileByPath(issueId, filePath) {
  assertStorageAvailable("read edition file");
  if (useDb && pool) {
    try {
      const { rows } = await pool.query(
        `SELECT file_path, type, size, data FROM issue_files WHERE issue_id=$1 AND file_path=$2`,
        [issueId, filePath]
      );
      if (rows.length) return rows[0];
    } catch (err) {
      throw new StorageUnavailableError("read edition file", err);
    }
  } else {
    const diskPath = path.join(DATA_DIR, issueId, filePath);
    if (fs.existsSync(diskPath)) {
      const data = fs.readFileSync(diskPath);
      const ext = path.extname(filePath).toLowerCase();
      return {
        file_path: filePath,
        type: MIME_BY_EXTENSION[ext] || "application/octet-stream",
        size: data.length,
        data
      };
    }
  }

  // Fallback for demo print edition if file not found in issue_files or data dir
  const demoFallbackPath = path.join(PUBLIC_DIR, "demo-page.jpg");
  const isDemoIssue = issueId === DEMO_ISSUE_ID || issueId === "demo";
  const isDemoFile = isDemoIssue && /^0[1-8]\.(jpg|jpeg)$/i.test(filePath);
  if (fs.existsSync(demoFallbackPath) && isDemoFile) {
    const data = fs.readFileSync(demoFallbackPath);
    return {
      file_path: filePath,
      type: "image/jpeg",
      size: data.length,
      data
    };
  }
  return null;
}

async function dbGetFileByBaseName(issueId, baseName) {
  if (!useDb || !pool) return null;
  assertStorageAvailable("read edition file");
  try {
    const { rows } = await pool.query(
      `SELECT file_path, type, size, data FROM issue_files WHERE issue_id=$1 AND split_part(file_path, '.', 1) = $2 LIMIT 1`,
      [issueId, baseName]
    );
    return rows.length ? rows[0] : null;
  } catch (err) {
    throw new StorageUnavailableError("read edition base file", err);
  }
}

async function dbTotalFileSize() {
  assertStorageAvailable("calculate storage usage");
  if (useDb && pool) {
    try {
      const { rows } = await pool.query(`SELECT COALESCE(SUM(size),0)::bigint AS total FROM issue_files`);
      return Number(rows[0].total);
    } catch (err) {
      throw new StorageUnavailableError("calculate storage usage", err);
    }
  }
  let total = 0;
  if (fs.existsSync(DATA_DIR)) {
    const walk = (d) => {
      const entries = fs.readdirSync(d, { withFileTypes: true });
      for (const e of entries) {
        const full = path.join(d, e.name);
        if (e.isDirectory()) walk(full);
        else if (e.isFile() && e.name !== "issue.json" && e.name !== ".gitkeep") {
          total += fs.statSync(full).size;
        }
      }
    };
    try { walk(DATA_DIR); } catch {}
  }
  return total;
}

// Helper to find issue by exact ID, hyphen-delimited slug suffix, or alias
async function dbFindIssue(key) {
  if (!key) return null;

  if (/^[a-f0-9]{12}$/.test(key)) {
    const issue = await dbGetIssue(key);
    if (issue) return issue;
  }

  const slugMatch = key.match(/-([a-f0-9]{12})$/);
  if (slugMatch) {
    const issue = await dbGetIssue(slugMatch[1]);
    if (issue) return issue;
  }

  assertStorageAvailable("find edition");
  if (useDb && pool) {
    try {
      const { rows } = await pool.query(`SELECT id, data FROM issues WHERE data->>'alias'=$1`, [key]);
      if (rows.length) return { ...rows[0].data, id: String(rows[0].id).trim() };
    } catch (err) {
      throw new StorageUnavailableError("find edition by alias", err);
    }
    if (key === "demo" || key === "latest" || key === "current") {
      const all = await dbListIssues();
      return all.find(i => i.status === "public") || null;
    }
    return null;
  }

  const all = await dbListIssues();
  const byAlias = all.find(i => i.alias === key);
  if (byAlias) return byAlias;

  if (key === "demo" || key === "latest" || key === "current" || key === "ec22a9d0bbbd5") {
    return all.find(i => i.status === "public") || getDemoIssue();
  }

  return null;
}

// ── Scheduler ───────────────────────────────────────────────────────────
async function activateDueSchedules() {
  const issues = await dbListIssues();
  const now = new Date();
  for (const issue of issues) {
    if (issue.status === "scheduled" && issue.scheduledAt) {
      if (new Date(issue.scheduledAt) <= now) {
        issue.status = "public";
        issue.publishedAt = now.toISOString();
        await dbSaveIssue(issue);
        console.log(`⏰ Published scheduled issue: ${issue.title} (${issue.id})`);
      }
    }
  }
}

// ── Dashboard stats ─────────────────────────────────────────────────────
async function getDashboardStats() {
  const issues = await dbListIssues();
  const now = new Date();
  const currentMonth = now.toISOString().slice(0, 7);
  const prev = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth() - 1, 1));
  const previousMonth = prev.toISOString().slice(0, 7);
  const usedBytes = await dbTotalFileSize();
  const categories = await getCategories();

  const monthlyViews = {};
  for (const issue of issues) {
    for (const [m, cnt] of Object.entries(issue.viewsByMonth || {})) {
      monthlyViews[m] = (monthlyViews[m] || 0) + cnt;
    }
  }

  const chart = [];
  for (let offset = 5; offset >= 0; offset--) {
    const d = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth() - offset, 1));
    const m = d.toISOString().slice(0, 7);
    chart.push({ month: m, label: d.toLocaleDateString("en", { month: "short", timeZone: "UTC" }), views: monthlyViews[m] || 0 });
  }

  const currentMonthViews = monthlyViews[currentMonth] || 0;
  const prevMonthViews = monthlyViews[previousMonth] || 0;
  const growth = prevMonthViews === 0 ? (currentMonthViews > 0 ? 100 : 0) : Math.round(((currentMonthViews - prevMonthViews) / prevMonthViews) * 100);

  const topIssues = [...issues].sort((a, b) => (b.views || 0) - (a.views || 0)).slice(0, 5).map(i => ({ id: i.id, title: i.title, views: i.views || 0, date: i.date }));
  const upcoming = issues
    .filter(i => i.status === "scheduled" && i.scheduledAt)
    .sort((a, b) => String(a.scheduledAt).localeCompare(String(b.scheduledAt)))
    .slice(0, 6)
    .map(i => ({ id: i.id, name: i.name || i.title, scheduledAt: i.scheduledAt }));

  return {
    totalEditions: issues.length,
    activeEditions: issues.filter(i => i.status === "public").length,
    scheduledEditions: issues.filter(i => i.status === "scheduled").length,
    draftEditions: issues.filter(i => i.status === "draft").length,
    totalViews: issues.reduce((s, i) => s + (i.views || 0), 0),
    currentMonthViews,
    prevMonthViews,
    viewsGrowthPercent: growth,
    storage: {
      usedBytes,
      limitBytes: STORAGE_LIMIT_BYTES,
      usedPercentage: Math.min(100, Math.round((usedBytes / STORAGE_LIMIT_BYTES) * 1000) / 10),
      fileCount: issues.reduce((acc, i) => acc + (i.files ? i.files.length : 0), 0)
    },
    categoriesCount: categories.length,
    chart,
    upcoming,
    topIssues
  };
}

// ── HTTP & Security response helpers ────────────────────────────────────
function isHttpsRequest(req) {
  return Boolean(
    req.socket?.encrypted ||
    (process.env.NODE_ENV === "production" && req.headers["x-forwarded-proto"]?.split(",")[0].trim().toLowerCase() === "https")
  );
}

const DEFAULT_CSP = [
  "default-src 'self'",
  "script-src 'self' https://cdn.jsdelivr.net",
  "style-src 'self' 'unsafe-inline' https://fonts.googleapis.com https://cdn.jsdelivr.net",
  "font-src 'self' https://fonts.gstatic.com data:",
  "img-src 'self' data: blob:",
  "connect-src 'self'",
  "frame-src 'self'",
  "object-src 'none'",
  "base-uri 'self'",
  "form-action 'self'",
  "frame-ancestors 'none'"
].join("; ");

function applySecurityHeaders(req, res) {
  res.setHeader("X-Content-Type-Options", "nosniff");
  res.setHeader("Referrer-Policy", "strict-origin-when-cross-origin");
  res.setHeader("X-Frame-Options", "DENY");
  res.setHeader("Permissions-Policy", "camera=(), microphone=(), geolocation=()");
  res.setHeader("Content-Security-Policy", DEFAULT_CSP);
  if (isHttpsRequest(req)) {
    res.setHeader("Strict-Transport-Security", "max-age=31536000; includeSubDomains");
  }
}

function sendJson(res, status, payload, extraHeaders = {}) {
  res.writeHead(status, {
    "Content-Type": "application/json; charset=utf-8",
    "Cache-Control": "no-store",
    "Pragma": "no-cache",
    ...extraHeaders
  });
  res.end(JSON.stringify(payload));
}

function serveFile(res, filePath, contentType, status = 200, extraHeaders = {}, allowedRoot = ROOT) {
  const rootPrefix = path.resolve(allowedRoot);
  const resolved = path.resolve(filePath);
  if (resolved !== rootPrefix && !resolved.startsWith(rootPrefix + path.sep)) {
    res.writeHead(403, { "Content-Type": "text/plain; charset=utf-8" });
    return res.end("Forbidden");
  }

  fs.stat(resolved, (err, stats) => {
    if (err || !stats.isFile()) {
      res.writeHead(404, { "Content-Type": "text/plain; charset=utf-8" });
      return res.end("Not found");
    }
    res.writeHead(status, {
      "Content-Type": contentType,
      "Content-Length": stats.size,
      "Cache-Control": extraHeaders["Cache-Control"] || "no-cache",
      "X-Content-Type-Options": "nosniff",
      ...extraHeaders
    });
    const stream = fs.createReadStream(resolved);
    stream.on("error", () => {
      if (!res.headersSent) res.writeHead(500);
      res.destroy();
    });
    stream.pipe(res);
  });
}

function parseByteRange(rangeHeader, size) {
  if (!rangeHeader || size <= 0) return null;
  const match = rangeHeader.match(/^bytes=(\d*)-(\d*)$/);
  if (!match) return { invalid: true };
  const rawStart = match[1];
  const rawEnd = match[2];
  if (rawStart === "" && rawEnd === "") return { invalid: true };

  let start;
  let end;
  if (rawStart === "") {
    const suffix = Number(rawEnd);
    if (!Number.isFinite(suffix) || suffix <= 0) return { invalid: true };
    start = Math.max(0, size - suffix);
    end = size - 1;
  } else {
    start = Number(rawStart);
    end = rawEnd === "" ? size - 1 : Math.min(Number(rawEnd), size - 1);
  }
  if (!Number.isFinite(start) || !Number.isFinite(end) || start < 0 || start > end || start >= size) {
    return { invalid: true };
  }
  return { start, end };
}

function streamFile(req, res, filePath, contentType, extraHeaders = {}) {
  const rootPrefix = path.resolve(ROOT);
  const resolved = path.resolve(filePath);
  if (resolved !== rootPrefix && !resolved.startsWith(rootPrefix + path.sep)) {
    res.writeHead(403, { "Content-Type": "text/plain; charset=utf-8" });
    return res.end("Forbidden");
  }

  fs.stat(resolved, (err, stats) => {
    if (err || !stats.isFile()) {
      res.writeHead(404, { "Content-Type": "text/plain; charset=utf-8" });
      return res.end("Not found");
    }

    const etag = `W/"${stats.size.toString(16)}-${stats.mtimeMs.toString(16)}"`;
    if (req.headers["if-none-match"] === etag) {
      res.writeHead(304);
      return res.end();
    }

    const size = stats.size;
    let start = 0;
    let end = size - 1;
    let status = 200;

    if (req.headers.range) {
      const parsedRange = parseByteRange(req.headers.range, size);
      if (parsedRange?.invalid) {
        res.writeHead(416, { "Content-Range": `bytes */${size}` });
        return res.end();
      }
      if (parsedRange) {
        start = parsedRange.start;
        end = parsedRange.end;
        status = 206;
      }
    }

    const headers = {
      "Content-Type": contentType,
      "Accept-Ranges": "bytes",
      "Content-Length": size === 0 ? 0 : (end - start + 1),
      "ETag": etag,
      "Cache-Control": extraHeaders["Cache-Control"] || "public, max-age=31536000, immutable",
      "X-Content-Type-Options": "nosniff",
      ...extraHeaders
    };

    if (status === 206) {
      headers["Content-Range"] = `bytes ${start}-${end}/${size}`;
    }

    res.writeHead(status, headers);
    if (req.method === "HEAD" || size === 0) {
      return res.end();
    }

    const stream = fs.createReadStream(resolved, { start, end });
    stream.on("error", () => {
      if (!res.headersSent) res.writeHead(500);
      res.destroy();
    });
    req.on("close", () => {
      stream.destroy();
    });
    stream.pipe(res);
  });
}

function streamBuffer(req, res, buffer, contentType, extraHeaders = {}) {
  const size = buffer.length;
  const etag = `W/"${size.toString(16)}-${crypto.createHash("sha256").update(buffer).digest("hex").slice(0, 12)}"`;
  if (req.headers["if-none-match"] === etag) {
    res.writeHead(304);
    return res.end();
  }

  let start = 0;
  let end = size - 1;
  let status = 200;

  if (req.headers.range) {
    const parsedRange = parseByteRange(req.headers.range, size);
    if (parsedRange?.invalid) {
      res.writeHead(416, { "Content-Range": `bytes */${size}` });
      return res.end();
    }
    if (parsedRange) {
      start = parsedRange.start;
      end = parsedRange.end;
      status = 206;
    }
  }

  const headers = {
    "Content-Type": contentType,
    "Accept-Ranges": "bytes",
    "Content-Length": size === 0 ? 0 : (end - start + 1),
    "ETag": etag,
    "Cache-Control": extraHeaders["Cache-Control"] || "public, max-age=31536000, immutable",
    "X-Content-Type-Options": "nosniff",
    ...extraHeaders
  };

  if (status === 206) {
    headers["Content-Range"] = `bytes ${start}-${end}/${size}`;
  }

  res.writeHead(status, headers);
  if (req.method === "HEAD" || size === 0) {
    return res.end();
  }

  res.end(buffer.subarray(start, end + 1));
}

class HttpInputError extends Error {
  constructor(message, status = 400) {
    super(message);
    this.name = "HttpInputError";
    this.status = status;
  }
}

function readJson(req, maxBytes = MAX_REQUEST_BYTES) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    let settled = false;
    req.on("data", chunk => {
      if (settled) return;
      size += chunk.length;
      if (size > maxBytes) {
        settled = true;
        reject(new HttpInputError("Request payload exceeds limit.", 413));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on("end", () => {
      if (settled) return;
      settled = true;
      try {
        const raw = Buffer.concat(chunks).toString("utf8");
        resolve(raw ? JSON.parse(raw) : {});
      } catch {
        reject(new HttpInputError("Malformed JSON request body.", 400));
      }
    });
    req.on("error", (err) => {
      if (settled) return;
      settled = true;
      reject(err);
    });
  });
}

// ── Auth & Security helpers (Reverse‑proxy and HTTPS friendly) ───────────
function parseCookies(header = "") {
  return header.split(";").reduce((acc, pair) => {
    const idx = pair.indexOf("=");
    if (idx > -1) {
      try {
        acc[pair.slice(0, idx).trim()] = decodeURIComponent(pair.slice(idx + 1).trim());
      } catch {}
    }
    return acc;
  }, {});
}

function hashSessionToken(token) {
  return crypto.createHash("sha256").update(String(token)).digest("hex");
}

function pruneMemorySessions(now = Date.now()) {
  for (const [k, s] of adminSessions) {
    if (s.expiresAt <= now) adminSessions.delete(k);
  }
  while (adminSessions.size >= MAX_MEMORY_SESSIONS) {
    const oldestKey = adminSessions.keys().next().value;
    if (!oldestKey) break;
    adminSessions.delete(oldestKey);
  }
}

async function createAdminSession(ttl) {
  const token = crypto.randomBytes(32).toString("hex");
  const tokenHash = hashSessionToken(token);
  const csrfToken = crypto.randomBytes(24).toString("hex");
  const expiresAt = Date.now() + ttl;
  pruneMemorySessions();
  adminSessions.set(tokenHash, { expiresAt, csrfToken });

  if (useDb && pool) {
    try {
      await pool.query(
        `INSERT INTO admin_sessions(token_hash, csrf_token, expires_at) VALUES($1, $2, to_timestamp($3 / 1000.0))
         ON CONFLICT(token_hash) DO UPDATE SET csrf_token=EXCLUDED.csrf_token, expires_at=EXCLUDED.expires_at`,
        [tokenHash, csrfToken, expiresAt]
      );
    } catch {}
  }

  return { token, csrfToken, expiresAt };
}

async function getAdminSession(req) {
  const cookies = parseCookies(req.headers.cookie);
  const token = cookies[ADMIN_SESSION_COOKIE];
  if (!token || !/^[a-f0-9]{64}$/.test(token)) return null;

  const tokenHash = hashSessionToken(token);
  const now = Date.now();
  let sess = adminSessions.get(tokenHash);
  if (sess) {
    if (sess.expiresAt <= now) {
      adminSessions.delete(tokenHash);
      if (useDb && pool) pool.query(`DELETE FROM admin_sessions WHERE token_hash=$1`, [tokenHash]).catch(() => {});
      return null;
    }
    return { token, tokenHash, sess };
  }

  if (useDb && pool) {
    try {
      const { rows } = await pool.query(
        `SELECT csrf_token, EXTRACT(EPOCH FROM expires_at) * 1000 AS expires_ms FROM admin_sessions WHERE token_hash=$1`,
        [tokenHash]
      );
      if (!rows.length) return null;
      const expiresAt = Number(rows[0].expires_ms);
      if (expiresAt <= now) {
        pool.query(`DELETE FROM admin_sessions WHERE token_hash=$1`, [tokenHash]).catch(() => {});
        return null;
      }
      sess = { expiresAt, csrfToken: rows[0].csrf_token };
      pruneMemorySessions(now);
      adminSessions.set(tokenHash, sess);
      return { token, tokenHash, sess };
    } catch {
      return null;
    }
  }
  return null;
}

async function clearAdminSession(res, req, token = "") {
  if (token) {
    const tokenHash = hashSessionToken(token);
    adminSessions.delete(tokenHash);
    if (useDb && pool) {
      await pool.query(`DELETE FROM admin_sessions WHERE token_hash=$1`, [tokenHash]).catch(() => {});
    }
  }
  res.setHeader("Set-Cookie", `${ADMIN_SESSION_COOKIE}=; Path=/; HttpOnly; SameSite=Lax; Max-Age=0${getCookieSecurity(req)}`);
}

// Fail-closed strict Origin & CSRF validation with trusted reverse-proxy support
function isSameOrigin(req, adminSession = null) {
  const fetchSite = req.headers["sec-fetch-site"];
  if (typeof fetchSite === "string" && fetchSite.toLowerCase() === "cross-site") {
    return false;
  }

  const rawOrigin = req.headers.origin;
  const rawReferer = req.headers.referer;
  const sourceOrigin = rawOrigin || rawReferer;
  if (!sourceOrigin || sourceOrigin === "null") {
    return false;
  }

  let parsedSource;
  try {
    parsedSource = new URL(sourceOrigin);
  } catch {
    return false;
  }

  const rawHost = process.env.TRUST_PROXY === "1"
    ? (req.headers["x-forwarded-host"] || req.headers.host)
    : req.headers.host;
  if (!rawHost || typeof rawHost !== "string") return false;
  const expectedHost = rawHost.split(",")[0].trim().toLowerCase();
  if (!expectedHost) return false;

  const expectedProto = isHttpsRequest(req) ? "https" : "http";
  if (parsedSource.protocol !== `${expectedProto}:`) return false;
  if (parsedSource.host.toLowerCase() !== expectedHost) return false;

  // Verify CSRF header token when supplied on authenticated session requests
  const suppliedCsrf = req.headers["x-csrf-token"];
  if (suppliedCsrf !== undefined) {
    if (!adminSession?.sess?.csrfToken || typeof suppliedCsrf !== "string") return false;
    const a = crypto.createHash("sha256").update(suppliedCsrf).digest();
    const b = crypto.createHash("sha256").update(adminSession.sess.csrfToken).digest();
    if (!crypto.timingSafeEqual(a, b)) return false;
  }

  return true;
}

function isValidJsonContentType(req) {
  const ct = req.headers["content-type"];
  return typeof ct === "string" && ct.toLowerCase().split(";")[0].trim() === "application/json";
}

function getClientIp(req) {
  if (process.env.TRUST_PROXY === "1" || process.env.RENDER === "true" || process.env.NODE_ENV === "production") {
    const cfIp = req.headers["true-client-ip"] || req.headers["cf-connecting-ip"];
    if (typeof cfIp === "string" && cfIp.trim()) return cfIp.trim();
    const xff = req.headers["x-forwarded-for"];
    if (typeof xff === "string" && xff.trim()) {
      const hops = xff.split(",").map(s => s.trim()).filter(Boolean);
      // Rightmost non-empty hop appended by trusted reverse proxy (prevents client-side header spoofing)
      if (hops.length) return hops[hops.length - 1];
    }
  }
  return req.socket?.remoteAddress || "unknown";
}

function pruneRateLimitMap(map, now) {
  for (const [k, v] of map) {
    if (v.expiresAt <= now) map.delete(k);
  }
  while (map.size >= MAX_RATE_LIMIT_ENTRIES) {
    const oldest = map.keys().next().value;
    if (!oldest) break;
    map.delete(oldest);
  }
}

function getCookieSecurity(req) {
  return isHttpsRequest(req) ? "; Secure" : "";
}

function slugify(text) {
  return String(text || "").trim().toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "").slice(0, 60);
}

function getBaseUrl(req) {
  const proto = isHttpsRequest(req) ? "https" : "http";
  const rawHost = process.env.TRUST_PROXY === "1"
    ? (req.headers["x-forwarded-host"] || req.headers.host)
    : req.headers.host;
  const host = (rawHost ? rawHost.split(",")[0].trim() : "") || `localhost:${PORT}`;
  return `${proto}://${host}`;
}

function isSafeAssetUrl(val) {
  if (typeof val !== "string") return false;
  const trimmed = val.trim();
  if (!trimmed) return true;
  if (trimmed.startsWith("/") && !trimmed.startsWith("//")) return true;
  try {
    const parsed = new URL(trimmed);
    return parsed.protocol === "https:" || parsed.protocol === "http:";
  } catch {
    return false;
  }
}

function publicSettings(settings = {}) {
  const basic = settings.basic || {};
  const seo = settings.seo || {};
  const social = settings.social || {};
  const pwa = settings.pwa || {};
  const watermark = settings.watermark || {};
  return {
    basic: {
      siteName: basic.siteName || "Vachana Kranti",
      country: basic.country || "India",
      timezone: basic.timezone || "Asia/Kolkata",
      language: basic.language || "kn",
      credit: basic.credit || "Vachana Kranti",
      faviconUrl: isSafeAssetUrl(basic.faviconUrl) ? basic.faviconUrl : "/logo.png",
      logoUrl: isSafeAssetUrl(basic.logoUrl) ? basic.logoUrl : "/logo.png"
    },
    seo: {
      title: seo.title || "",
      description: seo.description || "",
      keywords: seo.keywords || "",
      canonicalUrl: isSafeAssetUrl(seo.canonicalUrl) ? seo.canonicalUrl : "",
      robots: seo.robots || "index,follow"
    },
    social: {
      facebook: isSafeAssetUrl(social.facebook) ? social.facebook : "",
      instagram: isSafeAssetUrl(social.instagram) ? social.instagram : "",
      youtube: isSafeAssetUrl(social.youtube) ? social.youtube : "",
      whatsapp: isSafeAssetUrl(social.whatsapp) ? social.whatsapp : "",
      x: isSafeAssetUrl(social.x) ? social.x : ""
    },
    watermark: {
      enabled: Boolean(watermark.enabled),
      text: typeof watermark.text === "string" ? watermark.text.slice(0, 80) : "",
      opacity: Number.isFinite(Number(watermark.opacity)) ? Math.min(100, Math.max(0, Number(watermark.opacity))) : 35,
      position: watermark.position || "bottom-right"
    },
    pwa: {
      enabled: Boolean(pwa.enabled),
      appName: pwa.appName || "Vachana Kranti",
      shortName: pwa.shortName || "ePaper",
      themeColor: /^#[0-9a-fA-F]{6}$/.test(pwa.themeColor || "") ? pwa.themeColor : "#174c3a",
      backgroundColor: /^#[0-9a-fA-F]{6}$/.test(pwa.backgroundColor || "") ? pwa.backgroundColor : "#f4f6f2"
    }
  };
}

function validateAdditionalCss(css) {
  if (typeof css !== "string") return "";
  if (css.length > 12000) throw new HttpInputError("Additional CSS exceeds 12,000 characters.");
  if (/<\/?style|<script|@import|expression\s*\(|javascript\s*:/i.test(css)) {
    throw new HttpInputError("Additional CSS contains disallowed directives or script patterns.");
  }
  return css;
}

function publicIssue(issue, baseUrl) {
  const title = issue.name || issue.title || "Untitled Edition";
  const alias = issue.alias || "";
  const readerUrl = `${baseUrl}/paper/${alias || issue.id}`;
  return {
    id: issue.id,
    name: title,
    title: title,
    date: issue.date,
    category: issue.category || "Main Edition",
    status: issue.status || "public",
    scheduledAt: issue.scheduledAt || null,
    publishedAt: issue.publishedAt || null,
    alias,
    featured: Boolean(issue.featured),
    totalFiles: issue.files ? issue.files.length : 0,
    files: (issue.files || []).map(f => {
      const base = f.path.replace(/\.[^.]+$/, "");
      return {
        name: f.name,
        path: f.path,
        type: f.type,
        size: f.size,
        url: `${baseUrl}/media/${issue.id}/${f.path}`,
        optimizedUrl: `${baseUrl}/media/${issue.id}/optimized/${base}.webp`,
        thumbnailUrl: `${baseUrl}/media/${issue.id}/thumbnail/${base}-120.webp`,
        thumbnailSmallUrl: `${baseUrl}/media/${issue.id}/thumb-60/${base}-60.webp`,
        originalUrl: `${baseUrl}/media/${issue.id}/${f.path}`
      };
    }),
    areas: issue.areas || [],
    url: readerUrl,
    readerUrl
  };
}

async function decodeAndValidateFiles(files = []) {
  if (!Array.isArray(files) || files.length === 0) {
    throw new HttpInputError("At least one page/file must be provided.");
  }
  if (files.length > MAX_FILES_PER_ISSUE) {
    throw new HttpInputError(`Maximum ${MAX_FILES_PER_ISSUE} files allowed per edition.`);
  }

  const decoded = [];
  for (let i = 0; i < files.length; i++) {
    const f = files[i];
    if (!f || typeof f.data !== "string") {
      throw new HttpInputError(`File #${i + 1} has invalid content.`);
    }
    const comma = f.data.indexOf(",");
    const b64 = comma > -1 ? f.data.slice(comma + 1) : f.data;
    const buf = Buffer.from(b64, "base64");
    if (buf.length === 0) {
      throw new HttpInputError(`File #${i + 1} is empty or invalid base64.`);
    }
    if (buf.length > MAX_FILE_BYTES) {
      throw new HttpInputError(`File #${i + 1} exceeds the 50 MB limit.`);
    }
    const rawName = path.basename(String(f.name || `page-${i + 1}.jpg`));
    const ext = path.extname(rawName).toLowerCase() || ".jpg";
    if (!MIME_BY_EXTENSION[ext]) {
      throw new HttpInputError(`File #${i + 1} format (${ext}) is not supported.`);
    }
    if (ext === ".pdf") {
      if (buf.length < 5 || buf.subarray(0, 5).toString("ascii") !== "%PDF-") {
        throw new HttpInputError(`File #${i + 1} does not have a valid PDF signature.`);
      }
    } else {
      try {
        await validateImageBuffer(buf, ext);
      } catch (err) {
        throw new HttpInputError(`File #${i + 1} is not a valid ${ext} image: ${err.message}`);
      }
    }
    decoded.push({
      name: rawName,
      buffer: buf,
      size: buf.length,
      type: MIME_BY_EXTENSION[ext],
      extension: ext
    });
  }
  return decoded;
}

// ── Main HTTP Request Handler ───────────────────────────────────────────
async function handleRequest(req, res) {
  const baseUrl = getBaseUrl(req);
  const rawReqUrl = req.url || "/";

  // Reject path traversal, null bytes, or backslash encodings before URL normalization
  if (/(?:\0|%00|\\|%5c|\.\.|%2e%2e)/i.test(rawReqUrl)) {
    res.writeHead(403, { "Content-Type": "text/plain; charset=utf-8" });
    return res.end("Forbidden");
  }

  let url;
  try {
    url = new URL(rawReqUrl, baseUrl);
  } catch {
    return sendJson(res, 400, { error: "Invalid request URL." });
  }

  let decodedPathname;
  try {
    decodedPathname = decodeURIComponent(url.pathname);
  } catch {
    return sendJson(res, 400, { error: "Malformed request path." });
  }
  if (/(?:\0|\\|\.\.)/.test(decodedPathname)) {
    res.writeHead(403, { "Content-Type": "text/plain; charset=utf-8" });
    return res.end("Forbidden");
  }

  const pathname = decodedPathname.replace(/\/+/g, "/") || "/";
  const lowerPath = pathname.toLowerCase();
  const isReadMethod = req.method === "GET" || req.method === "HEAD";

  // Quick health-check while initial boot finishes
  if (pathname === "/" && !global.dbReady) {
    return sendJson(res, 200, { status: "warming-up", app: "Vachana Kranti" });
  }

  // ----- Auth endpoints -----
  if (isReadMethod && pathname === "/api/auth/session") {
    const sessInfo = await getAdminSession(req);
    const payload = {
      authenticated: Boolean(sessInfo),
      configured: isAdminConfigured()
    };
    if (sessInfo) {
      payload.csrfToken = sessInfo.sess.csrfToken;
    }
    return sendJson(res, 200, payload);
  }

  if (req.method === "POST" && pathname === "/api/auth/login") {
    if (!isSameOrigin(req)) {
      return sendJson(res, 403, { error: "Login must originate from this site." });
    }
    if (!isValidJsonContentType(req)) {
      return sendJson(res, 415, { error: "Content-Type must be application/json." });
    }
    const adminEmail = getAdminEmail();
    if (!adminEmail || (!getAdminPassword() && !getAdminPasswordHash())) {
      return sendJson(res, 503, { error: "Admin credentials not configured." });
    }

    const ip = getClientIp(req);
    const initialNow = Date.now();
    pruneRateLimitMap(loginAttempts, initialNow);
    pruneRateLimitMap(accountLoginAttempts, initialNow);

    const preIpAttempt = loginAttempts.get(ip);
    if (preIpAttempt && preIpAttempt.count >= MAX_LOGIN_ATTEMPTS && preIpAttempt.expiresAt > initialNow) {
      return sendJson(res, 429, { error: "Too many login attempts. Please wait 15 minutes." });
    }

    const body = await readJson(req, MAX_AUTH_JSON_BYTES);
    const email = typeof body.email === "string" ? body.email.trim() : "";
    const pw = typeof body.password === "string" ? body.password : "";
    const accountKey = (email || "empty").toLowerCase();

    // Re-check rate limits after async body read to prevent concurrent race conditions
    const now = Date.now();
    const attempt = loginAttempts.get(ip);
    const acctAttempt = accountLoginAttempts.get(accountKey);
    if (
      (attempt && attempt.count >= MAX_LOGIN_ATTEMPTS && attempt.expiresAt > now) ||
      (acctAttempt && acctAttempt.count >= MAX_LOGIN_ACCOUNT_ATTEMPTS && acctAttempt.expiresAt > now)
    ) {
      return sendJson(res, 429, { error: "Too many login attempts. Please wait 15 minutes." });
    }

    const okEmail = email.toLowerCase() === adminEmail.toLowerCase();
    const okPw = verifyAdminPassword(pw);

    if (!okEmail || !okPw) {
      const nextIp = attempt && attempt.expiresAt > now
        ? { count: attempt.count + 1, expiresAt: attempt.expiresAt }
        : { count: 1, expiresAt: now + LOGIN_ATTEMPT_WINDOW };
      loginAttempts.set(ip, nextIp);

      const nextAcct = acctAttempt && acctAttempt.expiresAt > now
        ? { count: acctAttempt.count + 1, expiresAt: acctAttempt.expiresAt }
        : { count: 1, expiresAt: now + LOGIN_ATTEMPT_WINDOW };
      accountLoginAttempts.set(accountKey, nextAcct);

      if (nextIp.count >= MAX_LOGIN_ATTEMPTS || nextAcct.count >= MAX_LOGIN_ACCOUNT_ATTEMPTS) {
        return sendJson(res, 429, { error: "Too many login attempts. Please wait 15 minutes." });
      }
      return sendJson(res, 401, { error: "Invalid email or password." });
    }

    loginAttempts.delete(ip);
    accountLoginAttempts.delete(accountKey);

    // Prevent session fixation: revoke any prior cookie session before issuing new session
    const prior = await getAdminSession(req);
    if (prior?.token) await clearAdminSession(res, req, prior.token);

    const ttl = body.remember ? REMEMBERED_SESSION_LIFETIME : ADMIN_SESSION_LIFETIME;
    const created = await createAdminSession(ttl);
    res.setHeader("Set-Cookie", `${ADMIN_SESSION_COOKIE}=${created.token}; Path=/; HttpOnly; SameSite=Lax; Max-Age=${Math.floor(ttl / 1000)}${getCookieSecurity(req)}`);
    return sendJson(res, 200, { authenticated: true, csrfToken: created.csrfToken });
  }

  if (req.method === "POST" && pathname === "/api/auth/logout") {
    const sess = await getAdminSession(req);
    if (!isSameOrigin(req, sess)) return sendJson(res, 403, { error: "Logout must originate from this site." });
    await clearAdminSession(res, req, sess?.token);
    return sendJson(res, 200, { authenticated: false });
  }

  // ----- Centralized Default-Deny Authentication & Authorization Middleware -----
  const admin = await getAdminSession(req);

  // Root URL: Public readers go straight to /paper; authenticated admin gets the admin desk
  if (isReadMethod && pathname === "/") {
    if (admin) {
      return serveFile(res, path.join(PUBLIC_DIR, "index.html"), "text/html; charset=utf-8", 200, { "Cache-Control": "no-store, private" });
    }
    res.writeHead(302, { Location: "/paper", "Cache-Control": "no-store" });
    return res.end();
  }

  // Admin alias
  if (isReadMethod && lowerPath === "/admin") {
    if (admin) {
      res.writeHead(302, { Location: "/", "Cache-Control": "no-store" });
      return res.end();
    }
    res.writeHead(302, { Location: "/login", "Cache-Control": "no-store" });
    return res.end();
  }

  const adminPage = isReadMethod && ["/index.html", "/app.js"].includes(lowerPath);
  const isApiRoute = lowerPath === "/api" || lowerPath.startsWith("/api/");
  const isPublicApi =
    (isReadMethod && pathname === "/api/health") ||
    (isReadMethod && pathname === "/api/auth/session") ||
    (req.method === "POST" && pathname === "/api/auth/login") ||
    (req.method === "POST" && pathname === "/api/auth/logout") ||
    (isReadMethod && pathname === "/api/public-pages") ||
    (isReadMethod && /^\/api\/public-pages\/[a-z0-9-]+$/.test(pathname)) ||
    (isReadMethod && pathname === "/api/public-config") ||
    (isReadMethod && pathname.startsWith("/api/reader/"));

  if (adminPage && !admin) {
    res.writeHead(302, { Location: "/login", "Cache-Control": "no-store" });
    return res.end();
  }

  if (isApiRoute && !isPublicApi) {
    if (!admin) {
      return sendJson(res, 401, { error: "Session expired or missing. Please sign in." });
    }
    if (["POST", "PUT", "PATCH", "DELETE"].includes(req.method)) {
      if (!isSameOrigin(req, admin)) {
        return sendJson(res, 403, { error: "Request origin or CSRF validation failed." });
      }
      if (["POST", "PUT", "PATCH"].includes(req.method) && !isValidJsonContentType(req)) {
        return sendJson(res, 415, { error: "Content-Type must be application/json." });
      }
    }
  }

  // Login page
  if (isReadMethod && (lowerPath === "/login" || lowerPath === "/login.html")) {
    if (admin) { res.writeHead(302, { Location: "/", "Cache-Control": "no-store" }); return res.end(); }
    return serveFile(res, path.join(PUBLIC_DIR, "login.html"), "text/html; charset=utf-8", 200, { "Cache-Control": "no-store, private" });
  }

  // ----- Admin Bootstrap / Dashboard -----
  if (req.method === "GET" && pathname === "/api/bootstrap") {
    const [issues, categories, defaultCategory, settings, theme, pages, stats] = await Promise.all([
      dbListIssues(), getCategories(), getAppData("defaultCategory"), getSettings(), getTheme(), getPages(), getDashboardStats()
    ]);
    return sendJson(res, 200, {
      issues: issues.map(i => publicIssue(i, baseUrl)),
      categories,
      defaultCategory: defaultCategory || categories[0] || "Main Edition",
      settings,
      theme,
      pages,
      stats,
      csrfToken: admin.sess.csrfToken
    });
  }

  if (req.method === "GET" && pathname === "/api/dashboard") {
    return sendJson(res, 200, await getDashboardStats());
  }

  // ----- Admin Image Upload API (/api/upload) -----
  if (req.method === "POST" && pathname === "/api/upload") {
    const b = await readJson(req, MAX_UPLOAD_JSON_BYTES);
    if (!b.data || typeof b.data !== "string") {
      return sendJson(res, 400, { error: "No image data provided." });
    }
    const rawComma = b.data.indexOf(",");
    const b64 = rawComma > -1 ? b.data.slice(rawComma + 1) : b.data;
    const buf = Buffer.from(b64, "base64");
    if (buf.length === 0) return sendJson(res, 400, { error: "Uploaded image is empty." });
    if (buf.length > 5 * 1024 * 1024) return sendJson(res, 400, { error: "Image exceeds 5 MB limit." });

    const safeOriginalName = path.basename(String(b.name || "upload.png"));
    const ext = path.extname(safeOriginalName).toLowerCase() || ".png";
    if (ext === ".svg") {
      return sendJson(res, 400, { error: "SVG uploads are disabled for security. Please upload PNG, JPG, WEBP, GIF, or ICO." });
    }
    const allowed = [".png", ".jpg", ".jpeg", ".webp", ".ico", ".gif"];
    if (!allowed.includes(ext)) {
      return sendJson(res, 400, { error: `Unsupported image format (${ext}). Allowed: ${allowed.join(", ")}` });
    }

    try {
      await validateImageBuffer(buf, ext);
    } catch (err) {
      return sendJson(res, 400, { error: err.message || "Invalid or corrupted image file." });
    }

    const uploadsDir = path.join(PUBLIC_DIR, "uploads");
    fs.mkdirSync(uploadsDir, { recursive: true });
    const filename = `up-${Date.now()}-${crypto.randomBytes(6).toString("hex")}${ext}`;
    fs.writeFileSync(path.join(uploadsDir, filename), buf);

    return sendJson(res, 200, { url: `/uploads/${filename}`, filename, size: buf.length });
  }

  // ----- App Data (Settings, Theme, Pages, Categories) -----
  if (pathname === "/api/settings") {
    if (req.method === "GET") return sendJson(res, 200, { settings: await getSettings() });
    if (req.method === "PUT") {
      const b = await readJson(req);
      const curr = await getSettings();
      const allowedSections = new Set(["basic", "seo", "social", "push", "watermark", "integrations", "pwa", "comments"]);
      let next;

      if (b.section && typeof b.values === "object" && b.values !== null && !Array.isArray(b.values)) {
        if (!allowedSections.has(b.section)) {
          return sendJson(res, 400, { error: "Invalid settings section." });
        }
        const vals = { ...b.values };
        for (const urlField of ["faviconUrl", "logoUrl", "canonicalUrl", "facebook", "instagram", "youtube", "whatsapp", "x"]) {
          if (vals[urlField] !== undefined && !isSafeAssetUrl(vals[urlField])) {
            return sendJson(res, 400, { error: `Invalid or unsafe URL in field: ${urlField}.` });
          }
        }
        next = { ...curr, [b.section]: { ...(curr[b.section] || {}), ...vals } };
      } else {
        next = { ...curr };
        for (const key of Object.keys(b)) {
          if (allowedSections.has(key) && typeof b[key] === "object" && b[key] !== null) {
            next[key] = { ...(curr[key] || {}), ...b[key] };
          }
        }
      }
      await setAppData("settings", next);
      return sendJson(res, 200, { settings: next });
    }
  }

  if (pathname === "/api/theme") {
    if (req.method === "GET") return sendJson(res, 200, { theme: await getTheme() });
    if (req.method === "PUT") {
      const b = await readJson(req);
      const curr = await getTheme();
      const next = { ...curr };

      if (b.section === "additionalCss") {
        next.additionalCss = validateAdditionalCss(b.value ?? b.additionalCss ?? "");
      } else if (b.section && ["navbar", "appearance"].includes(b.section) && typeof b.values === "object" && b.values !== null) {
        next[b.section] = { ...(curr[b.section] || {}), ...b.values };
      } else {
        if (b.navbar && typeof b.navbar === "object") next.navbar = { ...(curr.navbar || {}), ...b.navbar };
        if (b.appearance && typeof b.appearance === "object") next.appearance = { ...(curr.appearance || {}), ...b.appearance };
        if (b.additionalCss !== undefined) next.additionalCss = validateAdditionalCss(b.additionalCss);
      }

      await setAppData("theme", next);
      return sendJson(res, 200, { theme: next });
    }
  }

  if (pathname === "/api/categories") {
    if (req.method === "GET") {
      const categories = await getCategories();
      const defaultCategory = (await getAppData("defaultCategory")) || categories[0] || "Main Edition";
      return sendJson(res, 200, { categories, defaultCategory });
    }
    if (req.method === "POST") {
      const b = await readJson(req);
      const name = typeof b.name === "string" ? b.name.trim().slice(0, 50) : "";
      if (!name) return sendJson(res, 400, { error: "Category name is required." });
      const cats = await getCategories();
      if (!cats.includes(name)) cats.push(name);
      await setAppData("categories", cats);
      return sendJson(res, 201, { categories: cats });
    }
  }

  if (pathname === "/api/categories/default" && req.method === "POST") {
    const b = await readJson(req);
    const name = typeof b.name === "string" ? b.name.trim() : "";
    if (name) {
      await setAppData("defaultCategory", name);
      return sendJson(res, 200, { defaultCategory: name });
    }
    return sendJson(res, 400, { error: "Category name is required." });
  }

  const catMatch = pathname.match(/^\/api\/categories\/(.+)$/);
  if (catMatch && pathname !== "/api/categories/default") {
    const oldName = catMatch[1];
    if (req.method === "PUT") {
      const b = await readJson(req);
      const newName = typeof b.name === "string" ? b.name.trim().slice(0, 50) : "";
      if (!newName) return sendJson(res, 400, { error: "New category name is required." });
      let cats = await getCategories();
      const idx = cats.indexOf(oldName);
      if (idx !== -1) {
        cats[idx] = newName;
      } else if (!cats.includes(newName)) {
        cats.push(newName);
      }
      await setAppData("categories", cats);
      const defCat = await getAppData("defaultCategory");
      if (defCat === oldName) await setAppData("defaultCategory", newName);

      // Update any issues having the old category name
      const issues = await dbListIssues();
      for (const issue of issues) {
        if (issue.category === oldName) {
          issue.category = newName;
          await dbSaveIssue(issue);
        }
      }
      return sendJson(res, 200, { categories: cats });
    }
    if (req.method === "DELETE") {
      let cats = await getCategories();
      cats = cats.filter(c => c !== oldName);
      await setAppData("categories", cats);
      return sendJson(res, 200, { categories: cats });
    }
  }

  if (pathname === "/api/pages") {
    if (req.method === "GET") return sendJson(res, 200, { pages: await getPages() });
    if (req.method === "POST") {
      const b = await readJson(req);
      const title = typeof b.title === "string" ? b.title.trim().slice(0, 120) : "";
      if (!title) return sendJson(res, 400, { error: "Page title is required." });
      const slug = slugify(b.slug || title);
      if (!slug) return sendJson(res, 400, { error: "Valid page slug is required." });
      const status = b.status === "draft" ? "draft" : b.status === "public" || !b.status ? "public" : null;
      if (!status) return sendJson(res, 400, { error: "Invalid page status." });
      const pages = await getPages();
      if (pages.some(p => p.slug === slug)) return sendJson(res, 409, { error: "A page with this slug already exists." });
      const newPage = {
        slug,
        title,
        content: typeof b.content === "string" ? b.content : "",
        status,
        createdAt: new Date().toISOString(),
        updatedAt: new Date().toISOString()
      };
      pages.push(newPage);
      await setAppData("pages", pages);
      return sendJson(res, 201, { page: newPage });
    }
  }

  const pageMatch = pathname.match(/^\/api\/pages\/([a-z0-9-]+)$/);
  if (pageMatch) {
    const slug = pageMatch[1];
    let pages = await getPages();
    const idx = pages.findIndex(p => p.slug === slug);
    if (idx === -1) return sendJson(res, 404, { error: "Page not found." });
    if (req.method === "PUT") {
      const b = await readJson(req);
      const nextTitle = typeof b.title === "string" && b.title.trim() ? b.title.trim().slice(0, 120) : pages[idx].title;
      const nextStatus = b.status !== undefined
        ? (["public", "draft"].includes(b.status) ? b.status : null)
        : pages[idx].status;
      if (!nextStatus) return sendJson(res, 400, { error: "Invalid page status." });
      const nextSlug = b.slug ? slugify(b.slug) : pages[idx].slug;
      if (!nextSlug) return sendJson(res, 400, { error: "Invalid page slug." });
      if (nextSlug !== slug && pages.some(p => p.slug === nextSlug)) {
        return sendJson(res, 409, { error: "A page with this slug already exists." });
      }
      pages[idx] = {
        slug: nextSlug,
        title: nextTitle,
        content: typeof b.content === "string" ? b.content : pages[idx].content,
        status: nextStatus,
        createdAt: pages[idx].createdAt,
        updatedAt: new Date().toISOString()
      };
      await setAppData("pages", pages);
      return sendJson(res, 200, { page: pages[idx] });
    }
    if (req.method === "DELETE") {
      pages = pages.filter(p => p.slug !== slug);
      await setAppData("pages", pages);
      return sendJson(res, 200, { deleted: slug });
    }
  }

  // ----- Issues API -----
  if (pathname === "/api/issues") {
    if (req.method === "GET") {
      const issues = await dbListIssues();
      return sendJson(res, 200, { issues: issues.map(i => publicIssue(i, baseUrl)) });
    }
    if (req.method === "POST") {
      const body = await readJson(req);
      const id = crypto.randomBytes(6).toString("hex");
      const title = typeof body.name === "string" && body.name.trim()
        ? body.name.trim().slice(0, 120)
        : typeof body.title === "string" && body.title.trim()
        ? body.title.trim().slice(0, 120)
        : "Untitled Edition";
      const date = typeof body.date === "string" && /^\d{4}-\d{2}-\d{2}/.test(body.date)
        ? body.date.slice(0, 10)
        : new Date().toISOString().slice(0, 10);
      const status = ["public", "draft", "scheduled"].includes(body.status) ? body.status : (body.status ? null : "draft");
      if (!status) return sendJson(res, 400, { error: "Invalid edition status." });
      const alias = body.alias ? slugify(body.alias) : "";
      if (alias) {
        const existing = await dbListIssues();
        if (existing.some(i => i.alias === alias)) {
          return sendJson(res, 409, { error: "An edition with this URL alias already exists." });
        }
      }

      const decoded = await decodeAndValidateFiles(body.files);

      const issue = {
        id,
        name: title,
        title,
        date,
        category: typeof body.category === "string" && body.category.trim() ? body.category.trim().slice(0, 50) : "Main Edition",
        status,
        uploadType: ["mixed", "pdf", "images"].includes(body.uploadType) ? body.uploadType : "mixed",
        metaTitle: typeof body.metaTitle === "string" ? body.metaTitle.slice(0, 160) : "",
        metaDescription: typeof body.metaDescription === "string" ? body.metaDescription.slice(0, 500) : "",
        scheduledAt: body.scheduledAt || null,
        publishedAt: status === "public" ? new Date().toISOString() : null,
        alias,
        featured: Boolean(body.featured),
        views: 0,
        viewsByMonth: {},
        files: [],
        areas: Array.isArray(body.areas) ? body.areas : [],
        createdAt: new Date().toISOString()
      };
      const savedIssue = await dbPersistIssueAndFiles(issue, decoded, true);
      return sendJson(res, 201, { issue: publicIssue(savedIssue, baseUrl) });
    }
  }

  const issueMatch = pathname.match(/^\/api\/issues\/([a-f0-9]{12})$/);
  if (issueMatch) {
    const id = issueMatch[1];
    const issue = await dbGetIssue(id);
    if (!issue) return sendJson(res, 404, { error: "Edition not found." });

    if (req.method === "GET") {
      return sendJson(res, 200, { issue: publicIssue(issue, baseUrl) });
    }
    if (req.method === "PUT") {
      const body = await readJson(req);
      if (body.name || body.title) {
        const val = String(body.name || body.title).trim().slice(0, 120);
        if (val) {
          issue.name = val;
          issue.title = val;
        }
      }
      if (body.date && /^\d{4}-\d{2}-\d{2}/.test(String(body.date))) issue.date = String(body.date).slice(0, 10);
      if (body.category && typeof body.category === "string") issue.category = body.category.trim().slice(0, 50);
      if (body.metaTitle !== undefined && typeof body.metaTitle === "string") issue.metaTitle = body.metaTitle.slice(0, 160);
      if (body.metaDescription !== undefined && typeof body.metaDescription === "string") issue.metaDescription = body.metaDescription.slice(0, 500);
      if (body.uploadType && ["mixed", "pdf", "images"].includes(body.uploadType)) issue.uploadType = body.uploadType;
      if (body.status !== undefined) {
        if (!["public", "draft", "scheduled"].includes(body.status)) {
          return sendJson(res, 400, { error: "Invalid edition status." });
        }
        issue.status = body.status;
        if (body.status === "public" && !issue.publishedAt) {
          issue.publishedAt = new Date().toISOString();
        }
      }
      if (body.alias !== undefined) {
        const nextAlias = body.alias ? slugify(body.alias) : "";
        if (nextAlias) {
          const existing = await dbListIssues();
          if (existing.some(i => i.id !== id && i.alias === nextAlias)) {
            return sendJson(res, 409, { error: "An edition with this URL alias already exists." });
          }
        }
        issue.alias = nextAlias;
      }
      if (body.featured !== undefined) issue.featured = Boolean(body.featured);
      if (body.scheduledAt !== undefined) issue.scheduledAt = body.scheduledAt;
      if (body.areas !== undefined && Array.isArray(body.areas)) issue.areas = body.areas;

      if (body.files && Array.isArray(body.files) && body.files.length > 0) {
        const decoded = await decodeAndValidateFiles(body.files);
        issue.updatedAt = new Date().toISOString();
        const savedIssue = await dbPersistIssueAndFiles(issue, decoded, true);
        return sendJson(res, 200, { issue: publicIssue(savedIssue, baseUrl) });
      }
      if (Array.isArray(body.fileOrder)) {
        const reordered = await dbReorderIssueFiles(issue, body.fileOrder);
        if (!reordered) return sendJson(res, 400, { error: "Invalid page order list." });
        return sendJson(res, 200, { issue: publicIssue(reordered, baseUrl) });
      }

      issue.updatedAt = new Date().toISOString();
      await dbSaveIssue(issue);
      return sendJson(res, 200, { issue: publicIssue(issue, baseUrl) });
    }
    if (req.method === "DELETE") {
      await dbDeleteIssue(id);
      return sendJson(res, 200, { deleted: id });
    }
  }

  // ----- Public Reader & Pages endpoints -----
  if (isReadMethod && pathname === "/api/public-pages") {
    const pages = (await getPages()).filter(p => p.status === "public").map(p => ({ slug: p.slug, title: p.title }));
    return sendJson(res, 200, { pages });
  }

  if (isReadMethod && pathname === "/api/public-config") {
    const [settings, theme, pages] = await Promise.all([getSettings(), getTheme(), getPages()]);
    return sendJson(res, 200, {
      ...publicSettings(settings),
      theme,
      pages: pages.filter(p => p.status === "public").map(p => ({ slug: p.slug, title: p.title }))
    });
  }

  const pubPageMatch = pathname.match(/^\/api\/public-pages\/([a-z0-9-]+)$/);
  if (isReadMethod && pubPageMatch) {
    const page = (await getPages()).find(p => p.slug === pubPageMatch[1] && p.status === "public");
    if (!page) return sendJson(res, 404, { error: "Page not found." });
    return sendJson(res, 200, { page });
  }

  const pubHtmlMatch = pathname.match(/^\/page\/([a-z0-9-]+)$/);
  if (isReadMethod && pubHtmlMatch) {
    return serveFile(res, path.join(PUBLIC_DIR, "info-page.html"), "text/html; charset=utf-8");
  }

  // ----- Public Archive summary list (public editions only) -----
  if (isReadMethod && pathname === "/api/reader/archive") {
    const allPublic = (await dbListIssues()).filter(i => i.status === "public");
    return sendJson(res, 200, {
      editions: allPublic.map(i => ({
        id: i.id,
        name: i.name || i.title || "Untitled Edition",
        date: i.date,
        category: i.category || "Main Edition",
        alias: i.alias || "",
        url: `/paper/${i.alias || i.id}`,
        thumbnailUrl: i.files?.[0]
          ? `/media/${i.id}/thumbnail/${i.files[0].path.replace(/\.[^.]+$/, "")}-120.webp`
          : `/media/${i.id}/thumbnail/01-120.webp`
      }))
    });
  }

  // ----- Public Reader API endpoint -----
  const readerApiMatch = pathname.match(/^\/api\/reader\/([a-z0-9-]+)$/);
  if (isReadMethod && readerApiMatch) {
    const key = readerApiMatch[1];
    let issue = null;
    const allPublic = (await dbListIssues()).filter(i => i.status === "public");
    if (key === "latest" || key === "current") {
      issue = allPublic[0] || null;
    } else {
      issue = await dbFindIssue(key);
    }

    if (!issue || (issue.status && issue.status !== "public")) {
      console.info(`Public edition lookup ${issue ? "unpublished" : "not found"}: ${key}`);
      return sendJson(res, 404, { error: "This edition is unavailable." });
    }

    const idx = allPublic.findIndex(i => i.id === issue.id);
    const newerIssue = idx > 0 ? { name: allPublic[idx - 1].name || allPublic[idx - 1].title, url: `/paper/${allPublic[idx - 1].alias || allPublic[idx - 1].id}` } : null;
    const olderIssue = idx < allPublic.length - 1 && idx !== -1 ? { name: allPublic[idx + 1].name || allPublic[idx + 1].title, url: `/paper/${allPublic[idx + 1].alias || allPublic[idx + 1].id}` } : null;
    const [rawSettings, theme] = await Promise.all([getSettings(), getTheme()]);

    return sendJson(res, 200, {
      issue: publicIssue(issue, baseUrl),
      newerIssue,
      olderIssue,
      settings: publicSettings(rawSettings),
      theme
    });
  }

  // Reader app page fallback & /demo alias
  if (isReadMethod && (pathname === "/paper" || pathname === "/paper/" || pathname === "/site" || pathname === "/demo")) {
    const allPublic = (await dbListIssues()).filter(i => i.status === "public");
    const latest = allPublic[0] || (localFileStorageEnabled ? getDemoIssue() : null);
    if (latest) {
      res.writeHead(302, { Location: `/paper/${latest.alias || latest.id}` });
      return res.end();
    }
    return serveFile(res, path.join(PUBLIC_DIR, "paper.html"), "text/html; charset=utf-8");
  }

  // Reader app page for specific edition
  const paperMatch = pathname.match(/^\/paper\/([a-z0-9-]+)$/);
  if (isReadMethod && paperMatch) {
    const rawKey = paperMatch[1];
    let issue = await dbFindIssue(rawKey);

    if (!issue || (issue.status && issue.status !== "public")) {
      console.info(`Public edition page ${issue ? "unpublished" : "not found"}: ${rawKey}`);
      return serveFile(res, path.join(PUBLIC_DIR, "paper.html"), "text/html; charset=utf-8", 404);
    }
    const month = new Date().toISOString().slice(0, 7);
    issue.views = (issue.views || 0) + 1;
    issue.viewsByMonth = issue.viewsByMonth || {};
    issue.viewsByMonth[month] = (issue.viewsByMonth[month] || 0) + 1;
    try {
      await dbSaveIssue(issue);
    } catch (err) {
      console.warn("View counter not saved:", err.message);
    }
    return serveFile(res, path.join(PUBLIC_DIR, "paper.html"), "text/html; charset=utf-8");
  }

  // ----- Static Uploaded Images (/uploads/*) -----
  if (isReadMethod && pathname.startsWith("/uploads/")) {
    const filename = path.basename(pathname);
    const uploadsRoot = path.join(PUBLIC_DIR, "uploads");
    const targetPath = path.join(uploadsRoot, filename);
    const ext = path.extname(filename).toLowerCase();
    // Never execute uploaded SVG as inline document
    if (ext === ".svg") {
      res.writeHead(404, { "Content-Type": "text/plain; charset=utf-8" });
      return res.end("Upload not found");
    }
    const mime = {
      ".png": "image/png",
      ".jpg": "image/jpeg",
      ".jpeg": "image/jpeg",
      ".webp": "image/webp",
      ".ico": "image/x-icon",
      ".gif": "image/gif"
    }[ext] || "application/octet-stream";
    return serveFile(res, targetPath, mime, 200, {}, uploadsRoot);
  }

  // ----- Media files & Variant streaming -----
  const mediaMatch = pathname.match(/^\/media\/([a-z0-9-]+)\/(?:(optimized|thumbnail|thumbnails|thumb-120|thumb-60|original)\/)?((?:[0-9]{2}|rev-[0-9]+-[a-f0-9]{6}-[0-9]{2}|[a-zA-Z0-9_.-]+)\.(?:pdf|jpg|jpeg|png|webp|gif))$/);
  if (isReadMethod && mediaMatch) {
    const issueId = mediaMatch[1];
    const variant = mediaMatch[2] || "original";
    const filename = mediaMatch[3];

    // Enforce publication access policy: drafts/scheduled/private media stay hidden from unauthenticated readers
    const mediaIssue = await dbFindIssue(issueId);
    if (!mediaIssue || (mediaIssue.status && mediaIssue.status !== "public" && !admin)) {
      res.writeHead(404, { "Content-Type": "text/plain; charset=utf-8" });
      return res.end("Media not found");
    }
    const resolvedIssueId = mediaIssue.id || issueId;

    // 1. If database mode is active and original file was requested
    if (useDb && pool && variant === "original") {
      const file = await dbGetFileByPath(resolvedIssueId, filename);
      if (file && file.data) {
        return streamBuffer(req, res, file.data, file.type);
      }
    }

    // 2. Resolve on disk via imagePipeline (or hydrate from DB if container disk restarted)
    const issueDir = path.join(DATA_DIR, resolvedIssueId);
    const parsed = path.parse(filename);
    const baseName = parsed.name.replace(/-(120|60)$/, "");
    const isDemoIssue = (resolvedIssueId === DEMO_ISSUE_ID || issueId === "demo");
    const isDemoPage = isDemoIssue && /^0[1-8]$/.test(baseName);

    let fallbackOriginal = null;
    if (isDemoPage && fs.existsSync(path.join(PUBLIC_DIR, "demo-page.jpg"))) {
      fallbackOriginal = path.join(PUBLIC_DIR, "demo-page.jpg");
    }

    let resolved = await resolveImageVariant(issueDir, variant, filename, fallbackOriginal);
    if (!resolved && useDb && pool) {
      const dbMaster = await dbGetFileByBaseName(resolvedIssueId, baseName);
      if (dbMaster && dbMaster.data && !dbMaster.file_path.endsWith(".pdf")) {
        try {
          await processPageImage(dbMaster.data, issueDir, dbMaster.file_path);
          resolved = await resolveImageVariant(issueDir, variant, filename, fallbackOriginal);
        } catch (err) {
          console.warn("DB variant generation failed:", err.message);
        }
      }
    }
    if (resolved) {
      return streamFile(req, res, resolved.diskPath, resolved.mime);
    }

    // Check if legacy direct file exists in issueDir
    const legacyPath = path.join(issueDir, filename);
    if (fs.existsSync(legacyPath)) {
      const ext = path.extname(filename).toLowerCase();
      return streamFile(req, res, legacyPath, MIME_BY_EXTENSION[ext] || "application/octet-stream");
    }

    // Check fallback demo page for demo issue
    if (isDemoPage && fallbackOriginal && (filename === "01.jpg" || variant === "original")) {
      return streamFile(req, res, fallbackOriginal, "image/jpeg");
    }

    res.writeHead(404, { "Content-Type": "text/plain; charset=utf-8" });
    return res.end("Media not found");
  }

  // ----- Health check endpoint -----
  if (isReadMethod && pathname === "/api/health") {
    res.setHeader("X-App-Uptime", String(Math.floor(process.uptime())));
    res.setHeader("X-App-Version", "1.0.0");
    res.setHeader("X-App-Environment", process.env.NODE_ENV || "development");

    if (databaseConfig.mode === "unavailable") {
      return sendJson(res, 503, { status: "error", db: "unavailable" });
    }

    if (databaseConfigured) {
      if (!useDb || !pool) {
        return sendJson(res, 503, { status: "error", db: "unavailable" });
      }
      try {
        await pool.query("SELECT 1");
        const payload = { status: "ok", db: "connected" };
        if (url.searchParams.get("details") === "1" || url.searchParams.get("verbose") === "1") {
          payload.uptime = Math.floor(process.uptime());
          payload.version = "1.0.0";
          payload.environment = process.env.NODE_ENV || "development";
        }
        return sendJson(res, 200, payload);
      } catch (error) {
        databaseInitializationError = error;
        return sendJson(res, 503, { status: "error", db: "unavailable" });
      }
    }

    const localPayload = { status: "ok", db: localFileStorageEnabled ? "local-file" : "fallback-local-file" };
    if (url.searchParams.get("details") === "1" || url.searchParams.get("verbose") === "1") {
      localPayload.uptime = Math.floor(process.uptime());
      localPayload.version = "1.0.0";
      localPayload.environment = process.env.NODE_ENV || "development";
    }
    return sendJson(res, 200, localPayload);
  }

  // ----- Static assets (HTML, CSS, JS) -----
  if (isReadMethod && (pathname === "/" || lowerPath === "/index.html")) {
    return serveFile(res, path.join(PUBLIC_DIR, "index.html"), "text/html; charset=utf-8", 200, { "Cache-Control": "no-store, private" });
  }

  const staticMap = {
    "/logo.png": ["logo.png", "image/png"],
    "/favicon.ico": ["logo.png", "image/png"],
    "/styles.css": ["styles.css", "text/css; charset=utf-8"],
    "/app.js": ["app.js", "text/javascript; charset=utf-8"],
    "/login.css": ["login.css", "text/css; charset=utf-8"],
    "/login.js": ["login.js", "text/javascript; charset=utf-8"],
    "/paper.js": ["paper.js", "text/javascript; charset=utf-8"],
    "/info-page.js": ["info-page.js", "text/javascript; charset=utf-8"]
  };
  if (isReadMethod && staticMap[lowerPath]) {
    const [fname, ctype] = staticMap[lowerPath];
    return serveFile(res, path.join(PUBLIC_DIR, fname), ctype);
  }

  if (isReadMethod && pathname.startsWith("/paper/")) {
    return serveFile(res, path.join(PUBLIC_DIR, "paper.html"), "text/html; charset=utf-8", 404);
  }

  // Reject unauthenticated static fallback access to protected assets or dotfiles
  if (isReadMethod && !lowerPath.startsWith("/.") && !["/index.html", "/app.js"].includes(lowerPath)) {
    const candidate = path.resolve(path.join(PUBLIC_DIR, pathname.slice(1)));
    const publicRoot = path.resolve(PUBLIC_DIR);
    if (candidate.startsWith(publicRoot + path.sep) && fs.existsSync(candidate) && fs.statSync(candidate).isFile()) {
      const ext = path.extname(candidate).toLowerCase();
      const mime = MIME_BY_EXTENSION[ext] || "application/octet-stream";
      return serveFile(res, candidate, mime, 200, {}, publicRoot);
    }
  }

  // Fallback 404
  if (isApiRoute) {
    return sendJson(res, 404, { error: "API endpoint not found." });
  }
  res.writeHead(404, { "Content-Type": "text/plain; charset=utf-8" });
  res.end("Not found");
}

// ── Server bootstrap ────────────────────────────────────────────────────
global.dbReady = false;
const server = http.createServer((req, res) => {
  applySecurityHeaders(req, res);
  handleRequest(req, res).catch(err => {
    const errorId = crypto.randomBytes(6).toString("hex");
    if (err instanceof HttpInputError) {
      if (!res.headersSent) return sendJson(res, err.status, { error: err.message });
    }
    if (err instanceof StorageUnavailableError) {
      console.error(`Request ${errorId} failed during ${err.message}.`, databaseErrorDetails(err.cause || err));
    } else {
      console.error(`Request ${errorId} failed:`, err);
    }
    if (!res.headersSent) {
      const status = err instanceof StorageUnavailableError ? 503 : 500;
      const requestUrl = new URL(req.url || "/", "http://localhost");
      if (req.method === "GET" && (requestUrl.pathname === "/paper" || requestUrl.pathname.startsWith("/paper/"))) {
        return serveFile(res, path.join(PUBLIC_DIR, "paper.html"), "text/html; charset=utf-8", status, { "X-Error-ID": errorId });
      }
      res.setHeader("X-Error-ID", errorId);
      return sendJson(res, status, {
        error: status === 503 ? "Edition storage is temporarily unavailable." : "The server could not complete this request.",
        errorId
      });
    }
    else res.destroy();
  });
});

server.listen(PORT, HOST, () => {
  console.log(`🚀 Vachana Kranti listening on http://${HOST}:${PORT}`);
  if (isAdminConfigured()) {
    console.log("🔒 Administrator authentication: active and configured.");
  } else {
    console.warn("⚠️ Administrator authentication: NOT configured. Set ADMIN_EMAIL and ADMIN_PASSWORD in server environment.");
  }
  initializeDatabase()
    .then(() => {
      global.dbReady = true;
      if (!localFileStorageEnabled && !useDb) {
        console.warn("⚠️ Server started with database storage unavailable; edition requests will return 503.", {
          reason: databaseConfig.error || databaseErrorDetails(databaseInitializationError).code
        });
      } else {
        console.log("✅ System ready – API fully operational");
      }
    })
    .catch(err => {
      console.error("⚠️ Database initialization failed.", databaseErrorDetails(err));
      global.dbReady = true;
    });
});

// Periodic scheduler
const schedulerInterval = setInterval(() => {
  if (global.dbReady && (localFileStorageEnabled || useDb)) {
    activateDueSchedules().catch(e => console.error("Scheduler error:", e));
  }
}, 30_000);
schedulerInterval.unref();

// Graceful shutdown handling
let shuttingDown = false;
function handleShutdown(signal) {
  if (shuttingDown) return;
  shuttingDown = true;
  clearInterval(schedulerInterval);
  if (databaseRetryTimer) clearTimeout(databaseRetryTimer);
  console.log(`\nReceived ${signal}. Starting graceful shutdown...`);
  server.close(async () => {
    console.log("HTTP server closed.");
    if (pool) {
      try {
        await pool.end();
        console.log("Database connection pool drained.");
      } catch (err) {
        console.error("Error draining database pool:", err.message);
      }
    }
    process.exit(0);
  });
  // Immediately close idle HTTP keep-alive sockets so shutdown does not stall
  server.closeIdleConnections?.();

  setTimeout(() => {
    server.closeAllConnections?.();
    console.error("Graceful shutdown timed out. Forcing exit.");
    process.exit(1);
  }, 5_000).unref();
}

process.on("SIGTERM", () => handleShutdown("SIGTERM"));
process.on("SIGINT", () => handleShutdown("SIGINT"));
