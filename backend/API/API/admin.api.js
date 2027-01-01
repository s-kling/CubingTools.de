import bcrypt from 'bcrypt';
import crypto from 'crypto';
import { SessionTokens, loadSessionSecret } from '../../lib/session-token.js';

const BCRYPT_ROUNDS = 12;
// The old shared default password. It is public in the repository, so it is never accepted.
const LEGACY_DEFAULT_PASSWORD = 'cubingtools';

const temporaryPassword = () => crypto.randomBytes(12).toString('base64url');

export default class AdminSessionApi {
    constructor(contactApi, _db, options = {}) {
        this.SESSION_TTL_MS = 8 * 60 * 60 * 1000; // 8 hours
        // Stateless HMAC tokens: valid on every logic worker and across restarts.
        this.tokens = new SessionTokens({
            secret: options.secret || loadSessionSecret(),
            ttlMs: this.SESSION_TTL_MS,
        });
        // lowercased username -> { role, sessionsValidFrom }; kept fresh by a Firestore
        // listener so deleted/demoted users lose access on all workers within moments.
        this.userIndex = new Map();
        this.userIndexReady = false;
        this.contactApi = contactApi;
        this.db = _db;
        if (options.watchUsers !== false) this._watchUsers();
    }

    _rebuildUserIndex(users) {
        const next = new Map();
        for (const u of users) {
            if (!u?.username) continue;
            next.set(String(u.username).toLowerCase(), {
                role: u.role,
                sessionsValidFrom: Number(u.sessionsValidFrom) || 0,
                firstLogin: Boolean(u.firstLogin),
            });
        }
        this.userIndex = next;
        this.userIndexReady = true;
    }

    _watchUsers() {
        const col = this.db?.collection?.('users');
        if (!col) return;
        const poll = async () => {
            try {
                this._rebuildUserIndex((await col.get()).docs.map((d) => d.data()));
            } catch (err) {
                console.error('[admin] user index refresh failed:', err.message);
            }
        };
        if (typeof col.onSnapshot === 'function') {
            col.onSnapshot(
                (snap) => this._rebuildUserIndex(snap.docs.map((d) => d.data())),
                (err) => {
                    console.error('[admin] user listener error, falling back to polling:', err.message);
                    poll();
                    setInterval(poll, 30_000).unref();
                },
            );
        } else {
            poll();
            setInterval(poll, 30_000).unref();
        }
    }

    // Load all users from the Firestore 'users' collection.
    async _loadUsers() {
        const snapshot = await this.db.collection('users').get();
        return snapshot.docs.map((doc) => doc.data());
    }

    // Update (or create) a single user document in Firestore.
    async _saveUser(username, data) {
        const docId = username.toLowerCase();
        await this.db.collection('users').doc(docId).set(data, { merge: true });
    }

    // Delete a single user document from Firestore.
    async _deleteUserDoc(username) {
        const docId = username.toLowerCase();
        await this.db.collection('users').doc(docId).delete();
    }

    // Create a signed bearer token with the configured TTL.
    createSession(username, role, displayRole = null, name = null) {
        return this.tokens.issue({
            username,
            role,
            displayRole: String(displayRole || '').trim() || null,
            name: String(name || '').trim() || null,
        });
    }

    resolveDisplayRole(user, fallbackRole = 'Operator') {
        const safeUserRole = String(user?.displayRole || '').trim();
        if (safeUserRole) return safeUserRole;
        const safeFallback = String(fallbackRole || '').trim();
        return safeFallback || 'Operator';
    }

    resolveDisplayName(user, fallbackUsername = 'User') {
        const safeName = String(user?.name || '').trim();
        if (safeName) return safeName;
        const safeUsername = String(fallbackUsername || '').trim();
        return safeUsername || 'User';
    }

    // Validate token and return session metadata or null.
    verifyToken(token) {
        const session = this.tokens.verify(token);
        if (!session) return null;
        if (this.userIndexReady) {
            const user = this.userIndex.get(String(session.username || '').toLowerCase());
            if (!user) return null; // account deleted
            if (session.iat < user.sessionsValidFrom) return null; // explicitly revoked
            if (user.role) session.role = user.role; // demotions apply immediately
        }
        return session;
    }

    // Extract bearer token from Authorization header.
    extractToken(req) {
        const auth = req.headers['authorization'] || '';
        if (auth.startsWith('Bearer ')) return auth.slice(7).trim();
        return null;
    }

    // Authenticate admin user and issue a session token.
    async handleLogin(req, res) {
        const { username, password } = req.body || {};
        if (
            !username ||
            typeof username !== 'string' ||
            !password ||
            typeof password !== 'string'
        ) {
            return res.status(400).json({ error: 'Username and password required' });
        }

        const normalizedUsername = username.trim().toLowerCase();
        const users = await this._loadUsers();
        const user = users.find((u) => u.username.toLowerCase() === normalizedUsername);
        if (!user) return res.status(401).json({ error: 'Unauthorized' });

        let isValid = false;
        try {
            isValid = await bcrypt.compare(password, user.password);
        } catch {
            isValid = false;
        }

        if (!isValid || password === LEGACY_DEFAULT_PASSWORD) {
            return res.status(401).json({ error: 'Unauthorized' });
        }

        user.lastLogin = new Date().toISOString();
        await this._saveUser(user.username, user);

        const token = this.createSession(user.username, user.role, user.displayRole, user.name);
        return res.json({
            token,
            role: user.role,
            displayRole: this.resolveDisplayRole(user, user.role),
            name: this.resolveDisplayName(user, user.username),
            requiresPasswordChange: Boolean(user.firstLogin),
        });
    }

    // Stateless endpoint to verify token validity.
    async handleVerify(req, res) {
        const token = this.extractToken(req);
        const session = this.verifyToken(token);
        if (!session) {
            return res.status(401).json({ error: 'Unauthorized' });
        }
        const users = await this._loadUsers();
        const user = users.find((u) => u.username === session.username);
        const displayRole = this.resolveDisplayRole(user, session.displayRole || session.role);
        const displayName = this.resolveDisplayName(user, session.name || session.username);
        return res.json({
            valid: true,
            role: session.role,
            username: session.username,
            name: displayName,
            color: user?.color || '#888888',
            displayRole,
            requiresPasswordChange: Boolean(user?.firstLogin),
        });
    }

    // Update the current user's display color.
    async updateUserColor(req, res) {
        const token = this.extractToken(req);
        const session = this.verifyToken(token);
        if (!session) return res.status(401).json({ error: 'Unauthorized' });

        const { color } = req.body || {};
        if (!color || typeof color !== 'string' || !/^#[0-9a-fA-F]{6}$/.test(color)) {
            return res.status(400).json({ error: 'Invalid color. Must be a 6-digit hex color.' });
        }

        const users = await this._loadUsers();
        const user = users.find((u) => u.username === session.username);
        if (!user) return res.status(404).json({ error: 'User not found' });

        user.color = color;
        await this._saveUser(user.username, user);
        return res.json({ success: true, color });
    }

    // Update any user's display color (admin only).
    async updateAnyUserColor(req, res) {
        const { username } = req.params;
        if (!username || typeof username !== 'string') {
            return res.status(400).json({ error: 'Username is required' });
        }

        const { color } = req.body || {};
        if (!color || typeof color !== 'string' || !/^#[0-9a-fA-F]{6}$/.test(color)) {
            return res.status(400).json({ error: 'Invalid color. Must be a 6-digit hex color.' });
        }

        const users = await this._loadUsers();
        const user = users.find((u) => u.username.toLowerCase() === username.trim().toLowerCase());
        if (!user) return res.status(404).json({ error: 'User not found' });

        user.color = color;
        await this._saveUser(user.username, user);
        return res.json({ success: true, color });
    }

    // Accounts with a temporary password may only verify their session and change the password.
    _mustChangePassword(session) {
        const key = String(session.username || '').toLowerCase();
        return Boolean(this.userIndex.get(key)?.firstLogin);
    }

    // Express middleware guard for protected admin routes (any role).
    requireAuth(req, res, next) {
        const token = this.extractToken(req);
        const session = this.verifyToken(token);
        if (!session) {
            return res.status(401).json({ error: 'Unauthorized' });
        }
        if (this._mustChangePassword(session)) {
            return res.status(403).json({ error: 'Password change required' });
        }
        req.adminUser = {
            username: session.username,
            role: session.role,
            displayRole: session.displayRole || this.resolveDisplayRole(null, session.role),
            name: session.name || session.username,
        };
        next();
    }

    // Express middleware guard restricted to admin role only.
    requireAdmin(req, res, next) {
        const token = this.extractToken(req);
        const session = this.verifyToken(token);
        if (!session) {
            return res.status(401).json({ error: 'Unauthorized' });
        }
        if (this._mustChangePassword(session)) {
            return res.status(403).json({ error: 'Password change required' });
        }
        if (session.role !== 'admin') {
            return res.status(403).json({ error: 'Forbidden: admin access required' });
        }
        req.adminUser = {
            username: session.username,
            role: session.role,
            displayRole: session.displayRole || this.resolveDisplayRole(null, session.role),
            name: session.name || session.username,
        };
        next();
    }

    // Express middleware guard restricted to admin or operator roles (excludes tester).
    requireOperatorOrAdmin(req, res, next) {
        const token = this.extractToken(req);
        const session = this.verifyToken(token);
        if (!session) {
            return res.status(401).json({ error: 'Unauthorized' });
        }
        if (this._mustChangePassword(session)) {
            return res.status(403).json({ error: 'Password change required' });
        }
        if (session.role !== 'admin' && session.role !== 'operator') {
            return res.status(403).json({ error: 'Forbidden: operator or admin access required' });
        }
        req.adminUser = {
            username: session.username,
            role: session.role,
            displayRole: session.displayRole || this.resolveDisplayRole(null, session.role),
            name: session.name || session.username,
        };
        next();
    }

    // Update the current user's password and clear the first-login flag.
    async handleChangePassword(req, res) {
        const token = this.extractToken(req);
        const session = this.verifyToken(token);
        if (!session) return res.status(401).json({ error: 'Unauthorized' });

        const { newPassword } = req.body || {};
        if (
            typeof newPassword !== 'string' ||
            newPassword.length < 8 ||
            newPassword === LEGACY_DEFAULT_PASSWORD
        ) {
            return res.status(400).json({ error: 'New password must be at least 8 characters' });
        }

        const users = await this._loadUsers();
        const user = users.find((u) => u.username === session.username);
        if (!user) return res.status(404).json({ error: 'User not found' });

        user.password = await bcrypt.hash(newPassword, BCRYPT_ROUNDS);
        user.firstLogin = false;
        // Sign out every other session, then hand this client a fresh token.
        const now = Date.now();
        user.sessionsValidFrom = now;
        await this._saveUser(user.username, user);
        this.userIndex.set(user.username.toLowerCase(), {
            role: user.role,
            sessionsValidFrom: now,
            firstLogin: false,
        });
        const freshToken = this.tokens.issue(
            {
                username: user.username,
                role: user.role,
                displayRole: user.displayRole || null,
                name: user.name || null,
            },
            now,
        );

        return res.json({ success: true, token: freshToken });
    }

    // Return list of users (passwords omitted) for admin UI.
    async listUsers(req, res) {
        const users = await this._loadUsers();
        const safe = users.map(({ password: _pw, ...rest }) => ({
            ...rest,
            name: String(rest.name || '').trim() || rest.username,
            displayRole: rest.displayRole || rest.role || 'Operator',
        }));
        return res.json({ users: safe });
    }

    // Return usernames, colors, and display roles (any authenticated user, for assignment dropdowns).
    async listUsernames(req, res) {
        const users = await this._loadUsers();
        return res.json({
            users: users.map((u) => ({
                username: u.username,
                name: this.resolveDisplayName(u, u.username),
                color: u.color || '#888888',
                displayRole: this.resolveDisplayRole(u, u.role || 'Operator'),
            })),
        });
    }

    // Add a new user (admin only).
    async addUser(req, res) {
        const { username, role, displayRole, name } = req.body || {};
        if (!username || typeof username !== 'string' || !username.trim()) {
            return res.status(400).json({ error: 'Username is required' });
        }
        const normalizedRole = String(role || 'operator').trim();
        if (!['admin', 'operator', 'tester'].includes(normalizedRole)) {
            return res.status(400).json({ error: 'Role must be "admin", "operator", or "tester"' });
        }

        const users = await this._loadUsers();
        const exists = users.some(
            (u) => u.username.toLowerCase() === username.trim().toLowerCase(),
        );
        if (exists) {
            return res.status(409).json({ error: 'Username already exists' });
        }

        const normalizedDisplayRole = String(displayRole || '').trim();
        const normalizedName = String(name || '').trim();

        // Generate a random color for the user
        const randomColor = `#${crypto.randomBytes(3).toString('hex')}`;

        const tempPassword = temporaryPassword();
        const defaultPasswordHash = await bcrypt.hash(tempPassword, BCRYPT_ROUNDS);
        const defaultDisplayRole =
            normalizedRole === 'admin'
                ? 'Admin'
                : normalizedRole === 'operator'
                  ? 'Operator'
                  : 'Tester';
        const newUser = {
            username: username.trim(),
            name: normalizedName || username.trim(),
            password: defaultPasswordHash,
            role: normalizedRole,
            displayRole: normalizedDisplayRole || defaultDisplayRole,
            color: randomColor,
            firstLogin: true,
        };
        await this._saveUser(newUser.username, newUser);
        return res.status(201).json({ success: true, temporaryPassword: tempPassword });
    }

    // Delete a user by username (admin only, cannot delete self).
    async deleteUser(req, res) {
        const { username } = req.params;
        const session = this.verifyToken(this.extractToken(req));
        if (!username || typeof username !== 'string') {
            return res.status(400).json({ error: 'Username is required' });
        }
        if (session && session.username.toLowerCase() === username.trim().toLowerCase()) {
            return res.status(400).json({ error: 'Cannot delete your own account' });
        }

        const users = await this._loadUsers();
        const user = users.find((u) => u.username.toLowerCase() === username.trim().toLowerCase());
        if (!user) {
            return res.status(404).json({ error: 'User not found' });
        }

        await this._deleteUserDoc(user.username);
        // Tokens are stateless; the user listener drops the account from userIndex, which
        // makes verifyToken() reject every outstanding token for it on all workers.
        this.userIndex.delete(user.username.toLowerCase());
        return res.json({ success: true });
    }

    // Update a user's role (admin only, cannot demote self).
    async updateUserRole(req, res) {
        const { username } = req.params;
        const { role } = req.body || {};
        const session = this.verifyToken(this.extractToken(req));

        if (!username || typeof username !== 'string') {
            return res.status(400).json({ error: 'Username is required' });
        }
        if (!['admin', 'operator', 'tester'].includes(role)) {
            return res.status(400).json({ error: 'Role must be "admin", "operator", or "tester"' });
        }
        if (session && session.username.toLowerCase() === username.trim().toLowerCase()) {
            return res.status(400).json({ error: 'Cannot change your own role' });
        }

        const users = await this._loadUsers();
        const user = users.find((u) => u.username.toLowerCase() === username.trim().toLowerCase());
        if (!user) {
            return res.status(404).json({ error: 'User not found' });
        }

        user.role = role;
        await this._saveUser(user.username, user);
        return res.json({ success: true });
    }

    // Update a user's custom display role (admin only).
    async updateUserDisplayRole(req, res) {
        const { username } = req.params;
        const { displayRole } = req.body || {};

        if (!username || typeof username !== 'string') {
            return res.status(400).json({ error: 'Username is required' });
        }

        const normalizedDisplayRole = String(displayRole || '').trim();
        const users = await this._loadUsers();
        const user = users.find((u) => u.username.toLowerCase() === username.trim().toLowerCase());
        if (!user) {
            return res.status(404).json({ error: 'User not found' });
        }

        user.displayRole = normalizedDisplayRole || user.role || 'Operator';
        await this._saveUser(user.username, user);
        return res.json({ success: true, displayRole: user.displayRole });
    }

    // Update a user's public name used in email signatures (admin only).
    async updateUserName(req, res) {
        const { username } = req.params;
        const { name } = req.body || {};

        if (!username || typeof username !== 'string') {
            return res.status(400).json({ error: 'Username is required' });
        }

        const normalizedName = String(name || '').trim();
        const users = await this._loadUsers();
        const user = users.find((u) => u.username.toLowerCase() === username.trim().toLowerCase());
        if (!user) {
            return res.status(404).json({ error: 'User not found' });
        }

        user.name = normalizedName || user.username;
        await this._saveUser(user.username, user);
        return res.json({ success: true, name: user.name });
    }

    // Reset a user's password to the default and flag firstLogin (admin only).
    async resetUserPassword(req, res) {
        const { username } = req.params;
        if (!username || typeof username !== 'string') {
            return res.status(400).json({ error: 'Username is required' });
        }

        const users = await this._loadUsers();
        const user = users.find((u) => u.username.toLowerCase() === username.trim().toLowerCase());
        if (!user) {
            return res.status(404).json({ error: 'User not found' });
        }

        const tempPassword = temporaryPassword();
        user.password = await bcrypt.hash(tempPassword, BCRYPT_ROUNDS);
        user.firstLogin = true;
        user.sessionsValidFrom = Date.now();
        await this._saveUser(user.username, user);
        return res.json({ success: true, temporaryPassword: tempPassword });
    }

    // Assign or unassign a message to a specific admin user.
    async handleAssignMessage(req, res) {
        const id = String(req?.params?.id || '').trim();
        if (!id) {
            return res.status(400).json({ error: 'Message id required' });
        }

        const { assignedTo } = req.body || {};
        const normalizedAssignee = String(assignedTo || '').trim() || null;

        if (normalizedAssignee) {
            const users = await this._loadUsers();
            const exists = users.some(
                (u) => u.username.toLowerCase() === normalizedAssignee.toLowerCase(),
            );
            if (!exists) {
                return res.status(404).json({ error: 'User not found' });
            }
        }

        const updated = await this.contactApi.assignMessage(id, normalizedAssignee);
        if (!updated) {
            return res.status(404).json({ error: 'Message not found' });
        }

        return res.json({ success: true });
    }

    // Mark or unmark a message as done (admin or assigned user only).
    async handleMarkMessageDone(req, res) {
        const id = String(req?.params?.id || '').trim();
        if (!id) {
            return res.status(400).json({ error: 'Message id required' });
        }

        const { done } = req.body || {};
        const isDone = Boolean(done);
        const { username, role } = req.adminUser;

        const messages = await this.contactApi.getMessages();
        const message = messages.find((m) => m.id === id);
        if (!message) {
            return res.status(404).json({ error: 'Message not found' });
        }

        if (role !== 'admin' && message.assignedTo !== username) {
            return res.status(403).json({ error: 'Not authorized to mark this message done' });
        }

        const updated = await this.contactApi.markMessageDone(id, isDone);
        if (!updated) {
            return res.status(404).json({ error: 'Message not found' });
        }

        return res.json({ success: true });
    }

    // Reply to a contact message on behalf of the current admin/operator user.
    async handleReplyMessage(req, res) {
        const id = String(req?.params?.id || '').trim();
        const replyText = typeof req.body?.replyText === 'string' ? req.body.replyText.trim() : '';
        const email = typeof req.body?.email === 'string' ? req.body.email.trim() : '';
        const subject = typeof req.body?.subject === 'string' ? req.body.subject.trim() : '';

        if (!id) {
            return res.status(400).json({ error: 'Message id required' });
        }
        if (
            !replyText.trim() ||
            replyText.length > 10_000 ||
            !subject.trim() ||
            subject.length > 200 ||
            /[\r\n]/.test(subject) ||
            !isValidEmail(email)
        ) {
            return res.status(400).json({ error: 'A valid recipient, subject, and message are required.' });
        }

        const { username, role, name } = req.adminUser;
        const users = await this._loadUsers();
        const sender = users.find((user) => user.username === username);
        const senderDisplayRole = this.resolveDisplayRole(sender, role);
        const senderName = this.resolveDisplayName(sender, name || username);

        const messages = await this.contactApi.getMessages();
        const message = messages.find((m) => m.id === id);
        if (!message) {
            return res.status(404).json({ error: 'Message not found' });
        }
        if (role !== 'admin' && message.assignedTo !== username) {
            return res.status(403).json({ error: 'Not authorized to reply to this message' });
        }

        const success = await this.contactApi.sendReplyEmail({
            message,
            subject,
            email,
            replyText,
            senderUsername: username,
            senderName,
            senderRole: role,
            senderDisplayRole,
        });

        if (!success) {
            return res.status(500).json({ error: 'Failed to send reply email' });
        }

        let replyRecorded = false;
        try {
            replyRecorded = await this.contactApi.addReplyToMessage(id, {
                username,
                name: senderName,
                role,
                displayRole: senderDisplayRole,
                message: replyText,
            });
        } catch (error) {
            console.error('[admin] reply sent but failed to record message:', error);
        }

        return res.json({ success: true, replyRecorded });
    }

    async handleSendAdminEmail(req, res) {
        const email = typeof req.body?.email === 'string' ? req.body.email.trim() : '';
        const subject = typeof req.body?.subject === 'string' ? req.body.subject.trim() : '';
        const message = typeof req.body?.message === 'string' ? req.body.message.trim() : '';

        if (
            !isValidEmail(email) ||
            !subject ||
            subject.length > 200 ||
            /[\r\n]/.test(subject) ||
            !message ||
            message.length > 10_000
        ) {
            return res.status(400).json({
                error: 'Provide one valid recipient, a subject (max 200 characters), and a message (max 10,000 characters).',
            });
        }

        const { username, role, name } = req.adminUser;
        const senderName = this.resolveDisplayName(req.adminUser, name || username);
        const senderDisplayRole = this.resolveDisplayRole(req.adminUser, role);
        const sent = await this.contactApi.sendAdminEmail({
            email,
            subject,
            message,
            senderUsername: username,
            senderName,
            senderDisplayRole,
        });

        if (!sent) {
            return res.status(500).json({ error: 'Failed to send email. Please try again later.' });
        }

        return res.json({ success: true });
    }

    // Return moderation data for admin UI.
    async getAdminMessages(req, res) {
        const messages = await this.contactApi.getMessages();
        const bans = this.contactApi.getBans();
        return res.json({ messages, bans });
    }

    async getAdminOverview(req, res) {
        const session = req.adminUser;
        const users = await this._loadUsers();
        const currentUser = users.find((user) => user.username === session.username) || {
            username: session.username,
            role: session.role,
            displayRole: this.resolveDisplayRole(null, session.role),
            name: session.name || session.username,
        };
        const messages = await this.contactApi.getMessages();
        const bans = this.contactApi.getBans();
        const pendingMessages = messages.filter((message) => message.status !== 'done').length;
        const unconfirmedMessages = messages.filter((message) => !message.confirmed).length;
        const pendingAppeals = [...(bans.emails || []), ...(bans.ips || [])].filter(
            (entry) => entry?.appeal_pending,
        ).length;

        return res.json({
            currentUser: {
                username: session.username,
                role: session.role,
                name: this.resolveDisplayName(currentUser, session.username),
                color: currentUser.color || '#888888',
                displayRole: this.resolveDisplayRole(currentUser, session.role),
            },
            users: users.map((user) => ({
                username: user.username,
                name: this.resolveDisplayName(user, user.username),
                role: user.role,
                color: user.color || '#888888',
                displayRole: this.resolveDisplayRole(user, user.role || 'Operator'),
            })),
            messages,
            bans,
            counts: {
                totalMessages: messages.length,
                pendingMessages,
                unconfirmedMessages,
                pendingAppeals,
            },
            warnings: {
                hasUnconfirmedMessages: unconfirmedMessages > 0,
                hasPendingAppeals: pendingAppeals > 0,
            },
        });
    }

    // Delete one queued/confirmed message by ID.
    async deleteAdminMessage(req, res) {
        const id = String(req?.params?.id || '').trim();
        if (!id) {
            return res.status(400).json({ error: 'Message id required' });
        }

        const removed = await this.contactApi.removeMessage(id);
        if (!removed) {
            return res.status(404).json({ error: 'Message not found' });
        }

        return res.json({ success: true });
    }

    // Return only ban-list payload.
    getAdminBans(req, res) {
        return res.json({ bans: this.contactApi.getBans() });
    }

    // Add a new ban entry.
    addAdminBan(req, res) {
        const { type, value, reason } = req.body || {};
        const session = this.verifyToken(this.extractToken(req));
        const user = session?.username || 'unknown';
        const added = this.contactApi.addBan({ type, value, user, reason });

        if (!added) {
            return res.status(400).json({ error: 'Invalid ban payload' });
        }

        return res.json({ success: true, bans: this.contactApi.getBans() });
    }

    // Remove an existing ban entry.
    removeAdminBan(req, res) {
        const { type, value } = req.body || {};
        const removed = this.contactApi.removeBan({ type, value });

        if (!removed) {
            return res.status(404).json({ error: 'Ban entry not found' });
        }

        return res.json({ success: true, bans: this.contactApi.getBans() });
    }

    // Resolve pending appeals; optionally unban.
    resolveAdminAppeal(req, res) {
        const { type, value, unban, reason } = req.body || {};
        const unbanRequested = Boolean(unban);
        const resolutionReason = String(reason || '').trim();
        const resolved = this.contactApi.resolveAppeal({
            type,
            value,
            unban: unbanRequested,
            reason: resolutionReason,
        });

        if (!resolved?.success) {
            return res.status(404).json({ error: 'Appeal entry not found' });
        }

        this.contactApi
            .sendAppealDecisionEmail({
                appeal: resolved.appeal,
                type: resolved.type,
                value: resolved.value,
                unban: resolved.unban,
                reason: resolved.reason,
                banReason: resolved.banReason,
            })
            .catch((error) => {
                console.error('Failed to send appeal decision email:', error);
            });

        return res.json({ success: true, bans: this.contactApi.getBans() });
    }

    // Read per-task completion history from Firestore.
    async _loadTaskCompletions() {
        const snapshot = await this.db.collection('taskCompletions').get();
        const completions = {};
        for (const doc of snapshot.docs) {
            completions[doc.id] = doc.data().entries || [];
        }
        return completions;
    }

    // Persist a single task's completion entries to Firestore.
    async _saveTaskCompletion(taskId, entries) {
        await this.db.collection('taskCompletions').doc(taskId).set({ entries });
    }

    // Evaluate whether a task's data condition is currently satisfied.
    async _evaluateCondition(condition) {
        if (!condition) return true;
        const messages = await this.contactApi.getMessages();
        const confirmedMessages = messages.filter((m) => m.confirmed);
        switch (condition) {
            case 'hasPendingMessages':
                return confirmedMessages.some((m) => m.status !== 'done');
            case 'hasMessages':
                return confirmedMessages.length > 0;
            case 'hasBans': {
                const bans = this.contactApi.getBans();
                return bans.emails.length > 0 || bans.ips.length > 0;
            }
            default:
                return true;
        }
    }

    // Return task definitions from Firestore, enriched with live applicability.
    async handleGetTasks(req, res) {
        try {
            const snapshot = await this.db.collection('tasks').get();
            const tasks = snapshot.docs.map((doc) => doc.data());
            const enriched = await Promise.all(
                tasks.map(async (task) => ({
                    ...task,
                    applicable: await this._evaluateCondition(task.condition),
                })),
            );
            return res.json({ tasks: enriched });
        } catch (err) {
            console.error('Failed to load tasks:', err);
            return res.status(500).json({ error: 'Failed to load tasks.' });
        }
    }

    // Return all completion history for all tasks.
    async handleGetTaskCompletions(req, res) {
        const completions = await this._loadTaskCompletions();
        return res.json({ completions });
    }

    // Record a task completion for the authenticated user.
    async handleMarkTaskDone(req, res) {
        const taskId = String(req?.params?.taskId || '').trim();
        if (!taskId) return res.status(400).json({ error: 'Missing task ID.' });

        const { username } = req.adminUser;
        const completions = await this._loadTaskCompletions();
        if (!Array.isArray(completions[taskId])) completions[taskId] = [];
        completions[taskId].unshift({ username, completedAt: new Date().toISOString() });
        // Keep at most 100 entries per task to prevent unbounded growth.
        if (completions[taskId].length > 100)
            completions[taskId] = completions[taskId].slice(0, 100);
        await this._saveTaskCompletion(taskId, completions[taskId]);
        return res.json({ success: true });
    }
}

function isValidEmail(email) {
    return (
        typeof email === 'string' &&
        email.length <= 254 &&
        /^[^\s@,;<>]+@[^\s@,;<>]+\.[^\s@,;<>]+$/.test(email)
    );
}
