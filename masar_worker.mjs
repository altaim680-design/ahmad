// masar_nobilling/worker/api.ts
import { env } from "cloudflare:workers";

// masar_nobilling/worker/media.ts
var PART = 192 * 1024;
var MEDIA_LIMIT = 2 * 1024 * 1024;
var MEDIA_BUDGET_RAW = 150 * 1024 * 1024;
var LEGACY_FILE_LIMIT = 25 * 1024 * 1024;
var StorageFull = class extends Error {
};
function encode(bytes) {
  const native = bytes.toBase64;
  if (native) return native.call(bytes);
  let s = "";
  for (let i = 0; i < bytes.length; i += 8192) s += String.fromCharCode(...bytes.subarray(i, i + 8192));
  return btoa(s);
}
function decode(base64) {
  const native = Uint8Array.fromBase64;
  if (native) return native(base64);
  return Uint8Array.from(atob(base64), (x) => x.charCodeAt(0));
}
async function saveMedia(db2, key, bytes) {
  if (!bytes.length || bytes.length > MEDIA_LIMIT) throw new Error("invalid media size");
  const statements = [db2.prepare(
    "INSERT INTO masar_media (object_key,size) SELECT ?,? WHERE (SELECT COALESCE(SUM(size),0) FROM masar_media)+?<=?"
  ).bind(key, bytes.length, bytes.length, MEDIA_BUDGET_RAW)];
  for (let off = 0; off < bytes.length; off += PART) {
    statements.push(db2.prepare("INSERT INTO masar_media_parts (object_key,part_no,data_b64) SELECT ?,?,? WHERE EXISTS(SELECT 1 FROM masar_media WHERE object_key=?)").bind(key, off / PART, encode(bytes.subarray(off, off + PART)), key));
  }
  const result = await db2.batch(statements);
  if (result[0]?.meta.changes !== 1) throw new StorageFull("storage full");
}
async function removeMedia(db2, key) {
  await db2.batch([
    db2.prepare("DELETE FROM masar_media_parts WHERE object_key=?").bind(key),
    db2.prepare("DELETE FROM masar_media WHERE object_key=?").bind(key)
  ]);
}
async function readMedia(db2, key) {
  const meta = await db2.prepare("SELECT size FROM masar_media WHERE object_key=?").bind(key).first();
  if (!meta || meta.size > LEGACY_FILE_LIMIT) return null;
  const rows = await db2.prepare("SELECT part_no,data_b64 FROM masar_media_parts WHERE object_key=? ORDER BY part_no").bind(key).all();
  const parts = rows.results || [];
  if (!parts.length || parts.some((p, i) => p.part_no !== i)) return null;
  const bytes = new Uint8Array(meta.size);
  let n = 0;
  for (const p of parts) {
    let chunk;
    try {
      chunk = decode(p.data_b64);
    } catch {
      return null;
    }
    if (n + chunk.length > meta.size) return null;
    bytes.set(chunk, n);
    n += chunk.length;
  }
  return n === meta.size ? { body: bytes, size: n } : null;
}

// masar_nobilling/worker/api.ts
var db = () => env.DB;
var json = (data, status = 200, headers = {}) => Response.json(data, { status, headers });
var now = () => (/* @__PURE__ */ new Date()).toISOString();
var token = () => {
  const bytes = crypto.getRandomValues(new Uint8Array(32));
  return Array.from(bytes, (v) => v.toString(16).padStart(2, "0")).join("");
};
var digest = async (value) => {
  const bytes = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(value));
  return Array.from(new Uint8Array(bytes), (v) => v.toString(16).padStart(2, "0")).join("");
};
var normalizePhone = (value) => String(value || "").replace(/[\s()-]/g, "");
var phoneOk = (value) => /^\+[1-9]\d{7,14}$/.test(value);
var normalizeEmail = (value) => String(value || "").trim().toLowerCase();
var emailOk = (value) => /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(value) && value.length <= 254;
var OTP_CIPHER_PREFIX = "enc:v1:";
var hexBytes = (value) => Uint8Array.from(value.match(/.{2}/g) || [], (part) => parseInt(part, 16));
var toBase64 = (value) => btoa(Array.from(value, (byte) => String.fromCharCode(byte)).join(""));
var fromBase64 = (value) => Uint8Array.from(atob(value), (char) => char.charCodeAt(0));
var routePath = (request) => new URL(request.url).pathname.replace(/\/$/, "");
var safeListing = (r) => ({
  id: r.id,
  publicNo: r.public_no,
  type: r.type,
  origin: r.origin,
  destination: r.destination,
  description: r.description,
  weight: r.weight,
  availableDate: r.available_date,
  price: r.price,
  status: r.status,
  createdAt: r.created_at
});
async function userFor(request) {
  const cookie = request.headers.get("cookie") || "";
  const raw = cookie.match(/(?:^|;\s*)masar_session=([^;]+)/)?.[1];
  if (!raw) return null;
  const hash = await digest(decodeURIComponent(raw));
  const user = await db().prepare(`SELECT u.id,u.phone,u.email,u.name,u.city,u.role FROM sessions s JOIN users u ON u.id=s.user_id WHERE s.token_hash=? AND s.expires_at>? AND u.verified_at IS NOT NULL`).bind(hash, now()).first();
  if (!user) return null;
  if (user.role === "employee") {
    const staff = await db().prepare("SELECT active FROM staff WHERE phone=?").bind(user.phone).first();
    if (!staff?.active) return null;
  } else {
    const disabled = await db().prepare("SELECT value FROM settings WHERE key=?").bind(`disabled_user:${user.id}`).first();
    if (disabled?.value === "1") return null;
  }
  return user;
}
async function encryptWhatsAppToken(value) {
  const secret = env.WHATSAPP_SETTINGS_ENCRYPTION_KEY || "";
  if (!/^[\da-f]{64}$/i.test(secret)) throw new Error("WhatsApp encryption key is unavailable.");
  const key = await crypto.subtle.importKey("raw", hexBytes(secret), "AES-GCM", false, ["encrypt"]);
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const encrypted = await crypto.subtle.encrypt({ name: "AES-GCM", iv }, key, new TextEncoder().encode(value));
  const merged = new Uint8Array(iv.length + encrypted.byteLength);
  merged.set(iv);
  merged.set(new Uint8Array(encrypted), iv.length);
  return toBase64(merged);
}
async function decryptWhatsAppToken(value) {
  const secret = env.WHATSAPP_SETTINGS_ENCRYPTION_KEY || "";
  if (!/^[\da-f]{64}$/i.test(secret)) return null;
  try {
    const bytes = fromBase64(value), iv = bytes.slice(0, 12), cipher = bytes.slice(12);
    const key = await crypto.subtle.importKey("raw", hexBytes(secret), "AES-GCM", false, ["decrypt"]);
    const plain = await crypto.subtle.decrypt({ name: "AES-GCM", iv }, key, cipher);
    return new TextDecoder().decode(plain);
  } catch {
    return null;
  }
}
async function encryptOtp(code) {
  try {
    return `${OTP_CIPHER_PREFIX}${await encryptWhatsAppToken(code)}`;
  } catch {
    return null;
  }
}
async function decryptOtp(value) {
  if (!value.startsWith(OTP_CIPHER_PREFIX)) return null;
  return decryptWhatsAppToken(value.slice(OTP_CIPHER_PREFIX.length));
}
async function emailConfig() {
  const [access, from] = await Promise.all([
    db().prepare("SELECT value FROM settings WHERE key='email_api_key_enc'").first(),
    db().prepare("SELECT value FROM settings WHERE key='email_from'").first()
  ]);
  if (!access?.value || !from?.value) return null;
  const apiKey = await decryptWhatsAppToken(access.value);
  return apiKey ? { apiKey, from: from.value } : null;
}
async function staffFor(request) {
  const u = await userFor(request);
  if (!u || u.role !== "employee") return false;
  const row = await db().prepare("SELECT phone FROM staff WHERE phone=? AND active=1").bind(u.phone).first();
  return Boolean(row);
}
async function staffPhoneFor(request) {
  const u = await userFor(request);
  if (!u || u.role !== "employee") return null;
  const row = await db().prepare("SELECT phone FROM staff WHERE phone=? AND active=1").bind(u.phone).first();
  return row?.phone || null;
}
async function siteOwnerPhone() {
  const saved = await db().prepare("SELECT value FROM settings WHERE key='site_owner_phone'").first();
  if (saved?.value) return saved.value;
  const first = await db().prepare("SELECT phone FROM staff ORDER BY created_at ASC LIMIT 1").first();
  if (!first?.phone) return null;
  await db().prepare("INSERT OR IGNORE INTO settings (key,value) VALUES ('site_owner_phone',?)").bind(first.phone).run();
  const owner = await db().prepare("SELECT value FROM settings WHERE key='site_owner_phone'").first();
  return owner?.value || null;
}
async function isSiteOwner(request) {
  const user = await userFor(request);
  if (!user || user.role !== "employee" || !await staffFor(request)) return false;
  return user.phone === await siteOwnerPhone();
}
async function body(request) {
  try {
    return await request.json();
  } catch {
    return {};
  }
}
async function publicListings(request) {
  const type = new URL(request.url).searchParams.get("type");
  const rows = await db().prepare(`SELECT id,public_no,type,origin,destination,description,weight,available_date,price,status,created_at FROM listings WHERE status='active' ${type === "load" || type === "truck" ? "AND type=?" : ""} ORDER BY id DESC LIMIT 100`).bind(...type === "load" || type === "truck" ? [type] : []).all();
  return json({ listings: (rows.results || []).map(safeListing) });
}
async function adminBootstrapStatus() {
  const marker = await db().prepare("SELECT value FROM settings WHERE key='admin_bootstrapped'").first();
  return json({ available: Boolean(env.ADMIN_BOOTSTRAP_KEY) && !marker, recoveryAvailable: Boolean(env.ADMIN_BOOTSTRAP_KEY) && Boolean(marker) });
}
async function adminBootstrap(request) {
  const data = await body(request);
  const key = String(data.key || "");
  const name = String(data.name || "").trim().slice(0, 100);
  const adminPhone = normalizePhone(data.adminPhone);
  if (!env.ADMIN_BOOTSTRAP_KEY) return json({ error: "\u0625\u0639\u062F\u0627\u062F \u0627\u0644\u0645\u062F\u064A\u0631 \u0627\u0644\u0623\u0648\u0644 \u063A\u064A\u0631 \u0645\u062A\u0627\u062D." }, 503);
  if (await digest(key) !== await digest(env.ADMIN_BOOTSTRAP_KEY)) return json({ error: "\u0645\u0641\u062A\u0627\u062D \u0627\u0644\u0625\u0639\u062F\u0627\u062F \u063A\u064A\u0631 \u0635\u062D\u064A\u062D." }, 401);
  if (!name || !phoneOk(adminPhone)) return json({ error: "\u0623\u062F\u062E\u0644 \u0627\u0633\u0645 \u0627\u0644\u0645\u062F\u064A\u0631 \u0648\u0631\u0642\u0645 \u0647\u0627\u062A\u0641\u0647 \u0628\u0627\u0644\u0635\u064A\u063A\u0629 \u0627\u0644\u062F\u0648\u0644\u064A\u0629." }, 400);
  const userId = crypto.randomUUID(), session = token(), sessionHash = await digest(session);
  const created = now(), expires = new Date(Date.now() + 30 * 864e5).toISOString();
  const result = await db().batch([
    db().prepare("INSERT INTO settings (key,value) SELECT 'admin_bootstrapped','1' WHERE NOT EXISTS (SELECT 1 FROM settings WHERE key='admin_bootstrapped')"),
    db().prepare("INSERT INTO settings (key,value) SELECT 'site_owner_phone',? WHERE changes()=1").bind(adminPhone),
    db().prepare("INSERT INTO staff (phone,name,active,created_at) SELECT ?,?,1,? WHERE changes()=1").bind(adminPhone, name, created),
    db().prepare("INSERT INTO users (id,phone,name,city,role,created_at,verified_at) SELECT ?,?,?,?, 'employee',?,? WHERE changes()=1").bind(userId, adminPhone, name, "", created, created),
    db().prepare("INSERT INTO sessions (token_hash,user_id,expires_at) SELECT ?,?,? WHERE changes()=1").bind(sessionHash, userId, expires)
  ]);
  if (Number(result[0]?.meta?.changes || 0) !== 1) return json({ error: "\u062A\u0645 \u0625\u0639\u062F\u0627\u062F \u0627\u0644\u0645\u062F\u064A\u0631 \u0645\u0646 \u0642\u0628\u0644." }, 409);
  return json({ ok: true, user: { name, phone: adminPhone, role: "employee" } }, 200, { "Set-Cookie": `masar_session=${session}; HttpOnly; Secure; SameSite=Lax; Path=/; Max-Age=2592000` });
}
async function adminRecover(request) {
  const data = await body(request), key = String(data.key || ""), phone = normalizePhone(data.adminPhone);
  if (!env.ADMIN_BOOTSTRAP_KEY) return json({ error: "\u0627\u0633\u062A\u0639\u0627\u062F\u0629 \u0627\u0644\u0625\u062F\u0627\u0631\u0629 \u063A\u064A\u0631 \u0645\u062A\u0627\u062D\u0629." }, 503);
  if (await digest(key) !== await digest(env.ADMIN_BOOTSTRAP_KEY)) return json({ error: "\u0645\u0641\u062A\u0627\u062D \u0627\u0644\u0627\u0633\u062A\u0639\u0627\u062F\u0629 \u063A\u064A\u0631 \u0635\u062D\u064A\u062D." }, 401);
  if (!phoneOk(phone)) return json({ error: "\u0623\u062F\u062E\u0644 \u0631\u0642\u0645 \u0627\u0644\u0645\u062F\u064A\u0631 \u0627\u0644\u0645\u0633\u062C\u0651\u0644 \u0628\u0627\u0644\u0635\u064A\u063A\u0629 \u0627\u0644\u062F\u0648\u0644\u064A\u0629." }, 400);
  const staffRow = await db().prepare("SELECT phone,name FROM staff WHERE phone=? AND active=1").bind(phone).first();
  if (!staffRow) return json({ error: "\u0631\u0642\u0645 \u0627\u0644\u0645\u062F\u064A\u0631 \u063A\u064A\u0631 \u0645\u0648\u062C\u0648\u062F \u0636\u0645\u0646 \u0627\u0644\u0645\u0648\u0638\u0641\u064A\u0646 \u0627\u0644\u0646\u0634\u0637\u064A\u0646." }, 404);
  let user = await db().prepare("SELECT id,phone,email,name,city,role FROM users WHERE phone=? AND role='employee'").bind(phone).first();
  if (!user) {
    user = { id: crypto.randomUUID(), phone, email: "", name: staffRow.name, city: "", role: "employee" };
    await db().prepare("INSERT INTO users (id,phone,name,city,role,created_at,verified_at) VALUES (?,?,?,?,'employee',?,?)").bind(user.id, phone, user.name, "", now(), now()).run();
  }
  const session = token(), sessionHash = await digest(session), expires = new Date(Date.now() + 30 * 864e5).toISOString();
  await db().prepare("INSERT INTO sessions (token_hash,user_id,expires_at) VALUES (?,?,?)").bind(sessionHash, user.id, expires).run();
  return json({ ok: true, user }, 200, { "Set-Cookie": `masar_session=${session}; HttpOnly; Secure; SameSite=Lax; Path=/; Max-Age=2592000` });
}
async function startVerification(request) {
  const data = await body(request), phone = normalizePhone(data.phone), email = normalizeEmail(data.email), action = data.action === "login" ? "login" : "register";
  const role = ["shipper", "carrier", "company"].includes(String(data.role)) ? String(data.role) : "shipper";
  const name = String(data.name || "").trim().slice(0, 100), city = String(data.city || "").trim().slice(0, 80);
  if (action === "login") {
    if (!phoneOk(phone)) return json({ error: "\u0623\u062F\u062E\u0644 \u0631\u0642\u0645 \u0627\u0644\u0647\u0627\u062A\u0641 \u0627\u0644\u0645\u0633\u062C\u0651\u0644 \u0628\u0627\u0644\u0635\u064A\u063A\u0629 \u0627\u0644\u062F\u0648\u0644\u064A\u0629." }, 400);
  } else {
    if (!emailOk(email)) return json({ error: "\u0623\u062F\u062E\u0644 \u0628\u0631\u064A\u062F\u0627\u064B \u0625\u0644\u0643\u062A\u0631\u0648\u0646\u064A\u0627\u064B \u0635\u0627\u0644\u062D\u0627\u064B \u0644\u0644\u062D\u0633\u0627\u0628." }, 400);
    if (!phoneOk(phone) || !name || !city) return json({ error: "\u0623\u062F\u062E\u0644 \u0627\u0644\u0627\u0633\u0645 \u0648\u0627\u0644\u0645\u062F\u064A\u0646\u0629 \u0648\u0631\u0642\u0645 \u0627\u0644\u0647\u0627\u062A\u0641 \u0628\u0627\u0644\u0635\u064A\u063A\u0629 \u0627\u0644\u062F\u0648\u0644\u064A\u0629." }, 400);
  }
  let existing = action === "login" ? await db().prepare("SELECT id,phone,role FROM users WHERE phone=? AND verified_at IS NOT NULL").bind(phone).first() : null;
  if (action === "login") {
    const employee = await db().prepare("SELECT phone FROM staff WHERE phone=? AND active=1").bind(phone).first();
    if (existing?.role === "employee" && !employee) return json({ error: "\u062D\u0633\u0627\u0628 \u0627\u0644\u0645\u0648\u0638\u0641 \u063A\u064A\u0631 \u0646\u0634\u0637. \u062A\u0648\u0627\u0635\u0644 \u0645\u0639 \u0625\u062F\u0627\u0631\u0629 \u0627\u0644\u0645\u0646\u0635\u0629." }, 403);
    if (!existing && employee) existing = { id: "", phone: employee.phone, role: "employee" };
    if (!existing) return json({ error: "\u0644\u0627 \u064A\u0648\u062C\u062F \u062D\u0633\u0627\u0628 \u0645\u0648\u062B\u0642 \u0628\u0647\u0630\u0627 \u0627\u0644\u0631\u0642\u0645." }, 404);
    if (existing.role !== "employee") {
      const disabled = await db().prepare("SELECT value FROM settings WHERE key=?").bind(`disabled_user:${existing.id}`).first();
      if (disabled?.value === "1") return json({ error: "\u0647\u0630\u0627 \u0627\u0644\u062D\u0633\u0627\u0628 \u0645\u0648\u0642\u0648\u0641. \u062A\u0648\u0627\u0635\u0644 \u0645\u0639 \u0625\u062F\u0627\u0631\u0629 \u0645\u0633\u0627\u0631." }, 403);
    }
  }
  if (action === "register") {
    const emailExisting = await db().prepare("SELECT id FROM users WHERE email=? AND verified_at IS NOT NULL").bind(email).first();
    if (emailExisting) return json({ error: "\u0647\u0630\u0627 \u0627\u0644\u0628\u0631\u064A\u062F \u0644\u062F\u064A\u0647 \u062D\u0633\u0627\u0628. \u0633\u062C\u0651\u0644 \u0627\u0644\u062F\u062E\u0648\u0644 \u0628\u0631\u0642\u0645 \u0627\u0644\u0647\u0627\u062A\u0641." }, 409);
    const duplicate = await db().prepare("SELECT id FROM users WHERE phone=? AND verified_at IS NOT NULL").bind(phone).first();
    if (duplicate) return json({ error: "\u0647\u0630\u0627 \u0627\u0644\u0631\u0642\u0645 \u0645\u0631\u062A\u0628\u0637 \u0628\u062D\u0633\u0627\u0628 \u0633\u0627\u0628\u0642. \u0633\u062C\u0651\u0644 \u0627\u0644\u062F\u062E\u0648\u0644 \u0628\u0647." }, 409);
  }
  const recent = await db().prepare("SELECT created_at,status FROM verification_requests WHERE phone=? AND status IN ('pending','sent') ORDER BY created_at DESC LIMIT 1").bind(phone).first();
  if (recent && Date.now() - Date.parse(recent.created_at) < 6e4) return json({ error: "\u0627\u0646\u062A\u0638\u0631 \u062F\u0642\u064A\u0642\u0629 \u0642\u0628\u0644 \u0637\u0644\u0628 \u0631\u0645\u0632 \u062C\u062F\u064A\u062F." }, 429);
  const id = crypto.randomUUID(), code = String(crypto.getRandomValues(new Uint32Array(1))[0] % 1e6).padStart(6, "0"), salt = token().slice(0, 24);
  const created = now(), expires = new Date(Date.now() + 10 * 60 * 1e3).toISOString();
  const hash = await encryptOtp(code);
  if (!hash) return json({ error: "\u0625\u0639\u062F\u0627\u062F \u0627\u0644\u062D\u0645\u0627\u064A\u0629 \u063A\u064A\u0631 \u0645\u0643\u062A\u0645\u0644. \u062A\u0648\u0627\u0635\u0644 \u0645\u0639 \u0625\u062F\u0627\u0631\u0629 \u0627\u0644\u0645\u0646\u0635\u0629." }, 503);
  await db().prepare("INSERT INTO verification_requests (id,phone,email,name,city,role,action,code_salt,code_hash,status,attempts,created_at,expires_at) VALUES (?,?,?,?,?,?,?,?,?,'pending',0,?,?)").bind(id, phone, email || null, name, city, action === "login" ? existing?.role || role : role, action, salt, hash, created, expires).run();
  return json({ requestId: id, expiresAt: expires, sentTo: phone, delivery: "employee_whatsapp" });
}
async function completeVerification(request) {
  const data = await body(request), id = String(data.requestId || ""), code = String(data.code || "");
  const req = await db().prepare("SELECT * FROM verification_requests WHERE id=?").bind(id).first();
  if (!req || Date.parse(req.expires_at) < Date.now()) return json({ error: "\u0627\u0646\u062A\u0647\u062A \u0635\u0644\u0627\u062D\u064A\u0629 \u0637\u0644\u0628 \u0627\u0644\u062A\u062D\u0642\u0642. \u0627\u0628\u062F\u0623 \u0645\u0646 \u062C\u062F\u064A\u062F." }, 410);
  if (req.status === "delivery_failed") return json({ error: "\u062A\u0639\u0630\u0631 \u0625\u0631\u0633\u0627\u0644 \u0627\u0644\u0631\u0645\u0632 \u0639\u0628\u0631 \u0648\u0627\u062A\u0633\u0627\u0628. \u0627\u0637\u0644\u0628 \u0631\u0645\u0632\u0627\u064B \u062C\u062F\u064A\u062F\u0627\u064B." }, 502);
  if (req.status === "locked") return json({ error: "\u062A\u0645 \u0625\u064A\u0642\u0627\u0641 \u0647\u0630\u0627 \u0627\u0644\u0631\u0645\u0632 \u0628\u0639\u062F \u0645\u062D\u0627\u0648\u0644\u0627\u062A \u062E\u0627\u0637\u0626\u0629. \u0627\u0637\u0644\u0628 \u0631\u0645\u0632\u0627\u064B \u062C\u062F\u064A\u062F\u0627\u064B." }, 429);
  if (req.status !== "sent") return json({ pending: true, error: "\u0637\u0644\u0628\u0643 \u0628\u0627\u0646\u062A\u0638\u0627\u0631 \u0645\u0648\u0638\u0641 \u0645\u0633\u0627\u0631 \u0644\u064A\u0631\u0633\u0644 \u0627\u0644\u0631\u0645\u0632 \u0639\u0628\u0631 \u0648\u0627\u062A\u0633\u0627\u0628." }, 202);
  if (Number(req.attempts || 0) >= 5) return json({ error: "\u062A\u062C\u0627\u0648\u0632\u062A \u0639\u062F\u062F \u0627\u0644\u0645\u062D\u0627\u0648\u0644\u0627\u062A. \u0627\u0637\u0644\u0628 \u0631\u0645\u0632\u0627\u064B \u062C\u062F\u064A\u062F\u0627\u064B." }, 429);
  const encryptedCode = await decryptOtp(req.code_hash);
  if (req.code_hash.startsWith(OTP_CIPHER_PREFIX) && !encryptedCode) return json({ error: "\u062A\u0639\u0630\u0631 \u0627\u0644\u062A\u062D\u0642\u0642 \u0645\u0646 \u0625\u0639\u062F\u0627\u062F \u0627\u0644\u062D\u0645\u0627\u064A\u0629. \u062A\u0648\u0627\u0635\u0644 \u0645\u0639 \u0625\u062F\u0627\u0631\u0629 \u0627\u0644\u0645\u0646\u0635\u0629." }, 503);
  const codeMatches = encryptedCode ? await digest(encryptedCode) === await digest(code) : !req.code_hash.startsWith(OTP_CIPHER_PREFIX) && await digest(`${req.code_salt}:${code}`) === req.code_hash;
  if (!/^\d{6}$/.test(code) || !codeMatches) {
    const attempts = Number(req.attempts || 0) + 1;
    await db().prepare("UPDATE verification_requests SET attempts=?,status=? WHERE id=?").bind(attempts, attempts >= 5 ? "locked" : "sent", id).run();
    return json({ error: attempts >= 5 ? "\u062A\u0645 \u0625\u064A\u0642\u0627\u0641 \u0647\u0630\u0627 \u0627\u0644\u0631\u0645\u0632 \u0628\u0639\u062F \u0645\u062D\u0627\u0648\u0644\u0627\u062A \u062E\u0627\u0637\u0626\u0629. \u0627\u0637\u0644\u0628 \u0631\u0645\u0632\u0627\u064B \u062C\u062F\u064A\u062F\u0627\u064B." : "\u0627\u0644\u0631\u0645\u0632 \u063A\u064A\u0631 \u0635\u062D\u064A\u062D. \u062A\u062D\u0642\u0642 \u0645\u0646 \u0631\u0633\u0627\u0644\u0629 \u0648\u0627\u062A\u0633\u0627\u0628 \u0648\u062D\u0627\u0648\u0644 \u0645\u062C\u062F\u062F\u0627\u064B." }, attempts >= 5 ? 429 : 400);
  }
  let user = await db().prepare("SELECT id,phone,email,name,city,role FROM users WHERE phone=?").bind(req.phone).first();
  if (req.action === "register" && !user) {
    user = { id: crypto.randomUUID(), phone: req.phone, email: req.email, name: req.name, city: req.city, role: req.role };
    await db().prepare("INSERT INTO users (id,phone,email,name,city,role,created_at,verified_at) VALUES (?,?,?,?,?,?,?,?)").bind(user.id, user.phone, user.email, user.name, user.city, user.role, now(), now()).run();
  } else if (req.action === "login" && !user) {
    const employee = await db().prepare("SELECT name,phone,email FROM staff WHERE phone=? AND active=1").bind(req.phone).first();
    if (employee) {
      user = { id: crypto.randomUUID(), phone: employee.phone, email: employee.email || "", name: employee.name, city: "", role: "employee" };
      await db().prepare("INSERT INTO users (id,phone,email,name,city,role,created_at,verified_at) VALUES (?,?,?,?,?,?,?,?)").bind(user.id, user.phone, employee.email, user.name, user.city, user.role, now(), now()).run();
    }
  }
  if (!user) return json({ error: "\u0644\u0645 \u064A\u062A\u0645 \u0627\u0644\u0639\u062B\u0648\u0631 \u0639\u0644\u0649 \u0627\u0644\u062D\u0633\u0627\u0628." }, 404);
  const session = token(), sessionHash = await digest(session), expires = new Date(Date.now() + 30 * 864e5).toISOString();
  await db().prepare("INSERT INTO sessions (token_hash,user_id,expires_at) VALUES (?,?,?)").bind(sessionHash, user.id, expires).run();
  await db().prepare("DELETE FROM verification_requests WHERE id=?").bind(id).run();
  return json({ user }, 200, { "Set-Cookie": `masar_session=${session}; HttpOnly; Secure; SameSite=Lax; Path=/; Max-Age=2592000` });
}
async function adminData(request) {
  if (!await staffFor(request)) return json({ error: "\u062A\u0633\u062C\u064A\u0644 \u062F\u062E\u0648\u0644 \u0627\u0644\u0645\u0648\u0638\u0641 \u0645\u0637\u0644\u0648\u0628." }, 401);
  const [verification, whatsappRequests, listingRows, transactionRows, employees, events, sender, connected, accountCount, visitorCount, newRequests, pendingListings] = await Promise.all([
    db().prepare("SELECT id,phone,email,action,status,created_at FROM verification_requests ORDER BY created_at DESC LIMIT 30").all(),
    db().prepare("SELECT id,phone,email,name,role,action,status,code_hash,created_at,expires_at FROM verification_requests WHERE status IN ('pending','sent') AND expires_at>? ORDER BY created_at DESC LIMIT 50").bind(now()).all(),
    db().prepare("SELECT l.id,l.public_no,l.type,l.origin,l.destination,l.description,l.weight,l.available_date,l.price,l.status,l.created_at,u.name owner_name,u.phone owner_phone FROM listings l JOIN users u ON u.id=l.owner_id ORDER BY l.id DESC LIMIT 200").all(),
    db().prepare("SELECT t.id,t.public_no,t.message,t.status,t.created_at,t.assigned_staff_phone,t.quote_amount,t.quote_currency,l.public_no listing_no,l.origin,l.destination,l.type,l.description,l.weight,l.available_date,u.name requester_name,u.phone requester_phone,o.name owner_name,o.phone owner_phone FROM service_requests t JOIN listings l ON l.id=t.listing_id JOIN users u ON u.id=t.requester_id JOIN users o ON o.id=l.owner_id ORDER BY t.id DESC LIMIT 200").all(),
    db().prepare("SELECT phone,email,name,active,created_at FROM staff ORDER BY name").all(),
    db().prepare("SELECT request_id,actor_phone,actor_role,event_type,note,created_at FROM request_events ORDER BY id DESC LIMIT 500").all(),
    db().prepare("SELECT value FROM settings WHERE key='email_from'").first(),
    emailConfig(),
    db().prepare("SELECT COUNT(*) AS total FROM users u LEFT JOIN staff s ON s.phone=u.phone LEFT JOIN settings d ON d.key=('disabled_user:' || u.id) WHERE u.verified_at IS NOT NULL AND ((u.role='employee' AND s.active=1) OR (u.role!='employee' AND COALESCE(d.value,'')!='1'))").first(),
    db().prepare("SELECT COUNT(*) AS total FROM settings WHERE key LIKE 'site_visit:%'").first(),
    db().prepare("SELECT COUNT(*) AS total FROM service_requests WHERE status='new'").first(),
    db().prepare("SELECT COUNT(*) AS total FROM listings WHERE status='pending'").first()
  ]);
  const pendingVerifications = [];
  for (const row of whatsappRequests.results || []) {
    const code = await decryptOtp(String(row.code_hash || ""));
    if (!code) continue;
    const phone = String(row.phone || ""), digits = phone.replace(/\D/g, "");
    if (!digits) continue;
    const customerAction = row.action === "login" ? "\u062A\u0633\u062C\u064A\u0644 \u0627\u0644\u062F\u062E\u0648\u0644" : "\u0625\u0646\u0634\u0627\u0621 \u0627\u0644\u062D\u0633\u0627\u0628";
    const message = `\u0623\u0647\u0644\u0627\u064B ${String(row.name || "\u0639\u0645\u064A\u0644 \u0645\u0633\u0627\u0631")}\u060C \u0631\u0645\u0632 \u0627\u0644\u062A\u062D\u0642\u0642 \u0644${customerAction} \u0641\u064A \u0645\u0646\u0635\u0629 \u0645\u0633\u0627\u0631 \u0647\u0648: ${code}. \u0635\u0627\u0644\u062D \u0644\u0645\u062F\u0629 10 \u062F\u0642\u0627\u0626\u0642.`;
    pendingVerifications.push({ id: row.id, phone, email: row.email, name: row.name, role: row.role, action: row.action, status: row.status, created_at: row.created_at, expires_at: row.expires_at, code, waUrl: `https://wa.me/${digits}?text=${encodeURIComponent(message)}` });
  }
  const eventMap = {};
  for (const e of events.results || []) {
    const key = String(e.request_id);
    (eventMap[key] ||= []).push(e);
  }
  const owner = await isSiteOwner(request);
  return json({ verifications: verification.results || [], pendingVerifications, listings: listingRows.results || [], transactions: transactionRows.results || [], staff: employees.results || [], events: eventMap, email: { connected: Boolean(connected), from: sender?.value || "" }, dashboard: { visitors: Number(visitorCount?.total || 0), activeAccounts: Number(accountCount?.total || 0), notifications: Number(whatsappRequests.results?.length || 0) + Number(newRequests?.total || 0) + Number(pendingListings?.total || 0), pendingVerifications: Number(whatsappRequests.results?.length || 0), newRequests: Number(newRequests?.total || 0), pendingListings: Number(pendingListings?.total || 0) }, isOwner: owner, ownerPhone: owner ? await siteOwnerPhone() : null });
}
async function adminAccounts(request) {
  if (!await isSiteOwner(request)) return json({ error: "\u0647\u0630\u0647 \u0627\u0644\u0635\u0644\u0627\u062D\u064A\u0629 \u0644\u0645\u0627\u0644\u0643 \u0627\u0644\u0645\u0648\u0642\u0639 \u0641\u0642\u0637." }, 403);
  const [users, disabled, staffRows] = await Promise.all([
    db().prepare("SELECT id,phone,name,city,role,created_at,verified_at FROM users ORDER BY created_at DESC").all(),
    db().prepare("SELECT key,value FROM settings WHERE key LIKE 'disabled_user:%'").all(),
    db().prepare("SELECT phone,name,active,created_at FROM staff ORDER BY created_at").all()
  ]);
  const disabledIds = new Set((disabled.results || []).filter((x) => x.value === "1").map((x) => x.key.slice("disabled_user:".length)));
  const staffStatus = new Map((staffRows.results || []).map((x) => [x.phone, x]));
  const ownerPhone = await siteOwnerPhone();
  const accounts = (users.results || []).map((u) => ({ id: u.id, phone: u.phone, name: u.name, city: u.city, role: u.role, created_at: u.created_at, verified_at: u.verified_at, isOwner: u.phone === ownerPhone, isActive: u.role === "employee" ? staffStatus.get(String(u.phone))?.active === 1 : !disabledIds.has(String(u.id)) }));
  const knownPhones = new Set(accounts.filter((x) => x.role === "employee").map((x) => String(x.phone)));
  for (const staff of staffRows.results || []) if (!knownPhones.has(staff.phone)) accounts.push({ id: `staff:${staff.phone}`, phone: staff.phone, name: staff.name, city: "", role: "employee", created_at: staff.created_at, verified_at: null, isOwner: staff.phone === ownerPhone, isActive: Boolean(staff.active) });
  return json({ accounts, ownerPhone });
}
async function adminAccountPost(request, path) {
  if (!await isSiteOwner(request)) return json({ error: "\u0647\u0630\u0647 \u0627\u0644\u0635\u0644\u0627\u062D\u064A\u0629 \u0644\u0645\u0627\u0644\u0643 \u0627\u0644\u0645\u0648\u0642\u0639 \u0641\u0642\u0637." }, 403);
  const match = path.match(/^\/api\/admin\/accounts\/([^/]+)$/);
  if (!match) return json({ error: "\u063A\u064A\u0631 \u0645\u0648\u062C\u0648\u062F." }, 404);
  const id = decodeURIComponent(match[1]), data = await body(request), action = String(data.action || "");
  const user = await db().prepare("SELECT id,phone,name,role FROM users WHERE id=?").bind(id).first();
  if (!user && id.startsWith("staff:")) {
    const phone = id.slice(6), staff = await db().prepare("SELECT phone FROM staff WHERE phone=?").bind(phone).first();
    if (!staff) return json({ error: "\u0627\u0644\u062D\u0633\u0627\u0628 \u063A\u064A\u0631 \u0645\u0648\u062C\u0648\u062F." }, 404);
    const ownerPhone2 = await siteOwnerPhone();
    if (phone === ownerPhone2) return json({ error: "\u0644\u0627 \u064A\u0645\u0643\u0646 \u062A\u0639\u0637\u064A\u0644 \u0623\u0648 \u062D\u0630\u0641 \u062D\u0633\u0627\u0628 \u0645\u0627\u0644\u0643 \u0627\u0644\u0645\u0648\u0642\u0639 \u0645\u0646 \u0647\u0630\u0647 \u0627\u0644\u0635\u0641\u062D\u0629." }, 400);
    if (action === "disable" || action === "enable") {
      await db().prepare("UPDATE staff SET active=? WHERE phone=?").bind(action === "enable" ? 1 : 0, phone).run();
      return json({ ok: true });
    }
    if (action === "delete") {
      await db().prepare("DELETE FROM staff WHERE phone=?").bind(phone).run();
      return json({ ok: true });
    }
    return json({ error: "\u0627\u0644\u0625\u062C\u0631\u0627\u0621 \u063A\u064A\u0631 \u0635\u0627\u0644\u062D." }, 400);
  }
  if (!user) return json({ error: "\u0627\u0644\u062D\u0633\u0627\u0628 \u063A\u064A\u0631 \u0645\u0648\u062C\u0648\u062F." }, 404);
  const ownerPhone = await siteOwnerPhone();
  if (user.phone === ownerPhone) return json({ error: "\u0644\u0627 \u064A\u0645\u0643\u0646 \u062A\u0639\u0637\u064A\u0644 \u0623\u0648 \u062D\u0630\u0641 \u062D\u0633\u0627\u0628 \u0645\u0627\u0644\u0643 \u0627\u0644\u0645\u0648\u0642\u0639 \u0645\u0646 \u0647\u0630\u0647 \u0627\u0644\u0635\u0641\u062D\u0629." }, 400);
  if (action === "disable" || action === "enable") {
    const active = action === "enable";
    if (user.role === "employee") await db().prepare("UPDATE staff SET active=? WHERE phone=?").bind(active ? 1 : 0, user.phone).run();
    else if (active) await db().prepare("DELETE FROM settings WHERE key=?").bind(`disabled_user:${user.id}`).run();
    else await db().prepare("INSERT INTO settings (key,value) VALUES (?, '1') ON CONFLICT(key) DO UPDATE SET value='1'").bind(`disabled_user:${user.id}`).run();
    if (!active) await db().prepare("DELETE FROM sessions WHERE user_id=?").bind(user.id).run();
    return json({ ok: true });
  }
  if (action === "delete") {
    await db().prepare("DELETE FROM request_events WHERE request_id IN (SELECT id FROM service_requests WHERE requester_id=? OR listing_id IN (SELECT id FROM listings WHERE owner_id=?))").bind(user.id, user.id).run();
    await db().prepare("DELETE FROM service_requests WHERE requester_id=? OR listing_id IN (SELECT id FROM listings WHERE owner_id=?)").bind(user.id, user.id).run();
    await db().prepare("DELETE FROM listings WHERE owner_id=?").bind(user.id).run();
    if (user.role === "employee") await db().prepare("DELETE FROM staff WHERE phone=?").bind(user.phone).run();
    await db().prepare("DELETE FROM sessions WHERE user_id=?").bind(user.id).run();
    await db().prepare("DELETE FROM settings WHERE key=?").bind(`disabled_user:${user.id}`).run();
    await db().prepare("DELETE FROM users WHERE id=?").bind(user.id).run();
    return json({ ok: true });
  }
  return json({ error: "\u0627\u0644\u0625\u062C\u0631\u0627\u0621 \u063A\u064A\u0631 \u0635\u0627\u0644\u062D." }, 400);
}
async function updateOwnerOrStaff(request) {
  if (!await isSiteOwner(request)) return json({ error: "\u062A\u063A\u064A\u064A\u0631 \u0628\u064A\u0627\u0646\u0627\u062A \u0627\u0644\u062F\u062E\u0648\u0644 \u0645\u062A\u0627\u062D \u0644\u0645\u0627\u0644\u0643 \u0627\u0644\u0645\u0648\u0642\u0639 \u0641\u0642\u0637." }, 403);
  const data = await body(request), id = String(data.id || ""), name = String(data.name || "").trim().slice(0, 100), phone = normalizePhone(data.phone);
  if (!id || !name || !phoneOk(phone)) return json({ error: "\u0623\u062F\u062E\u0644 \u0627\u0644\u0627\u0633\u0645 \u0648\u0631\u0642\u0645 \u0627\u0644\u0647\u0627\u062A\u0641 \u0628\u0627\u0644\u0635\u064A\u063A\u0629 \u0627\u0644\u062F\u0648\u0644\u064A\u0629." }, 400);
  let target = await db().prepare("SELECT id,phone,role FROM users WHERE id=?").bind(id).first();
  let staffOnly = false;
  if (!target && id.startsWith("staff:")) {
    const staffPhone = id.slice(6), staff = await db().prepare("SELECT phone FROM staff WHERE phone=?").bind(staffPhone).first();
    if (staff) {
      target = { id, phone: staff.phone, role: "employee" };
      staffOnly = true;
    }
  }
  if (!target || target.role !== "employee") return json({ error: "\u064A\u0645\u0643\u0646 \u062A\u063A\u064A\u064A\u0631 \u0628\u064A\u0627\u0646\u0627\u062A \u0627\u0644\u0645\u0627\u0644\u0643 \u0648\u0627\u0644\u0645\u0648\u0638\u0641\u064A\u0646 \u0641\u0642\u0637." }, 404);
  const ownerPhone = await siteOwnerPhone(), isOwner = target.phone === ownerPhone;
  const [duplicate, duplicateStaff] = await Promise.all([
    db().prepare("SELECT id FROM users WHERE phone=? AND id<>?").bind(phone, id).first(),
    db().prepare("SELECT phone FROM staff WHERE phone=? AND phone<>?").bind(phone, target.phone).first()
  ]);
  if (duplicate || duplicateStaff) return json({ error: "\u0631\u0642\u0645 \u0627\u0644\u0647\u0627\u062A\u0641 \u0645\u0633\u062A\u062E\u062F\u0645 \u0641\u064A \u062D\u0633\u0627\u0628 \u0622\u062E\u0631." }, 409);
  const oldPhone = target.phone;
  if (!staffOnly) await db().prepare("UPDATE users SET phone=?,name=? WHERE id=?").bind(phone, name, id).run();
  await db().prepare("UPDATE staff SET phone=?,name=? WHERE phone=?").bind(phone, name, oldPhone).run();
  if (isOwner) await db().prepare("UPDATE settings SET value=? WHERE key='site_owner_phone'").bind(phone).run();
  return json({ ok: true });
}
async function recordVisitor(request) {
  const data = await body(request), clientId = String(data.id || "");
  if (!/^[a-zA-Z0-9-]{16,80}$/.test(clientId)) return json({ error: "\u0645\u0639\u0631\u0651\u0641 \u0627\u0644\u0632\u064A\u0627\u0631\u0629 \u063A\u064A\u0631 \u0635\u0627\u0644\u062D." }, 400);
  const visitorKey = await digest(clientId);
  await db().prepare("INSERT OR IGNORE INTO settings (key,value) VALUES (?,?)").bind(`site_visit:${visitorKey}`, now()).run();
  return json({ ok: true });
}
async function listingChat(request, listingId, send = false) {
  const user = await userFor(request);
  if (!user) return json({ error: "\u0633\u062C\u0651\u0644 \u0627\u0644\u062F\u062E\u0648\u0644 \u0623\u0648\u0644\u0627\u064B." }, 401);
  const listing = await db().prepare("SELECT id,owner_id,public_no,origin,destination FROM listings WHERE id=?").bind(listingId).first();
  if (!listing) return json({ error: "\u0627\u0644\u0625\u0639\u0644\u0627\u0646 \u063A\u064A\u0631 \u0645\u0648\u062C\u0648\u062F." }, 404);
  const employee = user.role === "employee" && Boolean(await staffFor(request));
  const advertiser = user.id === listing.owner_id && user.role !== "employee";
  if (!employee && !advertiser) return json({ error: "\u0627\u0644\u0645\u062D\u0627\u062F\u062B\u0629 \u0645\u062A\u0627\u062D\u0629 \u0644\u0645\u0648\u0638\u0641\u064A \u0645\u0633\u0627\u0631 \u0648\u0635\u0627\u062D\u0628 \u0627\u0644\u0625\u0639\u0644\u0627\u0646 \u0641\u0642\u0637." }, 403);
  const prefix = `listing_chat:${listingId}:`;
  if (send) {
    let message = "", file = null, attachedMessageId = "";
    if ((request.headers.get("content-type") || "").includes("multipart/form-data")) {
      const form = await request.formData();
      message = String(form.get("message") || "").trim();
      const value = form.get("media");
      if (value instanceof File && value.size) file = value;
    } else {
      const data = await body(request);
      message = String(data.message || "").trim();
    }
    if (message.length > 1500 || !message && !file) return json({ error: "\u0623\u0631\u0633\u0644 \u0631\u0633\u0627\u0644\u0629 \u0646\u0635\u064A\u0629 \u0623\u0648 \u0645\u0631\u0641\u0642\u0627\u064B\u060C \u0648\u0628\u062D\u062F \u0623\u0642\u0635\u0649 1500 \u062D\u0631\u0641." }, 400);
    let attachment = null, objectKey = "";
    if (file) {
      const imageTypes = ["image/jpeg", "image/png", "image/webp", "image/gif", "image/avif"], videoTypes = ["video/mp4", "video/webm", "video/quicktime"], audioTypes = ["audio/mpeg", "audio/mp4", "audio/webm", "audio/ogg", "audio/wav", "audio/x-wav", "audio/aac", "audio/3gpp", "audio/3gpp2"];
      const kind = imageTypes.includes(file.type) ? "image" : videoTypes.includes(file.type) ? "video" : audioTypes.includes(file.type) ? "audio" : "";
      if (!kind) return json({ error: "\u0627\u0644\u0645\u0644\u0641 \u063A\u064A\u0631 \u0645\u062F\u0639\u0648\u0645. \u0623\u0631\u0633\u0644 \u0635\u0648\u0631\u0629 \u0623\u0648 \u0641\u064A\u062F\u064A\u0648 \u0623\u0648 \u062A\u0633\u062C\u064A\u0644\u0627\u064B \u0635\u0648\u062A\u064A\u0627\u064B." }, 415);
      if (file.size > MEDIA_LIMIT) return json({ error: "\u0627\u0644\u062D\u062F \u0627\u0644\u0623\u0642\u0635\u0649 \u0644\u0644\u0645\u0631\u0641\u0642 \u0627\u0644\u0648\u0627\u062D\u062F \u0639\u0644\u0649 \u0627\u0644\u062E\u0637\u0629 \u0627\u0644\u0645\u062C\u0627\u0646\u064A\u0629 \u0647\u0648 2 \u0645\u064A\u063A\u0627\u0628\u0627\u064A\u062A." }, 413);
      attachedMessageId = crypto.randomUUID();
      objectKey = `listing-chat/${listingId}/${attachedMessageId}`;
      const originalName = file.name.replace(/[\/\\\u0000-\u001f]/g, "_").slice(-120) || `${kind}-attachment`;
      try {
        await saveMedia(db(), objectKey, new Uint8Array(await file.arrayBuffer()));
      } catch (error) {
        return error instanceof StorageFull ? json({ error: "\u0648\u0635\u0644 \u062A\u062E\u0632\u064A\u0646 \u0627\u0644\u0645\u0631\u0641\u0642\u0627\u062A \u0625\u0644\u0649 \u0627\u0644\u062D\u062F \u0627\u0644\u0645\u062C\u0627\u0646\u064A \u0627\u0644\u0645\u062D\u062F\u062F \u0644\u0645\u0633\u0627\u0631." }, 507) : json({ error: "\u062A\u0639\u0630\u0651\u0631 \u062D\u0641\u0638 \u0627\u0644\u0645\u0631\u0641\u0642. \u062D\u0627\u0648\u0644 \u0645\u0631\u0629 \u0623\u062E\u0631\u0649." }, 503);
      }
      attachment = { kind, name: originalName, mime: file.type, size: file.size };
    }
    const messageId = attachedMessageId || crypto.randomUUID();
    const item = { id: messageId, senderId: user.id, sender: user.name, side: employee ? "employee" : "advertiser", text: message, createdAt: now(), attachment, objectKey: objectKey || void 0 };
    try {
      await db().prepare("INSERT INTO settings (key,value) VALUES (?,?)").bind(`${prefix}${Date.now()}:${item.id}`, JSON.stringify(item)).run();
    } catch {
      if (objectKey) await removeMedia(db(), objectKey).catch(() => {
      });
      return json({ error: "\u062A\u0639\u0630\u0631 \u062D\u0641\u0638 \u0627\u0644\u0631\u0633\u0627\u0644\u0629." }, 503);
    }
  }
  const rows = await db().prepare("SELECT value FROM settings WHERE key LIKE ? ORDER BY key DESC LIMIT 200").bind(`${prefix}%`).all();
  const messages = (rows.results || []).reverse().flatMap((row) => {
    try {
      const item = JSON.parse(row.value);
      return [{ id: item.id, sender: item.sender, text: item.text, side: item.side, createdAt: item.createdAt, attachment: item.attachment || null, attachmentUrl: item.attachment ? `/api/listings/${listingId}/messages/${item.id}/media` : null, mine: item.senderId === user.id }];
    } catch {
      return [];
    }
  });
  await db().prepare("INSERT INTO settings (key,value) VALUES (?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value").bind(`listing_chat_read:${listingId}:${user.id}`, now()).run();
  return json({ listing: { id: listing.id, publicNo: listing.public_no, origin: listing.origin, destination: listing.destination }, messages });
}
async function listingChatMedia(request, listingId, messageId) {
  const user = await userFor(request);
  if (!user) return json({ error: "\u0633\u062C\u0651\u0644 \u0627\u0644\u062F\u062E\u0648\u0644 \u0623\u0648\u0644\u0627\u064B." }, 401);
  const listing = await db().prepare("SELECT owner_id FROM listings WHERE id=?").bind(listingId).first();
  if (!listing) return json({ error: "\u0627\u0644\u0625\u0639\u0644\u0627\u0646 \u063A\u064A\u0631 \u0645\u0648\u062C\u0648\u062F." }, 404);
  const employee = user.role === "employee" && Boolean(await staffFor(request)), advertiser = user.id === listing.owner_id && user.role !== "employee";
  if (!employee && !advertiser) return json({ error: "\u0647\u0630\u0627 \u0627\u0644\u0645\u0644\u0641 \u063A\u064A\u0631 \u0645\u062A\u0627\u062D \u0644\u0647\u0630\u0627 \u0627\u0644\u062D\u0633\u0627\u0628." }, 403);
  const row = await db().prepare("SELECT value FROM settings WHERE substr(key,1,length(?))=? AND substr(key,-length(?))=? ORDER BY key DESC LIMIT 1").bind(`listing_chat:${listingId}:`, `listing_chat:${listingId}:`, `:${messageId}`, `:${messageId}`).first();
  if (!row) return json({ error: "\u0627\u0644\u0645\u0631\u0641\u0642 \u063A\u064A\u0631 \u0645\u0648\u062C\u0648\u062F." }, 404);
  let item;
  try {
    item = JSON.parse(row.value);
  } catch {
    return json({ error: "\u0627\u0644\u0645\u0631\u0641\u0642 \u063A\u064A\u0631 \u0635\u0627\u0644\u062D." }, 404);
  }
  const key = String(item.objectKey || ""), attachment = item.attachment;
  if (!key || !attachment?.mime) return json({ error: "\u0644\u0627 \u064A\u0648\u062C\u062F \u0645\u0631\u0641\u0642 \u0644\u0647\u0630\u0647 \u0627\u0644\u0631\u0633\u0627\u0644\u0629." }, 404);
  const object = await readMedia(db(), key);
  if (!object) return json({ error: "\u0627\u0644\u0645\u0631\u0641\u0642 \u0644\u0645 \u064A\u0639\u062F \u0645\u062A\u0627\u062D\u0627\u064B." }, 404);
  return new Response(object.body, { headers: { "Content-Type": attachment.mime, "Content-Length": String(object.size), "Content-Disposition": "inline", "Cache-Control": "private, no-store", "X-Content-Type-Options": "nosniff" } });
}
async function chatInbox(request) {
  const user = await userFor(request);
  if (!user) return json({ error: "\u0633\u062C\u0651\u0644 \u0627\u0644\u062F\u062E\u0648\u0644 \u0623\u0648\u0644\u0627\u064B." }, 401);
  const employee = user.role === "employee" && Boolean(await staffFor(request));
  if (!employee && user.role === "employee") return json({ error: "\u062D\u0633\u0627\u0628 \u0627\u0644\u0645\u0648\u0638\u0641 \u063A\u064A\u0631 \u0646\u0634\u0637." }, 403);
  const [messages, listings, reads] = await Promise.all([
    db().prepare("SELECT key,value FROM settings WHERE key LIKE 'listing_chat:%' ORDER BY key DESC LIMIT 2000").all(),
    db().prepare("SELECT l.id,l.public_no,l.origin,l.destination,l.owner_id,u.name owner_name FROM listings l JOIN users u ON u.id=l.owner_id").all(),
    db().prepare("SELECT key,value FROM settings WHERE key LIKE 'listing_chat_read:%' AND substr(key, -length(?))=?").bind(`:${user.id}`, `:${user.id}`).all()
  ]);
  const listingById = new Map((listings.results || []).map((x) => [String(x.id), x]));
  const readByListing = new Map((reads.results || []).map((x) => [x.key.split(":")[1], x.value]));
  const grouped = /* @__PURE__ */ new Map();
  for (const row of messages.results || []) {
    const listingId = row.key.split(":")[1], listing = listingById.get(listingId);
    if (!listing || !employee && listing.owner_id !== user.id) continue;
    try {
      const item = JSON.parse(row.value);
      (grouped.get(listingId) || grouped.set(listingId, []).get(listingId)).push(item);
    } catch {
    }
  }
  const conversations = [];
  for (const [listingId, items] of grouped) {
    const listing = listingById.get(listingId);
    items.sort((a, b) => String(a.createdAt).localeCompare(String(b.createdAt)));
    const last = items.at(-1), lastRead = readByListing.get(listingId) || "";
    const unread = items.filter((m) => String(m.createdAt) > lastRead && m.senderId !== user.id).length;
    const attachment = last.attachment;
    conversations.push({ listingId: Number(listingId), publicNo: listing.public_no, origin: listing.origin, destination: listing.destination, ownerName: employee ? listing.owner_name : null, lastText: String(last.text || ""), lastAttachment: attachment?.name || "", lastKind: attachment?.kind || "", lastAt: last.createdAt, unread, mine: last.senderId === user.id });
  }
  conversations.sort((a, b) => String(b.lastAt).localeCompare(String(a.lastAt)));
  return json({ conversations, unread: conversations.reduce((sum, x) => sum + x.unread, 0) });
}
async function adminPost(request, path) {
  if (!await staffFor(request)) return json({ error: "\u063A\u064A\u0631 \u0645\u0635\u0631\u062D." }, 401);
  const data = await body(request);
  const verificationMatch = path.match(/^\/api\/admin\/verification\/([0-9a-f-]+)\/sent$/i);
  if (verificationMatch) {
    const id = verificationMatch[1];
    const req = await db().prepare("SELECT id,status,code_hash,expires_at FROM verification_requests WHERE id=?").bind(id).first();
    if (!req || !req.code_hash.startsWith(OTP_CIPHER_PREFIX)) return json({ error: "\u0637\u0644\u0628 \u0627\u0644\u062A\u062D\u0642\u0642 \u063A\u064A\u0631 \u0645\u0648\u062C\u0648\u062F." }, 404);
    if (Date.parse(req.expires_at) <= Date.now()) return json({ error: "\u0627\u0646\u062A\u0647\u062A \u0635\u0644\u0627\u062D\u064A\u0629 \u0627\u0644\u0631\u0645\u0632. \u0627\u0637\u0644\u0628 \u0645\u0646 \u0627\u0644\u0639\u0645\u064A\u0644 \u0625\u0631\u0633\u0627\u0644 \u0637\u0644\u0628 \u062C\u062F\u064A\u062F." }, 410);
    if (req.status === "pending") await db().prepare("UPDATE verification_requests SET status='sent' WHERE id=? AND status='pending'").bind(id).run();
    return json({ ok: true, status: "sent" });
  }
  if (path === "/api/admin/staff") {
    if (!await isSiteOwner(request)) return json({ error: "\u0625\u062F\u0627\u0631\u0629 \u0627\u0644\u0645\u0648\u0638\u0641\u064A\u0646 \u0645\u062A\u0627\u062D\u0629 \u0644\u0645\u0627\u0644\u0643 \u0627\u0644\u0645\u0648\u0642\u0639 \u0641\u0642\u0637." }, 403);
    const phone = normalizePhone(data.phone), name = String(data.name || "").trim().slice(0, 100);
    if (!phoneOk(phone) || !name) return json({ error: "\u0623\u062F\u062E\u0644 \u0627\u0633\u0645 \u0627\u0644\u0645\u0648\u0638\u0641 \u0648\u0631\u0642\u0645 \u0647\u0627\u062A\u0641\u0647 \u0628\u0627\u0644\u0635\u064A\u063A\u0629 \u0627\u0644\u062F\u0648\u0644\u064A\u0629." }, 400);
    await db().prepare("INSERT INTO staff (phone,name,active,created_at) VALUES (?,?,1,?) ON CONFLICT(phone) DO UPDATE SET name=excluded.name,active=1").bind(phone, name, now()).run();
    await db().prepare("UPDATE users SET name=? WHERE phone=? AND role='employee'").bind(name, phone).run();
    return json({ ok: true });
  }
  if (path === "/api/admin/email") {
    const apiKey = String(data.apiKey || "").trim(), from = String(data.from || "").trim();
    if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(from) || from.length > 254) return json({ error: "\u0623\u062F\u062E\u0644 \u0639\u0646\u0648\u0627\u0646 \u0625\u0631\u0633\u0627\u0644 \u0635\u0627\u0644\u062D\u0627\u064B \u0645\u062B\u0644 Masar <no-reply@yourdomain.com>." }, 400);
    if (apiKey && (!apiKey.startsWith("re_") || apiKey.length < 20)) return json({ error: "\u0645\u0641\u062A\u0627\u062D Resend \u063A\u064A\u0631 \u0635\u0627\u0644\u062D." }, 400);
    if (apiKey) {
      if (!/^[\da-f]{64}$/i.test(env.WHATSAPP_SETTINGS_ENCRYPTION_KEY || "")) return json({ error: "\u0645\u0641\u062A\u0627\u062D \u062A\u0634\u0641\u064A\u0631 \u0625\u0639\u062F\u0627\u062F\u0627\u062A \u0627\u0644\u0645\u0648\u0642\u0639 \u063A\u064A\u0631 \u0645\u0636\u0628\u0648\u0637." }, 503);
      const encrypted = await encryptWhatsAppToken(apiKey);
      await db().prepare("INSERT INTO settings (key,value) VALUES ('email_api_key_enc',?) ON CONFLICT(key) DO UPDATE SET value=excluded.value").bind(encrypted).run();
    } else {
      const existing = await db().prepare("SELECT value FROM settings WHERE key='email_api_key_enc'").first();
      if (!existing) return json({ error: "\u0623\u062F\u062E\u0644 \u0645\u0641\u062A\u0627\u062D Resend \u0623\u0648\u0644 \u0645\u0631\u0629 \u0644\u062D\u0641\u0638 \u0627\u0644\u0631\u0628\u0637." }, 400);
    }
    await db().prepare("INSERT INTO settings (key,value) VALUES ('email_from',?) ON CONFLICT(key) DO UPDATE SET value=excluded.value").bind(from).run();
    return json({ ok: true });
  }
  const lm = path.match(/^\/api\/admin\/listings\/(\d+)$/);
  if (lm) {
    const status = String(data.status || "");
    if (!["active", "rejected", "completed"].includes(status)) return json({ error: "\u062D\u0627\u0644\u0629 \u0627\u0644\u0625\u0639\u0644\u0627\u0646 \u063A\u064A\u0631 \u0635\u0627\u0644\u062D\u0629." }, 400);
    if (status === "completed") {
      const listing = await db().prepare("SELECT id,status FROM listings WHERE id=?").bind(Number(lm[1])).first();
      if (!listing) return json({ error: "\u0627\u0644\u0625\u0639\u0644\u0627\u0646 \u063A\u064A\u0631 \u0645\u0648\u062C\u0648\u062F." }, 404);
      if (listing.status !== "active") return json({ error: "\u064A\u0645\u0643\u0646 \u0625\u0646\u0647\u0627\u0621 \u0627\u0644\u0625\u0639\u0644\u0627\u0646 \u0628\u0639\u062F \u0646\u0634\u0631\u0647 \u0641\u0642\u0637." }, 409);
    }
    await db().prepare("UPDATE listings SET status=? WHERE id=?").bind(status, Number(lm[1])).run();
    return json({ ok: true });
  }
  const tm = path.match(/^\/api\/admin\/transactions\/(\d+)$/);
  if (tm) {
    const id = Number(tm[1]), status = String(data.status || "processing"), valid = ["new", "processing", "quoted", "reserved", "in_transit", "delivered", "cancelled", "rejected"];
    if (!valid.includes(status)) return json({ error: "\u062D\u0627\u0644\u0629 \u0627\u0644\u0637\u0644\u0628 \u063A\u064A\u0631 \u0635\u0627\u0644\u062D\u0629." }, 400);
    const actor = await staffPhoneFor(request);
    if (!actor) return json({ error: "\u0627\u0644\u062C\u0644\u0633\u0629 \u063A\u064A\u0631 \u0635\u0627\u0644\u062D\u0629." }, 401);
    const req = await db().prepare("SELECT id FROM service_requests WHERE id=?").bind(id).first();
    if (!req) return json({ error: "\u0627\u0644\u0637\u0644\u0628 \u063A\u064A\u0631 \u0645\u0648\u062C\u0648\u062F." }, 404);
    const assignment = String(data.assignedTo || "").trim(), quote = String(data.quoteAmount || "").trim().replace(",", "."), currency = String(data.quoteCurrency || "USD");
    let assigned = null;
    if (assignment) {
      const staff = await db().prepare("SELECT phone FROM staff WHERE phone=? AND active=1").bind(assignment).first();
      if (!staff) return json({ error: "\u0627\u0644\u0645\u0648\u0638\u0641 \u0627\u0644\u0645\u062D\u062F\u062F \u063A\u064A\u0631 \u0646\u0634\u0637." }, 400);
      assigned = staff.phone;
    }
    if (quote && (!/^\d+(?:\.\d{1,2})?$/.test(quote) || !["USD", "SYP", "TRY"].includes(currency))) return json({ error: "\u0623\u062F\u062E\u0644 \u0645\u0628\u0644\u063A\u0627\u064B \u0635\u0627\u0644\u062D\u0627\u064B \u0648\u0627\u062E\u062A\u0631 \u0627\u0644\u0639\u0645\u0644\u0629." }, 400);
    await db().prepare("UPDATE service_requests SET status=?,assigned_staff_phone=?,quote_amount=?,quote_currency=? WHERE id=?").bind(status, assigned, quote || null, quote ? currency : null, id).run();
    const eventNote = String(data.note || "").trim().slice(0, 300);
    const description = [eventNote, quote ? `\u0639\u0631\u0636 \u0627\u0644\u0633\u0639\u0631: ${quote} ${currency}` : ""].filter(Boolean).join(" \xB7 ");
    await db().prepare("INSERT INTO request_events (request_id,actor_phone,actor_role,event_type,note,created_at) VALUES (?,?,?,?,?,?)").bind(id, actor, "employee", status, description, now()).run();
    return json({ ok: true });
  }
  return json({ error: "\u063A\u064A\u0631 \u0645\u0648\u062C\u0648\u062F." }, 404);
}
async function createListing(request) {
  const u = await userFor(request);
  if (!u) return json({ error: "\u0633\u062C\u0651\u0644 \u0627\u0644\u062F\u062E\u0648\u0644 \u0623\u0648\u0644\u0627\u064B." }, 401);
  const d = await body(request), type = d.type === "truck" ? "truck" : "load";
  const origin = String(d.origin || "").trim().slice(0, 80), destination = String(d.destination || "").trim().slice(0, 80), description = String(d.description || "").trim().slice(0, 200), weight = String(d.weight || "").trim().slice(0, 60), availableDate = String(d.availableDate || "").trim().slice(0, 60), price = String(d.price || "\u062A\u0641\u0627\u0648\u0636").trim().slice(0, 50);
  if (!origin || !destination || !description || !weight || !availableDate) return json({ error: "\u0623\u0643\u0645\u0644 \u0645\u0639\u0644\u0648\u0645\u0627\u062A \u0627\u0644\u0639\u0631\u0636." }, 400);
  const result = await db().prepare("INSERT INTO listings (public_no,owner_id,type,origin,destination,description,weight,available_date,price,status,created_at) VALUES ('PENDING',?,?,?,?,?,?,?,?,'pending',?)").bind(u.id, type, origin, destination, description, weight, availableDate, price, now()).run();
  const id = Number(result.meta.last_row_id), no = `MSR-${String(id).padStart(6, "0")}`;
  await db().prepare("UPDATE listings SET public_no=? WHERE id=?").bind(no, id).run();
  return json({ ok: true, publicNo: no, status: "pending" }, 201);
}
async function createTransaction(request) {
  const u = await userFor(request);
  if (!u) return json({ error: "\u0633\u062C\u0651\u0644 \u0627\u0644\u062F\u062E\u0648\u0644 \u0623\u0648\u0644\u0627\u064B." }, 401);
  const d = await body(request), listingId = Number(d.listingId), message = String(d.message || "").trim().slice(0, 1e3);
  const listing = await db().prepare("SELECT id,owner_id FROM listings WHERE id=? AND status='active'").bind(listingId).first();
  if (!listing) return json({ error: "\u0627\u0644\u0625\u0639\u0644\u0627\u0646 \u063A\u064A\u0631 \u0645\u062A\u0627\u062D." }, 404);
  if (listing.owner_id === u.id) return json({ error: "\u0644\u0627 \u064A\u0645\u0643\u0646\u0643 \u0637\u0644\u0628 \u0639\u0631\u0636\u0643 \u0623\u0646\u062A." }, 400);
  const result = await db().prepare("INSERT INTO service_requests (public_no,listing_id,requester_id,message,status,created_at) VALUES ('PENDING',?,?,?,'new',?)").bind(listing.id, u.id, message || "\u0637\u0644\u0628 \u0645\u062A\u0627\u0628\u0639\u0629 \u0645\u0639 \u0645\u0648\u0638\u0641 \u0645\u0633\u0627\u0631", now()).run();
  const id = Number(result.meta.last_row_id), no = `TRX-${String(id).padStart(6, "0")}`;
  await db().prepare("UPDATE service_requests SET public_no=? WHERE id=?").bind(no, id).run();
  await db().prepare("INSERT INTO request_events (request_id,actor_phone,actor_role,event_type,note,created_at) VALUES (?,?,?,'new','\u0627\u0633\u062A\u0644\u0645 \u0645\u0648\u0638\u0641 \u0645\u0633\u0627\u0631 \u0627\u0644\u0637\u0644\u0628',?)").bind(id, u.phone, u.role, now()).run();
  return json({ ok: true, publicNo: no }, 201);
}
async function myRequests(request) {
  const u = await userFor(request);
  if (!u) return json({ error: "\u062A\u0633\u062C\u064A\u0644 \u0627\u0644\u062F\u062E\u0648\u0644 \u0645\u0637\u0644\u0648\u0628." }, 401);
  const rows = await db().prepare("SELECT t.id,t.public_no,t.message,t.status,t.created_at,t.quote_amount,t.quote_currency,l.public_no listing_no,l.origin,l.destination,l.type,l.description FROM service_requests t JOIN listings l ON l.id=t.listing_id WHERE t.requester_id=? OR l.owner_id=? ORDER BY t.id DESC LIMIT 100").bind(u.id, u.id).all();
  const ids = (rows.results || []).map((x) => Number(x.id));
  const history = ids.length ? await db().prepare("SELECT request_id,event_type,note,created_at FROM request_events ORDER BY id DESC LIMIT 500").all() : { results: [] };
  const events = {};
  for (const e of history.results || []) {
    const key = String(e.request_id);
    if (ids.includes(Number(e.request_id))) (events[key] ||= []).push(e);
  }
  return json({ requests: rows.results || [], events });
}
async function GET(request) {
  if (!db()) return json({ error: "\u0642\u0627\u0639\u062F\u0629 \u0627\u0644\u0628\u064A\u0627\u0646\u0627\u062A \u063A\u064A\u0631 \u062C\u0627\u0647\u0632\u0629." }, 503);
  const path = routePath(request);
  if (path === "/api/listings") return publicListings(request);
  if (path === "/api/me") {
    const u = await userFor(request);
    return u ? json({ user: u }) : json({ user: null });
  }
  if (path === "/api/me/listings") {
    const u = await userFor(request);
    if (!u) return json({ error: "\u062A\u0633\u062C\u064A\u0644 \u0627\u0644\u062F\u062E\u0648\u0644 \u0645\u0637\u0644\u0648\u0628." }, 401);
    const rows = await db().prepare("SELECT id,public_no,type,origin,destination,description,weight,available_date,price,status,created_at FROM listings WHERE owner_id=? ORDER BY id DESC").bind(u.id).all();
    return json({ listings: (rows.results || []).map(safeListing) });
  }
  if (path === "/api/me/requests") return myRequests(request);
  if (path === "/api/admin/bootstrap-status") return adminBootstrapStatus();
  if (path === "/api/admin/data") return adminData(request);
  if (path === "/api/admin/accounts") return adminAccounts(request);
  if (path === "/api/inbox") return chatInbox(request);
  const mediaPath = path.match(/^\/api\/listings\/(\d+)\/messages\/([0-9a-f-]+)\/media$/i);
  if (mediaPath) return listingChatMedia(request, Number(mediaPath[1]), mediaPath[2]);
  const chatPath = path.match(/^\/api\/listings\/(\d+)\/messages$/);
  if (chatPath) return listingChat(request, Number(chatPath[1]));
  if (path === "/api/auth/status") {
    const id = new URL(request.url).searchParams.get("id") || "";
    const r = await db().prepare("SELECT status,expires_at FROM verification_requests WHERE id=?").bind(id).first();
    return r ? json({ status: Date.parse(r.expires_at) < Date.now() ? "expired" : r.status }) : json({ status: "missing" }, 404);
  }
  return json({ error: "\u063A\u064A\u0631 \u0645\u0648\u062C\u0648\u062F." }, 404);
}
async function POST(request) {
  if (!db()) return json({ error: "\u0642\u0627\u0639\u062F\u0629 \u0627\u0644\u0628\u064A\u0627\u0646\u0627\u062A \u063A\u064A\u0631 \u062C\u0627\u0647\u0632\u0629." }, 503);
  const path = routePath(request);
  if (path === "/api/auth/start") return startVerification(request);
  if (path === "/api/auth/complete") return completeVerification(request);
  if (path === "/api/admin/bootstrap") return adminBootstrap(request);
  if (path === "/api/admin/recover") return adminRecover(request);
  if (path === "/api/listings") return createListing(request);
  const completeListing = path.match(/^\/api\/me\/listings\/(\d+)\/complete$/);
  if (completeListing) {
    const user = await userFor(request);
    if (!user) return json({ error: "\u0633\u062C\u0651\u0644 \u0627\u0644\u062F\u062E\u0648\u0644 \u0623\u0648\u0644\u0627\u064B." }, 401);
    const listingId = Number(completeListing[1]);
    const listing = await db().prepare("SELECT id,status FROM listings WHERE id=? AND owner_id=?").bind(listingId, user.id).first();
    if (!listing) return json({ error: "\u0627\u0644\u0625\u0639\u0644\u0627\u0646 \u063A\u064A\u0631 \u0645\u0648\u062C\u0648\u062F \u0636\u0645\u0646 \u0625\u0639\u0644\u0627\u0646\u0627\u062A \u062D\u0633\u0627\u0628\u0643." }, 404);
    if (listing.status !== "active") return json({ error: "\u064A\u0645\u0643\u0646 \u0625\u0646\u0647\u0627\u0621 \u0627\u0644\u0625\u0639\u0644\u0627\u0646 \u0628\u0639\u062F \u0645\u0648\u0627\u0641\u0642\u0629 \u0627\u0644\u0625\u062F\u0627\u0631\u0629 \u0648\u0646\u0634\u0631\u0647 \u0641\u0642\u0637." }, 409);
    await db().prepare("UPDATE listings SET status='completed' WHERE id=? AND owner_id=? AND status='active'").bind(listingId, user.id).run();
    return json({ ok: true, status: "completed" });
  }
  if (path === "/api/transactions") return createTransaction(request);
  if (path === "/api/visit") return recordVisitor(request);
  const chatPath = path.match(/^\/api\/listings\/(\d+)\/messages$/);
  if (chatPath) return listingChat(request, Number(chatPath[1]), true);
  if (path === "/api/admin/credentials") return updateOwnerOrStaff(request);
  if (path.startsWith("/api/admin/accounts/")) return adminAccountPost(request, path);
  if (path.startsWith("/api/admin/")) return adminPost(request, path);
  if (path === "/api/logout") return json({ ok: true }, 200, { "Set-Cookie": "masar_session=; HttpOnly; Secure; SameSite=Lax; Path=/; Max-Age=0" });
  return json({ error: "\u063A\u064A\u0631 \u0645\u0648\u062C\u0648\u062F." }, 404);
}

// masar_nobilling/worker/index.ts
function safeMatch(a, b) {
  if (a.length !== b.length) return false;
  let difference = 0;
  for (let i = 0; i < a.length; i++) difference |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return difference === 0;
}
var index_default = {
  async fetch(request, env2) {
    const expected = env2.MASAR_ORIGIN_SECRET || "";
    const provided = request.headers.get("x-masar-origin") || "";
    if (expected.length < 32 || !safeMatch(expected, provided))
      return Response.json({ error: "\u063A\u064A\u0631 \u0645\u0635\u0631\u062D" }, { status: 401, headers: { "cache-control": "no-store" } });
    const path = new URL(request.url).pathname;
    if (path === "/api/health" && request.method === "GET") {
      try {
        if (!env2.DB) throw new Error("storage missing");
        await env2.DB.batch([env2.DB.prepare("SELECT id FROM users LIMIT 1"), env2.DB.prepare("SELECT object_key FROM masar_media LIMIT 1")]);
        return Response.json({ status: "ok", storage: "independent-d1-free" }, { headers: { "cache-control": "no-store" } });
      } catch {
        return Response.json({ status: "unavailable" }, { status: 503, headers: { "cache-control": "no-store" } });
      }
    }
    if (!path.startsWith("/api/")) return new Response(null, { status: 404 });
    let response;
    try {
      response = request.method === "GET" ? await GET(request) : request.method === "POST" ? await POST(request) : new Response(null, { status: 405, headers: { allow: "GET, POST" } });
    } catch {
      response = Response.json({ error: "\u062A\u0639\u0630\u0651\u0631 \u062A\u0646\u0641\u064A\u0630 \u0627\u0644\u0637\u0644\u0628 \u062D\u0627\u0644\u064A\u0627\u064B." }, { status: 500 });
    }
    const headers = new Headers(response.headers);
    headers.set("Cache-Control", "no-store");
    headers.set("X-Content-Type-Options", "nosniff");
    return new Response(response.body, { status: response.status, statusText: response.statusText, headers });
  }
};
export {
  index_default as default
};
