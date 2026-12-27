'use strict';
// Minimal TTL cache with a hard size cap (oldest entries evicted first).
// Used for two things: IMDb->TMDB id mappings (long TTL, stable) and
// scraped stream results (short TTL, so we don't hammer provider sites).

class TtlCache {
    constructor(ttlMs, maxSize = 5000) {
        this.ttlMs = ttlMs;
        this.maxSize = maxSize;
        this.map = new Map(); // key -> { value, expires }
    }

    get(key) {
        const entry = this.map.get(key);
        if (!entry) return undefined;
        if (Date.now() > entry.expires) {
            this.map.delete(key);
            return undefined;
        }
        return entry.value;
    }

    set(key, value, ttlMs) {
        if (this.map.size >= this.maxSize) {
            // Map iterates in insertion order; drop the oldest.
            const oldest = this.map.keys().next().value;
            if (oldest !== undefined) this.map.delete(oldest);
        }
        const ttl = ttlMs === undefined ? this.ttlMs : ttlMs;
        this.map.set(key, { value, expires: Date.now() + ttl });
    }

    get size() {
        return this.map.size;
    }
}

module.exports = { TtlCache };