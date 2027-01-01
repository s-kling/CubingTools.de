import test from 'node:test';
import assert from 'node:assert/strict';
import AdminSessionApi from '../API/API/admin.api.js';
import ContactApi from '../API/API/contact.api.js';
import { redactUrl } from '../lib/logger.js';
import { catchAsync } from '../lib/safe-router.js';

const response = () => ({
    code: 200,
    status(c) { this.code = c; return this; },
    json(b) { this.body = b; return this; },
});

test('a temporary password blocks protected routes until it is changed', () => {
    const api = new AdminSessionApi({}, null, { secret: 's'.repeat(40), watchUsers: false });
    api._rebuildUserIndex([{ username: 'new', role: 'admin', firstLogin: true }]);
    const req = { headers: { authorization: `Bearer ${api.createSession('new', 'admin')}` } };
    for (const guard of ['requireAuth', 'requireAdmin', 'requireOperatorOrAdmin']) {
        const res = response();
        api[guard](req, res, () => assert.fail('must not pass'));
        assert.equal(res.code, 403);
    }
});

test('contact form rejects non-text fields instead of throwing', async () => {
    const res = response();
    const body = { name: { toString: 1 }, email: 'a@example.com', message: 'm', recaptchaToken: 'x' };
    await new ContactApi({}).handleRequest({ body, query: {} }, res);
    assert.equal(res.code, 400);
});

test('tokens are redacted from logged URLs', () => {
    assert.equal(redactUrl('/contact/confirm?id=abc'), '/contact/confirm?id=REDACTED');
    assert.equal(redactUrl('/newsletter/remind?token=abc&competition=X'), '/newsletter/remind?token=REDACTED&competition=X');
    assert.equal(redactUrl('/api/version'), '/api/version');
});

test('rejected handlers reach next() instead of crashing the process', async () => {
    let seen;
    await catchAsync(async () => { throw new Error('boom'); })({}, {}, (e) => (seen = e));
    assert.equal(seen.message, 'boom');
});
