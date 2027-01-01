import test from 'node:test';
import assert from 'node:assert/strict';
import { OnlineVisitors, hostOnlineVisitors } from '../lib/online-visitors.js';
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
            end() {
                result.ended = true;
                return this;
            },
        },
    };
}

test('online visitors count unique active IDs and expire after the activity window', () => {
    let now = 1000;
    const visitors = new OnlineVisitors({ windowMs: 100, now: () => now });

    assert.equal(visitors.heartbeat('visitor-a'), 1);
    assert.equal(visitors.heartbeat('visitor-a'), 1);
    assert.equal(visitors.heartbeat('visitor-b'), 2);

    now = 1050;
    visitors.heartbeat('visitor-a');
    now = 1100;
    assert.equal(visitors.count(), 1);
    now = 1150;
    assert.equal(visitors.count(), 0);
});

test('admin online count reads the shared visitor tracker and heartbeat validates IDs', async (t) => {
    const stop = hostOnlineVisitors();
    t.after(stop);
    const api = new AdminSessionApi(null, null, {
        secret: 'test-session-secret',
        watchUsers: false,
    });

    const invalid = response();
    await api.handleOnlineVisitorHeartbeat({ body: { visitorId: 'not-an-id' } }, invalid.res);
    assert.equal(invalid.result.status, 400);

    const heartbeat = response();
    await api.handleOnlineVisitorHeartbeat(
        { body: { visitorId: '0123456789abcdef0123456789abcdef' } },
        heartbeat.res,
    );
    assert.equal(heartbeat.result.status, 204);
    assert.equal(heartbeat.result.ended, true);

    const count = response();
    await api.handleOnlineVisitorCount({}, count.res);
    assert.deepEqual(count.result.body, { count: 1 });
});
