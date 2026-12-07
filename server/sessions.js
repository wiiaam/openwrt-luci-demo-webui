// rpcd-style login sessions.

import crypto from 'node:crypto';

const TIMEOUT = 3600;
/* Logging in needs no real password in the demo, so bound memory: expired
 * sessions are swept every minute, and past MAX_SESSIONS the least recently
 * used session is evicted to make room. */
const MAX_SESSIONS = +(process.env.LUCI_DEMO_MAX_SESSIONS ?? 1000);
const hex = (n) => crypto.randomBytes(n).toString('hex');

export class Sessions {
	constructor({ checkPassword, acls, onDestroy }) {
		this.checkPassword = checkPassword;
		this.acls = acls;
		this.onDestroy = onDestroy;
		this.map = new Map(); // insertion order == least recently used first
		setInterval(() => this.sweep(), 60_000).unref();
	}

	sweep() {
		const now = Date.now();
		for (const [sid, s] of this.map) if (s.expires < now) this.destroy(sid);
	}

	login(username, password, timeout) {
		if (username !== 'root' || !this.checkPassword(password ?? '')) return null;

		const s = {
			sid: hex(16),
			timeout: Math.min(+timeout || TIMEOUT, TIMEOUT),
			expires: 0,
			values: { username, token: hex(16) }
		};

		this.touch(s);
		while (this.map.size >= MAX_SESSIONS) this.destroy(this.map.keys().next().value);
		this.map.set(s.sid, s);
		console.log(`[session] login root (${s.sid.slice(0, 8)}…)`);
		return s;
	}

	touch(s) { s.expires = Date.now() + s.timeout * 1000; }

	get(sid) {
		const s = this.map.get(sid);
		if (!s) return null;
		if (s.expires < Date.now()) { this.destroy(sid); return null; }
		this.touch(s);
		this.map.delete(sid); this.map.set(sid, s); // move to most recently used
		return s;
	}

	destroy(sid) {
		if (this.map.delete(sid)) this.onDestroy?.(sid);
	}

	describe(s) {
		if (!s) return {};
		return {
			ubus_rpc_session: s.sid,
			timeout: s.timeout,
			expires: Math.max(0, Math.floor((s.expires - Date.now()) / 1000)),
			acls: this.acls(),
			data: { ...s.values }
		};
	}
}
