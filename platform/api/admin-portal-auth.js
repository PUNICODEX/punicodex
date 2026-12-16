/**
 * PuniCodex — Admin Portal Authentication & RBAC
 *
 * Per-user admin identity for the unified admin portal, alongside (not
 * replacing) the legacy shared-password admin auth in platform/api/admin.js.
 *
 * - Bootstrap: when admin_users is empty and ADMIN_PASSWORD is configured,
 *   one superadmin is seeded (email from ADMIN_EMAIL or admin@punicodex.com).
 *   When ADMIN_PASSWORD is unset the portal stays unconfigured (login → 503);
 *   no default/known password is ever seeded.
 * - Sessions reuse the admin_sessions table (8h TTL, sha256-hashed tokens)
 *   with admin_user_id linking the session to a portal user. Legacy tokens
 *   minted by POST /api/admin/login have admin_user_id NULL and therefore do
 *   NOT authenticate as portal users.
 * - Password change/reset and account disable destroy the user's sessions
 *   immediately (deleteSessionsForUser), mirroring the Scholars model.
 *
 * Role matrix (enforced server-side by requirePortal):
 *   superadmin — everything, including user management
 *   ops        — crawler/analytics/observability
 *   leasing    — bookings/applications/patrons/revenue
 *   scholars   — scholarly approvals + university applications
 *   viewer     — read-only GETs
 */

const crypto = require('node:crypto');
const bcrypt = require('bcryptjs');
const { get, all, run } = require('../db/operational');
const { getDb } = require('../db/connection');
const { migrate: migrateAdminUsers } = require('../db/migrate-admin-users');
const { ensureAdminSchemaPostgres } = require('../db/ensure-admin-schema-postgres');
const { hashToken } = require('./admin');
const { logAction } = require('./admin-actions');
const emailModule = require('./email');

const SESSION_TTL_MS = 8 * 60 * 60 * 1000; // 8 hours (matches legacy admin sessions)
const BCRYPT_ROUNDS = Number(process.env.PUNICODEX_BCRYPT_ROUNDS) || 12;
const MAX_LOGIN_ATTEMPTS = 5;
const LOCKOUT_MINUTES = 15;
const MIN_PASSWORD_LENGTH = 8;

const ROLES = ['superadmin', 'ops', 'leasing', 'scholars', 'viewer'];

const ROLE_PERMISSIONS = {
  superadmin: ['read', 'ops', 'leasing', 'scholars', 'users'],
  ops: ['read', 'ops'],
  leasing: ['read', 'leasing'],
  scholars: ['read', 'scholars'],
  viewer: ['read'],
};

// Cold-start schema: idempotent. Runs lazily before the first DB use (once
// per serverless instance) instead of at require time, so importing this
// module stays cheap on cold start.
let authSchemaReady = false;
// Async since 2026-10-31: in addition to the SQLite migration (local dev and
// the ephemeral Vercel /tmp DB), the Postgres operational store self-heals
// its admin identity schema — Neon was provisioned manually from an older
// SQLite schema and login 500s on column drift without this.
async function ensureAuthSchema() {
  if (authSchemaReady) return;
  if (process.env.DATABASE_URL) {
    // Production: Postgres is the operational store — never construct the
    // SQLite connection here. The better-sqlite3 native binding is a
    // NODE_MODULE_VERSION landmine in the serverless bundle (the 2026-10-31
    // admin-login outage: getDb() dlopened an ABI-mismatched binary and took
    // every login down with ERR_DLOPEN_FAILED / ABI 137-vs-147).
    await ensureAdminSchemaPostgres();
  } else {
    // Local dev / tests: SQLite owns the schema.
    migrateAdminUsers(getDb());
  }
  authSchemaReady = true;
}

function roleCan(role, permission) {
  return (ROLE_PERMISSIONS[role] || []).includes(permission);
}

function portalError(status, message, code) {
  return Object.assign(new Error(message), { status, code });
}

function sanitizeUser(row) {
  if (!row) return null;
  return {
    id: row.id,
    email: row.email,
    displayName: row.display_name,
    role: row.role,
    status: row.status,
    tempPassword: Boolean(row.temp_password),
    createdAt: row.created_at,
    updatedAt: row.updated_at,
    lastLoginAt: row.last_login_at,
  };
}

function generateTempPassword(length = 16) {
  return crypto.randomBytes(length).toString('base64url').slice(0, length);
}

// ─────────────────────────────────────────────────────────────
// Bootstrap
// ─────────────────────────────────────────────────────────────

async function countAdminUsers() {
  await ensureAuthSchema();
  const row = await get('SELECT COUNT(*) as c FROM admin_users');
  // Postgres returns COUNT(*) as a string; SQLite returns a number. Normalize
  // so strict comparisons (e.g. === 0) behave identically on both drivers.
  return Number(row?.c ?? 0);
}

async function getUserByEmail(email) {
  await ensureAuthSchema();
  return get('SELECT * FROM admin_users WHERE email = $1', [email]);
}

async function getUserById(id) {
  await ensureAuthSchema();
  return get('SELECT * FROM admin_users WHERE id = $1', [id]);
}

/**
 * Seed the first superadmin from environment configuration.
 * Never seeds a default/known password: without ADMIN_PASSWORD this skips.
 */
async function bootstrap() {
  await ensureAuthSchema();
  const count = await countAdminUsers();
  if (count > 0) return { seeded: false, reason: 'already_provisioned' };

  const adminPassword = process.env.ADMIN_PASSWORD;
  if (!adminPassword) {
    return { seeded: false, reason: 'admin_password_not_configured' };
  }

  const email = (process.env.ADMIN_EMAIL || 'admin@punicodex.com').toLowerCase().trim();
  const passwordHash = bcrypt.hashSync(adminPassword, BCRYPT_ROUNDS);
  await run(
    `INSERT INTO admin_users (email, password_hash, display_name, role, status, temp_password)
     VALUES ($1, $2, $3, 'superadmin', 'active', 0)`,
    [email, passwordHash, 'Portal Administrator']
  );
  await logAction({
    action: 'portal.bootstrap',
    target: `admin_users:${email}`,
    meta: { role: 'superadmin' },
  });
  return { seeded: true, email };
}

// ─────────────────────────────────────────────────────────────
// Sessions
// ─────────────────────────────────────────────────────────────

const SESSION_COOKIE = 'punicodex_admin_session';
const CSRF_COOKIE = 'punicodex_admin_csrf';

function parseCookies(req) {
  const result = {};
  for (const part of String(req.headers?.cookie || '').split(';')) {
    const index = part.indexOf('=');
    if (index > 0) {
      try {
        result[part.slice(0, index).trim()] = decodeURIComponent(part.slice(index + 1).trim());
      } catch {}
    }
  }
  return result;
}

function serializeCookie(name, value, httpOnly, maxAge) {
  const parts = [
    `${name}=${encodeURIComponent(value)}`,
    'Path=/',
    `Max-Age=${Math.floor(maxAge / 1000)}`,
    'SameSite=Lax',
  ];
  if (httpOnly) parts.push('HttpOnly');
  if (process.env.NODE_ENV === 'production') parts.push('Secure');
  return parts.join('; ');
}

function setSessionCookies(res, token, csrfToken) {
  const existing = res.getHeader?.('Set-Cookie');
  const cookies = Array.isArray(existing) ? existing : existing ? [existing] : [];
  cookies.push(serializeCookie(SESSION_COOKIE, token, true, SESSION_TTL_MS));
  cookies.push(serializeCookie(CSRF_COOKIE, csrfToken, false, SESSION_TTL_MS));
  res.setHeader('Set-Cookie', cookies);
}

function clearSessionCookies(res) {
  const existing = res.getHeader?.('Set-Cookie');
  const cookies = Array.isArray(existing) ? existing : existing ? [existing] : [];
  cookies.push(serializeCookie(SESSION_COOKIE, '', true, 0));
  cookies.push(serializeCookie(CSRF_COOKIE, '', false, 0));
  res.setHeader('Set-Cookie', cookies);
}

async function createSession(userId, { res = null } = {}) {
  await ensureAuthSchema();
  const token = crypto.randomBytes(32).toString('hex');
  const csrfToken = crypto.randomBytes(32).toString('base64url');
  const tokenHash = hashToken(token);
  const expiresAt = new Date(Date.now() + SESSION_TTL_MS).toISOString();
  await run(
    'INSERT INTO admin_sessions (token, expires_at, admin_user_id, csrf_hash) VALUES ($1, $2, $3, $4)',
    [tokenHash, expiresAt, userId, hashToken(csrfToken)]
  );
  if (res) setSessionCookies(res, token, csrfToken);
  return { token, csrfToken };
}

async function deleteSession(token) {
  await ensureAuthSchema();
  await run('DELETE FROM admin_sessions WHERE token = $1', [hashToken(token)]);
}

async function deleteSessionsForUser(userId) {
  await ensureAuthSchema();
  await run('DELETE FROM admin_sessions WHERE admin_user_id = $1', [userId]);
}

/**
 * Return the admin_user_id linked to an admin session token (portal
 * sessions), or null for legacy shared-password sessions and unknown tokens.
 * The idempotent schema ensure runs first so the admin_user_id column exists
 * even on cold starts that have not touched the portal yet. Used by the
 * legacy requireAdmin guard to apply the portal role floor.
 */
async function getSessionAdminUserId(token) {
  if (!token || typeof token !== 'string') return null;
  await ensureAuthSchema();
  const row = await get('SELECT admin_user_id FROM admin_sessions WHERE token = $1', [
    hashToken(token),
  ]);
  return row ? row.admin_user_id : null;
}

/**
 * Resolve an x-admin-token to a portal user. Returns { user, role } or null.
 * Legacy shared-password sessions (admin_user_id NULL) are not portal
 * sessions and resolve to null here — they still work on legacy endpoints.
 * Every request reads the operational store so revocation and role changes
 * propagate immediately across serverless instances.
 */
async function resolveUser(token) {
  if (!token || typeof token !== 'string') return null;
  await ensureAuthSchema();
  const row = await get(
    `SELECT u.*, s.token, s.expires_at
     FROM admin_sessions s
     JOIN admin_users u ON u.id = s.admin_user_id
     WHERE s.token = $1`,
    [hashToken(token)]
  );
  if (!row) return null;
  if (row.expires_at && new Date(row.expires_at) < new Date()) {
    await deleteSession(token);
    return null;
  }
  if (row.status !== 'active') {
    await deleteSessionsForUser(row.id);
    return null;
  }
  return { user: sanitizeUser(row), role: row.role };
}

/**
 * Guard for portal handlers. Resolves the portal session and enforces the
 * role matrix. Returns { user, role } or false after writing 401/403.
 */
async function requirePortal(req, res, permission = 'read') {
  const headerToken = req.headers['x-admin-token'];
  const cookieToken = parseCookies(req)[SESSION_COOKIE] || null;
  const token = headerToken || cookieToken;
  const resolved = token ? await resolveUser(token) : null;
  if (!resolved) {
    res.status(401).json({ error: 'Unauthorized' });
    return false;
  }
  if (!headerToken && cookieToken && !['GET', 'OPTIONS'].includes(req.method)) {
    const supplied = req.headers['x-csrf-token'] || req.body?.csrfToken;
    const session = await get('SELECT csrf_hash FROM admin_sessions WHERE token = $1', [
      hashToken(cookieToken),
    ]);
    if (!supplied || !session?.csrf_hash || hashToken(supplied) !== session.csrf_hash) {
      res.status(403).json({
        error: 'Your admin session could not be verified. Refresh and try again.',
        code: 'csrf_required',
      });
      return false;
    }
  }
  if (permission && !roleCan(resolved.role, permission)) {
    res.status(403).json({ error: 'Forbidden', required: permission, role: resolved.role });
    return false;
  }
  return resolved;
}

// ─────────────────────────────────────────────────────────────
// Login / logout
// ─────────────────────────────────────────────────────────────

let dummyHash = null;
function getDummyHash() {
  // Constant-time-ish unknown-user path: run the same bcrypt comparison
  // against a valid hash so account existence is not leaked by timing.
  if (!dummyHash) {
    dummyHash = bcrypt.hashSync(crypto.randomBytes(16).toString('hex'), BCRYPT_ROUNDS);
  }
  return dummyHash;
}

// Failed logins are attack telemetry for the Security tab. Privacy-first: the
// email is stored only as a truncated sha256 — never raw, never the password.
// Logging is fire-and-forget: logAction itself is failure-tolerant, and the
// extra try/catch keeps even a synchronous throw out of the request path.
function hashLoginEmail(email) {
  return crypto.createHash('sha256').update(String(email)).digest('hex').slice(0, 16);
}

async function logLoginFailure(email, reason) {
  try {
    await logAction({
      action: 'portal.login.failed',
      meta: { emailHash: hashLoginEmail(email), reason },
    });
  } catch (err) {
    console.error('[admin-portal-auth] login-failure audit failed:', err.message);
  }
}

async function logLoginLocked(email) {
  try {
    await logAction({
      action: 'portal.login.locked',
      meta: { emailHash: hashLoginEmail(email), reason: 'locked' },
    });
  } catch (err) {
    console.error('[admin-portal-auth] login-lock audit failed:', err.message);
  }
}

async function login(email, password, { res = null } = {}) {
  await ensureAuthSchema();
  // Type guard: a truthy non-string email throws on .toLowerCase() and a
  // truthy non-string password crashes bcrypt.compareSync — both surfaced as
  // 500s. Reject them with the same invalid-credentials failure the route
  // already maps to 401.
  if (typeof email !== 'string' || typeof password !== 'string') {
    return { success: false, code: 'invalid_credentials', message: 'Email and password required' };
  }
  const normalized = email.toLowerCase().trim();
  if (!normalized || !password) {
    return { success: false, code: 'invalid_credentials', message: 'Email and password required' };
  }

  // First-run bootstrap. When ADMIN_PASSWORD is not configured the portal
  // stays closed: no account exists and none can be created here.
  if ((await countAdminUsers()) === 0) {
    const result = await bootstrap();
    if (!result.seeded) {
      return {
        success: false,
        code: 'portal_unconfigured',
        message: 'Admin portal is not configured',
      };
    }
  }

  const user = await getUserByEmail(normalized);
  if (!user) {
    bcrypt.compareSync(password, getDummyHash());
    await logLoginFailure(normalized, 'unknown_account');
    return { success: false, code: 'invalid_credentials', message: 'Invalid email or password' };
  }

  if (user.locked_until && new Date(user.locked_until) > new Date()) {
    await logLoginFailure(normalized, 'locked');
    return {
      success: false,
      code: 'account_locked',
      message: 'Account is temporarily locked. Try again later.',
    };
  }

  if (user.status !== 'active') {
    return {
      success: false,
      code: 'account_inactive',
      message: 'Account is disabled. Contact a superadmin.',
    };
  }

  const valid = bcrypt.compareSync(password, user.password_hash);
  if (!valid) {
    const attempts = (user.login_attempts || 0) + 1;
    const lockedUntil =
      attempts >= MAX_LOGIN_ATTEMPTS
        ? new Date(Date.now() + LOCKOUT_MINUTES * 60 * 1000).toISOString()
        : null;
    await run('UPDATE admin_users SET login_attempts = $1, locked_until = $2 WHERE id = $3', [
      attempts,
      lockedUntil,
      user.id,
    ]);
    await logLoginFailure(normalized, 'bad_credentials');
    if (lockedUntil) {
      await logLoginLocked(normalized);
      await require('./digest-service')
        .alertAdminLockout(hashLoginEmail(normalized))
        .catch(() => {});
    }
    const remaining = Math.max(0, MAX_LOGIN_ATTEMPTS - attempts);
    return {
      success: false,
      code: 'invalid_credentials',
      message: `Invalid email or password. ${remaining} attempts remaining.`,
    };
  }

  await run(
    'UPDATE admin_users SET login_attempts = 0, locked_until = NULL, last_login_at = CURRENT_TIMESTAMP WHERE id = $1',
    [user.id]
  );

  const session = await createSession(user.id, { res });
  await require('./digest-service')
    .alertAdminLogin(user)
    .catch(() => {});
  return {
    success: true,
    token: session.token,
    csrfToken: session.csrfToken,
    user: sanitizeUser({ ...user, last_login_at: new Date().toISOString() }),
    role: user.role,
    requirePasswordChange: Boolean(user.temp_password),
  };
}

async function logout(token, { res = null } = {}) {
  if (token) await deleteSession(token);
  if (res) clearSessionCookies(res);
}

// ─────────────────────────────────────────────────────────────
// User management (superadmin only — enforced at the handler)
// ─────────────────────────────────────────────────────────────

async function listUsers() {
  await ensureAuthSchema();
  const rows = await all('SELECT * FROM admin_users ORDER BY created_at ASC');
  return rows.map(sanitizeUser);
}

async function countActiveSuperadmins() {
  await ensureAuthSchema();
  const row = await get(
    "SELECT COUNT(*) as c FROM admin_users WHERE role = 'superadmin' AND status = 'active'"
  );
  return row?.c || 0;
}

function validateEmail(email) {
  return typeof email === 'string' && /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email.trim());
}

function validateRole(role) {
  return ROLES.includes(role);
}

async function createUser({ email, password, displayName, role } = {}, actor) {
  await ensureAuthSchema();
  // Same type guard as login(): non-string truthy emails crash .toLowerCase(),
  // and non-string display names crash the SQL bind below.
  const normalized = typeof email === 'string' ? email.toLowerCase().trim() : '';
  if (!validateEmail(normalized)) throw portalError(400, 'A valid email is required');
  if (!validateRole(role)) throw portalError(400, `role must be one of: ${ROLES.join(', ')}`);
  const safeDisplayName = typeof displayName === 'string' && displayName ? displayName : null;

  let tempPassword = null;
  let finalPassword = password;
  if (finalPassword == null || finalPassword === '') {
    tempPassword = generateTempPassword();
    finalPassword = tempPassword;
  }
  if (typeof finalPassword !== 'string' || finalPassword.length < MIN_PASSWORD_LENGTH) {
    throw portalError(400, `password must be at least ${MIN_PASSWORD_LENGTH} characters`);
  }

  const passwordHash = bcrypt.hashSync(finalPassword, BCRYPT_ROUNDS);
  let row;
  try {
    await run(
      `INSERT INTO admin_users (email, password_hash, display_name, role, status, temp_password)
       VALUES ($1, $2, $3, $4, 'active', $5)`,
      [normalized, passwordHash, safeDisplayName, role, tempPassword ? 1 : 0]
    );
    row = await getUserByEmail(normalized);
  } catch (err) {
    if (String(err.message).includes('UNIQUE')) {
      throw portalError(409, 'A user with this email already exists');
    }
    throw err;
  }

  await logAction({
    adminUserId: actor?.user?.id ?? null,
    action: 'portal.user.create',
    target: `admin_users:${row.id}`,
    meta: { email: normalized, role, tempPassword: Boolean(tempPassword), by: actor?.user?.email },
  });

  return { user: sanitizeUser(row), tempPassword };
}

async function updateUser(id, { displayName, role, status } = {}, actor) {
  await ensureAuthSchema();
  const target = await getUserById(id);
  if (!target) throw portalError(404, 'User not found');

  if (role !== undefined && !validateRole(role)) {
    throw portalError(400, `role must be one of: ${ROLES.join(', ')}`);
  }
  if (status !== undefined && !['active', 'disabled'].includes(status)) {
    throw portalError(400, "status must be 'active' or 'disabled'");
  }
  // displayName is bound raw below — reject non-strings before the SQL bind.
  if (displayName !== undefined && displayName !== null && typeof displayName !== 'string') {
    throw portalError(400, 'displayName must be a string');
  }

  const actorId = actor?.user?.id ?? null;
  if (role !== undefined && role !== target.role) {
    if (actorId === target.id) throw portalError(400, 'You cannot change your own role');
    if (target.role === 'superadmin' && (await countActiveSuperadmins()) <= 1) {
      throw portalError(400, 'Cannot demote the last active superadmin');
    }
  }
  if (status !== undefined && status !== target.status) {
    if (actorId === target.id) throw portalError(400, 'You cannot change your own status');
    if (
      status === 'disabled' &&
      target.role === 'superadmin' &&
      (await countActiveSuperadmins()) <= 1
    ) {
      throw portalError(400, 'Cannot disable the last active superadmin');
    }
  }

  await run(
    `UPDATE admin_users
     SET display_name = COALESCE($1, display_name),
         role = COALESCE($2, role),
         status = COALESCE($3, status),
         updated_at = CURRENT_TIMESTAMP
     WHERE id = $4`,
    [displayName ?? null, role ?? null, status ?? null, id]
  );

  // Disabling an account revokes access immediately.
  if (status === 'disabled' && target.status !== 'disabled') {
    await deleteSessionsForUser(target.id);
  }

  await logAction({
    adminUserId: actorId,
    action: 'portal.user.update',
    target: `admin_users:${id}`,
    meta: { displayName, role, status, by: actor?.user?.email },
  });

  return sanitizeUser(await getUserById(id));
}

async function disableUser(id, actor) {
  await ensureAuthSchema();
  const target = await getUserById(id);
  if (!target) throw portalError(404, 'User not found');
  if (actor?.user?.id === target.id) throw portalError(400, 'You cannot disable your own account');
  if (target.role === 'superadmin' && (await countActiveSuperadmins()) <= 1) {
    throw portalError(400, 'Cannot disable the last active superadmin');
  }

  await run(
    "UPDATE admin_users SET status = 'disabled', updated_at = CURRENT_TIMESTAMP WHERE id = $1",
    [id]
  );
  await deleteSessionsForUser(id);

  await logAction({
    adminUserId: actor?.user?.id ?? null,
    action: 'portal.user.disable',
    target: `admin_users:${id}`,
    meta: { email: target.email, by: actor?.user?.email },
  });

  return sanitizeUser(await getUserById(id));
}

async function resetPassword(id, actor) {
  await ensureAuthSchema();
  const target = await getUserById(id);
  if (!target) throw portalError(404, 'User not found');

  const tempPassword = generateTempPassword();
  const passwordHash = bcrypt.hashSync(tempPassword, BCRYPT_ROUNDS);
  await run(
    'UPDATE admin_users SET password_hash = $1, temp_password = 1, login_attempts = 0, locked_until = NULL, updated_at = CURRENT_TIMESTAMP WHERE id = $2',
    [passwordHash, id]
  );
  // One-time credential: every existing session is destroyed immediately.
  await deleteSessionsForUser(id);

  await logAction({
    adminUserId: actor?.user?.id ?? null,
    action: 'portal.user.reset-password',
    target: `admin_users:${id}`,
    meta: { email: target.email, by: actor?.user?.email },
  });

  // One-time credential, delivered by transactional email (fire-and-forget;
  // a delivery failure never blocks the reset). The temp password is also
  // returned exactly once as a fallback relay channel.
  emailModule.notifyAdminPasswordReset({ email: target.email, tempPassword }).catch(() => {});
  return { user: sanitizeUser(await getUserById(id)), tempPassword };
}

async function changePassword(userId, { currentPassword, newPassword } = {}) {
  await ensureAuthSchema();
  const target = await getUserById(userId);
  if (!target) throw portalError(404, 'User not found');
  // typeof guard first: a truthy non-string currentPassword crashes
  // bcrypt.compareSync (500); treat it exactly like a wrong password (401).
  if (
    typeof currentPassword !== 'string' ||
    !currentPassword ||
    !bcrypt.compareSync(currentPassword, target.password_hash)
  ) {
    throw portalError(401, 'Current password is incorrect');
  }
  if (typeof newPassword !== 'string' || newPassword.length < MIN_PASSWORD_LENGTH) {
    throw portalError(400, `newPassword must be at least ${MIN_PASSWORD_LENGTH} characters`);
  }

  const passwordHash = bcrypt.hashSync(newPassword, BCRYPT_ROUNDS);
  await run(
    'UPDATE admin_users SET password_hash = $1, temp_password = 0, login_attempts = 0, locked_until = NULL, updated_at = CURRENT_TIMESTAMP WHERE id = $2',
    [passwordHash, userId]
  );
  // Password change revokes every session; the user signs in again.
  await deleteSessionsForUser(userId);

  await logAction({
    adminUserId: userId,
    action: 'portal.user.change-password',
    target: `admin_users:${userId}`,
    meta: { email: target.email },
  });

  return { changed: true };
}

module.exports = {
  ROLES,
  ROLE_PERMISSIONS,
  roleCan,
  bootstrap,
  login,
  logout,
  getSessionAdminUserId,
  resolveUser,
  requirePortal,
  listUsers,
  getUserById,
  createUser,
  updateUser,
  disableUser,
  resetPassword,
  changePassword,
  deleteSessionsForUser,
  generateTempPassword,
  sanitizeUser,
};
