import fs from 'fs';
import { SECRET_DIR, BANS_FILE } from '../../lib/config.js';
import path from 'path';

import crypto from 'crypto';
import nodemailer from 'nodemailer';
import { RecaptchaEnterpriseServiceClient } from '@google-cloud/recaptcha-enterprise';
import { fileURLToPath } from 'url';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

function escapeEmailHtml(value) {
    return String(value)
        .replace(/&/g, '&amp;')
        .replace(/</g, '&lt;')
        .replace(/>/g, '&gt;')
        .replace(/"/g, '&quot;')
        .replace(/'/g, '&#39;');
}

/** The CAPTCHA provider answered and the answer was "no" (as opposed to being unreachable or unconfigured). */
export class RecaptchaRejected extends Error {}

export default class ContactApi {
    constructor(_db) {
        this.password = process.env.CONTACT_API_PASSWORD || '';
        this.projectID = process.env.RECAPTCHA_PROJECT_ID || '';
        this.recaptchaKey = process.env.RECAPTCHA_SITE_KEY || '';
        this.recaptchaAction = process.env.RECAPTCHA_ACTION || '';
        this.bansPath = BANS_FILE;
        this.unconfirmedTtlMs = 60 * 60 * 1000;
        this.db = _db;
    }

    // Accept boolean-like frontend flags.
    parseBooleanFlag(value) {
        if (typeof value === 'boolean') {
            return value;
        }

        const normalized = String(value || '')
            .trim()
            .toLowerCase();

        return ['1', 'true', 'yes', 'on'].includes(normalized);
    }

    // Normalize emails for stable comparisons and storage.
    normalizeEmail(email) {
        return String(email || '')
            .trim()
            .toLowerCase();
    }

    // Normalize values based on ban type.
    normalizeBanValue(type, value) {
        if (type === 'email') {
            return this.normalizeEmail(value);
        }

        if (type === 'ip') {
            return String(value || '')
                .trim()
                .toLowerCase();
        }

        return '';
    }

    // Read bans JSON with safe fallback shape. Cached per file mtime so every worker sees
    // changes made by another worker without re-parsing the file on each contact request.
    readBansFile() {
        const empty = () => ({ emails: [], ips: [] });
        let mtimeMs;
        try {
            mtimeMs = fs.statSync(this.bansPath).mtimeMs;
        } catch {
            return empty();
        }
        if (this._bansCache?.mtimeMs === mtimeMs) return structuredClone(this._bansCache.value);
        try {
            const parsed = JSON.parse(fs.readFileSync(this.bansPath, 'utf8'));
            const value = {
                emails: Array.isArray(parsed?.emails) ? parsed.emails : [],
                ips: Array.isArray(parsed?.ips) ? parsed.ips : [],
            };
            this._bansCache = { mtimeMs, value };
            return structuredClone(value);
        } catch {
            return empty();
        }
    }

    // Persist atomically (tmp + rename): concurrent workers can never observe or leave a
    // half-written file. (Read-modify-write races between workers remain possible but the
    // window is tiny and writes are admin-only; moving bans to Firestore is a follow-up.)
    writeBansFile(bans) {
        const tmp = `${this.bansPath}.${process.pid}.tmp`;
        fs.writeFileSync(tmp, JSON.stringify(bans, null, 2), 'utf8');
        fs.renameSync(tmp, this.bansPath);
        this._bansCache = null;
    }

    // Public accessor used by admin endpoints.
    getBans() {
        return this.readBansFile();
    }

    // Check whether sender is blocked by email or hashed IP.
    isBanned({ email, secIp }) {
        // All ...@cubingtools.de emails are automatically banned to prevent abuse from users of the site.
        if (
            String(email || '')
                .toLowerCase()
                .endsWith('@cubingtools.de')
        ) {
            return true;
        }

        const bans = this.readBansFile();
        const normalizedEmail = this.normalizeEmail(email);
        const normalizedIp = this.normalizeBanValue('ip', secIp);

        const emailHit = bans.emails.some((entry) => entry?.value === normalizedEmail);
        const ipHit = bans.ips.some((entry) => entry?.value === normalizedIp);

        return emailHit || ipHit;
    }

    // Add email/IP ban entry if not already present.
    addBan({ type, value, user, reason }) {
        const normalizedType = String(type || '')
            .trim()
            .toLowerCase();
        const normalizedValue = this.normalizeBanValue(normalizedType, value);

        if (!normalizedValue || !['email', 'ip'].includes(normalizedType)) {
            return false;
        }

        const key = normalizedType === 'email' ? 'emails' : 'ips';
        const bans = this.readBansFile();

        const exists = bans[key].some((entry) => entry?.value === normalizedValue);
        if (exists) {
            return true;
        }

        bans[key].push({
            value: normalizedValue,
            reason: String(reason || '').trim(),
            user: String(user || '').trim(),
            createdAt: new Date().toISOString(),
        });

        this.writeBansFile(bans);
        return true;
    }

    // Remove email/IP ban entry.
    removeBan({ type, value }) {
        const normalizedType = String(type || '')
            .trim()
            .toLowerCase();
        const normalizedValue = this.normalizeBanValue(normalizedType, value);

        if (!normalizedValue || !['email', 'ip'].includes(normalizedType)) {
            return false;
        }

        const key = normalizedType === 'email' ? 'emails' : 'ips';
        const bans = this.readBansFile();
        const index = bans[key].findIndex((entry) => entry?.value === normalizedValue);

        if (index === -1) {
            return false;
        }

        bans[key].splice(index, 1);
        this.writeBansFile(bans);
        return true;
    }

    // Resolve an appeal and optionally remove the original ban.
    resolveAppeal({ type, value, unban = false, reason = '' }) {
        const normalizedType = String(type || '')
            .trim()
            .toLowerCase();
        const normalizedValue = this.normalizeBanValue(normalizedType, value);
        const normalizedReason = String(reason || '').trim();

        if (!normalizedValue || !['email', 'ip'].includes(normalizedType)) {
            return { success: false };
        }

        const key = normalizedType === 'email' ? 'emails' : 'ips';
        const bans = this.readBansFile();
        const index = bans[key].findIndex((entry) => entry?.value === normalizedValue);

        if (index === -1) {
            return { success: false };
        }

        const current = bans[key][index] || {};
        if (!current.appeal_pending && !current.appeal) {
            return { success: false };
        }

        const appeal = current.appeal ? { ...current.appeal } : null;
        const banReason = String(current.reason || '').trim();

        if (unban) {
            bans[key].splice(index, 1);
        } else {
            const updated = { ...current, appeal_pending: false };
            delete updated.appeal;
            bans[key][index] = updated;
        }

        this.writeBansFile(bans);
        return {
            success: true,
            appeal,
            type: normalizedType,
            value: normalizedValue,
            unban: Boolean(unban),
            reason: normalizedReason,
            banReason,
        };
    }

    // Entry point for contact and confirmation endpoints.
    async handleRequest(req, res) {
        const {
            name,
            email,
            tool,
            message,
            visits,
            'g-recaptcha-response': recaptchaResponse,
            recaptchaToken,
            isAppeal,
        } = req.body || {};

        const { id } = req.query;

        // Reject objects/arrays where text is expected: coercing them can throw.
        const textFields = [name, email, tool, message, recaptchaResponse, recaptchaToken];
        if (!id && textFields.some((v) => v != null && typeof v !== 'string')) {
            return res.status(400).json({ success: false, error: 'Invalid field type' });
        }

        const appealRequested = this.parseBooleanFlag(isAppeal);

        if (id) {
            const valid = await this.validateConfirmationLink(id);
            if (valid) {
                return res.redirect(302, '/contact?status=confirmed');
            } else {
                return res.redirect(302, '/contact?status=invalid');
            }
        }

        const token = recaptchaResponse || recaptchaToken;
        const visitsCount = Number.isFinite(Number.parseInt(visits, 10))
            ? Number.parseInt(visits, 10)
            : null;

        if (!name || !email || !message || !token) {
            return res.status(400).json({ success: false, error: 'Missing required fields' });
        }

        // Field length limits to prevent oversized payloads being stored.
        if (
            String(name).length > 100 ||
            String(email).length > 320 ||
            String(message).length > 5000 ||
            (tool && String(tool).length > 100)
        ) {
            return res.status(400).json({
                success: false,
                error: 'One or more fields exceed the maximum allowed length',
            });
        }

        if (!isValidEmail(String(email))) {
            return res.status(400).json({ success: false, error: 'Invalid email address' });
        }

        const sec_ip = sha256Hash(req.ip || 'unknown');
        const senderIsBanned = this.isBanned({ email, secIp: sec_ip });

        if (senderIsBanned && !appealRequested) {
            return res.status(403).json({ success: false, error: 'Sender is banned' });
        }

        // Verify reCAPTCHA token
        this.createAssessment({ token })
            .then((score) => {
                // If score is null (due to missing credentials), allow through with warning
                if (score === null) {
                    console.warn(
                        'reCAPTCHA verification skipped (credentials not available). Message allowed through.',
                    );

                    if (appealRequested) {
                        const requestHost = req?.get?.('host') || '';
                        const appealResult = this.handleAppeals(
                            sec_ip,
                            name,
                            email,
                            tool,
                            message,
                            null,
                            requestHost,
                        );

                        if (!appealResult.success) {
                            return res
                                .status(400)
                                .json({ success: false, error: 'User is not banned.' });
                        }

                        if (appealResult.alreadyPending) {
                            return res.status(409).json({
                                success: false,
                                error: 'An appeal is already pending for this ban.',
                            });
                        }
                    }

                    return res.json({ success: true });
                }

                if (score && parseFloat(score) >= 0.5) {
                    const requestHost = req?.get?.('host') || '';

                    // Check if the message is an appeal
                    if (appealRequested) {
                        const appealResult = this.handleAppeals(
                            sec_ip,
                            name,
                            email,
                            tool,
                            message,
                            score,
                            requestHost,
                        );

                        if (!appealResult.success) {
                            return res
                                .status(400)
                                .json({ success: false, error: 'User is not banned.' });
                        }

                        if (appealResult.alreadyPending) {
                            return res.status(409).json({
                                success: false,
                                error: 'An appeal is already pending for this ban.',
                            });
                        }
                    } else {
                        this.sendConfirmationEmail({
                            sec_ip,
                            name,
                            email,
                            tool,
                            message,
                            visits: visitsCount,
                            recaptcha_score: score,
                            requestHost,
                        }).catch((error) => {
                            console.error('Failed to send confirmation email:', error);
                        });
                    }
                    return res.json({ success: true });
                } else {
                    return res
                        .status(400)
                        .json({ success: false, error: 'reCAPTCHA verification failed' });
                }
            })
            .catch((error) => {
                if (error instanceof RecaptchaRejected) {
                    console.warn(`reCAPTCHA rejected the submission (${error.message})`);
                    return res.status(400).json({ success: false, error: 'reCAPTCHA verification failed' });
                }
                console.error('Error verifying reCAPTCHA:', error);
                // Graceful degradation: allow submission if verification fails
                console.warn('Allowing submission due to reCAPTCHA verification error');

                if (appealRequested) {
                    const requestHost = req?.get?.('host') || '';
                    const appealResult = this.handleAppeals(
                        sec_ip,
                        name,
                        email,
                        tool,
                        message,
                        null,
                        requestHost,
                    );

                    if (!appealResult.success) {
                        return res
                            .status(400)
                            .json({ success: false, error: 'User is not banned.' });
                    }

                    if (appealResult.alreadyPending) {
                        return res.status(409).json({
                            success: false,
                            error: 'An appeal is already pending for this ban.',
                        });
                    }
                }

                return res.json({ success: true });
            });
    }

    /**
     * Create an assessment to analyze the risk of a UI action.
     *
     * projectID: Your Google Cloud Project ID.
     * recaptchaSiteKey: The reCAPTCHA key associated with the site/app
     * token: The generated token obtained from the client.
     * recaptchaAction: Action name corresponding to the token.
     */
    async createAssessment({
        projectID = this.projectID,
        recaptchaKey = this.recaptchaKey,
        token = 'action-token',
        recaptchaAction = this.recaptchaAction,
    }) {
        // This used to look in backend/API/secret (a directory that does not exist), so file credentials were
        // never found and every submission silently skipped CAPTCHA verification.
        const serviceAccountPath = ['firebase-service-account.json', 'service-account.json']
            .map((name) => path.join(SECRET_DIR, name))
            .find((file) => fs.existsSync(file));
        const hasEnvCredentials = Boolean(process.env.GOOGLE_APPLICATION_CREDENTIALS);
        const hasFileCredentials = Boolean(serviceAccountPath);

        if (!hasEnvCredentials && !hasFileCredentials) {
            console.warn(
                'reCAPTCHA Enterprise credentials not configured. Set GOOGLE_APPLICATION_CREDENTIALS or provide backend/secret/service-account.json.',
            );
            return null;
        }

        try {
            const clientOptions = hasEnvCredentials ? {} : { keyFilename: serviceAccountPath };
            const client = new RecaptchaEnterpriseServiceClient(clientOptions);
            const projectPath = client.projectPath(projectID);

            // Build the assessment request.
            const request = {
                assessment: {
                    event: {
                        token: token,
                        siteKey: recaptchaKey,
                    },
                },
                parent: projectPath,
            };

            const [response] = await client.createAssessment(request);

            // Check if the token is valid.
            if (!response.tokenProperties.valid) {
                // null means "verification not configured" and lets the message through, so a rejected
                // token must NOT return null (a bot could send token="x" and pass).
                throw new RecaptchaRejected(`token invalid: ${response.tokenProperties.invalidReason}`);
            }

            // Check if the expected action was executed.
            // The `action` property is set by user client in the grecaptcha.enterprise.execute() method.
            if (response.tokenProperties.action === recaptchaAction) {
                // Get the risk score and the reason(s).
                // For more information on interpreting the assessment, see:
                // https://cloud.google.com/recaptcha/docs/interpret-assessment
                console.log(`The reCAPTCHA score is: ${response.riskAnalysis.score}`);
                response.riskAnalysis.reasons.forEach((reason) => {
                    console.log(reason);
                });

                return response.riskAnalysis.score;
            } else {
                throw new RecaptchaRejected('action mismatch');
            }
        } catch (error) {
            // Check if this is a credentials error
            if (error.message && error.message.includes('Could not load the default credentials')) {
                console.warn(
                    'reCAPTCHA Enterprise credentials not configured. Set GOOGLE_APPLICATION_CREDENTIALS or provide backend/secret/service-account.json.',
                    error.message,
                );
                return null; // Signal that verification should be skipped
            }
            // Re-throw other errors
            throw error;
        }
    }

    // Save pending confirmation payload to Firestore.
    async saveMessage({ id, sec_ip, name, email, tool, message, visits, recaptcha_score }) {
        await this.pruneExpiredUnconfirmedMails();

        const doc = {
            id,
            secured_ip: sec_ip,
            name,
            email,
            tool,
            message,
            visits,
            timestamp: new Date().toISOString(),
            recaptcha_score: recaptcha_score,
            confirmed: false,
        };

        await this.db.collection('messages').doc(id).set(doc);
    }

    // Read all messages from Firestore.
    async readMessages() {
        const snapshot = await this.db.collection('messages').get();
        return snapshot.docs.map((doc) => doc.data());
    }

    // Drop unconfirmed messages older than TTL from Firestore.
    async pruneExpiredUnconfirmedMails() {
        const cutoff = Date.now() - this.unconfirmedTtlMs;
        const snapshot = await this.db.collection('messages').where('confirmed', '==', false).get();

        const batch = this.db.batch();
        let changed = false;

        for (const doc of snapshot.docs) {
            const data = doc.data();
            const timestampMs = Date.parse(data?.timestamp || '');
            if (!Number.isNaN(timestampMs) && timestampMs < cutoff) {
                batch.delete(doc.ref);
                changed = true;
            }
        }

        if (changed) {
            await batch.commit();
        }

        return { changed };
    }

    // Attach appeal metadata to matching ban entries.
    handleAppeals(sec_ip, name, email, tool, message, recaptcha_score, requestHost) {
        // Check if IP or Email is banned
        if (this.isBanned({ email, secIp: sec_ip })) {
            const bans = this.readBansFile();
            const normalizedEmail = this.normalizeEmail(email);
            const normalizedIp = this.normalizeBanValue('ip', sec_ip);

            const appealRecord = {
                requestedAt: new Date().toISOString(),
                name: String(name || '').trim(),
                email: normalizedEmail,
                tool: String(tool || '').trim() || 'other',
                message: String(message || '').trim(),
                recaptcha_score: recaptcha_score,
                requestHost: String(requestHost || '').trim(),
            };

            let updated = false;
            let alreadyPending = false;

            bans.emails = bans.emails.map((entry) => {
                if (entry.value === normalizedEmail) {
                    if (entry.appeal_pending) {
                        alreadyPending = true;
                        return entry;
                    }

                    updated = true;
                    return {
                        ...entry,
                        appeal_pending: true,
                        appeal: appealRecord,
                    };
                }
                return entry;
            });

            bans.ips = bans.ips.map((entry) => {
                if (entry.value === normalizedIp) {
                    if (entry.appeal_pending) {
                        alreadyPending = true;
                        return entry;
                    }

                    updated = true;
                    return {
                        ...entry,
                        appeal_pending: true,
                        appeal: appealRecord,
                    };
                }
                return entry;
            });

            if (updated) {
                this.writeBansFile(bans);
            }

            return { success: updated || alreadyPending, alreadyPending };
        } else {
            // Appeal attempted by someone who is not banned
            return { success: false, alreadyPending: false };
        }
    }

    // Send double opt-in confirmation email and queue pending message.
    async sendConfirmationEmail({
        sec_ip,
        name,
        email,
        tool,
        message,
        visits,
        recaptcha_score,
        requestHost,
    }) {
        const escapeHtml = (str) =>
            String(str)
                .replace(/&/g, '&amp;')
                .replace(/</g, '&lt;')
                .replace(/>/g, '&gt;')
                .replace(/"/g, '&quot;')
                .replace(/'/g, '&#39;');

        const id = crypto.randomBytes(16).toString('hex');
        await this.saveMessage({
            id,
            sec_ip,
            name,
            email,
            tool,
            message,
            visits,
            recaptcha_score,
            confirmed: false,
        });

        const safeName = escapeHtml(name);
        const safeTool = escapeHtml(tool);
        const safeMessage = escapeHtml(message);

        const transporter = nodemailer.createTransport({
            host: process.env.EMAIL_HOST,
            port: 587,
            secure: false,
            auth: {
                user: process.env.EMAIL_USER,
                pass: process.env.EMAIL_PASSWORD,
            },
        });

        try {
            let hostname = String(requestHost || '');
            hostname =
                hostname.includes(':8001') || hostname.includes('beta.cubingtools.de')
                    ? 'beta.cubingtools.de'
                    : 'cubingtools.de';
            const confirmationLink = `<a href="https://${hostname}/contact/confirm?id=${id}">Confirm your message</a>`;

            const templatePath = path.join(__dirname, '..', 'mail', 'confirm.html');
            const htmlContent = fs
                .readFileSync(templatePath, 'utf8')
                .replace(/\$\{safeName\}/g, safeName)
                .replace(/\$\{confirmationLink\}/g, confirmationLink)
                .replace(/\$\{safeTool\}/g, safeTool || 'Other')
                .replace(/\$\{safeMessage\}/g, safeMessage);

            // Strip control characters before inserting into email headers.
            const headerName = name.replace(/[\r\n\0]/g, '');
            const headerEmail = String(email || '').replace(/[\r\n\0]/g, '');

            const info = await transporter.sendMail({
                from: `CubingTools.de <${process.env.EMAIL_USER}>`,
                // Object form: the name can never be parsed as extra recipients.
                to: { name: headerName, address: headerEmail },
                subject: 'Confirmation of your message to CubingTools',
                html: htmlContent,
            });
        } catch (error) {
            console.error('Failed to send confirmation email:', error);
        }
    }

    // Forward a confirmed contact message to the destination inbox.
    async sendMail(mail) {
        const escapeHtml = (str) =>
            String(str)
                .replace(/&/g, '&amp;')
                .replace(/</g, '&lt;')
                .replace(/>/g, '&gt;')
                .replace(/"/g, '&quot;')
                .replace(/'/g, '&#39;');

        const safeName = escapeHtml(mail.name);
        const safeEmail = escapeHtml(mail.email);
        const safeTool = escapeHtml(mail.tool);
        const safeMessage = escapeHtml(mail.message);
        const safeVisits =
            mail.visits != null && Number.isFinite(Number.parseInt(mail.visits, 10))
                ? escapeHtml(Number.parseInt(mail.visits, 10).toString())
                : 'N/A';
        const safeRecaptchaScore =
            mail.recaptcha_score != null ? escapeHtml(mail.recaptcha_score.toString()) : 'N/A';

        const transporter = nodemailer.createTransport({
            host: process.env.EMAIL_HOST,
            port: 587,
            secure: false,
            auth: {
                user: process.env.EMAIL_USER,
                pass: process.env.EMAIL_PASSWORD,
            },
        });

        try {
            const templatePath = path.join(__dirname, '..', 'mail', 'mail.html');
            const htmlContent = fs
                .readFileSync(templatePath, 'utf8')
                .replace(/\$\{safeAuthor\}/g, safeName)
                .replace(/\$\{safeEmail\}/g, safeEmail)
                .replace(/\$\{safeTool\}/g, safeTool || 'Other')
                .replace(/\$\{safeMessage\}/g, safeMessage)
                .replace(/\$\{safeVisits\}/g, safeVisits)
                .replace(/\$\{recaptchaScore\}/g, safeRecaptchaScore);

            // Strip control characters before inserting into email headers.
            const headerReplyName = String(mail.name || '').replace(/[\r\n\0]/g, '');
            const headerReplyEmail = String(mail.email || '').replace(/[\r\n\0]/g, '');

            const info = await transporter.sendMail({
                from: `CubingTools.de <${process.env.EMAIL_USER}>`,
                replyTo: { name: headerReplyName, address: headerReplyEmail },
                to: `Sebastian <${process.env.EMAIL_RECEIVER}>`,
                subject: 'New contact message from CubingTools.de',
                html: htmlContent,
            });
        } catch (error) {
            console.error('Failed to send message email:', error);
        }
    }

    // Notify requester when an appeal has been approved or denied.
    async sendAppealDecisionEmail({ appeal, type, value, unban, reason, banReason }) {
        const recipientEmail = this.normalizeEmail(
            appeal?.email || (type === 'email' ? value : ''),
        );
        if (!recipientEmail) {
            return;
        }

        const escapeHtml = (str) =>
            String(str)
                .replace(/&/g, '&amp;')
                .replace(/</g, '&lt;')
                .replace(/>/g, '&gt;')
                .replace(/\"/g, '&quot;')
                .replace(/'/g, '&#39;');

        const safeName = escapeHtml(String(appeal?.name || 'there').trim() || 'there');
        const safeTool = escapeHtml(String(appeal?.tool || 'Other').trim() || 'Other');
        const safeAppealMessage = escapeHtml(
            String(appeal?.message || '').trim() || 'No message provided.',
        );
        const safeAppealType = escapeHtml(type === 'ip' ? 'IP hash' : 'Email');
        const safeAppealValue = escapeHtml(String(value || '').trim() || 'N/A');
        const deniedReason =
            String(reason || '').trim() || String(banReason || '').trim() || 'No reason provided.';
        const safeDeniedReason = escapeHtml(deniedReason);

        const isApproved = Boolean(unban);
        const safeStatusLabel = isApproved ? 'Appeal approved' : 'Appeal denied';
        const safeHeadline = isApproved
            ? 'Your contact ban has been lifted.'
            : 'Your contact ban remains active.';
        const safeBodyMessage = isApproved
            ? 'We reviewed your appeal and decided to remove the ban. You can use the contact form again.'
            : 'We reviewed your appeal and decided to keep the ban in place. This decision is final. You can no longer appeal this ban.';
        const reasonBlock = isApproved
            ? ''
            : ` <tr>
                    <td style="padding:16px 24px;">
                        <span style="font-size:11px;font-weight:600;color:#A1A1AA;text-transform:uppercase;letter-spacing:0.08em;">Reason</span><br>
                        <span style="font-size:16px;color:#F4F4F5;line-height:1.7;white-space:pre-wrap;margin-top:6px;display:inline-block;">${safeDeniedReason}</span>
                    </td>
                </tr>`;

        const transporter = nodemailer.createTransport({
            host: process.env.EMAIL_HOST,
            port: 587,
            secure: false,
            auth: {
                user: process.env.EMAIL_USER,
                pass: process.env.EMAIL_PASSWORD,
            },
        });

        try {
            const templatePath = path.join(__dirname, '..', 'mail', 'appeal.html');
            const htmlContent = fs
                .readFileSync(templatePath, 'utf8')
                .replace(/\$\{safeName\}/g, safeName)
                .replace(/\$\{safeStatusLabel\}/g, safeStatusLabel)
                .replace(/\$\{safeHeadline\}/g, safeHeadline)
                .replace(/\$\{safeBodyMessage\}/g, safeBodyMessage)
                .replace(/\$\{safeTool\}/g, safeTool)
                .replace(/\$\{safeAppealType\}/g, safeAppealType)
                .replace(/\$\{safeAppealValue\}/g, safeAppealValue)
                .replace(/\$\{safeAppealMessage\}/g, safeAppealMessage)
                .replace(/\$\{reasonBlock\}/g, reasonBlock);

            await transporter.sendMail({
                from: `CubingTools.de <${process.env.EMAIL_USER}>`,
                to: recipientEmail,
                subject: isApproved
                    ? 'Your CubingTools appeal was approved'
                    : 'Your CubingTools appeal was denied',
                html: htmlContent,
            });
        } catch (error) {
            console.error('Failed to send appeal decision email:', error);
        }
    }

    createAdminMailTransporter() {
        return nodemailer.createTransport({
            host: process.env.EMAIL_HOST,
            port: 587,
            secure: false,
            auth: {
                user: process.env.EMAIL_USER,
                pass: process.env.EMAIL_PASSWORD,
            },
        });
    }

    // Send a one-off email to one recipient on behalf of an admin.
    async sendAdminEmail({ email, subject, message, senderUsername, senderName, senderDisplayRole }) {
        const safeMessage = escapeEmailHtml(message).replace(/\r?\n/g, '<br>');
        const safeSenderName = escapeEmailHtml(senderName || senderUsername || 'Admin');
        const safeSenderRole = escapeEmailHtml(senderDisplayRole || 'Admin');
        const safeSenderUsername = escapeEmailHtml(senderUsername || 'admin');
        const text = `${String(message).trim()}\n\nBest regards,\n${String(senderName || senderUsername || 'Admin')}\n${String(senderDisplayRole || 'Admin')}\n${String(senderUsername || 'admin')}@cubingtools.de\n\nThis message was sent by CubingTools.de.`;
        const html = `<!doctype html>
<html lang="en"><body style="margin:0;padding:24px;background:#F3F4F6;color:#111827;font-family:Arial,sans-serif">
<main style="max-width:640px;margin:auto;padding:28px;background:#fff;border:1px solid #E5E7EB;border-radius:12px">
<p style="font-size:16px;line-height:1.7;white-space:pre-wrap">${safeMessage}</p>
<p style="line-height:1.6">Best regards,<br><strong>${safeSenderName}</strong><br>${safeSenderRole}<br>${safeSenderUsername}@cubingtools.de</p>
<p style="font-size:13px;color:#64748B">This message was sent by CubingTools.de.</p>
</main></body></html>`;

        try {
    const info = await this.createAdminMailTransporter().sendMail({
                from: `CubingTools.de <${process.env.EMAIL_USER}>`,
                to: email,
                subject,
                text,
                html,
            });
    if (!info.accepted?.length) throw new Error('SMTP server did not accept the recipient');
            return true;
        } catch (error) {
            console.error('Failed to send admin email:', error);
            return false;
        }
    }

    // Send a reply email to a contact sender on behalf of an admin/operator user.
    async sendReplyEmail({
        message,
        subject,
        email,
        replyText,
        senderUsername,
        senderName,
        senderRole,
        senderDisplayRole,
    }) {
        if (!message || !message.email) {
            return false;
        }

        const escapeHtml = (str) =>
            String(str)
                .replace(/&/g, '&amp;')
                .replace(/</g, '&lt;')
                .replace(/>/g, '&gt;')
                .replace(/"/g, '&quot;')
                .replace(/'/g, '&#39;');

        const safeName = escapeHtml(String(message.name || 'there').trim() || 'there');
        const recipientEmail = String(email || message.email).trim();
        const safeTool = escapeHtml(String(message.tool || 'Other').trim());
        const safeOriginalMessage = escapeHtml(String(message.message || '').trim());
        const safeReplyText = escapeHtml(String(replyText || '').trim());
        const safeSenderUsername = escapeHtml(
            String(senderUsername || 'Support').trim() || 'Support',
        );
        const safeSenderName = escapeHtml(
            String(senderName || senderUsername || 'Support').trim() || 'Support',
        );
        const safeSenderRole = escapeHtml(
            String(senderDisplayRole || senderRole || '').trim() || 'Team member',
        );

        try {
            const templatePath = path.join(__dirname, '..', 'mail', 'reply.html');
            const htmlContent = fs
                .readFileSync(templatePath, 'utf8')
                .replace(/\$\{safeName\}/g, safeName)
                .replace(/\$\{safeTool\}/g, safeTool)
                .replace(/\$\{safeOriginalMessage\}/g, safeOriginalMessage)
                .replace(/\$\{safeReplyText\}/g, safeReplyText.replace(/\n/g, '<br>'))
                .replace(/\$\{safeSenderName\}/g, safeSenderName)
                .replace(/\$\{safeSenderUsername\}/g, safeSenderUsername)
                .replace(/\$\{safeSenderRole\}/g, safeSenderRole);

            const fromDisplay = `CubingTools.de (${safeSenderName} - ${safeSenderRole}) <${process.env.EMAIL_USER}>`;

            const info = await this.createAdminMailTransporter().sendMail({
                from: fromDisplay,
                to: recipientEmail,
                subject: subject,
                html: htmlContent,
            });
            if (!info.accepted?.length) throw new Error('SMTP server did not accept the recipient');

            return true;
        } catch (error) {
            console.error('Failed to send admin reply email:', error);
            return false;
        }
    }

    // Confirm queued message by id and forward to final inbox.
    async validateConfirmationLink(id) {
        // Confirmation IDs are 32-character lowercase hex strings.
        if (!id || !/^[0-9a-f]{32}$/.test(String(id))) {
            return false;
        }

        await this.pruneExpiredUnconfirmedMails();

        const docRef = this.db.collection('messages').doc(id);
        const doc = await docRef.get();
        if (!doc.exists) {
            return false;
        }

        const mail = doc.data();
        if (mail.confirmed) {
            return false;
        }

        mail.confirmed = true;
        await docRef.set(mail);

        this.sendMail(mail);

        return true;
    }

    // Delete message by id from Firestore.
    async removeMessage(id) {
        const docRef = this.db.collection('messages').doc(String(id));
        const doc = await docRef.get();
        if (!doc.exists) {
            return false;
        }

        await docRef.delete();
        return true;
    }

    // Set or clear the assignedTo field on a message.
    async assignMessage(id, assignedTo) {
        if (!id || !/^[0-9a-f]{32}$/.test(String(id))) {
            return false;
        }

        const docRef = this.db.collection('messages').doc(id);
        const doc = await docRef.get();
        if (!doc.exists) {
            return false;
        }

        await docRef.update({ assignedTo: String(assignedTo || '').trim() || null });
        return true;
    }

    // Append a reply object to a message document.
    async addReplyToMessage(id, reply) {
        if (!id || !/^[0-9a-f]{32}$/.test(String(id)) || !reply || typeof reply !== 'object') {
            return false;
        }

        const docRef = this.db.collection('messages').doc(id);
        const doc = await docRef.get();
        if (!doc.exists) {
            return false;
        }

        const existing = doc.data();
        const replies = Array.isArray(existing.replies) ? existing.replies.slice() : [];
        replies.push({
            username: String(reply.username || '').trim() || 'Unknown',
            role: String(reply.role || '').trim() || 'Operator',
            displayRole: String(reply.displayRole || reply.role || 'Operator').trim() || 'Operator',
            message: String(reply.message || '').trim(),
            timestamp: new Date().toISOString(),
        });

        await docRef.update({ replies });
        return true;
    }

    // Set or clear the done status on a message; returns { assignedTo } or false.
    async markMessageDone(id, done) {
        if (!id || !/^[0-9a-f]{32}$/.test(String(id))) {
            return false;
        }

        const docRef = this.db.collection('messages').doc(id);
        const doc = await docRef.get();
        if (!doc.exists) {
            return false;
        }

        await docRef.update({ status: done ? 'done' : null });
        const data = doc.data();
        return { assignedTo: data.assignedTo || null };
    }

    // Return all messages after pruning expired unconfirmed entries.
    async getMessages() {
        await this.pruneExpiredUnconfirmedMails();
        const snapshot = await this.db.collection('messages').get();
        return snapshot.docs.map((doc) => doc.data());
    }
}

// Reusable SHA-256 helper used for password and IP hashing.
function sha256Hash(input) {
    return crypto.createHash('sha256').update(input).digest('hex');
}

// Simple RFC-5321-aware email format check (local@domain.tld).
function isValidEmail(email) {
    return (
        typeof email === 'string' &&
        email.length <= 320 &&
        /^[a-zA-Z0-9.!#$%&'*+/=?^_`{|}~-]{1,64}@[a-zA-Z0-9](?:[a-zA-Z0-9-]{0,61}[a-zA-Z0-9])?(?:\.[a-zA-Z0-9](?:[a-zA-Z0-9-]{0,61}[a-zA-Z0-9])?)+$/.test(
            email,
        )
    );
}
