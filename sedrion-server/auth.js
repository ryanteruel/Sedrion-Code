const bcrypt = require('bcrypt');
const db = require('./db');

async function registerUser(username, password, role = 'cleaner', profile = {}) {
  const hash = await bcrypt.hash(password, 10);
  return db.createUser({
    username,
    email: profile.email || null,
    passwordHash: hash,
    role,
    fullName: profile.fullName || null,
    deploymentArea: profile.deploymentArea || 'Unassigned',
    contactNumber: profile.contactNumber || null,
    avatarUrl: profile.avatarUrl || null,
    ntfyTopic: profile.ntfyTopic || null,
    isActive: profile.isActive !== undefined ? profile.isActive : true,
    activationCode: profile.activationCode || null,
  });
}

async function verifyLogin(username, password) {
  const clean = String(username || '').trim();
  if (!clean || !password) return null;

  const user = await db.getUserByUsername(clean);
  if (!user) return null;

  const match = await bcrypt.compare(password, user.password_hash);
  if (!match) return null;

  if (user.is_active === false) {
    const err = new Error('Your account is pending admin approval.');
    err.code = 'ACCOUNT_PENDING_APPROVAL';
    err.user = { user_id: user.user_id, username: user.username, full_name: user.full_name };
    throw err;
  }

  return { user_id: user.user_id, username: user.username, role: user.role };
}

async function updatePassword(userId, newPassword) {
  const hash = await bcrypt.hash(newPassword, 10);
  return db.updateUserPassword(userId, hash);
}

const MIN_PASSWORD_LENGTH = 8;

// Re-reads the user on every request so a role change, deactivation, or removal by an admin
// takes effect immediately instead of when the 8-hour session cookie expires.
async function loadCurrentUser(req, res) {
  if (!req.session.user) {
    res.status(401).json({ error: 'Not logged in' });
    return null;
  }
  const fresh = await db.getUserById(req.session.user.user_id);
  if (!fresh || fresh.is_active === false) {
    req.session.destroy(() => {});
    res.status(401).json({ error: 'Your session has ended. Please sign in again.' });
    return null;
  }
  req.session.user = { user_id: fresh.user_id, username: fresh.username, role: fresh.role };
  return req.session.user;
}

// Middleware: block access unless logged in
async function requireLogin(req, res, next) {
  if (await loadCurrentUser(req, res)) next();
}

// Middleware: block access unless logged in with one of the given roles
function requireRole(...roles) {
  return async (req, res, next) => {
    const user = await loadCurrentUser(req, res);
    if (!user) return;
    if (!roles.includes(user.role)) {
      return res.status(403).json({ error: 'Your account role is not allowed to do this.' });
    }
    next();
  };
}

// Middleware: block access unless logged in AND admin
const requireAdmin = requireRole('admin');

module.exports = {
  MIN_PASSWORD_LENGTH, registerUser, verifyLogin, updatePassword,
  requireLogin, requireRole, requireAdmin,
};
