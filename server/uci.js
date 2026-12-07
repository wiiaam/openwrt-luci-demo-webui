// UCI emulation: parses /etc/config style files, keeps a committed store and
// per-session staged change lists, and implements the semantics of rpcd's
// `uci` ubus object (get/set/add/delete/rename/order/changes/revert/commit).

import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { bag, peek, currentSid } from './scope.js';

const clone = (v) => structuredClone(v);

/* ------------------------------------------------------------------ parse */

function tokenize(line) {
	const out = [];
	let i = 0;

	while (i < line.length) {
		const c = line[i];

		if (c === ' ' || c === '\t') { i++; continue; }
		if (c === '#') break;

		let tok = '';

		while (i < line.length && line[i] !== ' ' && line[i] !== '\t') {
			if (line[i] === "'" || line[i] === '"') {
				const q = line[i++];
				while (i < line.length && line[i] !== q) {
					if (q === '"' && line[i] === '\\' && i + 1 < line.length) i++;
					tok += line[i++];
				}
				i++;
			}
			else if (line[i] === '\\' && i + 1 < line.length) {
				tok += line[i + 1];
				i += 2;
			}
			else {
				tok += line[i++];
			}
		}

		out.push(tok);
	}

	return out;
}

export function parse(text) {
	const sections = [];
	let cur = null;

	for (const raw of text.split(/\r?\n/)) {
		const t = tokenize(raw);

		if (!t.length) continue;

		switch (t[0]) {
		case 'package':
			break;

		case 'config':
			cur = { '.type': t[1], '.name': t[2] ?? null, '.anonymous': t[2] == null };
			sections.push(cur);
			break;

		case 'option':
			if (cur) cur[t[1]] = t[2] ?? '';
			break;

		case 'list':
			if (cur) {
				if (!Array.isArray(cur[t[1]])) cur[t[1]] = [];
				cur[t[1]].push(t[2] ?? '');
			}
			break;
		}
	}

	return sections;
}

const q = (s) => `'${String(s).replace(/'/g, `'\\''`)}'`;

export function serialize(sections) {
	const out = [];

	for (const s of sections) {
		out.push(s['.anonymous'] ? `config ${s['.type']}` : `config ${s['.type']} ${q(s['.name'])}`);

		for (const [k, v] of Object.entries(s)) {
			if (k[0] === '.') continue;
			if (Array.isArray(v)) v.forEach((e) => out.push(`\tlist ${k} ${q(e)}`));
			else out.push(`\toption ${k} ${q(v)}`);
		}

		out.push('');
	}

	return out.join('\n');
}

/* ------------------------------------------------------------- the store */

function anonName(config, index, sect) {
	const h = crypto.createHash('md5').update(`${config}:${index}:${sect['.type']}`).digest('hex');
	return `cfg${index.toString(16).padStart(2, '0')}${h.slice(0, 4)}`;
}

function resolve(sections, ref) {
	if (ref == null) return -1;

	const m = String(ref).match(/^@([A-Za-z0-9_-]+)\[(-?\d+)\]$/);

	if (m) {
		const list = sections.map((s, i) => [s, i]).filter(([s]) => s['.type'] === m[1]);
		let n = +m[2];
		if (n < 0) n += list.length;
		return list[n]?.[1] ?? -1;
	}

	return sections.findIndex((s) => s['.name'] === ref);
}

const isValue = (v) => typeof v === 'string' || typeof v === 'number' || typeof v === 'boolean';
const clamp = (v) => String(v).slice(0, MAX_VALUE_LEN);
const toValue = (v) => (Array.isArray(v) ? v.filter(isValue).slice(0, 256).map(clamp) : clamp(v));
/* UCI identifiers; also excludes names that are special on JS objects. */
const RESERVED = new Set(['__proto__', 'constructor', 'prototype', 'hasOwnProperty', 'toString', 'valueOf']);
const validName = (n) => typeof n === 'string' && n.length <= 64 && /^[A-Za-z0-9_]+$/.test(n) && !RESERVED.has(n);
const validRef = (n) => n == null || validName(n) || (typeof n === 'string' && /^@[A-Za-z0-9_]{1,64}\[-?\d{1,4}\]$/.test(n));
const MAX_STAGED_OPS = 2000;  // per session
const MAX_VALUE_LEN = 4096;

export class UciStore {
	/* shared=false (default, read-only demo): commits land in the committing
	 * session's private overlay and nothing is written to disk.
	 * shared=true (--persist): commits change the global store and are
	 * written to stateDir. */
	constructor({ seedDir, stateDir, shared = false }) {
		this.seedDir = seedDir;
		this.stateDir = shared ? stateDir : null;
		this.shared = shared;
		this.configs = {};       // name -> sections[] (seed / globally committed)
		this.staged = new Map(); // sid -> { config: ops[] }
		this.listeners = [];
		this.load();
	}

	load() {
		this.configs = {};

		for (const dir of [this.seedDir, this.stateDir]) {
			if (!dir || !fs.existsSync(dir)) continue;

			for (const name of fs.readdirSync(dir)) {
				if (name.startsWith('.')) continue;
				this.configs[name] = this.normalize(name, parse(fs.readFileSync(path.join(dir, name), 'utf8')));
			}
		}
	}

	normalize(config, sections) {
		sections.forEach((s, i) => {
			if (s['.anonymous'] || !s['.name']) {
				s['.anonymous'] = true;
				s['.name'] = anonName(config, i, s);
			}
		});

		return sections;
	}

	persist(config) {
		if (!this.stateDir) return;
		if (!this.configs[config]) { fs.rmSync(path.join(this.stateDir, config), { force: true }); return; }
		fs.mkdirSync(this.stateDir, { recursive: true });
		fs.writeFileSync(path.join(this.stateDir, config), serialize(this.configs[config]));
	}

	onCommit(fn) { this.listeners.push(fn); }

	/* Committed (running) configuration as the given session sees it: its
	 * private overlay if it has applied changes, otherwise the global one. */
	committed(config, sid = currentSid()) {
		const overlay = this.shared ? null : peek(sid)?.uci;
		if (overlay && Object.hasOwn(overlay, config)) return overlay[config];
		return this.configs[config] ?? null;
	}

	configNames(sid = currentSid()) {
		const overlay = this.shared ? {} : peek(sid)?.uci ?? {};
		return [...new Set([...Object.keys(this.configs), ...Object.keys(overlay)])].sort();
	}

	/* Convenience accessors over committed state for the device simulation;
	 * they follow the session of the request being answered. */
	sections(config, type) { return (this.committed(config) ?? []).filter((s) => !type || s['.type'] === type); }

	getOption(config, section, option) {
		const secs = this.committed(config);
		if (!secs) return undefined;
		const s = secs[resolve(secs, section)];
		return s?.[option];
	}

	/* Configuration with the given session's staged changes applied. */
	view(sid, config) {
		const base = this.committed(config, sid);
		const ops = this.staged.get(sid)?.[config];

		if (!base && !ops?.length) return null;

		const secs = clone(base ?? []);

		for (const op of ops ?? []) this.applyOp(secs, op);

		return secs;
	}

	applyOp(secs, op) {
		const [kind, sect, a, b] = op;
		const idx = resolve(secs, sect);

		switch (kind) {
		case 'add':
			if (idx < 0) secs.push({ '.type': a, '.name': sect, '.anonymous': !!b });
			break;

		case 'set':
			if (idx >= 0 && b !== undefined) secs[idx][a] = clone(b);
			else if (idx < 0 && b === undefined) secs.push({ '.type': a, '.name': sect, '.anonymous': false });
			break;

		case 'list-add':
			if (idx >= 0) {
				const cur = secs[idx][a];
				secs[idx][a] = Array.isArray(cur) ? [...cur, b] : (cur != null ? [cur, b] : [b]);
			}
			break;

		case 'remove':
			if (idx >= 0) {
				if (a === undefined) secs.splice(idx, 1);
				else delete secs[idx][a];
			}
			break;

		case 'rename':
			if (idx >= 0) {
				if (b === undefined) { secs[idx]['.name'] = a; secs[idx]['.anonymous'] = false; }
				else if (a in secs[idx]) { secs[idx][b] = secs[idx][a]; delete secs[idx][a]; }
			}
			break;

		case 'order':
			if (idx >= 0) {
				const [s] = secs.splice(idx, 1);
				secs.splice(Math.max(0, Math.min(+a, secs.length)), 0, s);
			}
			break;
		}
	}

	stage(sid, config, op) {
		if (!this.staged.has(sid)) this.staged.set(sid, Object.create(null));
		const st = this.staged.get(sid);
		const total = Object.values(st).reduce((n, ops) => n + ops.length, 0);
		if (total >= MAX_STAGED_OPS) throw new RangeError('too many staged changes');
		(st[config] ??= []).push(op);
	}

	dropSession(sid) { this.staged.delete(sid); }

	/* ------------------------------------------------ ubus `uci` methods */

	static formatSection(s, index) {
		const out = { '.anonymous': !!s['.anonymous'], '.type': s['.type'], '.name': s['.name'] };
		if (index != null) out['.index'] = index;
		for (const [k, v] of Object.entries(s)) if (k[0] !== '.') out[k] = clone(v);
		return out;
	}

	ubus(sid, method, args) {
		const fn = Object.hasOwn(UciStore.prototype, `m_${method}`) ? this[`m_${method}`] : null;
		if (!fn) return [3]; // UBUS_STATUS_METHOD_NOT_FOUND
		args ??= {};
		if (args.config != null && !validName(args.config)) return [2];
		if (!validRef(args.section) || (args.option != null && !validName(args.option))) return [2];
		return fn.call(this, sid, args);
	}

	m_configs() {
		return [0, { configs: this.configNames() }];
	}

	m_get(sid, { config, section, option, type, match }) {
		const secs = this.view(sid, config);
		if (!secs) return [4]; // NOT_FOUND

		if (section != null) {
			const i = resolve(secs, section);
			if (i < 0) return [4];
			const s = secs[i];

			if (option != null) {
				if (option === '.type') return [0, { value: s['.type'] }];
				if (!Object.hasOwn(s, option) || option[0] === '.') return [4];
				return [0, { value: clone(s[option]) }];
			}

			return [0, { values: UciStore.formatSection(s, i) }];
		}

		const values = {};

		secs.forEach((s, i) => {
			if (type && s['.type'] !== type) return;
			if (match && Object.entries(match).some(([k, v]) => String(s[k]) !== String(v))) return;
			values[s['.name']] = UciStore.formatSection(s, i);
		});

		return [0, { values }];
	}

	m_state(sid, args) { return this.m_get(sid, args); }

	m_add(sid, { config, type, name, values }) {
		if (!validName(config) || !validName(type)) return [2]; // INVALID_ARGUMENT

		const secs = this.view(sid, config) ?? [];
		let sname = name;
		let anon = false;

		if (sname == null) {
			anon = true;
			do { sname = 'cfg' + crypto.randomBytes(3).toString('hex'); } while (resolve(secs, sname) >= 0);
		}
		else if (!validName(sname)) return [2];
		else if (resolve(secs, sname) >= 0) return [0, { section: sname }];

		this.stage(sid, config, ['add', sname, type, anon || undefined]);

		for (const [k, v] of Object.entries(values ?? {}))
			if (validName(k)) this.stage(sid, config, ['set', sname, k, toValue(v)]);

		return [0, { section: sname }];
	}

	m_set(sid, { config, section, type, match, values }) {
		const secs = this.view(sid, config);
		if (!secs) return [4];

		let targets;

		if (section != null) {
			const i = resolve(secs, section);
			if (i < 0) return [4];
			targets = [secs[i]['.name']];
		}
		else {
			targets = secs.filter((s) => (!type || s['.type'] === type) &&
				(!match || Object.entries(match).every(([k, v]) => String(s[k]) === String(v)))).map((s) => s['.name']);
		}

		for (const sname of targets) {
			for (const [k, v] of Object.entries(values ?? {})) {
				if (!validName(k)) continue;
				if ((Array.isArray(v) && !v.length) || v === '')
					this.stage(sid, config, ['remove', sname, k]);
				else
					this.stage(sid, config, ['set', sname, k, toValue(v)]);
			}
		}

		return [0];
	}

	m_delete(sid, { config, section, type, match, option, options }) {
		const secs = this.view(sid, config);
		if (!secs) return [4];

		let targets;

		if (section != null) {
			const i = resolve(secs, section);
			if (i < 0) return [4];
			targets = [secs[i]['.name']];
		}
		else {
			targets = secs.filter((s) => (!type || s['.type'] === type) &&
				(!match || Object.entries(match).every(([k, v]) => String(s[k]) === String(v)))).map((s) => s['.name']);
		}

		for (const sname of targets) {
			if (option != null) this.stage(sid, config, ['remove', sname, option]);
			else if (Array.isArray(options)) options.filter(validName).forEach((o) => this.stage(sid, config, ['remove', sname, o]));
			else this.stage(sid, config, ['remove', sname]);
		}

		return [0];
	}

	m_rename(sid, { config, section, option, name }) {
		const secs = this.view(sid, config);
		if (!secs || resolve(secs, section) < 0) return [4];
		if (!validName(name)) return [2];
		const sname = secs[resolve(secs, section)]['.name'];
		this.stage(sid, config, option != null ? ['rename', sname, option, name] : ['rename', sname, name]);
		return [0];
	}

	m_order(sid, { config, sections }) {
		const secs = this.view(sid, config);
		if (!secs || !Array.isArray(sections)) return [2];
		sections.forEach((s, i) => { if (resolve(secs, s) >= 0) this.stage(sid, config, ['order', s, String(i)]); });
		return [0];
	}

	m_changes(sid, { config }) {
		const st = this.staged.get(sid) ?? {};
		const fmt = (ops) => ops.map(([kind, s, a, b]) => {
			if (kind === 'add') return ['add', s, a];
			if (kind === 'set' && Array.isArray(b)) return ['set', s, a, b.join(' ')];
			return [kind, s, a, b].filter((x) => x !== undefined && x !== true);
		});

		if (config != null) return [0, { changes: fmt(st[config] ?? []) }];

		const changes = {};
		for (const [c, ops] of Object.entries(st)) if (ops.length) changes[c] = fmt(ops);
		return [0, { changes }];
	}

	m_revert(sid, { config }) {
		const st = this.staged.get(sid);
		if (st) delete st[config];
		return [0];
	}

	m_commit(sid, { config }) {
		const st = this.staged.get(sid);
		const ops = st?.[config];

		if (ops?.length) {
			const next = this.view(sid, config);
			this.setCommitted(sid, config, next);
			delete st[config];
			this.listeners.forEach((fn) => fn(config, sid));
		}

		return [0];
	}

	setCommitted(sid, config, secs) {
		if (this.shared) {
			if (secs) this.configs[config] = secs; else delete this.configs[config];
			this.persist(config);
		}
		else {
			(bag(sid).uci ??= Object.create(null))[config] = secs;
		}
	}

	/* Holder of the pending-rollback record: global when shared, else per session. */
	rollbackHolder(sid) { return this.shared ? this : bag(sid); }

	/* Apply with optional rollback, as `uci apply` + `uci confirm` do in rpcd. */
	m_apply(sid, { rollback, timeout }) {
		const st = this.staged.get(sid) ?? {};
		const pending = Object.keys(st).filter((c) => st[c]?.length);

		if (rollback) {
			const holder = this.rollbackHolder(sid);
			if (holder.uciRollback) return [6]; // PERMISSION_DENIED: apply already pending
			if (!pending.length) return [5]; // NO_DATA

			const snapshot = Object.fromEntries(pending.map((c) => [c, clone(this.committed(c, sid))]));
			pending.forEach((c) => this.m_commit(sid, { config: c }));

			const t = Math.max(+timeout || 90, 5) * 1000;
			holder.uciRollback = {
				timer: setTimeout(() => {
					for (const [c, secs] of Object.entries(snapshot)) {
						if (this.shared) this.setCommitted(sid, c, secs);
						else if (secs) (holder.uci ??= {})[c] = secs;
						else delete holder.uci?.[c];
						this.listeners.forEach((fn) => fn(c, sid));
					}
					holder.uciRollback = null;
					console.log('[uci] apply not confirmed in time, rolled back:', Object.keys(snapshot).join(', '));
				}, t)
			};
		}

		return [0];
	}

	m_confirm(sid) {
		const holder = this.rollbackHolder(sid);
		if (!holder.uciRollback) return [5];
		clearTimeout(holder.uciRollback.timer);
		holder.uciRollback = null;
		return [0];
	}

	m_rollback(sid) {
		return [this.rollbackHolder(sid).uciRollback ? 0 : 5];
	}
}
