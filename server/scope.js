// Per-session state for the read-only demo mode.
//
// Every request (and every ubus call) runs inside withSession(sid), so code
// deep in the device model can find the session it is answering for without
// threading the sid through every function. Anything a visitor changes is
// kept in that session's bag and disappears with the session; the seed
// configuration itself is never modified.
//
// In persist mode (--persist) all sessions share one global bag, and UCI
// commits go to the shared store and to disk instead.

import { AsyncLocalStorage } from 'node:async_hooks';

const als = new AsyncLocalStorage();
const bags = new Map();
const GLOBAL = {};
let shared = false;

export function setShared(v) { shared = !!v; }
export function isShared() { return shared; }

export function withSession(sid, fn) { return als.run(sid ?? null, fn); }
export function currentSid() { return als.getStore() ?? null; }

/* The bag for writing: created on demand. Only call after the session has
 * been validated. */
export function bag(sid = currentSid()) {
	if (shared) return GLOBAL;
	if (!sid) return null;
	let b = bags.get(sid);
	if (!b) bags.set(sid, (b = {}));
	return b;
}

/* The bag for reading: never creates one. */
export function peek(sid = currentSid()) {
	if (shared) return GLOBAL;
	return sid ? bags.get(sid) ?? null : null;
}

export function dropBag(sid) {
	const b = bags.get(sid);
	if (b?.uciRollback?.timer) clearTimeout(b.uciRollback.timer);
	bags.delete(sid);
}
