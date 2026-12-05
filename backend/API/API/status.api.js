import fs from 'fs';
import path from 'path';
import { LOG_DIR } from '../../lib/config.js';

const HOUR_MS = 60 * 60 * 1000;
const DAY_MS = 24 * HOUR_MS;
const MB = 1024 * 1024;

export default class StatusApi {
    constructor({ logDir = LOG_DIR } = {}) {
        this.logDir = logDir;
    }

    // Detect beta traffic to route to the beta log file.
    isBetaRequest(req) {
        const host = req?.get?.('host') || '';
        return host.includes(':8001') || host.includes('beta.cubingtools.de');
    }

    // Build full status payload including summarized logs.
    handleRequest(req, res) {
        const memory = process.memoryUsage();
        const logFileSize = this.getLogFileSize(req);
        const logStats = this.analyzeLogs(req);

        return res.json({
            generatedAt: new Date().toISOString(),
            uptime: process.uptime().toFixed(2),
            memoryUsage: `${(memory.heapUsed / MB).toFixed(2)} MB`,
            memory: {
                rssMb: Number((memory.rss / MB).toFixed(2)),
                heapUsedMb: Number((memory.heapUsed / MB).toFixed(2)),
                heapTotalMb: Number((memory.heapTotal / MB).toFixed(2)),
                externalMb: Number((memory.external / MB).toFixed(2)),
            },
            runtime: {
                nodeVersion: process.version,
                platform: process.platform,
                architecture: process.arch,
            },
            logFileSize: `${logFileSize} KB`,
            logs: logStats,
            logEntries: logStats.logEntries || [],
        });
    }

    // Parse JSON line logs and aggregate diagnostics for the dashboard.
    analyzeLogs(req, now = Date.now()) {
        const logPath = path.join(this.logDir, this.isBetaRequest(req) ? 'beta.log' : 'server.log');

        if (!fs.existsSync(logPath)) {
            return { error: 'Log file not found' };
        }

        const lines = fs.readFileSync(logPath, 'utf8').split('\n').filter(Boolean);
        const trafficWindowStart = now - DAY_MS;
        const stats = {
            totalRequests: 0,
            requestsLastHour: 0,
            requestsLast24Hours: 0,
            methods: {},
            endpoints: {},
            statusCodes: {},
            statusCodeUrls: {},
            userAgents: {},
            utmSources: {},
            avgResponseTimeMs: {},
            latency: { p50Ms: 0, p95Ms: 0, maxMs: 0 },
            errorRate: '0%',
            clientErrorRate: '0%',
            serverErrorRate: '0%',
            peakHours: {},
            trafficByHour: Array.from({ length: 24 }, (_, index) => ({
                hour: new Date(trafficWindowStart + index * HOUR_MS).toISOString(),
                count: 0,
            })),
            latestRequestAt: null,
            logEntries: [],
        };

        let totalErrors = 0;
        let clientErrors = 0;
        let serverErrors = 0;
        const responseTimesByEndpoint = {};
        const responseTimes = [];

        for (const line of lines) {
            let entry;

            try {
                entry = JSON.parse(line);
            } catch {
                continue;
            }

            stats.logEntries.push({
                time: entry.time || null,
                method: entry.method || null,
                url: entry.url || null,
                status: entry.status ?? null,
                durationMs: entry.durationMs ?? null,
                userAgent: entry.userAgent || null,
                utmSource: entry.utmSource || null,
            });

            stats.totalRequests++;
            stats.methods[entry.method] = (stats.methods[entry.method] || 0) + 1;
            stats.endpoints[entry.url] = (stats.endpoints[entry.url] || 0) + 1;
            stats.statusCodes[entry.status] = (stats.statusCodes[entry.status] || 0) + 1;

            if (entry.status >= 400 && entry.status !== 404) totalErrors++;
            if (entry.status >= 400 && entry.status < 500) clientErrors++;
            if (entry.status >= 500) serverErrors++;

            if (!stats.statusCodeUrls[entry.status]) {
                stats.statusCodeUrls[entry.status] = {};
            }
            stats.statusCodeUrls[entry.status][entry.url] =
                (stats.statusCodeUrls[entry.status][entry.url] || 0) + 1;

            if (entry.userAgent) {
                stats.userAgents[entry.userAgent] = (stats.userAgents[entry.userAgent] || 0) + 1;
            }
            if (entry.utmSource) {
                stats.utmSources[entry.utmSource] = (stats.utmSources[entry.utmSource] || 0) + 1;
            }

            const durationMs = Number(entry.durationMs);
            if (Number.isFinite(durationMs) && durationMs >= 0) {
                responseTimes.push(durationMs);
                if (!responseTimesByEndpoint[entry.url]) responseTimesByEndpoint[entry.url] = [];
                responseTimesByEndpoint[entry.url].push(durationMs);
            }

            if (entry.time) {
                const timestamp = Date.parse(entry.time);
                if (Number.isFinite(timestamp)) {
                    if (!stats.latestRequestAt || timestamp > Date.parse(stats.latestRequestAt)) {
                        stats.latestRequestAt = new Date(timestamp).toISOString();
                    }
                    if (timestamp >= now - HOUR_MS && timestamp <= now) stats.requestsLastHour++;
                    if (timestamp >= now - DAY_MS && timestamp <= now) {
                        stats.requestsLast24Hours++;
                        const bucketIndex = Math.floor((timestamp - trafficWindowStart) / HOUR_MS);
                        if (bucketIndex >= 0 && bucketIndex < stats.trafficByHour.length) {
                            stats.trafficByHour[bucketIndex].count++;
                        }
                    }

                    const hour = new Date(timestamp).getUTCHours();
                    stats.peakHours[hour] = (stats.peakHours[hour] || 0) + 1;
                }
            }
        }

        for (const [endpoint, times] of Object.entries(responseTimesByEndpoint)) {
            stats.avgResponseTimeMs[endpoint] = (
                times.reduce((sum, duration) => sum + duration, 0) / times.length
            ).toFixed(2);
        }

        responseTimes.sort((a, b) => a - b);
        stats.latency = {
            p50Ms: percentile(responseTimes, 0.5),
            p95Ms: percentile(responseTimes, 0.95),
            maxMs: responseTimes.at(-1) || 0,
        };
        stats.errorRate = rate(totalErrors, stats.totalRequests);
        stats.clientErrorRate = rate(clientErrors, stats.totalRequests);
        stats.serverErrorRate = rate(serverErrors, stats.totalRequests);

        return stats;
    }

    // Return current log file size in KB.
    getLogFileSize(req) {
        const logPath = path.join(this.logDir, this.isBetaRequest(req) ? 'beta.log' : 'server.log');
        try {
            const logFileSize = fs.existsSync(logPath) ? fs.statSync(logPath).size : 0;
            return (logFileSize / 1024).toFixed(2);
        } catch {
            return '0.00';
        }
    }
}

function percentile(sortedValues, fraction) {
    if (sortedValues.length === 0) return 0;
    return sortedValues[Math.ceil(sortedValues.length * fraction) - 1];
}

function rate(errors, requests) {
    return requests > 0 ? `${((errors / requests) * 100).toFixed(2)}%` : '0%';
}
