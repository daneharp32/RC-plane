const SESSION_COOKIE = "rcplane_session";
const SESSION_DURATION_MS = 14 * 24 * 60 * 60 * 1000;
// Cloudflare Workers Web Crypto currently rejects PBKDF2 iteration counts above 100,000.
const PASSWORD_ITERATIONS = 100000;
const encoder = new TextEncoder();

function json(data, status, extraHeaders) {
  const headers = new Headers(extraHeaders || {});
  headers.set("Content-Type", "application/json; charset=utf-8");
  headers.set("Cache-Control", "no-store");
  return new Response(JSON.stringify(data), { status: status || 200, headers: headers });
}

function errorResponse(message, status, extraHeaders) {
  return json({ error: message }, status || 400, extraHeaders);
}

function base64Url(bytes) {
  let binary = "";
  for (let i = 0; i < bytes.length; i += 1) binary += String.fromCharCode(bytes[i]);
  return btoa(binary).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/g, "");
}

function fromBase64Url(value) {
  const normalized = value.replace(/-/g, "+").replace(/_/g, "/");
  const padded = normalized + "===".slice((normalized.length + 3) % 4);
  const binary = atob(padded);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i += 1) bytes[i] = binary.charCodeAt(i);
  return bytes;
}

async function sha256(value) {
  const digest = await crypto.subtle.digest("SHA-256", encoder.encode(value));
  return base64Url(new Uint8Array(digest));
}

async function hashPassword(password, saltBytes) {
  const key = await crypto.subtle.importKey("raw", encoder.encode(password), "PBKDF2", false, ["deriveBits"]);
  const derived = await crypto.subtle.deriveBits(
    { name: "PBKDF2", salt: saltBytes, iterations: PASSWORD_ITERATIONS, hash: "SHA-256" },
    key,
    256
  );
  return base64Url(new Uint8Array(derived));
}

function constantTimeEqual(left, right) {
  if (typeof left !== "string" || typeof right !== "string") return false;
  let difference = left.length ^ right.length;
  const length = Math.max(left.length, right.length);
  for (let i = 0; i < length; i += 1) {
    difference |= (left.charCodeAt(i % Math.max(1, left.length)) || 0) ^
      (right.charCodeAt(i % Math.max(1, right.length)) || 0);
  }
  return difference === 0;
}

function randomId() {
  return base64Url(crypto.getRandomValues(new Uint8Array(18)));
}

function randomToken() {
  return base64Url(crypto.getRandomValues(new Uint8Array(32)));
}

function getCookie(request, name) {
  const parts = (request.headers.get("Cookie") || "").split(";");
  for (const part of parts) {
    const splitAt = part.indexOf("=");
    if (splitAt >= 0 && part.slice(0, splitAt).trim() === name) {
      return part.slice(splitAt + 1).trim();
    }
  }
  return null;
}

function cookieHeader(token, maxAge) {
  return SESSION_COOKIE + "=" + token +
    "; Path=/; HttpOnly; Secure; SameSite=Strict; Max-Age=" + String(maxAge);
}

function clearCookieHeader() {
  return SESSION_COOKIE + "=; Path=/; HttpOnly; Secure; SameSite=Strict; Max-Age=0";
}

function isValidDate(value) {
  if (typeof value !== "string" || !/^\d{4}-\d{2}-\d{2}$/.test(value)) return false;
  const date = new Date(value + "T00:00:00.000Z");
  return !Number.isNaN(date.getTime()) && date.toISOString().slice(0, 10) === value;
}

function localToday() {
  const parts = new Intl.DateTimeFormat("en-US", {
    timeZone: "America/Los_Angeles",
    year: "numeric",
    month: "2-digit",
    day: "2-digit"
  }).formatToParts(new Date());
  const values = {};
  for (const part of parts) values[part.type] = part.value;
  return values.year + "-" + values.month + "-" + values.day;
}

function pacificMidnightIso(dayValue) {
  const dateParts = dayValue.split("-").map(Number);
  const target = Date.UTC(dateParts[0], dateParts[1] - 1, dateParts[2], 0, 0, 0);
  let guess = target;
  const formatter = new Intl.DateTimeFormat("en-US", {
    timeZone: "America/Los_Angeles",
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    second: "2-digit",
    hourCycle: "h23"
  });
  for (let i = 0; i < 5; i += 1) {
    const values = {};
    for (const part of formatter.formatToParts(new Date(guess))) values[part.type] = part.value;
    const observedLocalAsUtc = Date.UTC(
      Number(values.year),
      Number(values.month) - 1,
      Number(values.day),
      Number(values.hour),
      Number(values.minute),
      Number(values.second)
    );
    const adjustment = target - observedLocalAsUtc;
    guess += adjustment;
    if (adjustment === 0) break;
  }
  return new Date(guess).toISOString();
}

function pacificDayBounds(dayValue) {
  const nextDate = new Date(dayValue + "T00:00:00.000Z");
  nextDate.setUTCDate(nextDate.getUTCDate() + 1);
  const nextDay = nextDate.toISOString().slice(0, 10);
  return {
    start: pacificMidnightIso(dayValue),
    end: pacificMidnightIso(nextDay)
  };
}

async function readJson(request, maxLength) {
  const maximum = Number.isInteger(maxLength) ? maxLength : 16000;
  const contentLength = Number(request.headers.get("Content-Length") || "0");
  if (contentLength > maximum) throw new Error("Request is too large.");
  const text = await request.text();
  if (text.length > maximum) throw new Error("Request is too large.");
  try {
    return JSON.parse(text || "{}");
  } catch (_error) {
    throw new Error("Please send valid JSON.");
  }
}

function validateOrigin(request) {
  const origin = request.headers.get("Origin");
  if (!origin) return false;
  try {
    return new URL(origin).origin === new URL(request.url).origin;
  } catch (_error) {
    return false;
  }
}

async function consumeRateLimit(db, key, maxRequests, windowMs) {
  const now = Date.now();
  const resetAt = now + windowMs;

  // Use a regular D1 write followed by a read. This avoids relying on
  // INSERT ... RETURNING support in the authentication hot path.
  await db.prepare(
    "INSERT INTO rate_limits (id, request_count, reset_at) VALUES (?, 1, ?) " +
    "ON CONFLICT(id) DO UPDATE SET " +
    "request_count = CASE WHEN rate_limits.reset_at <= ? THEN 1 ELSE rate_limits.request_count + 1 END, " +
    "reset_at = CASE WHEN rate_limits.reset_at <= ? THEN excluded.reset_at ELSE rate_limits.reset_at END"
  ).bind(key, resetAt, now, now).run();

  const row = await db.prepare(
    "SELECT request_count, reset_at FROM rate_limits WHERE id = ?"
  ).bind(key).first();

  return {
    allowed: Boolean(row && row.request_count <= maxRequests),
    retryAfter: row ? Math.max(1, Math.ceil((row.reset_at - now) / 1000)) : 60
  };
}

async function requestRateKey(request, prefix) {
  const ip = request.headers.get("CF-Connecting-IP") || "local-development";
  return prefix + ":" + await sha256(ip);
}

function publicUserIdentity(user) {
  const role = user && user.groupRole ? user.groupRole : null;
  return {
    id: user.id,
    username: user.username,
    groupId: user.groupId || null,
    groupName: user.groupName || null,
    groupRole: role,
    isAdmin: role === "owner" || role === "admin",
    isOwner: role === "owner"
  };
}

function isAdminUser(_env, user) {
  return Boolean(user && (user.groupRole === "owner" || user.groupRole === "admin"));
}

async function requireGroup(request, db) {
  const auth = await requireUser(request, db);
  if (auth.response) return auth;
  if (!auth.user.groupId) {
    return { response: errorResponse("Create or join a group to use the flight journal.", 409) };
  }
  return auth;
}

async function requireAdmin(request, env) {
  const auth = await requireGroup(request, env.DB);
  if (auth.response) return auth;
  if (!isAdminUser(env, auth.user)) {
    return { response: errorResponse("Group administrator permission is required.", 403) };
  }
  return auth;
}

async function getSession(request, db) {
  const token = getCookie(request, SESSION_COOKIE);
  if (!token || token.length < 30 || token.length > 100) return null;
  const tokenHash = await sha256(token);
  const row = await db.prepare(
    "SELECT u.id, u.username, gm.group_id, gm.role AS group_role, g.name AS group_name, " +
    "g.invite_code, g.max_members FROM sessions s JOIN users u ON u.id = s.user_id " +
    "LEFT JOIN user_moderation m ON m.user_id = u.id " +
    "LEFT JOIN group_members gm ON gm.user_id = u.id " +
    "LEFT JOIN groups g ON g.id = gm.group_id " +
    "WHERE s.token_hash = ? AND s.expires_at > ? AND m.user_id IS NULL"
  ).bind(tokenHash, new Date().toISOString()).first();
  return row ? {
    id: row.id,
    username: row.username,
    groupId: row.group_id || null,
    groupName: row.group_name || null,
    groupRole: row.group_role || null,
    inviteCode: row.invite_code || null,
    groupMaxMembers: row.max_members || null
  } : null;
}

async function requireUser(request, db) {
  const user = await getSession(request, db);
  if (!user) return { response: errorResponse("Please sign in to continue.", 401) };
  return { user: user };
}

async function createSessionResponse(db, user) {
  const token = randomToken();
  const tokenHash = await sha256(token);
  const now = new Date();
  const expiresAt = new Date(now.getTime() + SESSION_DURATION_MS).toISOString();
  await db.prepare(
    "INSERT INTO sessions (token_hash, user_id, expires_at, created_at) VALUES (?, ?, ?, ?)"
  ).bind(tokenHash, user.id, expiresAt, now.toISOString()).run();
  const member = await db.prepare(
    "SELECT gm.group_id, gm.role AS group_role, g.name AS group_name, g.invite_code, g.max_members " +
    "FROM group_members gm JOIN groups g ON g.id = gm.group_id WHERE gm.user_id = ?"
  ).bind(user.id).first();
  const sessionUser = {
    id: user.id,
    username: user.username,
    groupId: member ? member.group_id : null,
    groupName: member ? member.group_name : null,
    groupRole: member ? member.group_role : null,
    inviteCode: member ? member.invite_code : null,
    groupMaxMembers: member ? member.max_members : null
  };
  return json(
    { user: publicUserIdentity(sessionUser) },
    200,
    { "Set-Cookie": cookieHeader(token, Math.floor(SESSION_DURATION_MS / 1000)) }
  );
}

async function handleRegister(request, env) {
  let stage = "rate-limit check";
  try {
    stage = "read registration details";
    const body = await readJson(request);
    const username = typeof body.username === "string" ? body.username.trim() : "";
    const password = typeof body.password === "string" ? body.password : "";
    if (!/^[A-Za-z0-9_]{3,20}$/.test(username)) {
      return errorResponse("Usernames must be 3–20 characters and use only letters, numbers, or underscores.");
    }
    if (password.length < 6 || password.length > 128) {
      return errorResponse("Passwords must be at least 6 characters and no more than 128 characters.");
    }

    stage = "password hashing";
    const salt = crypto.getRandomValues(new Uint8Array(16));
    const user = { id: randomId(), username: username };
    const passwordHash = await hashPassword(password, salt);

    stage = "save account";
    try {
      await env.DB.prepare(
        "INSERT INTO users (id, username, password_salt, password_hash, created_at) VALUES (?, ?, ?, ?, ?)"
      ).bind(user.id, user.username, base64Url(salt), passwordHash, new Date().toISOString()).run();
    } catch (error) {
      const message = error && error.message ? error.message : "";
      if (message.toLowerCase().includes("unique") || message.toLowerCase().includes("constraint")) {
        return errorResponse("That username is already taken. Please choose another.", 409);
      }
      throw error;
    }

    stage = "create login session";
    return await createSessionResponse(env.DB, user);
  } catch (error) {
    console.error("Registration failed during " + stage + ":", error && error.message ? error.message : "unknown error");
    return errorResponse("Registration failed during " + stage + ". Please try again. If it keeps happening, send this message to support.", 500);
  }
}
async function handleLogin(request, env) {
  const limit = await consumeRateLimit(
    env.DB,
    await requestRateKey(request, "login"),
    20,
    15 * 60 * 1000
  );
  if (!limit.allowed) {
    return errorResponse("Too many sign-in attempts. Please try again later.", 429, {
      "Retry-After": String(limit.retryAfter)
    });
  }

  const body = await readJson(request);
  const username = typeof body.username === "string" ? body.username.trim() : "";
  const password = typeof body.password === "string" ? body.password : "";
  if (!username || !password || password.length > 128) {
    return errorResponse("Username or password is incorrect.", 401);
  }

  const row = await env.DB.prepare(
    "SELECT u.id, u.username, u.password_salt, u.password_hash, " +
    "CASE WHEN m.user_id IS NULL THEN 0 ELSE 1 END AS is_suspended " +
    "FROM users u LEFT JOIN user_moderation m ON m.user_id = u.id " +
    "WHERE u.username = ? COLLATE NOCASE"
  ).bind(username).first();
  const salt = row ? fromBase64Url(row.password_salt) : new Uint8Array(16);
  const passwordHash = await hashPassword(password, salt);
  if (!row || !constantTimeEqual(passwordHash, row.password_hash)) {
    return errorResponse("Username or password is incorrect.", 401);
  }
  if (row.is_suspended) {
    return errorResponse("This account has been suspended by an administrator.", 403);
  }
  return createSessionResponse(env.DB, { id: row.id, username: row.username });
}

async function handleLogout(request, env) {
  const token = getCookie(request, SESSION_COOKIE);
  if (token) {
    await env.DB.prepare("DELETE FROM sessions WHERE token_hash = ?")
      .bind(await sha256(token)).run();
  }
  return json({ ok: true }, 200, { "Set-Cookie": clearCookieHeader() });
}

function publicFlight(row) {
  return {
    id: row.id,
    flightDate: row.flight_date,
    aircraft: row.aircraft,
    durationMinutes: row.duration_minutes,
    notes: row.notes,
    createdAt: row.created_at
  };
}

async function handleDashboard(env, user) {
  const results = await Promise.all([
    env.DB.prepare(
      "SELECT COUNT(*) AS total, COUNT(DISTINCT flight_date) AS flying_days " +
      "FROM flight_posts WHERE user_id = ? AND group_id = ? AND post_type = 'flight'"
    ).bind(user.id, user.groupId).first(),
    env.DB.prepare(
      "SELECT planes_json FROM flight_posts WHERE user_id = ? AND group_id = ? AND post_type = 'flight' ORDER BY created_at DESC LIMIT 500"
    ).bind(user.id, user.groupId).all()
  ]);

  const totals = results[0] || { total: 0, flying_days: 0 };
  const planeNames = new Map();
  for (const row of results[1].results || []) {
    try {
      const planes = JSON.parse(row.planes_json);
      if (Array.isArray(planes)) {
        for (const plane of planes) {
          if (typeof plane === "string" && plane.trim()) {
            const name = plane.trim();
            planeNames.set(name.toLowerCase(), name);
          }
        }
      }
    } catch (_error) {
      // Skip malformed legacy plane lists; the post itself remains readable.
    }
  }
  const knownPlanes = Array.from(planeNames.values()).sort(function (a, b) {
    return a.localeCompare(b);
  });

  return json({
    user: { id: user.id, username: user.username },
    totalPosts: totals.total || 0,
    flyingDays: totals.flying_days || 0,
    uniquePlanes: knownPlanes.length,
    knownPlanes: knownPlanes
  });
}
async function handleCreateFlight(request, env, user) {
  const body = await readJson(request);
  const flightDate = typeof body.flightDate === "string" ? body.flightDate : "";
  const aircraft = typeof body.aircraft === "string" ? body.aircraft.trim() : "";
  const duration = Number(body.durationMinutes);
  const notes = typeof body.notes === "string" ? body.notes.trim() : "";
  if (!isValidDate(flightDate)) return errorResponse("Please enter a valid flight date.");
  if (flightDate > localToday()) return errorResponse("A flight date cannot be in the future.");
  if (aircraft.length < 2 || aircraft.length > 60) {
    return errorResponse("Aircraft name must be between 2 and 60 characters.");
  }
  if (!Number.isInteger(duration) || duration < 1 || duration > 720) {
    return errorResponse("Flight duration must be between 1 and 720 minutes.");
  }
  if (notes.length > 500) return errorResponse("Notes must be 500 characters or fewer.");

  const id = randomId();
  const createdAt = new Date().toISOString();
  await env.DB.prepare(
    "INSERT INTO flights (id, user_id, flight_date, aircraft, duration_minutes, notes, created_at) " +
    "VALUES (?, ?, ?, ?, ?, ?, ?)"
  ).bind(id, user.id, flightDate, aircraft, duration, notes, createdAt).run();
  return json({
    flight: {
      id: id,
      flightDate: flightDate,
      aircraft: aircraft,
      durationMinutes: duration,
      notes: notes,
      createdAt: createdAt
    }
  }, 201);
}

async function handleDeleteFlight(env, user, flightId) {
  const result = await env.DB.prepare(
    "DELETE FROM flights WHERE id = ? AND user_id = ?"
  ).bind(flightId, user.id).run();
  if (!result.meta || result.meta.changes < 1) return errorResponse("Flight not found.", 404);
  return json({ ok: true });
}


let flightPostsSchemaReady = false;

async function ensureFlightPostsSchema(db) {
  if (flightPostsSchemaReady) return;
  await db.prepare(
    "CREATE TABLE IF NOT EXISTS flight_posts (" +
    "id TEXT PRIMARY KEY, " +
    "user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE, " +
    "flight_date TEXT NOT NULL, " +
    "spot TEXT NOT NULL CHECK (spot IN ('chill_guy','unc_road','sports_park','shore_cliffs','other')), " +
    "other_spot TEXT NOT NULL DEFAULT '', " +
    "planes_json TEXT NOT NULL, " +
    "description TEXT NOT NULL DEFAULT '', " +
    "photo_mime TEXT NOT NULL DEFAULT 'image/jpeg' CHECK (photo_mime = 'image/jpeg'), " +
    "photo_base64 TEXT NOT NULL CHECK (length(photo_base64) <= 440000), " +
    "post_type TEXT NOT NULL DEFAULT 'flight' CHECK (post_type IN ('flight','fun')), " +
    "created_at TEXT NOT NULL)"
  ).run();
  await db.prepare(
    "CREATE INDEX IF NOT EXISTS idx_flight_posts_created ON flight_posts(created_at DESC, id DESC)"
  ).run();
  await db.prepare(
    "CREATE INDEX IF NOT EXISTS idx_flight_posts_user_created ON flight_posts(user_id, created_at DESC, id DESC)"
  ).run();
  flightPostsSchemaReady = true;
}

let photoPostLimitsSchemaReady = false;

async function ensurePhotoPostLimitsSchema(db) {
  if (photoPostLimitsSchemaReady) return;
  await db.prepare(
    "CREATE TABLE IF NOT EXISTS photo_post_daily_limits (" +
    "user_id TEXT NOT NULL, " +
    "photo_day TEXT NOT NULL, " +
    "flight_post_id TEXT NOT NULL UNIQUE, " +
    "created_at TEXT NOT NULL, " +
    "PRIMARY KEY (user_id, photo_day))"
  ).run();

  // Carry forward today's existing photo posts so the new limit takes effect immediately.
  const photoDay = localToday();
  const bounds = pacificDayBounds(photoDay);
  await db.prepare(
    "INSERT OR IGNORE INTO photo_post_daily_limits (user_id, photo_day, flight_post_id, created_at) " +
    "SELECT user_id, ?, MIN(id), MIN(created_at) FROM flight_posts " +
    "WHERE photo_base64 <> '' AND created_at >= ? AND created_at < ? GROUP BY user_id"
  ).bind(photoDay, bounds.start, bounds.end).run();

  photoPostLimitsSchemaReady = true;
}

async function cleanupExpiredFlightPhotos(db, nowValue) {
  const now = Number.isFinite(nowValue) ? nowValue : Date.now();
  const photoCutoff = new Date(now - 21 * 24 * 60 * 60 * 1000).toISOString();
  const photoResult = await db.prepare(
    "UPDATE flight_posts SET photo_base64 = '' " +
    "WHERE post_type = 'flight' AND photo_base64 <> '' AND created_at < ?"
  ).bind(photoCutoff).run();

  const oldClaimDay = new Date(now - 45 * 24 * 60 * 60 * 1000).toISOString().slice(0, 10);
  const claimResult = await db.prepare(
    "DELETE FROM photo_post_daily_limits WHERE photo_day < ?"
  ).bind(oldClaimDay).run();

  return {
    photosCleared: photoResult.meta && photoResult.meta.changes ? photoResult.meta.changes : 0,
    oldPhotoClaimsRemoved: claimResult.meta && claimResult.meta.changes ? claimResult.meta.changes : 0
  };
}

let adminSchemaReady = false;

async function ensureAdminSchema(db) {
  if (adminSchemaReady) return;
  await db.prepare(
    "CREATE TABLE IF NOT EXISTS user_moderation (" +
    "user_id TEXT PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE, " +
    "reason TEXT NOT NULL DEFAULT '', updated_at TEXT NOT NULL)"
  ).run();
  await db.prepare(
    "CREATE TABLE IF NOT EXISTS challenge_settings (" +
    "id INTEGER PRIMARY KEY CHECK(id = 1), " +
    "status TEXT NOT NULL CHECK(status IN ('not_started','active','ended')), " +
    "start_date TEXT, end_date TEXT, ended_at TEXT, updated_at TEXT NOT NULL, " +
    "updated_by TEXT REFERENCES users(id))"
  ).run();
  await db.prepare(
    "INSERT OR IGNORE INTO challenge_settings (id, status, updated_at) VALUES (1, 'not_started', ?)"
  ).bind(new Date().toISOString()).run();
  adminSchemaReady = true;
}

let profileHangarSchemaReady = false;

async function ensureProfileHangarSchema(db) {
  if (profileHangarSchemaReady) return;
  await db.prepare(
    "CREATE TABLE IF NOT EXISTS user_profiles (" +
    "user_id TEXT PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE, " +
    "avatar_base64 TEXT NOT NULL DEFAULT '', updated_at TEXT NOT NULL)"
  ).run();
  await db.prepare(
    "CREATE TABLE IF NOT EXISTS hangar_planes (" +
    "id TEXT PRIMARY KEY, user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE, " +
    "name TEXT NOT NULL, description TEXT NOT NULL DEFAULT '', " +
    "photo_base64 TEXT NOT NULL DEFAULT '', created_at TEXT NOT NULL, updated_at TEXT NOT NULL)"
  ).run();
  await db.prepare(
    "CREATE INDEX IF NOT EXISTS idx_hangar_user_created ON hangar_planes(user_id, created_at DESC)"
  ).run();
  profileHangarSchemaReady = true;
}

function randomInviteCode() {
  const alphabet = "23456789ABCDEFGHJKLMNPQRSTUVWXYZ";
  const bytes = crypto.getRandomValues(new Uint8Array(8));
  let code = "";
  for (let i = 0; i < bytes.length; i += 1) code += alphabet[bytes[i] % alphabet.length];
  return code.slice(0, 4) + "-" + code.slice(4);
}

let groupSchemaReady = false;

async function ensureGroupSchema(db) {
  if (groupSchemaReady) return;
  await db.prepare(
    "CREATE TABLE IF NOT EXISTS groups (" +
    "id TEXT PRIMARY KEY, name TEXT NOT NULL, invite_code TEXT NOT NULL UNIQUE, " +
    "owner_user_id TEXT NOT NULL REFERENCES users(id), max_members INTEGER NOT NULL DEFAULT 25, created_at TEXT NOT NULL)"
  ).run();
  await db.prepare(
    "CREATE TABLE IF NOT EXISTS group_members (" +
    "group_id TEXT NOT NULL REFERENCES groups(id) ON DELETE CASCADE, " +
    "user_id TEXT NOT NULL UNIQUE REFERENCES users(id) ON DELETE CASCADE, " +
    "role TEXT NOT NULL CHECK(role IN ('owner','admin','member')), joined_at TEXT NOT NULL, PRIMARY KEY(group_id, user_id))"
  ).run();
  await db.prepare(
    "CREATE TABLE IF NOT EXISTS group_bans (" +
    "group_id TEXT NOT NULL REFERENCES groups(id) ON DELETE CASCADE, " +
    "user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE, " +
    "banned_by TEXT NOT NULL REFERENCES users(id), banned_at TEXT NOT NULL, PRIMARY KEY(group_id, user_id))"
  ).run();
  await db.prepare(
    "CREATE TABLE IF NOT EXISTS group_challenge_settings (" +
    "group_id TEXT PRIMARY KEY REFERENCES groups(id) ON DELETE CASCADE, " +
    "status TEXT NOT NULL CHECK(status IN ('not_started','active','ended')), " +
    "start_date TEXT, end_date TEXT, ended_at TEXT, updated_at TEXT NOT NULL, updated_by TEXT REFERENCES users(id))"
  ).run();
  await db.prepare(
    "CREATE TABLE IF NOT EXISTS group_flying_spots (" +
    "group_id TEXT PRIMARY KEY REFERENCES groups(id) ON DELETE CASCADE, " +
    "spots_json TEXT NOT NULL DEFAULT '[]', updated_at TEXT NOT NULL, " +
    "updated_by TEXT REFERENCES users(id))"
  ).run();
  await db.prepare(
    "CREATE TABLE IF NOT EXISTS app_migrations (name TEXT PRIMARY KEY, applied_at TEXT NOT NULL)"
  ).run();

  const columns = await db.prepare("PRAGMA table_info(flight_posts)").all();
  const names = new Set((columns.results || []).map(function (column) { return column.name; }));
  if (!names.has("group_id")) {
    await db.prepare("ALTER TABLE flight_posts ADD COLUMN group_id TEXT REFERENCES groups(id)").run();
  }
  if (!names.has("post_type")) {
    await db.prepare("ALTER TABLE flight_posts ADD COLUMN post_type TEXT NOT NULL DEFAULT 'flight' CHECK (post_type IN ('flight','fun'))").run();
  }
  await db.prepare(
    "CREATE INDEX IF NOT EXISTS idx_flight_posts_group_created ON flight_posts(group_id, created_at DESC, id DESC)"
  ).run();
  await db.prepare(
    "CREATE INDEX IF NOT EXISTS idx_flight_posts_group_type_created ON flight_posts(group_id, post_type, created_at DESC, id DESC)"
  ).run();
  await db.prepare(
    "CREATE INDEX IF NOT EXISTS idx_group_members_group_role ON group_members(group_id, role)"
  ).run();

  const migration = await db.prepare(
    "SELECT name FROM app_migrations WHERE name = 'bootstrap_existing_accounts_into_flyers_v1'"
  ).first();
  if (!migration) {
    const accountResult = await db.prepare(
      "SELECT id, username, created_at FROM users ORDER BY created_at ASC"
    ).all();
    const accounts = accountResult.results || [];
    const existingGroup = await db.prepare("SELECT id FROM groups LIMIT 1").first();
    if (!existingGroup && accounts.length) {
      const exactDane = accounts.find(function (row) {
        return String(row.username || "").trim().toLowerCase() === "dane";
      });
      const namedDane = accounts.find(function (row) {
        return String(row.username || "").toLowerCase().includes("dane");
      });
      const owner = exactDane || namedDane || accounts[0];
      // A stable migration key makes concurrent first requests converge on one legacy group.
      const groupId = "legacy-flyers-v1";
      const now = new Date().toISOString();
      const statements = [
        db.prepare(
          "INSERT INTO groups (id, name, invite_code, owner_user_id, max_members, created_at) VALUES (?, 'Flyers', ?, ?, ?, ?) ON CONFLICT(id) DO NOTHING"
        ).bind(groupId, randomInviteCode(), owner.id, Math.max(25, accounts.length), now)
      ];
      for (const account of accounts) {
        statements.push(db.prepare(
          "INSERT OR IGNORE INTO group_members (group_id, user_id, role, joined_at) VALUES (?, ?, ?, ?)"
        ).bind(groupId, account.id, account.id === owner.id ? "owner" : "member", now));
      }
      statements.push(db.prepare("UPDATE flight_posts SET group_id = ? WHERE group_id IS NULL").bind(groupId));
      statements.push(db.prepare(
        "INSERT OR IGNORE INTO group_challenge_settings " +
        "(group_id, status, start_date, end_date, ended_at, updated_at, updated_by) " +
        "SELECT ?, status, start_date, end_date, ended_at, updated_at, updated_by FROM challenge_settings WHERE id = 1"
      ).bind(groupId));
      statements.push(db.prepare(
        "INSERT OR IGNORE INTO group_challenge_settings (group_id, status, updated_at) VALUES (?, 'not_started', ?)"
      ).bind(groupId, now));
      statements.push(db.prepare(
        "INSERT OR IGNORE INTO app_migrations (name, applied_at) VALUES ('bootstrap_existing_accounts_into_flyers_v1', ?)"
      ).bind(now));
      await db.batch(statements);
    } else {
      await db.prepare(
        "INSERT OR IGNORE INTO app_migrations (name, applied_at) VALUES ('bootstrap_existing_accounts_into_flyers_v1', ?)"
      ).bind(new Date().toISOString()).run();
    }
  }
  groupSchemaReady = true;
}

let challengeCreditsSchemaReady = false;

async function ensureChallengeCreditsSchema(db) {
  if (challengeCreditsSchemaReady) return;
  await db.prepare(
    "CREATE TABLE IF NOT EXISTS challenge_week_credits (" +
    "id TEXT PRIMARY KEY, group_id TEXT NOT NULL REFERENCES groups(id) ON DELETE CASCADE, " +
    "challenge_start_date TEXT NOT NULL, week_index INTEGER NOT NULL CHECK(week_index >= 0 AND week_index < 52), " +
    "user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE, " +
    "flight_post_id TEXT NOT NULL REFERENCES flight_posts(id) ON DELETE CASCADE, " +
    "credited_by_user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE, " +
    "credit_type TEXT NOT NULL CHECK(credit_type IN ('self','cover')), created_at TEXT NOT NULL, " +
    "UNIQUE(group_id, challenge_start_date, week_index, user_id))"
  ).run();
  await db.prepare("CREATE INDEX IF NOT EXISTS idx_challenge_credits_post ON challenge_week_credits(flight_post_id)").run();
  await db.prepare("CREATE INDEX IF NOT EXISTS idx_challenge_credits_member ON challenge_week_credits(group_id, challenge_start_date, user_id)").run();
  await db.prepare(
    "CREATE TRIGGER IF NOT EXISTS trg_challenge_cover_limit BEFORE INSERT ON challenge_week_credits " +
    "WHEN NEW.credit_type = 'cover' AND (SELECT COUNT(*) FROM challenge_week_credits " +
    "WHERE group_id = NEW.group_id AND challenge_start_date = NEW.challenge_start_date " +
    "AND user_id = NEW.user_id AND credit_type = 'cover') >= 3 " +
    "BEGIN SELECT RAISE(ABORT, 'cover_limit_reached'); END"
  ).run();
  await db.prepare(
    "CREATE TABLE IF NOT EXISTS challenge_cover_requests (" +
    "id TEXT PRIMARY KEY, group_id TEXT NOT NULL REFERENCES groups(id) ON DELETE CASCADE, " +
    "challenge_start_date TEXT NOT NULL, week_index INTEGER NOT NULL CHECK(week_index >= 0 AND week_index < 52), " +
    "requester_user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE, " +
    "requested_user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE, " +
    "status TEXT NOT NULL CHECK(status IN ('pending','fulfilled','declined','cancelled')), " +
    "fulfilled_post_id TEXT REFERENCES flight_posts(id) ON DELETE SET NULL, " +
    "created_at TEXT NOT NULL, updated_at TEXT NOT NULL)"
  ).run();
  await db.prepare(
    "CREATE INDEX IF NOT EXISTS idx_challenge_cover_requests_incoming " +
    "ON challenge_cover_requests(group_id, challenge_start_date, requested_user_id, status, week_index)"
  ).run();
  await db.prepare(
    "CREATE INDEX IF NOT EXISTS idx_challenge_cover_requests_outgoing " +
    "ON challenge_cover_requests(group_id, challenge_start_date, requester_user_id, created_at)"
  ).run();
  await db.prepare(
    "CREATE UNIQUE INDEX IF NOT EXISTS idx_challenge_one_pending_request_per_week " +
    "ON challenge_cover_requests(group_id, challenge_start_date, requester_user_id, week_index) WHERE status = 'pending'"
  ).run();

  const migration = await db.prepare(
    "SELECT name FROM app_migrations WHERE name = 'weekly_challenge_52_weeks_v1'"
  ).first();
  if (!migration) {
    await db.prepare(
      "UPDATE group_challenge_settings SET end_date = date(start_date, '+363 days') " +
      "WHERE status = 'active' AND start_date IS NOT NULL AND end_date = date(start_date, '+359 days')"
    ).run();
    await db.prepare(
      "INSERT OR IGNORE INTO challenge_week_credits " +
      "(id, group_id, challenge_start_date, week_index, user_id, flight_post_id, credited_by_user_id, credit_type, created_at) " +
      "SELECT 'legacy-' || p.id || '-' || replace(cs.start_date, '-', ''), p.group_id, cs.start_date, " +
      "CAST((julianday(p.flight_date) - julianday(cs.start_date)) / 7 AS INTEGER), " +
      "p.user_id, p.id, p.user_id, 'self', p.created_at " +
      "FROM flight_posts p JOIN group_challenge_settings cs ON cs.group_id = p.group_id " +
      "WHERE p.post_type = 'flight' AND p.group_id IS NOT NULL AND cs.start_date IS NOT NULL " +
      "AND p.flight_date >= cs.start_date AND p.flight_date <= cs.end_date " +
      "AND CAST((julianday(p.flight_date) - julianday(cs.start_date)) / 7 AS INTEGER) BETWEEN 0 AND 51"
    ).run();
    await db.prepare(
      "INSERT OR IGNORE INTO app_migrations (name, applied_at) VALUES ('weekly_challenge_52_weeks_v1', ?)"
    ).bind(new Date().toISOString()).run();
  }
  challengeCreditsSchemaReady = true;
}


let monthlyChallengesSchemaReady = false;

async function ensureMonthlyChallengesSchema(db) {
  if (monthlyChallengesSchemaReady) return;
  await db.prepare(
    "CREATE TABLE IF NOT EXISTS group_monthly_challenges (" +
    "group_id TEXT NOT NULL REFERENCES groups(id) ON DELETE CASCADE, " +
    "challenge_start_date TEXT NOT NULL, " +
    "month_index INTEGER NOT NULL CHECK(month_index >= 0 AND month_index < 12), " +
    "title TEXT NOT NULL, description TEXT NOT NULL DEFAULT '', " +
    "updated_at TEXT NOT NULL, updated_by TEXT NOT NULL, " +
    "PRIMARY KEY(group_id, challenge_start_date, month_index))"
  ).run();
  await db.prepare(
    "CREATE TABLE IF NOT EXISTS group_monthly_challenge_completions (" +
    "group_id TEXT NOT NULL REFERENCES groups(id) ON DELETE CASCADE, " +
    "challenge_start_date TEXT NOT NULL, " +
    "month_index INTEGER NOT NULL CHECK(month_index >= 0 AND month_index < 12), " +
    "user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE, " +
    "completed_at TEXT NOT NULL, " +
    "PRIMARY KEY(group_id, challenge_start_date, month_index, user_id))"
  ).run();
  await db.prepare(
    "CREATE INDEX IF NOT EXISTS idx_monthly_challenge_completions_user " +
    "ON group_monthly_challenge_completions(group_id, challenge_start_date, user_id)"
  ).run();
  monthlyChallengesSchemaReady = true;
}

async function groupSummary(db, groupId, viewer) {
  const [group, members, bans] = await Promise.all([
    db.prepare(
      "SELECT g.id, g.name, g.invite_code, g.max_members, g.owner_user_id, " +
      "(SELECT COUNT(*) FROM group_members gm WHERE gm.group_id = g.id) AS member_count " +
      "FROM groups g WHERE g.id = ?"
    ).bind(groupId).first(),
    db.prepare(
      "SELECT u.id, u.username, gm.role, gm.joined_at, COALESCE(up.avatar_base64, '') AS avatar_base64 " +
      "FROM group_members gm JOIN users u ON u.id = gm.user_id " +
      "LEFT JOIN user_profiles up ON up.user_id = u.id WHERE gm.group_id = ? " +
      "ORDER BY CASE gm.role WHEN 'owner' THEN 0 WHEN 'admin' THEN 1 ELSE 2 END, u.username COLLATE NOCASE"
    ).bind(groupId).all(),
    db.prepare(
      "SELECT u.id, u.username, gb.banned_at FROM group_bans gb JOIN users u ON u.id = gb.user_id " +
      "WHERE gb.group_id = ? ORDER BY gb.banned_at DESC"
    ).bind(groupId).all()
  ]);
  if (!group) return null;
  return {
    id: group.id,
    name: group.name,
    inviteCode: group.invite_code,
    maxMembers: group.max_members,
    memberCount: group.member_count || 0,
    ownerUserId: group.owner_user_id,
    role: viewer.groupRole,
    isOwner: viewer.groupRole === "owner",
    canManage: viewer.groupRole === "owner" || viewer.groupRole === "admin",
    members: (members.results || []).map(function (row) {
      return { id: row.id, username: row.username, avatarBase64: row.avatar_base64 || "", role: row.role, joinedAt: row.joined_at };
    }),
    bannedUsers: viewer.groupRole === "owner" ? (bans.results || []).map(function (row) {
      return { id: row.id, username: row.username, bannedAt: row.banned_at };
    }) : []
  };
}

async function handleGetGroup(env, user) {
  if (!user.groupId) return json({ group: null });
  return json({ group: await groupSummary(env.DB, user.groupId, user) });
}

async function handleCreateGroup(request, env, user) {
  if (user.groupId) return errorResponse("You are already in a group. Leave it before creating another.", 409);
  const body = await readJson(request);
  const name = typeof body.name === "string" ? body.name.trim() : "";
  const maxMembers = Number(body.maxMembers);
  if (name.length < 2 || name.length > 40) return errorResponse("Group names must be 2–40 characters.");
  if (!Number.isInteger(maxMembers) || maxMembers < 2 || maxMembers > 100) {
    return errorResponse("Choose a group size between 2 and 100 people.");
  }
  const id = randomId();
  const code = randomInviteCode();
  const now = new Date().toISOString();
  await env.DB.batch([
    env.DB.prepare("INSERT INTO groups (id, name, invite_code, owner_user_id, max_members, created_at) VALUES (?, ?, ?, ?, ?, ?)")
      .bind(id, name, code, user.id, maxMembers, now),
    env.DB.prepare("INSERT INTO group_members (group_id, user_id, role, joined_at) VALUES (?, ?, 'owner', ?)")
      .bind(id, user.id, now),
    env.DB.prepare("INSERT INTO group_challenge_settings (group_id, status, updated_at) VALUES (?, 'not_started', ?)")
      .bind(id, now)
  ]);
  const groupUser = Object.assign({}, user, { groupId: id, groupName: name, groupRole: "owner" });
  return json({ ok: true, group: await groupSummary(env.DB, id, groupUser) }, 201);
}

async function handleJoinGroup(request, env, user) {
  if (user.groupId) return errorResponse("You are already in a group. Leave it before joining another.", 409);
  const body = await readJson(request);
  const code = typeof body.code === "string" ? body.code.trim().toUpperCase() : "";
  if (!/^[A-Z2-9]{4}-[A-Z2-9]{4}$/.test(code)) return errorResponse("Enter a valid group code.");
  const group = await env.DB.prepare(
    "SELECT id, name, max_members FROM groups WHERE invite_code = ? COLLATE NOCASE"
  ).bind(code).first();
  if (!group) return errorResponse("No group was found with that code.", 404);
  const banned = await env.DB.prepare(
    "SELECT user_id FROM group_bans WHERE group_id = ? AND user_id = ?"
  ).bind(group.id, user.id).first();
  if (banned) return errorResponse("You have been removed from this group and cannot rejoin with its code.", 403);
  const count = await env.DB.prepare("SELECT COUNT(*) AS total FROM group_members WHERE group_id = ?")
    .bind(group.id).first();
  if (count && count.total >= group.max_members) return errorResponse("This group has reached its member limit.", 409);
  try {
    await env.DB.prepare(
      "INSERT INTO group_members (group_id, user_id, role, joined_at) VALUES (?, ?, 'member', ?)"
    ).bind(group.id, user.id, new Date().toISOString()).run();
  } catch (error) {
    const message = error && error.message ? error.message.toLowerCase() : "";
    if (message.includes("unique") || message.includes("constraint")) {
      return errorResponse("This account is already assigned to a group.", 409);
    }
    throw error;
  }
  const joinedUser = Object.assign({}, user, { groupId: group.id, groupName: group.name, groupRole: "member" });
  return json({ ok: true, group: await groupSummary(env.DB, group.id, joinedUser) });
}

async function handleLeaveGroup(env, user) {
  if (!user.groupId) return errorResponse("You are not currently in a group.", 409);
  if (user.groupRole === "owner") return errorResponse("Transfer group ownership to another participant before leaving.", 409);
  await env.DB.prepare("DELETE FROM group_members WHERE group_id = ? AND user_id = ?")
    .bind(user.groupId, user.id).run();
  return json({ ok: true });
}

async function requireGroupOwner(request, env) {
  const auth = await requireAdmin(request, env);
  if (auth.response) return auth;
  if (auth.user.groupRole !== "owner") {
    return { response: errorResponse("Only the group owner can change group settings or administrator roles.", 403) };
  }
  return auth;
}

async function handleUpdateGroup(request, env, owner) {
  const body = await readJson(request);
  const name = typeof body.name === "string" ? body.name.trim() : "";
  const maxMembers = Number(body.maxMembers);
  if (name.length < 2 || name.length > 40) return errorResponse("Group names must be 2–40 characters.");
  if (!Number.isInteger(maxMembers) || maxMembers < 2 || maxMembers > 100) {
    return errorResponse("Choose a group size between 2 and 100 people.");
  }
  const count = await env.DB.prepare("SELECT COUNT(*) AS total FROM group_members WHERE group_id = ?")
    .bind(owner.groupId).first();
  if (maxMembers < (count ? count.total : 1)) {
    return errorResponse("The member limit cannot be lower than the current group size.");
  }
  await env.DB.prepare("UPDATE groups SET name = ?, max_members = ? WHERE id = ?")
    .bind(name, maxMembers, owner.groupId).run();
  const refreshed = Object.assign({}, owner, { groupName: name, groupMaxMembers: maxMembers });
  return json({ ok: true, group: await groupSummary(env.DB, owner.groupId, refreshed) });
}

async function handleRegenerateGroupCode(env, owner) {
  const code = randomInviteCode();
  await env.DB.prepare("UPDATE groups SET invite_code = ? WHERE id = ?").bind(code, owner.groupId).run();
  return json({ ok: true, inviteCode: code });
}

async function handleChangeGroupRole(request, env, owner, targetUserId) {
  const body = await readJson(request);
  if (body.role !== "admin" && body.role !== "member") return errorResponse("Choose either admin or member.");
  const target = await env.DB.prepare(
    "SELECT user_id, role FROM group_members WHERE group_id = ? AND user_id = ?"
  ).bind(owner.groupId, targetUserId).first();
  if (!target) return errorResponse("That participant is not in your group.", 404);
  if (target.role === "owner" || target.user_id === owner.id) return errorResponse("Use ownership transfer to change the group owner.", 400);
  await env.DB.prepare("UPDATE group_members SET role = ? WHERE group_id = ? AND user_id = ?")
    .bind(body.role, owner.groupId, targetUserId).run();
  return json({ ok: true });
}

async function handleTransferGroupOwnership(request, env, owner) {
  const body = await readJson(request);
  const targetUserId = typeof body.userId === "string" ? body.userId : "";
  if (!targetUserId || targetUserId === owner.id) return errorResponse("Choose another group participant.");
  const target = await env.DB.prepare(
    "SELECT user_id FROM group_members WHERE group_id = ? AND user_id = ?"
  ).bind(owner.groupId, targetUserId).first();
  if (!target) return errorResponse("That participant is not in your group.", 404);
  await env.DB.batch([
    env.DB.prepare("UPDATE group_members SET role = 'admin' WHERE group_id = ? AND user_id = ?")
      .bind(owner.groupId, owner.id),
    env.DB.prepare("UPDATE group_members SET role = 'owner' WHERE group_id = ? AND user_id = ?")
      .bind(owner.groupId, targetUserId),
    env.DB.prepare("UPDATE groups SET owner_user_id = ? WHERE id = ?")
      .bind(targetUserId, owner.groupId)
  ]);
  return json({ ok: true });
}

async function handleKickGroupMember(env, admin, targetUserId) {
  if (targetUserId === admin.id) return errorResponse("You cannot kick yourself.", 400);
  const target = await env.DB.prepare(
    "SELECT role FROM group_members WHERE group_id = ? AND user_id = ?"
  ).bind(admin.groupId, targetUserId).first();
  if (!target) return errorResponse("That participant is not in your group.", 404);
  if (target.role === "owner" || (target.role === "admin" && admin.groupRole !== "owner")) {
    return errorResponse("Only the group owner can remove another administrator.", 403);
  }
  await env.DB.batch([
    env.DB.prepare(
      "INSERT INTO group_bans (group_id, user_id, banned_by, banned_at) VALUES (?, ?, ?, ?) " +
      "ON CONFLICT(group_id, user_id) DO UPDATE SET banned_by = excluded.banned_by, banned_at = excluded.banned_at"
    ).bind(admin.groupId, targetUserId, admin.id, new Date().toISOString()),
    env.DB.prepare("DELETE FROM group_members WHERE group_id = ? AND user_id = ?")
      .bind(admin.groupId, targetUserId)
  ]);
  return json({ ok: true });
}

async function handleUnbanGroupMember(env, owner, targetUserId) {
  const result = await env.DB.prepare("DELETE FROM group_bans WHERE group_id = ? AND user_id = ?")
    .bind(owner.groupId, targetUserId).run();
  if (!result.meta || result.meta.changes < 1) return errorResponse("That user is not on the removal list.", 404);
  return json({ ok: true });
}

function validBase64Image(value, maxLength, optional) {
  if (typeof value !== "string") return false;
  if (optional && value === "") return true;
  return value.length >= 100 && value.length <= maxLength &&
    /^[A-Za-z0-9+/]+={0,2}$/.test(value);
}

async function handleGetSettings(env, user) {
  const row = await env.DB.prepare(
    "SELECT avatar_base64 FROM user_profiles WHERE user_id = ?"
  ).bind(user.id).first();
  return json({ user: publicUserIdentity(user), avatarBase64: row && row.avatar_base64 ? row.avatar_base64 : "" });
}

async function handleUpdateSettings(request, env, user) {
  const body = await readJson(request, 220000);
  const newUsername = typeof body.username === "string" ? body.username.trim() : user.username;
  const hasAvatar = Object.prototype.hasOwnProperty.call(body, "avatarBase64");
  const avatarBase64 = hasAvatar ? body.avatarBase64 : null;

  if (!/^[A-Za-z0-9_]{3,20}$/.test(newUsername)) {
    return errorResponse("Usernames must be 3–20 characters and use only letters, numbers, or underscores.");
  }
  if (hasAvatar && !validBase64Image(avatarBase64, 150000, true)) {
    return errorResponse("Please choose a smaller profile picture (maximum about 110 KB after compression).");
  }

  if (newUsername !== user.username) {
    try {
      await env.DB.prepare("UPDATE users SET username = ? WHERE id = ?")
        .bind(newUsername, user.id).run();
    } catch (error) {
      const message = error && error.message ? error.message.toLowerCase() : "";
      if (message.includes("unique") || message.includes("constraint")) {
        return errorResponse("That username is already taken. Please choose another.", 409);
      }
      throw error;
    }
  }

  if (hasAvatar) {
    await env.DB.prepare(
      "INSERT INTO user_profiles (user_id, avatar_base64, updated_at) VALUES (?, ?, ?) " +
      "ON CONFLICT(user_id) DO UPDATE SET avatar_base64 = excluded.avatar_base64, updated_at = excluded.updated_at"
    ).bind(user.id, avatarBase64, new Date().toISOString()).run();
  } else {
    await env.DB.prepare(
      "INSERT OR IGNORE INTO user_profiles (user_id, avatar_base64, updated_at) VALUES (?, '', ?)"
    ).bind(user.id, new Date().toISOString()).run();
  }

  return await handleGetSettings(env, Object.assign({}, user, { username: newUsername }));
}

async function handleParticipants(env, user) {
  const challengeData = await readChallengeProgress(env.DB, user.groupId);
  const hangarRows = await env.DB.prepare(
    "SELECT h.user_id, h.name FROM hangar_planes h " +
    "JOIN group_members gm ON gm.user_id = h.user_id " +
    "JOIN users u ON u.id = h.user_id " +
    "LEFT JOIN user_moderation m ON m.user_id = u.id " +
    "WHERE gm.group_id = ? AND m.user_id IS NULL ORDER BY h.name COLLATE NOCASE"
  ).bind(user.groupId).all();
  const planeMap = new Map();
  for (const row of hangarRows.results || []) {
    if (!planeMap.has(row.user_id)) planeMap.set(row.user_id, []);
    planeMap.get(row.user_id).push(row.name);
  }
  return json({
    participants: challengeData.progress.participants.map(function (person) {
      return Object.assign({}, person, { planes: planeMap.get(person.id) || [] });
    })
  });
}

async function handleGetHangar(env, user, targetUserId) {
  const targetId = targetUserId || user.id;
  const target = await env.DB.prepare(
    "SELECT u.id, u.username, up.avatar_base64 FROM users u " +
    "JOIN group_members gm ON gm.user_id = u.id AND gm.group_id = ? " +
    "LEFT JOIN user_profiles up ON up.user_id = u.id " +
    "LEFT JOIN user_moderation m ON m.user_id = u.id " +
    "WHERE u.id = ? AND m.user_id IS NULL"
  ).bind(user.groupId, targetId).first();
  if (!target) return errorResponse("That participant could not be found.", 404);
  const result = await env.DB.prepare(
    "SELECT id, name, description, photo_base64, created_at, updated_at " +
    "FROM hangar_planes WHERE user_id = ? ORDER BY created_at DESC"
  ).bind(targetId).all();
  return json({
    owner: { id: target.id, username: target.username, avatarBase64: target.avatar_base64 || "" },
    isMine: target.id === user.id,
    planes: result.results || []
  });
}

async function handleCreateHangarPlane(request, env, user) {
  const body = await readJson(request, 210000);
  const name = typeof body.name === "string" ? body.name.trim() : "";
  const description = typeof body.description === "string" ? body.description.trim() : "";
  const photoBase64 = typeof body.photoBase64 === "string" ? body.photoBase64 : "";
  if (name.length < 2 || name.length > 60) {
    return errorResponse("Plane names must be between 2 and 60 characters.");
  }
  if (description.length > 300) return errorResponse("Plane details must be 300 characters or fewer.");
  if (!validBase64Image(photoBase64, 180000, true)) {
    return errorResponse("Please choose a smaller aircraft photo (maximum about 130 KB after compression).");
  }
  const count = await env.DB.prepare(
    "SELECT COUNT(*) AS total FROM hangar_planes WHERE user_id = ?"
  ).bind(user.id).first();
  if (count && count.total >= 30) return errorResponse("Your Hangar can hold up to 30 aircraft entries.", 409);

  const duplicate = await env.DB.prepare(
    "SELECT id FROM hangar_planes WHERE user_id = ? AND name = ? COLLATE NOCASE"
  ).bind(user.id, name).first();
  if (duplicate) return errorResponse("That aircraft is already in your Hangar.", 409);

  const id = randomId();
  const now = new Date().toISOString();
  await env.DB.prepare(
    "INSERT INTO hangar_planes (id, user_id, name, description, photo_base64, created_at, updated_at) " +
    "VALUES (?, ?, ?, ?, ?, ?, ?)"
  ).bind(id, user.id, name, description, photoBase64, now, now).run();
  return json({ ok: true, id: id }, 201);
}

async function handleDeleteHangarPlane(env, user, planeId) {
  const result = await env.DB.prepare(
    "DELETE FROM hangar_planes WHERE id = ? AND user_id = ?"
  ).bind(planeId, user.id).run();
  if (!result.meta || result.meta.changes < 1) return errorResponse("Aircraft not found in your Hangar.", 404);
  return json({ ok: true });
}

function challengePublicState(row) {
  const today = localToday();
  let status = row ? row.status : "not_started";
  if (status === "active" && row.end_date && row.end_date < today) status = "ended";
  else if (status === "active" && row.start_date && row.start_date > today) status = "scheduled";
  return {
    status: status,
    startDate: row && row.start_date ? row.start_date : null,
    endDate: row && row.end_date ? row.end_date : null,
    endedAt: row && row.ended_at ? row.ended_at : null
  };
}

async function readChallengeState(db, groupId) {
  const row = await db.prepare(
    "SELECT status, start_date, end_date, ended_at FROM group_challenge_settings WHERE group_id = ?"
  ).bind(groupId).first();
  return challengePublicState(row);
}

function daysBetweenDates(startDate, endDate) {
  if (!isValidDate(startDate) || !isValidDate(endDate)) return 0;
  return Math.floor((Date.parse(endDate + "T00:00:00.000Z") - Date.parse(startDate + "T00:00:00.000Z")) / 86400000);
}


function addMonthsToIsoDate(dateValue, monthOffset) {
  const parts = dateValue.split("-").map(Number);
  const firstOfTargetMonth = new Date(Date.UTC(parts[0], parts[1] - 1 + monthOffset, 1));
  const targetYear = firstOfTargetMonth.getUTCFullYear();
  const targetMonth = firstOfTargetMonth.getUTCMonth();
  const lastDay = new Date(Date.UTC(targetYear, targetMonth + 1, 0)).getUTCDate();
  const targetDay = Math.min(parts[2], lastDay);
  return new Date(Date.UTC(targetYear, targetMonth, targetDay)).toISOString().slice(0, 10);
}

function monthlyChallengePeriod(challenge, monthIndex) {
  if (!challenge || !challenge.startDate || monthIndex < 0 || monthIndex >= 12) return null;
  const startDate = addMonthsToIsoDate(challenge.startDate, monthIndex);
  const nextStart = addMonthsToIsoDate(challenge.startDate, monthIndex + 1);
  const end = new Date(nextStart + "T00:00:00.000Z");
  end.setUTCDate(end.getUTCDate() - 1);
  let endDate = end.toISOString().slice(0, 10);
  if (challenge.endDate && endDate > challenge.endDate) endDate = challenge.endDate;
  return { startDate: startDate, endDate: endDate };
}

function monthlyChallengeIndexForDate(challenge, dateValue) {
  if (!challenge || !challenge.startDate || !isValidDate(dateValue)) return -1;
  for (let index = 0; index < 12; index += 1) {
    const period = monthlyChallengePeriod(challenge, index);
    if (period && dateValue >= period.startDate && dateValue <= period.endDate) return index;
  }
  return -1;
}

async function readChallengeProgress(db, groupId, viewerId) {
  const challenge = await readChallengeState(db, groupId);
  const [memberResult, creditResult, requestResult] = await Promise.all([
    db.prepare(
      "SELECT u.id, u.username, COALESCE(up.avatar_base64, '') AS avatar_base64 " +
      "FROM group_members gm JOIN users u ON u.id = gm.user_id " +
      "LEFT JOIN user_profiles up ON up.user_id = u.id " +
      "LEFT JOIN user_moderation m ON m.user_id = u.id " +
      "WHERE gm.group_id = ? AND m.user_id IS NULL ORDER BY u.username COLLATE NOCASE"
    ).bind(groupId).all(),
    challenge.startDate
      ? db.prepare(
          "SELECT user_id, week_index, credit_type FROM challenge_week_credits " +
          "WHERE group_id = ? AND challenge_start_date = ? ORDER BY week_index"
        ).bind(groupId, challenge.startDate).all()
      : Promise.resolve({ results: [] }),
    challenge.startDate && viewerId
      ? db.prepare(
          "SELECT r.id, r.week_index, r.status, r.created_at, " +
          "requester.id AS requester_id, requester.username AS requester_username, " +
          "requested.id AS requested_id, requested.username AS requested_username " +
          "FROM challenge_cover_requests r " +
          "JOIN users requester ON requester.id = r.requester_user_id " +
          "JOIN users requested ON requested.id = r.requested_user_id " +
          "WHERE r.group_id = ? AND r.challenge_start_date = ? AND " +
          "((r.requested_user_id = ? AND r.status = 'pending') OR r.requester_user_id = ?) " +
          "ORDER BY r.created_at DESC LIMIT 100"
        ).bind(groupId, challenge.startDate, viewerId, viewerId).all()
      : Promise.resolve({ results: [] })
  ]);

  const monthlyResult = challenge.startDate
    ? await db.prepare(
        "SELECT mc.month_index, mc.title, mc.description, " +
        "cc.user_id AS completion_user_id, cc.completed_at AS completion_at, " +
        "u.username AS completion_username, gm.user_id AS current_member_id " +
        "FROM group_monthly_challenges mc " +
        "LEFT JOIN group_monthly_challenge_completions cc ON cc.group_id = mc.group_id " +
        "AND cc.challenge_start_date = mc.challenge_start_date AND cc.month_index = mc.month_index " +
        "LEFT JOIN group_members gm ON gm.group_id = cc.group_id AND gm.user_id = cc.user_id " +
        "LEFT JOIN users u ON u.id = cc.user_id " +
        "WHERE mc.group_id = ? AND mc.challenge_start_date = ? " +
        "ORDER BY mc.month_index, u.username COLLATE NOCASE"
      ).bind(groupId, challenge.startDate).all()
    : { results: [] };

  const today = localToday();
  let closedWeeks = 0;
  if (challenge.startDate) {
    if (challenge.status === "ended") {
      const lastDay = challenge.endedAt && challenge.endedAt < challenge.endDate
        ? challenge.endedAt
        : challenge.endDate;
      closedWeeks = Math.max(0, Math.min(52, Math.floor((daysBetweenDates(challenge.startDate, lastDay) + 1) / 7)));
    } else if (challenge.status === "active") {
      closedWeeks = Math.max(0, Math.min(52, Math.floor(daysBetweenDates(challenge.startDate, today) / 7)));
    }
  }

  const creditMap = new Map();
  const coverCountMap = new Map();
  for (const row of creditResult.results || []) {
    if (!creditMap.has(row.user_id)) creditMap.set(row.user_id, new Set());
    creditMap.get(row.user_id).add(Number(row.week_index));
    if (row.credit_type === "cover") {
      coverCountMap.set(row.user_id, (coverCountMap.get(row.user_id) || 0) + 1);
    }
  }

  const participants = (memberResult.results || []).map(function (row) {
    const weeks = creditMap.get(row.id) || new Set();
    const coverCount = coverCountMap.get(row.id) || 0;
    let missedWeeks = 0;
    for (let week = 0; week < closedWeeks; week += 1) {
      if (!weeks.has(week)) missedWeeks += 1;
    }
    const weeksCompleted = weeks.size;
    return {
      id: row.id,
      username: row.username,
      avatarBase64: row.avatar_base64 || "",
      weeksCompleted: weeksCompleted,
      weeksMissed: missedWeeks,
      weeksLeft: challenge.status === "ended" ? 0 : Math.max(0, 52 - weeksCompleted - missedWeeks),
      coverCount: coverCount,
      coversRemaining: Math.max(0, 3 - coverCount),
      weekIndices: Array.from(weeks).sort(function (a, b) { return a - b; })
    };
  });

  const currentWeek = challenge.status === "scheduled"
    ? 0
    : (challenge.status === "active" ? Math.min(52, closedWeeks + 1) : closedWeeks);
  const requests = { incoming: [], outgoing: [] };
  for (const row of requestResult.results || []) {
    const item = {
      id: row.id,
      weekNumber: Number(row.week_index) + 1,
      weekIndex: Number(row.week_index),
      status: row.status,
      createdAt: row.created_at,
      requesterId: row.requester_id,
      requesterUsername: row.requester_username,
      requestedUserId: row.requested_id,
      requestedUsername: row.requested_username
    };
    if (row.requested_id === viewerId && row.status === "pending") requests.incoming.push(item);
    if (row.requester_id === viewerId) requests.outgoing.push(item);
  }


  const monthlyMap = new Map();
  for (const row of monthlyResult.results || []) {
    const index = Number(row.month_index);
    if (!monthlyMap.has(index)) {
      monthlyMap.set(index, {
        title: row.title || "",
        description: row.description || "",
        completedBy: []
      });
    }
    if (row.completion_user_id && row.current_member_id) {
      const entry = monthlyMap.get(index);
      entry.completedBy.push({
        id: row.completion_user_id,
        username: row.completion_username || "Participant",
        completedAt: row.completion_at || null
      });
    }
  }
  const todayForMonthly = localToday();
  const currentMonthIndex = challenge.status === "active"
    ? monthlyChallengeIndexForDate(challenge, todayForMonthly)
    : -1;
  const monthlyChallenges = challenge.startDate
    ? Array.from({ length: 12 }, function (_unused, index) {
        const period = monthlyChallengePeriod(challenge, index);
        const saved = monthlyMap.get(index) || { title: "", description: "", completedBy: [] };
        const completedBy = saved.completedBy || [];
        let periodStatus = "upcoming";
        if (challenge.status === "scheduled" || todayForMonthly < period.startDate) {
          periodStatus = "upcoming";
        } else if (challenge.status === "active" && index === currentMonthIndex) {
          periodStatus = "current";
        } else if (challenge.status === "ended" && challenge.endedAt &&
            period.startDate > challenge.endedAt) {
          periodStatus = "not_run";
        } else {
          periodStatus = "finished";
        }
        const canEdit = (challenge.status === "scheduled" || challenge.status === "active") &&
          (challenge.status !== "active" || period.endDate >= todayForMonthly);
        return {
          monthNumber: index + 1,
          startDate: period.startDate,
          endDate: period.endDate,
          title: saved.title || "",
          description: saved.description || "",
          completedCount: completedBy.length,
          completedBy: completedBy,
          completedByMe: Boolean(viewerId && completedBy.some(function (person) { return person.id === viewerId; })),
          periodStatus: periodStatus,
          canComplete: Boolean(challenge.status === "active" && index === currentMonthIndex && saved.title),
          canEdit: canEdit
        };
      })
    : [];

  return {
    challenge: challenge,
    monthlyChallenges: monthlyChallenges,
    progress: {
      totalWeeks: 52,
      currentWeek: currentWeek,
      closedWeeks: closedWeeks,
      weeksRemaining: challenge.status === "ended" ? 0 : Math.max(0, 52 - closedWeeks),
      weeksNotRun: challenge.status === "ended" ? Math.max(0, 52 - closedWeeks) : 0,
      participants: participants
    },
    requests: requests
  };
}

async function handleChallengeStatus(env, user) {
  return json(await readChallengeProgress(env.DB, user.groupId, user.id));
}


async function handleUpdateMonthlyChallenge(request, env, admin, monthNumber) {
  const body = await readJson(request, 5000);
  const title = typeof body.title === "string" ? body.title.trim() : "";
  const description = typeof body.description === "string" ? body.description.trim() : "";
  const monthIndex = Number(monthNumber) - 1;
  if (!Number.isInteger(monthIndex) || monthIndex < 0 || monthIndex >= 12) {
    return errorResponse("Choose a valid challenge month.");
  }
  if (title.length < 3 || title.length > 80) {
    return errorResponse("Monthly challenge names must be 3–80 characters.");
  }
  if (description.length > 800) {
    return errorResponse("Monthly challenge details must be 800 characters or fewer.");
  }

  const challenge = await readChallengeState(env.DB, admin.groupId);
  if (!challenge.startDate || (challenge.status !== "scheduled" && challenge.status !== "active")) {
    return errorResponse("Schedule or start the 52-week challenge before setting its monthly activities.", 409);
  }
  const period = monthlyChallengePeriod(challenge, monthIndex);
  if (challenge.status === "active" && period.endDate < localToday()) {
    return errorResponse("Past monthly challenges can no longer be changed.", 409);
  }

  const now = new Date().toISOString();
  await env.DB.prepare(
    "INSERT INTO group_monthly_challenges " +
    "(group_id, challenge_start_date, month_index, title, description, updated_at, updated_by) " +
    "VALUES (?, ?, ?, ?, ?, ?, ?) " +
    "ON CONFLICT(group_id, challenge_start_date, month_index) DO UPDATE SET " +
    "title = excluded.title, description = excluded.description, " +
    "updated_at = excluded.updated_at, updated_by = excluded.updated_by"
  ).bind(admin.groupId, challenge.startDate, monthIndex, title, description, now, admin.id).run();

  const updated = await readChallengeProgress(env.DB, admin.groupId, admin.id);
  return json({ ok: true, monthlyChallenges: updated.monthlyChallenges });
}

async function handleUpdateMonthlyChallengeCompletion(request, env, user, monthNumber) {
  const body = await readJson(request, 1000);
  if (typeof body.completed !== "boolean") {
    return errorResponse("Choose whether this monthly challenge is complete.");
  }
  const monthIndex = Number(monthNumber) - 1;
  if (!Number.isInteger(monthIndex) || monthIndex < 0 || monthIndex >= 12) {
    return errorResponse("Choose a valid challenge month.");
  }

  const challenge = await readChallengeState(env.DB, user.groupId);
  if (challenge.status !== "active" || !challenge.startDate) {
    return errorResponse("Monthly challenges can only be checked off while the 52-week challenge is active.", 409);
  }
  const currentMonthIndex = monthlyChallengeIndexForDate(challenge, localToday());
  if (currentMonthIndex !== monthIndex) {
    return errorResponse("You can only update the challenge for the current month.", 409);
  }
  const monthly = await env.DB.prepare(
    "SELECT title FROM group_monthly_challenges WHERE group_id = ? AND challenge_start_date = ? AND month_index = ?"
  ).bind(user.groupId, challenge.startDate, monthIndex).first();
  if (!monthly) return errorResponse("The administrator has not set this month's challenge yet.", 409);

  if (body.completed) {
    await env.DB.prepare(
      "INSERT OR IGNORE INTO group_monthly_challenge_completions " +
      "(group_id, challenge_start_date, month_index, user_id, completed_at) VALUES (?, ?, ?, ?, ?)"
    ).bind(user.groupId, challenge.startDate, monthIndex, user.id, new Date().toISOString()).run();
  } else {
    await env.DB.prepare(
      "DELETE FROM group_monthly_challenge_completions " +
      "WHERE group_id = ? AND challenge_start_date = ? AND month_index = ? AND user_id = ?"
    ).bind(user.groupId, challenge.startDate, monthIndex, user.id).run();
  }

  const updated = await readChallengeProgress(env.DB, user.groupId, user.id);
  return json({ ok: true, monthlyChallenges: updated.monthlyChallenges });
}

async function handleCreateChallengeCoverRequest(request, env, user) {
  const body = await readJson(request);
  const targetUserId = typeof body.targetUserId === "string" ? body.targetUserId.trim() : "";
  const weekNumber = Number(body.weekNumber);
  if (!/^[A-Za-z0-9_-]{10,40}$/.test(targetUserId) || targetUserId === user.id) {
    return errorResponse("Choose another participant from your group.");
  }
  if (!Number.isInteger(weekNumber) || weekNumber < 1 || weekNumber > 52) {
    return errorResponse("Choose a valid challenge week.");
  }

  const challenge = await readChallengeState(env.DB, user.groupId);
  if (challenge.status !== "active" || !challenge.startDate) {
    return errorResponse("Cover requests are available while the 52-week challenge is active.", 409);
  }
  const currentWeekIndex = Math.floor(daysBetweenDates(challenge.startDate, localToday()) / 7);
  const weekIndex = weekNumber - 1;
  if (weekIndex < currentWeekIndex || weekIndex > 51) {
    return errorResponse("You can request cover for the current week or a future week, not a week that has already passed.");
  }

  const requesterCredit = await env.DB.prepare(
    "SELECT id FROM challenge_week_credits WHERE group_id = ? AND challenge_start_date = ? AND user_id = ? AND week_index = ?"
  ).bind(user.groupId, challenge.startDate, user.id, weekIndex).first();
  if (requesterCredit) {
    return errorResponse("You already have weekly credit for week " + weekNumber + ".", 409);
  }

  const coverCount = await env.DB.prepare(
    "SELECT COUNT(*) AS total FROM challenge_week_credits " +
    "WHERE group_id = ? AND challenge_start_date = ? AND user_id = ? AND credit_type = 'cover'"
  ).bind(user.groupId, challenge.startDate, user.id).first();
  if ((coverCount && coverCount.total ? coverCount.total : 0) >= 3) {
    return errorResponse("You have already used all three cover credits for this challenge.", 409);
  }

  const target = await env.DB.prepare(
    "SELECT u.id, u.username FROM users u JOIN group_members gm ON gm.user_id = u.id AND gm.group_id = ? " +
    "LEFT JOIN user_moderation m ON m.user_id = u.id WHERE u.id = ? AND m.user_id IS NULL"
  ).bind(user.groupId, targetUserId).first();
  if (!target) return errorResponse("That participant is no longer in your group.", 404);

  const pending = await env.DB.prepare(
    "SELECT id FROM challenge_cover_requests WHERE group_id = ? AND challenge_start_date = ? " +
    "AND requester_user_id = ? AND week_index = ? AND status = 'pending'"
  ).bind(user.groupId, challenge.startDate, user.id, weekIndex).first();
  if (pending) {
    return errorResponse("You already have a pending cover request for week " + weekNumber + ". Cancel it before asking someone else.", 409);
  }

  const id = randomId();
  const now = new Date().toISOString();
  try {
    await env.DB.prepare(
      "INSERT INTO challenge_cover_requests " +
      "(id, group_id, challenge_start_date, week_index, requester_user_id, requested_user_id, status, created_at, updated_at) " +
      "VALUES (?, ?, ?, ?, ?, ?, 'pending', ?, ?)"
    ).bind(id, user.groupId, challenge.startDate, weekIndex, user.id, targetUserId, now, now).run();
  } catch (error) {
    const message = error && error.message ? error.message.toLowerCase() : "";
    if (message.includes("unique") || message.includes("constraint")) {
      return errorResponse("You already have a pending cover request for that week.", 409);
    }
    throw error;
  }

  return json({
    ok: true,
    request: { id: id, weekNumber: weekNumber, requesterUsername: user.username, requestedUsername: target.username }
  }, 201);
}

async function handleUpdateChallengeCoverRequest(env, user, requestId, action) {
  const row = await env.DB.prepare(
    "SELECT id, requester_user_id, requested_user_id, status FROM challenge_cover_requests " +
    "WHERE id = ? AND group_id = ?"
  ).bind(requestId, user.groupId).first();
  if (!row) return errorResponse("Cover request not found.", 404);
  if (row.status !== "pending") return errorResponse("That cover request is no longer pending.", 409);

  let status = "";
  if (action === "cancel" && row.requester_user_id === user.id) status = "cancelled";
  else if (action === "decline" && row.requested_user_id === user.id) status = "declined";
  else return errorResponse("You cannot update this cover request.", 403);

  const result = await env.DB.prepare(
    "UPDATE challenge_cover_requests SET status = ?, updated_at = ? WHERE id = ? AND group_id = ? AND status = 'pending'"
  ).bind(status, new Date().toISOString(), requestId, user.groupId).run();
  if (!result.meta || result.meta.changes < 1) return errorResponse("That cover request was already updated.", 409);
  return json({ ok: true, status: status });
}

async function readGroupFlyingSpots(db, groupId) {
  const row = await db.prepare(
    "SELECT spots_json FROM group_flying_spots WHERE group_id = ?"
  ).bind(groupId).first();
  if (!row || !row.spots_json) return [];
  try {
    const parsed = JSON.parse(row.spots_json);
    return Array.isArray(parsed) ? parsed.filter(function (name) {
      return typeof name === "string";
    }).slice(0, 20) : [];
  } catch (_error) {
    return [];
  }
}

async function handleGetGroupFlyingSpots(env, user) {
  return json({ spots: await readGroupFlyingSpots(env.DB, user.groupId) });
}

async function handleUpdateGroupFlyingSpots(request, env, admin) {
  const body = await readJson(request, 8000);
  if (!Array.isArray(body.spots)) return errorResponse("Send the group flying spots as a list.");
  if (body.spots.length > 20) return errorResponse("A group can have up to 20 custom flying spots.");

  const cleanSpots = [];
  for (const value of body.spots) {
    if (typeof value !== "string") return errorResponse("Flying spot names must be text.");
    const name = value.trim();
    if (name.length < 2 || name.length > 50) {
      return errorResponse("Flying spot names must be 2–50 characters.");
    }
    if (name.toLowerCase() === "other") {
      return errorResponse("“Other” is included automatically and cannot be added as a custom spot.");
    }
    if (!cleanSpots.some(function (existing) { return existing.toLowerCase() === name.toLowerCase(); })) {
      cleanSpots.push(name);
    }
  }

  await env.DB.prepare(
    "INSERT INTO group_flying_spots (group_id, spots_json, updated_at, updated_by) VALUES (?, ?, ?, ?) " +
    "ON CONFLICT(group_id) DO UPDATE SET spots_json = excluded.spots_json, " +
    "updated_at = excluded.updated_at, updated_by = excluded.updated_by"
  ).bind(admin.groupId, JSON.stringify(cleanSpots), new Date().toISOString(), admin.id).run();

  return json({ ok: true, spots: cleanSpots });
}

async function handleAdminOverview(env, admin) {
  const [challengeData, posts, users, flyingSpots] = await Promise.all([
    readChallengeProgress(env.DB, admin.groupId),
    env.DB.prepare(
      "SELECT p.id, p.flight_date, p.spot, p.other_spot AS otherSpot, p.description, p.post_type AS postType, p.created_at, u.username " +
      "FROM flight_posts p JOIN users u ON u.id = p.user_id WHERE p.group_id = ? " +
      "ORDER BY p.created_at DESC, p.id DESC"
    ).bind(admin.groupId).all(),
    env.DB.prepare(
      "SELECT u.id, u.username, u.created_at, gm.role, " +
      "(SELECT COUNT(*) FROM flight_posts p WHERE p.user_id = u.id AND p.group_id = ?) AS post_count " +
      "FROM group_members gm JOIN users u ON u.id = gm.user_id " +
      "WHERE gm.group_id = ? ORDER BY CASE gm.role WHEN 'owner' THEN 0 WHEN 'admin' THEN 1 ELSE 2 END, u.created_at ASC"
    ).bind(admin.groupId, admin.groupId).all(),
    readGroupFlyingSpots(env.DB, admin.groupId)
  ]);
  return json({
    challenge: challengeData.challenge,
    progress: challengeData.progress,
    monthlyChallenges: challengeData.monthlyChallenges,
    flyingSpots: flyingSpots,
    posts: posts.results || [],
    users: (users.results || []).map(function (row) {
      return {
        id: row.id,
        username: row.username,
        createdAt: row.created_at,
        isSuspended: false,
        role: row.role,
        postCount: row.post_count || 0,
        isAdmin: row.role === "owner" || row.role === "admin"
      };
    })
  });
}

async function handleAdminDeletePost(env, admin, postId) {
  const post = await env.DB.prepare(
    "SELECT id, user_id, flight_date, post_type FROM flight_posts WHERE id = ? AND group_id = ?"
  ).bind(postId, admin.groupId).first();
  if (!post) return errorResponse("Post not found in this group.", 404);

  const statements = [];
  if (post.post_type === "flight") {
    const credits = await env.DB.prepare(
      "SELECT id, challenge_start_date, week_index, user_id, credit_type " +
      "FROM challenge_week_credits WHERE flight_post_id = ? AND group_id = ?"
    ).bind(postId, admin.groupId).all();

    for (const credit of credits.results || []) {
      const weekStart = new Date(credit.challenge_start_date + "T00:00:00.000Z");
      weekStart.setUTCDate(weekStart.getUTCDate() + Number(credit.week_index) * 7);
      const weekEnd = new Date(weekStart.getTime());
      weekEnd.setUTCDate(weekEnd.getUTCDate() + 7);
      const startDate = weekStart.toISOString().slice(0, 10);
      const endDate = weekEnd.toISOString().slice(0, 10);
      const replacement = await env.DB.prepare(
        "SELECT id FROM flight_posts WHERE group_id = ? AND user_id = ? AND post_type = 'flight' " +
        "AND id <> ? AND flight_date >= ? AND flight_date < ? ORDER BY flight_date, created_at LIMIT 1"
      ).bind(admin.groupId, credit.user_id, postId, startDate, endDate).first();
      if (replacement) {
        // If the member also logged their own flight, transfer their credit to it.
        statements.push(env.DB.prepare(
          "UPDATE challenge_week_credits SET flight_post_id = ?, credited_by_user_id = user_id, credit_type = 'self' WHERE id = ?"
        ).bind(replacement.id, credit.id));
      } else {
        statements.push(env.DB.prepare("DELETE FROM challenge_week_credits WHERE id = ?").bind(credit.id));
      }
    }

    const fulfilledRequests = await env.DB.prepare(
      "SELECT id, requester_user_id, challenge_start_date, week_index FROM challenge_cover_requests " +
      "WHERE fulfilled_post_id = ? AND status = 'fulfilled'"
    ).bind(postId).all();
    for (const requestRow of fulfilledRequests.results || []) {
      const weekStart = new Date(requestRow.challenge_start_date + "T00:00:00.000Z");
      weekStart.setUTCDate(weekStart.getUTCDate() + Number(requestRow.week_index) * 7);
      const weekEnd = new Date(weekStart.getTime());
      weekEnd.setUTCDate(weekEnd.getUTCDate() + 7);
      const startDate = weekStart.toISOString().slice(0, 10);
      const endDate = weekEnd.toISOString().slice(0, 10);
      const ownFlight = await env.DB.prepare(
        "SELECT id FROM flight_posts WHERE group_id = ? AND user_id = ? AND post_type = 'flight' " +
        "AND id <> ? AND flight_date >= ? AND flight_date < ? ORDER BY flight_date, created_at LIMIT 1"
      ).bind(admin.groupId, requestRow.requester_user_id, postId, startDate, endDate).first();
      statements.push(env.DB.prepare(
        "UPDATE challenge_cover_requests SET status = ?, fulfilled_post_id = NULL, updated_at = ? WHERE id = ?"
      ).bind(ownFlight ? "cancelled" : "pending", new Date().toISOString(), requestRow.id));
    }
  }
  // Keep the daily claim: deleting a post does not let someone publish another photo that same day.
  statements.push(env.DB.prepare("DELETE FROM flight_posts WHERE id = ? AND group_id = ?").bind(postId, admin.groupId));
  const results = await env.DB.batch(statements);
  const deleteResult = results[results.length - 1];
  if (!deleteResult.meta || deleteResult.meta.changes < 1) return errorResponse("Post not found in this group.", 404);
  return json({ ok: true });
}

async function handleAdminStartChallenge(request, env, admin) {
  const body = await readJson(request);
  const startDate = typeof body.startDate === "string" ? body.startDate : "";
  if (!isValidDate(startDate) || startDate < localToday()) {
    return errorResponse("Choose today or a future date for the challenge start.");
  }

  const current = await readChallengeState(env.DB, admin.groupId);
  if (current.status === "active" || current.status === "scheduled") {
    return errorResponse("The 52-week challenge is already underway.", 409);
  }

  const end = new Date(startDate + "T00:00:00.000Z");
  end.setUTCDate(end.getUTCDate() + 363);
  const endDate = end.toISOString().slice(0, 10);
  await env.DB.prepare(
    "UPDATE group_challenge_settings SET status = 'active', start_date = ?, end_date = ?, ended_at = NULL, " +
    "updated_at = ?, updated_by = ? WHERE group_id = ?"
  ).bind(startDate, endDate, new Date().toISOString(), admin.id, admin.groupId).run();
  return json({ ok: true, challenge: await readChallengeState(env.DB, admin.groupId) });
}

async function handleAdminEndChallenge(env, admin) {
  const current = await readChallengeState(env.DB, admin.groupId);
  if (current.status !== "active" && current.status !== "scheduled") {
    return errorResponse("There is no active challenge to end.", 409);
  }
  const endedAt = localToday();
  await env.DB.prepare(
    "UPDATE group_challenge_settings SET status = 'ended', ended_at = ?, updated_at = ?, updated_by = ? WHERE group_id = ?"
  ).bind(endedAt, new Date().toISOString(), admin.id, admin.groupId).run();
  if (current.startDate) {
    const lastAvailableWeek = Math.floor(daysBetweenDates(current.startDate, endedAt) / 7);
    await env.DB.prepare(
      "UPDATE challenge_cover_requests SET status = 'cancelled', updated_at = ? " +
      "WHERE group_id = ? AND challenge_start_date = ? AND status = 'pending' AND week_index > ?"
    ).bind(new Date().toISOString(), admin.groupId, current.startDate, lastAvailableWeek).run();
  }
  return json({ ok: true, challenge: await readChallengeState(env.DB, admin.groupId) });
}

function publicPost(row) {
  let planes = [];
  try {
    const parsed = JSON.parse(row.planes_json);
    if (Array.isArray(parsed)) planes = parsed.slice(0, 8);
  } catch (_error) {
    planes = [];
  }
  return {
    id: row.id,
    username: row.username,
    avatarBase64: row.avatar_base64 || "",
    alsoForUsername: row.also_for_username || "",
    flightDate: row.flight_date,
    spot: row.spot,
    otherSpot: row.other_spot,
    planes: planes,
    description: row.description,
    photoMime: row.photo_mime,
    photoBase64: row.photo_base64 || "",
    postType: row.post_type || "flight",
    createdAt: row.created_at
  };
}

async function handleCreateFunPost(body, env, user) {
  const description = typeof body.description === "string" ? body.description.trim() : "";
  const photoBase64 = typeof body.photoBase64 === "string" ? body.photoBase64 : "";
  const photoMime = typeof body.photoMime === "string" ? body.photoMime : "";

  if (description.length > 1000) return errorResponse("Text must be 1,000 characters or fewer.");
  if (!description && !photoBase64) return errorResponse("Add some text, a photo, or both before posting.");
  if (photoBase64 && (photoMime !== "image/jpeg" ||
      photoBase64.length < 100 || photoBase64.length > 440000 ||
      !/^[A-Za-z0-9+/]+={0,2}$/.test(photoBase64))) {
    return errorResponse("Please choose a valid, smaller photo (maximum 320 KB after compression).");
  }
  if (!photoBase64 && photoMime && photoMime !== "image/jpeg") {
    return errorResponse("Please use a JPEG photo.");
  }

  const id = randomId();
  const createdAt = new Date().toISOString();
  const statements = [
    env.DB.prepare(
      "INSERT INTO flight_posts " +
      "(id, user_id, group_id, flight_date, spot, other_spot, planes_json, description, photo_mime, photo_base64, post_type, created_at) " +
      "VALUES (?, ?, ?, ?, 'other', '', '[]', ?, 'image/jpeg', ?, 'fun', ?)"
    ).bind(id, user.id, user.groupId, localToday(), description, photoBase64, createdAt)
  ];
  if (photoBase64) {
    statements.push(env.DB.prepare(
      "INSERT INTO photo_post_daily_limits (user_id, photo_day, flight_post_id, created_at) VALUES (?, ?, ?, ?)"
    ).bind(user.id, localToday(), id, createdAt));
  }
  try {
    await env.DB.batch(statements);
  } catch (error) {
    const message = error && error.message ? error.message.toLowerCase() : "";
    if (photoBase64 && message.includes("photo_post_daily_limits") &&
        (message.includes("unique") || message.includes("constraint"))) {
      return errorResponse("You can share only one photo post per day. This includes photos in flight logs and group posts.", 409);
    }
    throw error;
  }

  return json({ ok: true, id: id, postType: "fun", createdAt: createdAt }, 201);
}

async function handleCreatePost(request, env, user) {
  const body = await readJson(request, 560000);
  if (body.postType === "fun") return handleCreateFunPost(body, env, user);
  const flightDate = typeof body.flightDate === "string" ? body.flightDate : "";
  const spot = typeof body.spot === "string" ? body.spot : "";
  const otherSpot = typeof body.otherSpot === "string" ? body.otherSpot.trim() : "";
  const description = typeof body.description === "string" ? body.description.trim() : "";
  const planes = Array.isArray(body.planes) ? body.planes : [];
  const photoMime = typeof body.photoMime === "string" ? body.photoMime : "";
  const photoBase64 = typeof body.photoBase64 === "string" ? body.photoBase64 : "";
  const coverForUserId = typeof body.coverForUserId === "string" ? body.coverForUserId.trim() : "";

  if (!isValidDate(flightDate)) return errorResponse("Please choose a valid flight date.");
  if (flightDate > localToday()) return errorResponse("A flight date cannot be in the future.");
  if (spot === "other") {
    if (otherSpot.length < 2 || otherSpot.length > 120) {
      return errorResponse("Please describe the flying spot in 2–120 characters.");
    }
  } else {
    if (otherSpot) return errorResponse("Unexpected custom flying spot.");
    if (spot.indexOf("custom:") !== 0) return errorResponse("Please choose a flying spot configured for your group.");
    const selectedSpotName = spot.slice(7).trim();
    if (selectedSpotName.length < 2 || selectedSpotName.length > 50) {
      return errorResponse("Please choose a valid group flying spot.");
    }
    const groupSpots = await readGroupFlyingSpots(env.DB, user.groupId);
    if (!groupSpots.some(function (name) {
      return name.toLowerCase() === selectedSpotName.toLowerCase();
    })) {
      return errorResponse("That flying spot is no longer configured for this group. Refresh the form and choose another.");
    }
  }
  if (!planes.length || planes.length > 8) return errorResponse("Add at least one plane (up to eight).");

  const cleanPlanes = [];
  for (const value of planes) {
    if (typeof value !== "string") return errorResponse("Plane names must be text.");
    const name = value.trim();
    if (name.length < 2 || name.length > 60) return errorResponse("Plane names must be 2–60 characters.");
    if (!cleanPlanes.some(function (existing) { return existing.toLowerCase() === name.toLowerCase(); })) {
      cleanPlanes.push(name);
    }
  }
  if (!cleanPlanes.length) return errorResponse("Add at least one plane.");
  if (description.length > 1000) return errorResponse("Description must be 1,000 characters or fewer.");
  const hasPhoto = photoBase64.length > 0;
  if (hasPhoto && (photoMime !== "image/jpeg" || photoBase64.length < 100 ||
      photoBase64.length > 440000 || !/^[A-Za-z0-9+/]+={0,2}$/.test(photoBase64))) {
    return errorResponse("Please upload a smaller, valid JPEG photo (maximum 320 KB after compression).");
  }
  if (!hasPhoto && photoMime && photoMime !== "image/jpeg") {
    return errorResponse("Please use a JPEG photo.");
  }

  const hangarResult = await env.DB.prepare(
    "SELECT name FROM hangar_planes WHERE user_id = ?"
  ).bind(user.id).all();
  const hangarNames = new Set((hangarResult.results || []).map(function (row) {
    return String(row.name || "").toLowerCase();
  }));
  const missingPlane = cleanPlanes.find(function (name) {
    return !hangarNames.has(name.toLowerCase());
  });
  if (missingPlane) {
    return errorResponse("“" + missingPlane + "” is not in your Hangar. Add it to your Hangar before logging this flight.");
  }

  let challengeStartDate = "";
  let challengeWeekIndex = -1;
  let coveredUsername = "";
  if (coverForUserId) {
    if (!/^[A-Za-z0-9_-]{10,40}$/.test(coverForUserId)) {
      return errorResponse("Please choose a valid group participant.");
    }
    if (coverForUserId === user.id) {
      return errorResponse("Choose a different participant to receive the shared weekly credit.");
    }
  }

  const challengeRow = await env.DB.prepare(
    "SELECT status, start_date, end_date, ended_at FROM group_challenge_settings WHERE group_id = ?"
  ).bind(user.groupId).first();
  const latestChallengeDate = challengeRow && challengeRow.ended_at && challengeRow.ended_at < challengeRow.end_date
    ? challengeRow.ended_at
    : (challengeRow ? challengeRow.end_date : null);
  const dateIsInChallenge = Boolean(
    challengeRow && challengeRow.start_date && challengeRow.end_date &&
    flightDate >= challengeRow.start_date && flightDate <= latestChallengeDate &&
    (challengeRow.status === "active" || challengeRow.status === "ended")
  );
  if (coverForUserId && !dateIsInChallenge) {
    return errorResponse("That flight date is outside the group's 52-week challenge, so it cannot be shared for weekly credit.");
  }
  if (dateIsInChallenge) {
    challengeStartDate = challengeRow.start_date;
    challengeWeekIndex = Math.floor(daysBetweenDates(challengeStartDate, flightDate) / 7);
    if (challengeWeekIndex < 0 || challengeWeekIndex > 51) {
      return errorResponse("That flight date is outside the 52 weekly periods of the challenge.");
    }
  }

  let coverRequestId = "";
  if (coverForUserId) {
    const coveredMember = await env.DB.prepare(
      "SELECT u.id, u.username FROM users u JOIN group_members gm ON gm.user_id = u.id AND gm.group_id = ? " +
      "LEFT JOIN user_moderation m ON m.user_id = u.id WHERE u.id = ? AND m.user_id IS NULL"
    ).bind(user.groupId, coverForUserId).first();
    if (!coveredMember) return errorResponse("That participant is no longer in your group.", 404);
    coveredUsername = coveredMember.username;
    const existingCredit = await env.DB.prepare(
      "SELECT id FROM challenge_week_credits WHERE group_id = ? AND challenge_start_date = ? AND week_index = ? AND user_id = ?"
    ).bind(user.groupId, challengeStartDate, challengeWeekIndex, coverForUserId).first();
    if (existingCredit) {
      return errorResponse(coveredUsername + " already has weekly credit for that week. Choose someone else or log the flight for yourself.", 409);
    }
    const coverCount = await env.DB.prepare(
      "SELECT COUNT(*) AS total FROM challenge_week_credits " +
      "WHERE group_id = ? AND challenge_start_date = ? AND user_id = ? AND credit_type = 'cover'"
    ).bind(user.groupId, challengeStartDate, coverForUserId).first();
    if ((coverCount && coverCount.total ? coverCount.total : 0) >= 3) {
      return errorResponse(coveredUsername + " has already used all three cover credits for this challenge.", 409);
    }
    const pendingRequest = await env.DB.prepare(
      "SELECT id FROM challenge_cover_requests WHERE group_id = ? AND challenge_start_date = ? " +
      "AND week_index = ? AND requester_user_id = ? AND requested_user_id = ? AND status = 'pending'"
    ).bind(user.groupId, challengeStartDate, challengeWeekIndex, coverForUserId, user.id).first();
    if (pendingRequest) coverRequestId = pendingRequest.id;
  }

  const id = randomId();
  const createdAt = new Date().toISOString();
  const statements = [
    env.DB.prepare(
      "INSERT INTO flight_posts " +
      "(id, user_id, group_id, flight_date, spot, other_spot, planes_json, description, photo_mime, photo_base64, created_at) " +
      "VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)"
    ).bind(
      id, user.id, user.groupId, flightDate, spot, otherSpot,
      JSON.stringify(cleanPlanes), description, "image/jpeg", photoBase64, createdAt
    )
  ];

  if (dateIsInChallenge) {
    statements.push(env.DB.prepare(
      "INSERT OR IGNORE INTO challenge_week_credits " +
      "(id, group_id, challenge_start_date, week_index, user_id, flight_post_id, credited_by_user_id, credit_type, created_at) " +
      "VALUES (?, ?, ?, ?, ?, ?, ?, 'self', ?)"
    ).bind(randomId(), user.groupId, challengeStartDate, challengeWeekIndex, user.id, id, user.id, createdAt));
    statements.push(env.DB.prepare(
      "UPDATE challenge_cover_requests SET status = 'cancelled', updated_at = ? " +
      "WHERE group_id = ? AND challenge_start_date = ? AND requester_user_id = ? AND week_index = ? AND status = 'pending'"
    ).bind(createdAt, user.groupId, challengeStartDate, user.id, challengeWeekIndex));
    if (coverForUserId) {
      statements.push(env.DB.prepare(
        "INSERT INTO challenge_week_credits " +
        "(id, group_id, challenge_start_date, week_index, user_id, flight_post_id, credited_by_user_id, credit_type, created_at) " +
        "VALUES (?, ?, ?, ?, ?, ?, ?, 'cover', ?)"
      ).bind(randomId(), user.groupId, challengeStartDate, challengeWeekIndex, coverForUserId, id, user.id, createdAt));
      if (coverRequestId) {
        statements.push(env.DB.prepare(
          "UPDATE challenge_cover_requests SET status = 'fulfilled', fulfilled_post_id = ?, updated_at = ? " +
          "WHERE id = ? AND status = 'pending'"
        ).bind(id, createdAt, coverRequestId));
      }
      statements.push(env.DB.prepare(
        "UPDATE challenge_cover_requests SET status = 'cancelled', updated_at = ? " +
        "WHERE group_id = ? AND challenge_start_date = ? AND requester_user_id = ? AND week_index = ? " +
        "AND status = 'pending' AND id <> ?"
      ).bind(createdAt, user.groupId, challengeStartDate, coverForUserId, challengeWeekIndex, coverRequestId));
    }
  }

  if (hasPhoto) {
    statements.push(env.DB.prepare(
      "INSERT INTO photo_post_daily_limits (user_id, photo_day, flight_post_id, created_at) VALUES (?, ?, ?, ?)"
    ).bind(user.id, localToday(), id, createdAt));
  }

  let writeResults;
  try {
    writeResults = await env.DB.batch(statements);
  } catch (error) {
    const message = error && error.message ? error.message.toLowerCase() : "";
    if (hasPhoto && message.includes("photo_post_daily_limits") &&
        (message.includes("unique") || message.includes("constraint"))) {
      return errorResponse("You can share only one photo post per day. This includes photos in flight logs and group posts.", 409);
    }
    if (message.includes("cover_limit_reached")) {
      return errorResponse("That participant has already used all three cover credits for this challenge.", 409);
    }
    if (coverForUserId && (message.includes("unique") || message.includes("constraint"))) {
      return errorResponse("That participant's week was just credited by another flight. Refresh the form and choose someone else.", 409);
    }
    throw error;
  }

  const ownCreditResult = dateIsInChallenge ? writeResults[1] : null;
  const coverCreditResult = coverForUserId ? writeResults[2] : null;
  return json({
    ok: true,
    id: id,
    createdAt: createdAt,
    challengeCredit: dateIsInChallenge ? {
      weekNumber: challengeWeekIndex + 1,
      youCredited: Boolean(ownCreditResult && ownCreditResult.meta && ownCreditResult.meta.changes > 0),
      coveredUserCredited: Boolean(coverCreditResult && coverCreditResult.meta && coverCreditResult.meta.changes > 0),
      coveredUsername: coveredUsername
    } : null
  }, 201);
}

async function handleFeed(request, env, user) {
  const url = new URL(request.url);
  const mineOnly = url.searchParams.get("mine") === "1";
  const limit = mineOnly ? 40 : 12;
  const beforeCreatedAt = url.searchParams.get("beforeCreatedAt");
  const beforeId = url.searchParams.get("beforeId");
  const afterCreatedAt = url.searchParams.get("afterCreatedAt");
  const afterId = url.searchParams.get("afterId");
  const isNewerQuery = Boolean(afterCreatedAt && afterId &&
    !Number.isNaN(Date.parse(afterCreatedAt)) &&
    /^[A-Za-z0-9_-]{10,40}$/.test(afterId));

  let sql =
    "SELECT p.id, p.flight_date, p.spot, p.other_spot, p.planes_json, " +
    "p.description, p.photo_mime, p.photo_base64, p.post_type, p.created_at, u.username, " +
    "COALESCE(up.avatar_base64, '') AS avatar_base64, " +
    "COALESCE((SELECT covered.username FROM challenge_week_credits c " +
    "JOIN users covered ON covered.id = c.user_id " +
    "WHERE c.flight_post_id = p.id AND c.credit_type = 'cover' LIMIT 1), '') AS also_for_username " +
    "FROM flight_posts p JOIN users u ON u.id = p.user_id " +
    "LEFT JOIN user_profiles up ON up.user_id = p.user_id WHERE 1 = 1";
  const bindings = [user.groupId];
  sql += " AND p.group_id = ?";
  if (mineOnly) {
    sql += " AND p.user_id = ? AND p.post_type = 'flight'";
    bindings.push(user.id);
  }
  if (isNewerQuery) {
    sql += " AND (p.created_at > ? OR (p.created_at = ? AND p.id > ?))";
    bindings.push(afterCreatedAt, afterCreatedAt, afterId);
  } else if (beforeCreatedAt && beforeId &&
      !Number.isNaN(Date.parse(beforeCreatedAt)) &&
      /^[A-Za-z0-9_-]{10,40}$/.test(beforeId)) {
    sql += " AND (p.created_at < ? OR (p.created_at = ? AND p.id < ?))";
    bindings.push(beforeCreatedAt, beforeCreatedAt, beforeId);
  }
  const pageSize = isNewerQuery ? 30 : limit;
  sql += isNewerQuery
    ? " ORDER BY p.created_at ASC, p.id ASC LIMIT ?"
    : " ORDER BY p.created_at DESC, p.id DESC LIMIT ?";
  bindings.push(pageSize + 1);

  let statement = env.DB.prepare(sql);
  if (bindings.length) statement = statement.bind.apply(statement, bindings);
  const result = await statement.all();
  const rows = result.results || [];
  const hasMore = rows.length > pageSize;
  const page = rows.slice(0, pageSize);
  const cursorRow = page.length ? page[page.length - 1] : null;

  return json({
    posts: page.map(publicPost),
    hasMore: hasMore,
    nextCursor: hasMore && cursorRow ? {
      createdAt: cursorRow.created_at,
      id: cursorRow.id
    } : null
  });
}

async function routeApi(request, env) {
  const path = new URL(request.url).pathname;
  const method = request.method.toUpperCase();
  if (!env.DB) {
    return errorResponse("The D1 database is not connected yet. Follow the setup steps in the repository README.", 503);
  }

  // Provision journal, profile, and group tables before resolving any account session.
  await ensureFlightPostsSchema(env.DB);
  await ensurePhotoPostLimitsSchema(env.DB);
  await ensureAdminSchema(env.DB);
  await ensureProfileHangarSchema(env.DB);
  await ensureGroupSchema(env.DB);
  await ensureChallengeCreditsSchema(env.DB);
  await ensureMonthlyChallengesSchema(env.DB);

  if (method === "GET" && path === "/api/health") {
    try {
      await env.DB.prepare("SELECT 1 AS ok").first();
      const requiredTables = ["users", "sessions", "flights", "rate_limits", "flight_posts", "photo_post_daily_limits", "user_moderation", "challenge_settings", "user_profiles", "hangar_planes", "groups", "group_members", "group_bans", "group_challenge_settings", "group_flying_spots", "challenge_week_credits", "challenge_cover_requests", "group_monthly_challenges", "group_monthly_challenge_completions", "app_migrations"];
      const tableRows = await env.DB.prepare(
        "SELECT name FROM sqlite_master WHERE type = 'table'"
      ).all();
      const present = new Set((tableRows.results || []).map(function (row) { return row.name; }));
      const missing = requiredTables.filter(function (name) { return !present.has(name); });
      if (missing.length) {
        return json({ ok: false, database: "connected", schema: "incomplete", missingTables: missing }, 503);
      }
      // Exercise the same simple read/write pattern used by registration rate limits.
      const probeKey = "health-check:" + randomId();
      const now = Date.now();
      await env.DB.prepare(
        "INSERT INTO rate_limits (id, request_count, reset_at) VALUES (?, 1, ?)"
      ).bind(probeKey, now + 60000).run();
      const probe = await env.DB.prepare(
        "SELECT request_count FROM rate_limits WHERE id = ?"
      ).bind(probeKey).first();
      await env.DB.prepare("DELETE FROM rate_limits WHERE id = ?").bind(probeKey).run();
      if (!probe || probe.request_count !== 1) {
        return json({ ok: false, database: "connected", schema: "ready", rateLimitCheck: "failed" }, 503);
      }
      return json({ ok: true, database: "connected", schema: "ready", rateLimitCheck: "passed" });
    } catch (error) {
      console.error("Health check failed:", error && error.message ? error.message : "unknown error");
      return json({ ok: false, database: "error", message: "A database check failed. Check Worker logs." }, 503);
    }
  }

  const isMutation = method === "POST" || method === "DELETE";
  if (isMutation) {
    const origin = request.headers.get("Origin");
    if (!origin || new URL(origin).origin !== new URL(request.url).origin) {
      return errorResponse("Request origin could not be verified.", 403);
    }
  }

  if (method === "POST" && path === "/api/auth/register") return handleRegister(request, env);
  if (method === "POST" && path === "/api/auth/login") return handleLogin(request, env);
  if (method === "POST" && path === "/api/auth/logout") return handleLogout(request, env);

  if (method === "GET" && path === "/api/me") {
    const user = await getSession(request, env.DB);
    return json({ user: user ? publicUserIdentity(user) : null });
  }

  if (method === "GET" && path === "/api/group") {
    const auth = await requireUser(request, env.DB);
    if (auth.response) return auth.response;
    return handleGetGroup(env, auth.user);
  }

  if (method === "GET" && path === "/api/group/flying-spots") {
    const auth = await requireGroup(request, env.DB);
    if (auth.response) return auth.response;
    return handleGetGroupFlyingSpots(env, auth.user);
  }

  if (method === "POST" && path === "/api/groups/create") {
    const auth = await requireUser(request, env.DB);
    if (auth.response) return auth.response;
    return handleCreateGroup(request, env, auth.user);
  }

  if (method === "POST" && path === "/api/groups/join") {
    const auth = await requireUser(request, env.DB);
    if (auth.response) return auth.response;
    return handleJoinGroup(request, env, auth.user);
  }

  if (method === "POST" && path === "/api/group/leave") {
    const auth = await requireUser(request, env.DB);
    if (auth.response) return auth.response;
    return handleLeaveGroup(env, auth.user);
  }

  if (method === "POST" && path === "/api/group/settings") {
    const auth = await requireGroupOwner(request, env);
    if (auth.response) return auth.response;
    return handleUpdateGroup(request, env, auth.user);
  }

  if (method === "POST" && path === "/api/group/invite-code") {
    const auth = await requireGroupOwner(request, env);
    if (auth.response) return auth.response;
    return handleRegenerateGroupCode(env, auth.user);
  }

  const groupRoleMatch = path.match(/^\/api\/group\/members\/([A-Za-z0-9_-]{10,40})\/role$/);
  if (method === "POST" && groupRoleMatch) {
    const auth = await requireGroupOwner(request, env);
    if (auth.response) return auth.response;
    return handleChangeGroupRole(request, env, auth.user, groupRoleMatch[1]);
  }

  const groupKickMatch = path.match(/^\/api\/group\/members\/([A-Za-z0-9_-]{10,40})\/kick$/);
  if (method === "POST" && groupKickMatch) {
    const auth = await requireAdmin(request, env);
    if (auth.response) return auth.response;
    return handleKickGroupMember(env, auth.user, groupKickMatch[1]);
  }

  const groupUnbanMatch = path.match(/^\/api\/group\/bans\/([A-Za-z0-9_-]{10,40})\/restore$/);
  if (method === "POST" && groupUnbanMatch) {
    const auth = await requireGroupOwner(request, env);
    if (auth.response) return auth.response;
    return handleUnbanGroupMember(env, auth.user, groupUnbanMatch[1]);
  }

  if (method === "POST" && path === "/api/group/transfer") {
    const auth = await requireGroupOwner(request, env);
    if (auth.response) return auth.response;
    return handleTransferGroupOwnership(request, env, auth.user);
  }

  if (method === "GET" && path === "/api/settings") {
    const auth = await requireGroup(request, env.DB);
    if (auth.response) return auth.response;
    return handleGetSettings(env, auth.user);
  }

  if (method === "POST" && path === "/api/settings") {
    const auth = await requireGroup(request, env.DB);
    if (auth.response) return auth.response;
    return handleUpdateSettings(request, env, auth.user);
  }

  if (method === "GET" && path === "/api/participants") {
    const auth = await requireGroup(request, env.DB);
    if (auth.response) return auth.response;
    return handleParticipants(env, auth.user);
  }

  if (method === "GET" && path === "/api/hangar") {
    const auth = await requireGroup(request, env.DB);
    if (auth.response) return auth.response;
    const targetUserId = new URL(request.url).searchParams.get("userId") || auth.user.id;
    if (!/^[A-Za-z0-9_-]{10,40}$/.test(targetUserId)) return errorResponse("Invalid participant ID.");
    return handleGetHangar(env, auth.user, targetUserId);
  }

  if (method === "POST" && path === "/api/hangar") {
    const auth = await requireGroup(request, env.DB);
    if (auth.response) return auth.response;
    return handleCreateHangarPlane(request, env, auth.user);
  }

  if (method === "DELETE" && path.indexOf("/api/hangar/") === 0) {
    const auth = await requireGroup(request, env.DB);
    if (auth.response) return auth.response;
    const planeId = path.slice("/api/hangar/".length);
    if (!/^[A-Za-z0-9_-]{10,40}$/.test(planeId)) return errorResponse("Invalid aircraft ID.");
    return handleDeleteHangarPlane(env, auth.user, planeId);
  }

  if (method === "GET" && path === "/api/challenge") {
    const auth = await requireGroup(request, env.DB);
    if (auth.response) return auth.response;
    return handleChallengeStatus(env, auth.user);
  }

  const monthlyCompletionMatch = path.match(/^\/api\/challenge\/monthly\/([1-9]|1[0-2])\/completion$/);
  if (method === "POST" && monthlyCompletionMatch) {
    const auth = await requireGroup(request, env.DB);
    if (auth.response) return auth.response;
    return handleUpdateMonthlyChallengeCompletion(request, env, auth.user, monthlyCompletionMatch[1]);
  }

  if (method === "POST" && path === "/api/challenge/requests") {
    const auth = await requireGroup(request, env.DB);
    if (auth.response) return auth.response;
    return handleCreateChallengeCoverRequest(request, env, auth.user);
  }

  const challengeRequestMatch = path.match(/^\/api\/challenge\/requests\/([A-Za-z0-9_-]{10,40})\/(cancel|decline)$/);
  if (method === "POST" && challengeRequestMatch) {
    const auth = await requireGroup(request, env.DB);
    if (auth.response) return auth.response;
    return handleUpdateChallengeCoverRequest(env, auth.user, challengeRequestMatch[1], challengeRequestMatch[2]);
  }

  if (method === "GET" && path === "/api/admin/overview") {
    const auth = await requireAdmin(request, env);
    if (auth.response) return auth.response;
    return handleAdminOverview(env, auth.user);
  }

  if (method === "POST" && path === "/api/admin/flying-spots") {
    const auth = await requireAdmin(request, env);
    if (auth.response) return auth.response;
    return handleUpdateGroupFlyingSpots(request, env, auth.user);
  }

  const adminMonthlyChallengeMatch = path.match(/^\/api\/admin\/challenge\/monthly\/([1-9]|1[0-2])$/);
  if (method === "POST" && adminMonthlyChallengeMatch) {
    const auth = await requireAdmin(request, env);
    if (auth.response) return auth.response;
    return handleUpdateMonthlyChallenge(request, env, auth.user, adminMonthlyChallengeMatch[1]);
  }

  if (method === "POST" && path === "/api/admin/challenge/start") {
    const auth = await requireAdmin(request, env);
    if (auth.response) return auth.response;
    return handleAdminStartChallenge(request, env, auth.user);
  }

  if (method === "POST" && path === "/api/admin/challenge/end") {
    const auth = await requireAdmin(request, env);
    if (auth.response) return auth.response;
    return handleAdminEndChallenge(env, auth.user);
  }

  if (method === "DELETE" && path.indexOf("/api/admin/posts/") === 0) {
    const auth = await requireAdmin(request, env);
    if (auth.response) return auth.response;
    const postId = path.slice("/api/admin/posts/".length);
    if (!/^[A-Za-z0-9_-]{10,40}$/.test(postId)) return errorResponse("Invalid post ID.");
    return handleAdminDeletePost(env, auth.user, postId);
  }

  const adminUserMatch = path.match(/^\/api\/admin\/users\/([A-Za-z0-9_-]{10,40})\/kick$/);
  if (method === "POST" && adminUserMatch) {
    const auth = await requireAdmin(request, env);
    if (auth.response) return auth.response;
    return handleKickGroupMember(env, auth.user, adminUserMatch[1]);
  }

  if (method === "GET" && path === "/api/feed") {
    const auth = await requireGroup(request, env.DB);
    if (auth.response) return auth.response;
    return handleFeed(request, env, auth.user);
  }

  if (method === "POST" && path === "/api/posts") {
    const auth = await requireGroup(request, env.DB);
    if (auth.response) return auth.response;
    return handleCreatePost(request, env, auth.user);
  }

  if (method === "GET" && path === "/api/dashboard") {
    const auth = await requireGroup(request, env.DB);
    if (auth.response) return auth.response;
    return handleDashboard(env, auth.user);
  }

  if (method === "POST" && path === "/api/flights") {
    const auth = await requireGroup(request, env.DB);
    if (auth.response) return auth.response;
    return handleCreateFlight(request, env, auth.user);
  }

  if (method === "DELETE" && path.indexOf("/api/flights/") === 0) {
    const auth = await requireGroup(request, env.DB);
    if (auth.response) return auth.response;
    const flightId = path.slice("/api/flights/".length);
    if (!/^[A-Za-z0-9_-]{10,40}$/.test(flightId)) return errorResponse("Invalid flight ID.");
    return handleDeleteFlight(env, auth.user, flightId);
  }

  return errorResponse("API route not found.", 404);
}

export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    if (!url.pathname.startsWith("/api/")) return new Response("Not found.", { status: 404 });
    try {
      return await routeApi(request, env);
    } catch (error) {
      console.error("Request failed:", error && error.message ? error.message : "unknown error");
      if (error && error.message === "Request is too large.") return errorResponse(error.message, 413);
      if (error && error.message === "Please send valid JSON.") return errorResponse(error.message, 400);
      return errorResponse("Something went wrong. Please try again.", 500);
    }
  },
  async scheduled(_controller, env, ctx) {
    ctx.waitUntil((async function () {
      try {
        if (!env.DB) throw new Error("The D1 database binding is unavailable.");
        await ensureFlightPostsSchema(env.DB);
        await ensurePhotoPostLimitsSchema(env.DB);
        const result = await cleanupExpiredFlightPhotos(env.DB);
        console.log("Scheduled photo cleanup complete:", result);
      } catch (error) {
        console.error("Scheduled photo cleanup failed:", error && error.message ? error.message : "unknown error");
      }
    })());
  }
};
