import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'fs';
import os from 'os';
import path from 'path';
import StatusApi from '../API/API/status.api.js';

test('status log analytics report traffic windows, latency percentiles, and separate error rates', (t) => {
    const logDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cubingtools-status-'));
    t.after(() => fs.rmSync(logDir, { recursive: true, force: true }));

    const now = Date.now();
    const entries = [
        { time: new Date(now - 30 * 60_000).toISOString(), method: 'GET', url: '/api/wca', status: 200, durationMs: 10 },
        { time: new Date(now - 25 * 60_000).toISOString(), method: 'GET', url: '/api/wca', status: 500, durationMs: 100 },
        { time: new Date(now - 90 * 60_000).toISOString(), method: 'POST', url: '/contact', status: 404, durationMs: 30 },
    ];
    fs.writeFileSync(
        path.join(logDir, 'server.log'),
        `${entries.map((entry) => JSON.stringify(entry)).join('\n')}\nnot-json\n`,
    );

    const api = new StatusApi({ logDir });
    const stats = api.analyzeLogs({ get: () => 'cubingtools.de' }, now);

    assert.equal(stats.totalRequests, 3);
    assert.equal(stats.requestsLastHour, 2);
    assert.equal(stats.requestsLast24Hours, 3);
    assert.equal(stats.errorRate, '33.33%');
    assert.equal(stats.clientErrorRate, '33.33%');
    assert.equal(stats.serverErrorRate, '33.33%');
    assert.deepEqual(stats.latency, { p50Ms: 30, p95Ms: 100, maxMs: 100 });
    assert.equal(stats.trafficByHour.reduce((sum, bucket) => sum + bucket.count, 0), 3);
    assert.equal(stats.latestRequestAt, entries[1].time);
});

test('status endpoint selects the beta log for beta requests', (t) => {
    const logDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cubingtools-status-'));
    t.after(() => fs.rmSync(logDir, { recursive: true, force: true }));

    fs.writeFileSync(path.join(logDir, 'beta.log'), `${JSON.stringify({ status: 200, url: '/' })}\n`);
    const stats = new StatusApi({ logDir }).analyzeLogs({ get: () => 'beta.cubingtools.de' });

    assert.equal(stats.totalRequests, 1);
});

test('status payload includes backend runtime and memory details', (t) => {
    const logDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cubingtools-status-'));
    t.after(() => fs.rmSync(logDir, { recursive: true, force: true }));
    fs.writeFileSync(path.join(logDir, 'server.log'), '');

    let payload;
    new StatusApi({ logDir }).handleRequest(
        { get: () => 'cubingtools.de' },
        { json(value) { payload = value; } },
    );

    assert.equal(typeof payload.generatedAt, 'string');
    assert.equal(typeof payload.runtime.nodeVersion, 'string');
    assert.equal(typeof payload.runtime.platform, 'string');
    assert.equal(Number.isFinite(payload.memory.rssMb), true);
    assert.equal(Number.isFinite(payload.memory.heapUsedMb), true);
    assert.equal(payload.logs.requestsLast24Hours, 0);
});
