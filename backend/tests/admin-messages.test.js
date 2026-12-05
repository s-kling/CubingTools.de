import test from 'node:test';
import assert from 'node:assert/strict';
import AdminSessionApi from '../API/API/admin.api.js';

function response() {
    const result = {};
    return {
        result,
        res: {
            status(code) {
                result.status = code;
                return this;
            },
            json(body) {
                result.body = body;
                return this;
            },
        },
    };
}

function adminSession(contactApi) {
    const api = new AdminSessionApi(contactApi, null, {
        secret: 'test-session-secret',
        watchUsers: false,
    });
    api._loadUsers = async () => [];
    return api;
}

test('one-off admin email sends to one validated recipient with the admin identity', async () => {
    const sent = [];
    const api = adminSession({
        async sendAdminEmail(payload) {
            sent.push(payload);
            return true;
        },
    });
    const { res, result } = response();

    await api.handleSendAdminEmail(
        {
            adminUser: {
                username: 'operator1',
                role: 'admin',
                displayRole: 'Support',
                name: 'Support Admin',
            },
            body: {
                email: 'person@example.com',
                subject: 'A quick update',
                message: 'Hello there',
            },
        },
        res,
    );

    assert.equal(result.body.success, true);
    assert.equal(sent.length, 1);
    assert.equal(sent[0].email, 'person@example.com');
    assert.equal(sent[0].senderUsername, 'operator1');
    assert.equal(sent[0].senderDisplayRole, 'Support');
});

test('one-off admin email rejects invalid or multiple recipients and header injection', async () => {
    let sendCount = 0;
    const api = adminSession({
        async sendAdminEmail() {
            sendCount++;
            return true;
        },
    });

    for (const body of [
        { email: 'a@example.com,b@example.com', subject: 'Hello', message: 'Text' },
        { email: 'not-an-email', subject: 'Hello', message: 'Text' },
        { email: 'a@example.com', subject: 'Hello\r\nBcc: other@example.com', message: 'Text' },
        { email: 'a@example.com', subject: 'Hello', message: '  ' },
    ]) {
        const { res, result } = response();
        await api.handleSendAdminEmail({ adminUser: { username: 'admin', role: 'admin' }, body }, res);
        assert.equal(result.status, 400);
        assert.equal(result.body.success, undefined);
    }

    assert.equal(sendCount, 0);
});

test('one-off email reports SMTP failure instead of returning success', async () => {
    const api = adminSession({
        async sendAdminEmail() {
            return false;
        },
    });
    const { res, result } = response();

    await api.handleSendAdminEmail(
        {
            adminUser: { username: 'admin', role: 'admin' },
            body: {
                email: 'person@example.com',
                subject: 'A quick update',
                message: 'Hello there',
            },
        },
        res,
    );

    assert.equal(result.status, 500);
    assert.equal(result.body.success, undefined);
});

test('reply requires a valid recipient, subject, and non-empty message', async () => {
    let sendCount = 0;
    const api = adminSession({
        async getMessages() {
            return [{ id: 'a'.repeat(32), assignedTo: 'operator1', email: 'person@example.com' }];
        },
        async sendReplyEmail() {
            sendCount++;
            return true;
        },
        async addReplyToMessage() {
            return true;
        },
    });
    const { res, result } = response();

    await api.handleReplyMessage(
        {
            params: { id: 'a'.repeat(32) },
            adminUser: { username: 'operator1', role: 'operator' },
            body: { email: 'person@example.com', subject: 'Re: Hello', replyText: '  ' },
        },
        res,
    );

    assert.equal(result.status, 400);
    assert.equal(sendCount, 0);
});

test('reply records the sent reply in the existing message thread', async () => {
    const id = 'b'.repeat(32);
    let sent;
    let recorded;
    const api = adminSession({
        async getMessages() {
            return [{ id, assignedTo: 'operator1', email: 'person@example.com' }];
        },
        async sendReplyEmail(payload) {
            sent = payload;
            return true;
        },
        async addReplyToMessage(messageId, reply) {
            recorded = { messageId, reply };
            return true;
        },
    });
    const { res, result } = response();

    await api.handleReplyMessage(
        {
            params: { id },
            adminUser: { username: 'operator1', role: 'operator' },
            body: {
                email: 'person@example.com',
                subject: 'Re: Hello',
                replyText: 'Thanks for reaching out.',
            },
        },
        res,
    );

    assert.equal(result.body.success, true);
    assert.equal(result.body.replyRecorded, true);
    assert.equal(sent.replyText, 'Thanks for reaching out.');
    assert.equal(recorded.messageId, id);
    assert.equal(recorded.reply.username, 'operator1');
});
