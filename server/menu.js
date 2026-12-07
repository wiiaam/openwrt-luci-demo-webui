// Port of the menu/page-tree parts of luci-base's ucode dispatcher: builds
// the tree from the vendored packages' menu.d JSON files, evaluates fs/uci
// dependencies against the fake device, and resolves request paths.

import fs from 'node:fs';
import path from 'node:path';

const SCHEMA = { action: 'object', auth: 'object', cors: 'boolean', css: 'string', depends: 'object', order: 'number', setgroup: 'string', setuser: 'string', title: 'string', wildcard: 'boolean', firstchild_ineligible: 'boolean' };
const typeOf = (v) => (Array.isArray(v) ? 'array' : v === null ? 'null' : typeof v);

export class Menu {
	constructor({ packages, uci, fakefs }) {
		this.uci = uci;
		this.fakefs = fakefs;
		this.specs = [];

		for (const pkg of packages) {
			const dir = path.join(pkg, 'root/usr/share/luci/menu.d');
			if (!fs.existsSync(dir)) continue;
			for (const f of fs.readdirSync(dir).filter((n) => n.endsWith('.json')).sort())
				this.specs.push(JSON.parse(fs.readFileSync(path.join(dir, f), 'utf8')));
		}

		this.aclGroups = new Set();
		for (const pkg of packages) {
			const dir = path.join(pkg, 'root/usr/share/rpcd/acl.d');
			if (!fs.existsSync(dir)) continue;
			for (const f of fs.readdirSync(dir).filter((n) => n.endsWith('.json')))
				Object.keys(JSON.parse(fs.readFileSync(path.join(dir, f), 'utf8'))).forEach((g) => this.aclGroups.add(g));
		}
	}

	/* The demo session holds every ACL group with read and write access. */
	sessionAcls() {
		const groups = {};
		for (const g of this.aclGroups) groups[g] = ['read', 'write'];
		return { 'access-group': groups, ubus: { '*': ['*'] }, uci: { '*': ['read', 'write'] } };
	}

	/* Rebuilt on every request so that committed UCI changes (e.g. adding a
	 * wifi-device) immediately show or hide dependent pages. */
	tree() {
		const tree = { action: { type: 'firstchild' } };

		for (const data of this.specs) {
			for (const [p, spec] of Object.entries(data)) {
				if (typeOf(spec) !== 'object') continue;

				let node = tree;
				let hasWildcard = false;

				for (const s of p.match(/[^/]+/g) ?? []) {
					if (s[0] === '*') { node.wildcard = true; hasWildcard = true; break; }
					node.children ??= {};
					node.children[s] ??= { satisfied: true };
					node = node.children[s];
				}

				if (node === tree) continue;

				for (const [k, t] of Object.entries(SCHEMA)) if (typeOf(spec[k]) === t) node[k] = structuredClone(spec[k]);

				if (hasWildcard && typeOf(spec.action) === 'object') node.wildcardaction = structuredClone(spec.action);
				else if (typeOf(spec.action) === 'object') node.action = structuredClone(spec.action);

				node.satisfied = this.checkDepends(spec);
			}
		}

		return tree;
	}

	/* ------------------------------------------------------ depends */

	checkFs(spec) {
		for (const [p, kind] of Object.entries(spec)) {
			const st = this.fakefs.stat(p);
			if (kind === 'directory' && !(this.fakefs.list(p)?.length)) return false;
			if (kind === 'executable' && (st?.type !== 'file' || st.user_exec === false)) return false;
			if (kind === 'file' && st?.type !== 'file') return false;
			if (kind === 'absent' && st != null) return false;
		}
		return true;
	}

	checkUciOptions(s, opts) {
		if (typeof opts === 'string') return s['.type'] === opts;
		if (opts === true) return Object.keys(s).some((k) => k[0] !== '.');
		if (typeOf(opts) === 'object') {
			for (const [o, v] of Object.entries(opts)) {
				const sv = s[o];
				if (Array.isArray(sv)) { if (!sv.includes(v)) return false; }
				else if (v === true) { if (sv == null) return false; }
				else if (sv != v) return false;
			}
		}
		return true;
	}

	checkUciSection(conf, sect) {
		for (const [section, opts] of Object.entries(sect)) {
			const m = section.match(/^@([A-Za-z0-9_-]+)$/);
			if (m) {
				if (!this.uci.sections(conf, m[1]).some((s) => this.checkUciOptions(s, opts))) return false;
			}
			else {
				const s = this.uci.sections(conf).find((x) => x['.name'] === section);
				if (!s || !this.checkUciOptions(s, opts)) return false;
			}
		}
		return true;
	}

	checkUci(conf) {
		for (const [config, values] of Object.entries(conf)) {
			if (values === true) { if (!this.uci.sections(config).length) return false; }
			else if (typeOf(values) === 'object') { if (!this.checkUciSection(config, values)) return false; }
		}
		return true;
	}

	checkDepends(spec) {
		const alt = (v) => (Array.isArray(v) ? v : [v]);
		if (['array', 'object'].includes(typeOf(spec?.depends?.fs)) && !alt(spec.depends.fs).some((a) => this.checkFs(a))) return false;
		if (['array', 'object'].includes(typeOf(spec?.depends?.uci)) && !alt(spec.depends.uci).some((a) => this.checkUci(a))) return false;
		return true;
	}

	/* ---------------------------------------------------- resolving */

	static weight(node) {
		return Math.min(node.order ?? 9999, 9999) + (node.auth?.login ? 10000 : 0);
	}

	static ctxAppend(ctx, name, node) {
		(ctx.path ??= []).push(name);
		(ctx.acls ??= []).push(...(node?.depends?.acl ?? []));
		ctx.auth = node.auth ?? ctx.auth;
		ctx.cors = node.cors || ctx.cors;
		return ctx;
	}

	resolveFirstchild(node, ctx) {
		let cand = null, candCtx = null;

		for (const [name, child] of Object.entries(node.children ?? {})) {
			if (!child.satisfied || !child.title || typeOf(child.action) !== 'object') continue;

			const childCtx = Menu.ctxAppend(structuredClone(ctx), name, child);

			if (child.action.type === 'firstchild') {
				if ((!cand || Menu.weight(cand) > Menu.weight(child)) && this.resolveFirstchild(child, childCtx)) {
					cand = child; candCtx = childCtx;
				}
			}
			else if (!child.firstchild_ineligible && (!cand || Menu.weight(cand) > Menu.weight(child))) {
				cand = child; candCtx = childCtx;
			}
		}

		if (!cand) return false;
		Object.assign(ctx, candCtx);
		return true;
	}

	resolve(tree, requestPath) {
		let node = tree;
		const ctx = {};

		for (let i = 0; i < requestPath.length; i++) {
			const s = requestPath[i];
			node = node.children?.[s];

			if (!node?.satisfied) { node = null; break; }

			Menu.ctxAppend(ctx, s, node);

			if (node.wildcard) {
				const next = requestPath[i + 1];
				if (!(next && node.children?.[next]?.satisfied)) {
					ctx.request_args = requestPath.slice(i + 1);
					ctx.request_path = [...(ctx.path ?? []), ...ctx.request_args];
					break;
				}
			}
		}

		if (node?.action?.type === 'firstchild') this.resolveFirstchild(node, ctx);

		ctx.path ??= [];
		ctx.acls ??= [];
		ctx.request_args ??= [];
		ctx.request_path ??= [...requestPath];

		let resolved = tree;
		for (const s of ctx.path) resolved = resolved?.children?.[s];

		/* Like upstream, an unknown path resolves to its deepest valid
		 * ancestor; if that is a firstchild node the caller answers 404. */
		return { node: resolved ?? tree, ctx, found: node != null };
	}
}
