import { registerHandler, rpc } from './cluster.js';

export const ONLINE_VISITOR_WINDOW_MS = 2 * 60 * 1000;

export class OnlineVisitors {
    constructor({ windowMs = ONLINE_VISITOR_WINDOW_MS, now = Date.now } = {}) {
        this.windowMs = windowMs;
        this.now = now;
        this.lastSeen = new Map();
    }

    heartbeat(visitorId) {
        const now = this.now();
        this._removeExpired(now);
        this.lastSeen.set(visitorId, now);
        return this.lastSeen.size;
    }

    count() {
        this._removeExpired(this.now());
        return this.lastSeen.size;
    }

    clear() {
        this.lastSeen.clear();
    }

    _removeExpired(now) {
        for (const [visitorId, lastSeen] of this.lastSeen) {
            if (now - lastSeen >= this.windowMs) this.lastSeen.delete(visitorId);
        }
    }
}

export function hostOnlineVisitors() {
    const visitors = new OnlineVisitors();
    registerHandler('presence:heartbeat', (visitorId) => visitors.heartbeat(visitorId));
    registerHandler('presence:count', () => visitors.count());
    return () => visitors.clear();
}

export function recordOnlineVisitor(visitorId) {
    return rpc('presence:heartbeat', visitorId);
}

export function getOnlineVisitorCount() {
    return rpc('presence:count');
}
