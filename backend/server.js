import express from "express";
import crypto from "node:crypto";
import { GoogleAuth } from "google-auth-library";
import { google } from "googleapis";
import { cert, getApps, initializeApp } from "firebase-admin/app";
import { getFirestore, FieldValue } from "firebase-admin/firestore";

const app = express();
app.disable("x-powered-by");
app.use(express.json({ limit: "32kb" }));

const PORT = Number(process.env.PORT || 10000);
const PROJECT_ID = process.env.FIREBASE_PROJECT_ID || "safe-read-ab7e2";
const FOLDER_ID = process.env.DRIVE_FOLDER_ID || "1-jkE425-IPcQxdJuH9ioYJhVk-so9qyU";
const SERVICE_ACCOUNT_RAW = process.env.GOOGLE_SERVICE_ACCOUNT_JSON;
const ADMIN_TOKEN = process.env.ADMIN_TOKEN;
const ALLOWED_ORIGIN = process.env.ALLOWED_ORIGIN || "https://safe-read.onrender.com";

let db = null;
let drive = null;
let configError = null;

try {
  if (!SERVICE_ACCOUNT_RAW) throw new Error("GOOGLE_SERVICE_ACCOUNT_JSON is not configured");
  const credentials = JSON.parse(SERVICE_ACCOUNT_RAW);
  if (!credentials.client_email || !credentials.private_key) throw new Error("Service account JSON is missing client_email/private_key");
  const auth = new GoogleAuth({ credentials, scopes: ["https://www.googleapis.com/auth/drive.readonly"] });
  drive = google.drive({ version: "v3", auth });
  const firebaseApp = getApps().length ? getApps()[0] : initializeApp({ credential: cert(credentials), projectId: PROJECT_ID });
  db = getFirestore(firebaseApp);
} catch (error) {
  configError = error.message;
  console.error("Startup configuration:", configError);
}

app.use((req, res, next) => {
  const origin = req.headers.origin;
  if (origin === ALLOWED_ORIGIN || !origin) {
    if (origin) res.setHeader("Access-Control-Allow-Origin", origin);
    res.setHeader("Vary", "Origin");
    res.setHeader("Access-Control-Allow-Methods", "GET,PUT,OPTIONS");
    res.setHeader("Access-Control-Allow-Headers", "Content-Type,Authorization");
  }
  if (req.method === "OPTIONS") return res.sendStatus(204);
  next();
});

function ready(res) {
  if (!drive || !db) {
    res.status(503).json({ error: "Drive/Firebase connection is not configured yet." });
    return false;
  }
  return true;
}
function admin(req, res, next) {
  if (!ADMIN_TOKEN) return res.status(503).json({ error: "Admin access is not configured." });
  const supplied = (req.headers.authorization || "").replace(/^Bearer\s+/i, "");
  const a = Buffer.from(supplied);
  const b = Buffer.from(ADMIN_TOKEN);
  if (a.length !== b.length || !crypto.timingSafeEqual(a, b)) return res.status(401).json({ error: "Unauthorized" });
  next();
}
async function getDriveFiles() {
  const files = [];
  let pageToken;
  do {
    const result = await drive.files.list({
      q: `'${FOLDER_ID}' in parents and trashed = false and (mimeType = 'application/pdf' or mimeType = 'application/vnd.openxmlformats-officedocument.wordprocessingml.document')`,
      fields: "nextPageToken,files(id,name,mimeType,size,modifiedTime)",
      pageSize: 1000,
      orderBy: "name",
      pageToken,
      supportsAllDrives: true,
      includeItemsFromAllDrives: true
    });
    files.push(...(result.data.files || []));
    pageToken = result.data.nextPageToken || undefined;
  } while (pageToken);
  return files;
}

app.get("/healthz", (_req, res) => res.json({ ok: true, configured: Boolean(drive && db), configurationError: configError || undefined }));
app.get("/api/tests", async (_req, res) => {
  if (!ready(res)) return;
  try {
    const snap = await db.collection("tests").where("isPublished", "==", true).get();
    const items = snap.docs.map(doc => ({ id: doc.id, title: doc.data().title || "בחינה", mimeType: doc.data().mimeType || "application/pdf" }));
    items.sort((a,b) => a.title.localeCompare(b.title, "he"));
    res.setHeader("Cache-Control", "no-store");
    res.json({ tests: items });
  } catch (error) {
    console.error("Public list failed:", error.message);
    res.status(500).json({ error: "לא ניתן לטעון את רשימת הבחינות." });
  }
});

app.get("/api/tests/:id/file", async (req, res) => {
  if (!ready(res)) return;
  try {
    const doc = await db.collection("tests").doc(req.params.id).get();
    if (!doc.exists || doc.data().isPublished !== true) return res.sendStatus(404);
    const meta = await drive.files.get({ fileId: req.params.id, fields: "id,name,mimeType,parents", supportsAllDrives: true });
    if (!["application/pdf", "application/vnd.openxmlformats-officedocument.wordprocessingml.document"].includes(meta.data.mimeType) || !(meta.data.parents || []).includes(FOLDER_ID)) return res.sendStatus(404);
    const safeName = (meta.data.name || "exam.pdf").replace(/[\r\n"]/g, "_");
    res.setHeader("Content-Type", meta.data.mimeType);
    res.setHeader("Content-Disposition", `inline; filename="exam.pdf"; filename*=UTF-8''${encodeURIComponent(safeName)}`);
    res.setHeader("Cache-Control", "no-store");
    const file = await drive.files.get({ fileId: req.params.id, alt: "media", supportsAllDrives: true }, { responseType: "stream" });
    file.data.on("error", error => { console.error("Drive stream:", error.message); if (!res.headersSent) res.sendStatus(502); else res.destroy(error); });
    file.data.pipe(res);
  } catch (error) {
    console.error("PDF delivery failed:", error.message);
    if (!res.headersSent) res.status(404).json({ error: "הבחינה לא נמצאה." });
  }
});

app.get("/api/admin/tests", admin, async (_req, res) => {
  if (!ready(res)) return;
  try {
    const [files, published] = await Promise.all([
      getDriveFiles(),
      db.collection("tests").get()
    ]);
    const states = new Map(published.docs.map(d => [d.id, d.data()]));
    res.setHeader("Cache-Control", "no-store");
    res.json({ tests: files.map(f => ({
      id: f.id, title: states.get(f.id)?.title || f.name,
      isPublished: states.get(f.id)?.isPublished === true,
      mimeType: f.mimeType,
      modifiedTime: f.modifiedTime || null, size: f.size || null
    })) });
  } catch (error) {
    console.error("Admin list failed:", error.message);
    res.status(500).json({ error: "לא ניתן לקרוא את תיקיית המקור. בדוק הרשאות Drive." });
  }
});

app.put("/api/admin/tests/:id", admin, async (req, res) => {
  if (!ready(res)) return;
  const { isPublished, title } = req.body || {};
  if (typeof isPublished !== "boolean") return res.status(400).json({ error: "isPublished must be boolean" });
  try {
    const file = await drive.files.get({ fileId: req.params.id, fields: "id,name,mimeType,parents", supportsAllDrives: true });
    if (!["application/pdf", "application/vnd.openxmlformats-officedocument.wordprocessingml.document"].includes(file.data.mimeType) || !(file.data.parents || []).includes(FOLDER_ID)) return res.sendStatus(404);
    const safeTitle = typeof title === "string" && title.trim() ? title.trim().slice(0, 180) : file.data.name;
    await db.collection("tests").doc(req.params.id).set({
      title: safeTitle, mimeType: file.data.mimeType, isPublished, sourceFolderId: FOLDER_ID, updatedAt: FieldValue.serverTimestamp()
    }, { merge: true });
    res.json({ ok: true, id: req.params.id, title: safeTitle, isPublished });
  } catch (error) {
    console.error("Publish update failed:", error.message);
    res.status(500).json({ error: "לא ניתן לשמור את הגדרת הפרסום." });
  }
});

app.listen(PORT, "0.0.0.0", () => console.log(`Safe-Read Drive API listening on ${PORT}`));
