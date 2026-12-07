#!/usr/bin/env node
// Fake OpenWrt backend for the real LuCI web interface.
//
// Serves upstream LuCI's static assets from vendor/luci and emulates the
// pieces of an OpenWrt device the browser talks to: the ucode dispatcher at
// /cgi-bin/luci, uhttpd's ubus JSON-RPC endpoint at /ubus, and the cgi-io
// helpers at /cgi-bin/cgi-{exec,download,upload,backup}.

import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import zlib from 'node:zlib';

import { ROOT, VENDOR, DATA, STATE } from './paths.js';
import { UciStore, serialize } from './uci.js';
import { Device } from './device.js';
import { FakeFS } from './fakefs.js';
import { Menu } from './menu.js';
import { Sessions } from './sessions.js';
import { Ubus } from './ubus.js';
import * as T from './templates.js';
import { setShared, withSession, dropBag } from './scope.js';

const PORT = +(process.env.PORT ?? 8080);
const HOST = process.env.HOST ?? '127.0.0.1';
/* Behind a TLS-terminating reverse proxy, set TRUST_PROXY=1 so the session
 * cookie is marked Secure when the proxy reports X-Forwarded-Proto: https. */
const TRUST_PROXY = /^(1|true|yes)$/i.test(process.env.TRUST_PROXY ?? '');

/* Request size limits. Nothing in LuCI posts more than a few KiB except the
 * firmware/backup upload, which is capped separately and never retained. */
const MAX_BODY = 1024 * 1024;
const MAX_UPLOAD = +(process.env.LUCI_DEMO_MAX_UPLOAD ?? 64 * 1024 * 1024);
const MAX_CONCURRENT_UPLOADS = 4;
let activeUploads = 0;
const SCRIPT = '/cgi-bin/luci';
const STARTED = Math.floor(Date.now() / 1000);

if (!fs.existsSync(path.join(VENDOR, 'modules/luci-base'))) {
	console.error('vendor/luci is missing: run `mise run setup` (or `npm run setup`) first.');
	process.exit(1);
}

if (process.argv.includes('--reset')) fs.rmSync(STATE, { recursive: true, force: true });

/* Read-only demo by default: every login session edits and applies against
 * its own private copy of the device state, which is discarded when the
 * session ends. --persist (or LUCI_DEMO_PERSIST=1) makes changes global and
 * saves committed UCI config to .state/. */
const PERSIST = process.argv.includes('--persist') || /^(1|true|yes)$/i.test(process.env.LUCI_DEMO_PERSIST ?? '');
setShared(PERSIST);

/* ------------------------------------------------------------- wiring */

const PACKAGES = ['modules', 'applications', 'protocols', 'libs', 'themes']
	.flatMap((kind) => {
		const dir = path.join(VENDOR, kind);
		return fs.existsSync(dir) ? fs.readdirSync(dir).map((p) => path.join(dir, p)) : [];
	})
	.filter((p) => fs.statSync(p).isDirectory());

const HTDOCS = PACKAGES.map((p) => path.join(p, 'htdocs')).filter((p) => fs.existsSync(p));

const PROTOCOLS = new Set(HTDOCS.flatMap((h) => {
	const d = path.join(h, 'luci-static/resources/protocol');
	return fs.existsSync(d) ? fs.readdirSync(d).filter((f) => f.endsWith('.js')).map((f) => f.slice(0, -3)) : [];
}));

const uci = new UciStore({ seedDir: path.join(DATA, 'etc/config'), stateDir: path.join(STATE, 'etc/config'), shared: PERSIST });
const device = new Device({ dataDir: DATA, uci });
const fakefs = new FakeFS({ device, uci, htdocs: HTDOCS });
const menu = new Menu({ packages: PACKAGES, uci, fakefs });

const sessions = new Sessions({
	checkPassword: (pw) => device.password == null || pw === device.password,
	acls: () => menu.sessionAcls(),
	onDestroy: (sid) => { uci.dropSession(sid); dropBag(sid); }
});

const ubus = new Ubus({ uci, device, sessions, fakefs, protocols: PROTOCOLS });

/* Pending checked applies awaiting confirmation: token -> { sid, deadline } */
const pendingConfirms = new Map();

const pendingFor = (sid) => {
	for (const [token, p] of pendingConfirms) {
		if (p.deadline < Date.now()) pendingConfirms.delete(token);
		else if (p.sid === sid) return { token, ...p };
	}
	return null;
};

uci.onCommit((config, sid) => console.log(`[uci] committed ${config}${PERSIST ? '' : ` (session ${String(sid).slice(0, 8)}… only)`}`));

const VERSION = {
	luciname: device.facts.luci.branch,
	luciversion: device.facts.luci.revision,
	distname: device.facts.release.distribution,
	distversion: device.facts.release.version,
	distrevision: device.facts.release.revision,
	disturl: 'https://openwrt.org/'
};

/* ------------------------------------------------------------ helpers */

const MIME = {
	'.js': 'application/javascript; charset=UTF-8', '.css': 'text/css; charset=UTF-8', '.html': 'text/html; charset=UTF-8',
	'.svg': 'image/svg+xml', '.png': 'image/png', '.gif': 'image/gif', '.jpg': 'image/jpeg', '.ico': 'image/x-icon',
	'.json': 'application/json', '.woff': 'font/woff', '.woff2': 'font/woff2', '.ttf': 'font/ttf', '.txt': 'text/plain'
};

class TooLarge extends Error {}

function readBody(req, limit = MAX_BODY) {
	return new Promise((resolve, reject) => {
		if (+req.headers['content-length'] > limit) { req.resume(); return reject(new TooLarge()); }
		const chunks = [];
		let size = 0;
		req.on('data', (c) => {
			size += c.length;
			if (size > limit) { chunks.length = 0; req.removeAllListeners('data'); req.resume(); reject(new TooLarge()); return; }
			chunks.push(c);
		});
		req.on('end', () => resolve(Buffer.concat(chunks)));
		req.on('error', reject);
	});
}

function parseCookies(req) {
	const out = {};
	for (const part of (req.headers.cookie ?? '').split(';')) {
		const i = part.indexOf('=');
		if (i > 0) out[part.slice(0, i).trim()] = decodeURIComponent(part.slice(i + 1).trim());
	}
	return out;
}

function parseMultipart(buf, contentType) {
	const m = contentType.match(/boundary=(?:"([^"]+)"|([^;]+))/);
	if (!m) return {};
	const boundary = Buffer.from(`--${m[1] ?? m[2]}`);
	const fields = {};
	let pos = buf.indexOf(boundary);

	while (pos >= 0) {
		const start = pos + boundary.length;
		if (buf.slice(start, start + 2).toString() === '--') break;
		const headEnd = buf.indexOf('\r\n\r\n', start);
		if (headEnd < 0) break;
		const head = buf.slice(start, headEnd).toString();
		const next = buf.indexOf(boundary, headEnd);
		const body = buf.slice(headEnd + 4, next < 0 ? buf.length : next - 2);
		const name = head.match(/name="([^"]*)"/)?.[1];
		if (name != null) fields[name] = head.includes('filename=') ? body : body.toString();
		pos = next;
	}

	return fields;
}

async function formValues(req, url, limit = MAX_BODY) {
	const out = Object.fromEntries(url.searchParams);
	if (req.method !== 'POST') return out;

	const type = req.headers['content-type'] ?? '';
	const body = await readBody(req, limit);

	if (type.startsWith('application/x-www-form-urlencoded'))
		Object.assign(out, Object.fromEntries(new URLSearchParams(body.toString())));
	else if (type.startsWith('multipart/form-data'))
		Object.assign(out, parseMultipart(body, type));
	else
		out.__body = body;

	return out;
}

/* LuCI itself needs inline scripts and eval (its class loader), so the CSP
 * cannot stop script injection outright; it does stop exfiltration to other
 * origins, framing, plugins and <base>/form hijacking. */
const SECURITY_HEADERS = {
	'X-Frame-Options': 'SAMEORIGIN',
	'X-Content-Type-Options': 'nosniff',
	'Referrer-Policy': 'same-origin',
	'Cross-Origin-Opener-Policy': 'same-origin',
	'Content-Security-Policy': "default-src 'self'; script-src 'self' 'unsafe-inline' 'unsafe-eval'; style-src 'self' 'unsafe-inline'; " +
		"img-src 'self' data: blob:; connect-src 'self'; object-src 'none'; base-uri 'self'; form-action 'self'; frame-ancestors 'self'"
};

function send(res, status, body, headers = {}) {
	res.writeHead(status, { 'Cache-Control': 'no-cache', ...SECURITY_HEADERS, ...headers });
	res.end(body);
}

const isHttps = (req) => TRUST_PROXY && String(req.headers['x-forwarded-proto'] ?? '').split(',')[0].trim() === 'https';
const cookieFlags = (req) => `path=${buildUrl()}; SameSite=strict; HttpOnly${isHttps(req) ? '; Secure' : ''}`;

const sendJSON = (res, status, obj, headers = {}) => send(res, status, JSON.stringify(obj), { 'Content-Type': 'application/json; charset=UTF-8', ...headers });
const sendHTML = (res, status, html, headers = {}) => send(res, status, html, { 'Content-Type': 'text/html; charset=UTF-8', ...headers });
const redirect = (res, location, headers = {}) => send(res, 302, '', { Location: location, ...headers });

function buildUrl(...parts) {
	const segs = parts.filter((p) => /^[A-Za-z0-9_%.\/,;-]+$/.test(p));
	return segs.length ? `${SCRIPT}/${segs.join('/')}` : `${SCRIPT}/`;
}

function pageEnv(ctx, dispatched, extra = {}) {
	const mediaurl = uci.getOption('luci', 'main', 'mediaurlbase') ?? '/luci-static/bootstrap';
	const themeName = path.basename(mediaurl);
	const theme = ['bootstrap', 'bootstrap-dark', 'bootstrap-light'].includes(themeName) ? themeName : 'bootstrap';
	const num = (k, d) => +(uci.getOption('luci', 'apply', k) ?? d) || d;

	return {
		hostname: device.hostname,
		theme,
		media: theme === 'bootstrap' ? mediaurl : '/luci-static/bootstrap',
		resource: uci.getOption('luci', 'main', 'resourcebase') ?? '/luci-static/resources',
		scriptname: SCRIPT,
		pathinfo: '/' + (ctx.request_path ?? []).join('/'),
		ubuspath: uci.getOption('luci', 'main', 'ubuspath') ?? '/ubus/',
		pollinterval: +(uci.getOption('luci', 'main', 'pollinterval') ?? 5) || 5,
		apply: { rollback: num('rollback', 90), holdoff: num('holdoff', 4), timeout: num('timeout', 5), display: num('display', 1.5) },
		version: VERSION,
		pkgsUpdateTime: STARTED,
		rollbackPending: (() => {
			const p = ctx.authsession && pendingFor(ctx.authsession);
			return p ? { remaining: Math.ceil((p.deadline - Date.now()) / 1000), token: p.token } : null;
		})(),
		noPassword: false,
		loginHint: device.password == null ? 'Demo device: log in as root with any password.' : null,
		ctx,
		dispatched,
		...extra
	};
}

function sessionFromCookie(req) {
	const c = parseCookies(req);
	return sessions.get(c.sysauth_https) ?? sessions.get(c.sysauth_http);
}

/* ---------------------------------------------------- static assets */

function serveStatic(req, res, urlPath) {
	/* luci-theme-bootstrap installs bootstrap-dark/-light as symlinks */
	const rel = path.posix.normalize(decodeURIComponent(urlPath)).replace(/^\/+/, '')
		.replace(/^luci-static\/bootstrap-(dark|light)\//, 'luci-static/bootstrap/');
	if (rel.startsWith('..')) return send(res, 400, 'Bad request');

	for (const root of HTDOCS) {
		const file = path.join(root, rel);
		if (!file.startsWith(root + path.sep)) continue;

		let st;
		try { st = fs.statSync(file); } catch { continue; }
		if (!st.isFile()) continue;

		const etag = `"${st.size.toString(16)}-${Math.floor(st.mtimeMs).toString(16)}"`;
		if (req.headers['if-none-match'] === etag) return send(res, 304, '');

		res.writeHead(200, {
			...SECURITY_HEADERS,
			'Content-Type': MIME[path.extname(file)] ?? 'application/octet-stream',
			'Content-Length': st.size,
			'Cache-Control': 'no-cache',
			ETag: etag
		});
		return req.method === 'HEAD' ? res.end() : fs.createReadStream(file).pipe(res);
	}

	send(res, 404, 'Not found', { 'Content-Type': 'text/plain' });
}

/* ------------------------------------------------- controller actions */

const ubusErrorHttp = { 0: [200, 'OK'], 2: [400, 'Invalid argument'], 3: [404, 'Method not found'], 4: [404, 'Not found'], 5: [204, 'No data'], 6: [403, 'Permission denied'] };

function sendUbusState(res, code) {
	const [status, msg] = ubusErrorHttp[code] ?? [500, 'Unknown error'];
	if (status === 204) return send(res, 204, '');
	send(res, status, msg, { 'Content-Type': 'text/plain' });
}

const actions = {
	'luci.controller.admin.index:action_translations': (req, res) =>
		send(res, 200, 'window.TR={};', { 'Content-Type': 'application/javascript; charset=UTF-8' }),

	'luci.controller.admin.index:action_ubus': async (req, res, { ctx, form }) => {
		let body;
		try { body = JSON.parse((form.__body ?? Buffer.alloc(0)).toString()); }
		catch { return sendJSON(res, 200, { jsonrpc: '2.0', id: null, error: { code: -32700, message: 'Parse error' } }); }
		sendJSON(res, 200, ubus.handle(body, ctx.authsession));
	},

	'luci.controller.admin.index:action_logout': (req, res, { ctx }) => {
		if (ctx.authsession) sessions.destroy(ctx.authsession);
		redirect(res, buildUrl(), { 'Set-Cookie': `sysauth_http=; expires=Thu, 01 Jan 1970 01:00:00 GMT; ${cookieFlags(req)}` });
	},

	'luci.controller.admin.index:action_menu': (req, res) => sendJSON(res, 200, menu.tree()),

	'luci.controller.admin.uci:action_apply_rollback': (req, res, { ctx }) => {
		const timeout = Math.max(+(uci.getOption('luci', 'apply', 'rollback') ?? 90) || 90, 90);
		const [code] = uci.m_apply(ctx.authsession, { rollback: true, timeout });
		if (code !== 0) return sendUbusState(res, code);
		const token = crypto.randomBytes(16).toString('hex');
		pendingConfirms.set(token, { sid: ctx.authsession, deadline: Date.now() + timeout * 1000 });
		sendJSON(res, 200, { token });
	},

	'luci.controller.admin.uci:action_apply_unchecked': (req, res, { ctx }) => {
		const [, { changes }] = uci.m_changes(ctx.authsession, {});
		for (const config of Object.keys(changes)) uci.m_commit(ctx.authsession, { config });
		send(res, 204, '');
	},

	'luci.controller.admin.uci:action_confirm': (req, res, { form }) => {
		/* confirm carries no session cookie requirement; the token identifies
		 * which session's apply is being confirmed */
		const p = pendingConfirms.get(form.token);
		if (!p || p.deadline < Date.now()) return sendUbusState(res, pendingConfirms.size ? 6 : 5);
		uci.m_confirm(p.sid);
		pendingConfirms.delete(form.token);
		sendUbusState(res, 0);
	},

	'luci.controller.admin.uci:action_revert': (req, res, { ctx }) => {
		const [, { changes }] = uci.m_changes(ctx.authsession, {});
		for (const config of Object.keys(changes)) uci.m_revert(ctx.authsession, { config });
		sendUbusState(res, 0);
	},

	'luci.controller.admin.network:remote_addr': (req, res) =>
		sendJSON(res, 200, { remote_addr: '192.168.1.142', inbound_devices: ['br-lan'], inbound_interfaces: ['lan'] })
};

/* ---------------------------------------------------------- dispatcher */

async function dispatch(req, res, url, reqPath, form) {
	const tree = menu.tree();
	const resolved = menu.resolve(tree, reqPath);
	const { ctx } = resolved;
	let node = resolved.node;

	form ??= await formValues(req, url);

	if (ctx.auth && Object.keys(ctx.auth).length) {
		let session = sessionFromCookie(req);

		if (!session && ctx.auth.login) {
			const user = form.luci_username;
			const pass = form.luci_password;

			/* Login CSRF: refuse credentials posted from another site, which
			 * could otherwise drop a visitor into an attacker-prepared session. */
			const origin = req.headers.origin;
			const crossSite = origin && origin !== 'null' && (() => { try { return new URL(origin).host !== req.headers.host; } catch { return true; } })();
			if (user != null && pass != null && !crossSite) session = sessions.login(user, pass);

			if (!session) {
				const env = pageEnv({ ...ctx, path: [] }, node);
				return sendHTML(res, 403, T.sysauthPage(env, { duser: 'root', fuser: user ?? null }), { 'X-LuCI-Login-Required': 'yes' });
			}

			const target = ctx.request_path.length ? ctx.request_path : ctx.path;
			return redirect(res, buildUrl(...target), {
				'Set-Cookie': `sysauth_http=${session.sid}; ${cookieFlags(req)}`
			});
		}

		if (!session) return send(res, 403, '', { 'X-LuCI-Login-Required': 'yes' });

		ctx.authsession = session.sid;
		ctx.authtoken = session.values.token;
		ctx.authuser = session.values.username;
	}
	else {
		const session = sessionFromCookie(req);
		if (session) { ctx.authsession = session.sid; ctx.authtoken = session.values.token; }
	}

	let action = node.action;
	if (ctx.request_args.length && node.wildcardaction) action = node.wildcardaction;
	if (action?.type === 'arcombine') action = ctx.request_args.length ? action.targets?.[1] : action.targets?.[0];

	if (ctx.cors && req.method === 'OPTIONS')
		return send(res, 200, '', { 'Access-Control-Allow-Origin': req.headers.origin ?? '*', 'Access-Control-Allow-Methods': 'GET, POST, OPTIONS' });

	const needsPost = action?.post === true || (action?.post && typeof action.post === 'object');
	if (needsPost) {
		if (req.method !== 'POST') return send(res, 405, '', { Allow: 'POST' });
		if (form.token !== ctx.authtoken) return sendHTML(res, 403, T.csrfPage(pageEnv(ctx, node)));
	}

	const env = () => pageEnv(ctx, node);

	switch (action?.type) {
	case 'view':
		return sendHTML(res, 200, T.viewPage(env(), action.path));

	case 'template':
		if (action.path === 'admin_status/index') return sendHTML(res, 200, T.statusIndexPage(env()));
		return sendHTML(res, 500, T.errorPage(env(), 500, 'Internal Server Error', `Template ${action.path} is not emulated by the demo backend.`));

	case 'function':
	case 'call': {
		const key = `${action.module}:${action.function}`;
		const fn = actions[key];
		if (fn) return fn(req, res, { ctx, form, node });
		return sendHTML(res, 500, T.errorPage(env(), 500, 'Internal Server Error', `Controller ${key} is not emulated by the demo backend.`));
	}

	case 'alias':
		return dispatch(req, res, url, [...action.path.split('/'), ...ctx.request_args], form);

	case 'rewrite':
		return dispatch(req, res, url, [...reqPath.slice(action.remove ?? 0), ...action.path.split('/'), ...ctx.request_args], form);

	case 'firstchild':
	case undefined:
		return sendHTML(res, 404, T.errorPage(env(), 404, 'Not Found', `No page is registered at '/${ctx.request_path.join('/')}'.\nIf this url belongs to an extension, make sure it is properly installed.`));

	default:
		return sendHTML(res, 500, T.errorPage(env(), 500, 'Internal Server Error', `Unhandled action type ${action?.type}`));
	}
}

/* ---------------------------------------------------------- cgi-io */

function splitCommand(cmd) {
	const out = [];
	let cur = '', esc = false, any = false;
	for (const ch of cmd) {
		if (esc) { cur += ch; esc = false; any = true; }
		else if (ch === '\\') esc = true;
		else if (/\s/.test(ch)) { if (any) out.push(cur); cur = ''; any = false; }
		else { cur += ch; any = true; }
	}
	if (any) out.push(cur);
	return out;
}

function tarGz(files) {
	const blocks = [];
	const now = Math.floor(Date.now() / 1000);
	for (const [name, content] of files) {
		const data = Buffer.from(content);
		const h = Buffer.alloc(512);
		h.write(name, 0, 100);
		h.write('0000644\0', 100); h.write('0000000\0', 108); h.write('0000000\0', 116);
		h.write(data.length.toString(8).padStart(11, '0') + '\0', 124);
		h.write(now.toString(8).padStart(11, '0') + '\0', 136);
		h.write('        ', 148); h.write('0', 156); h.write('ustar\0', 257); h.write('00', 263);
		let sum = 0; for (const b of h) sum += b;
		h.write(sum.toString(8).padStart(6, '0') + '\0 ', 148);
		blocks.push(h, data, Buffer.alloc((512 - (data.length % 512)) % 512));
	}
	blocks.push(Buffer.alloc(1024));
	return zlib.gzipSync(Buffer.concat(blocks));
}

async function cgiIo(req, res, url, which) {
	let form;

	if (which === 'cgi-upload') {
		/* The session id travels inside the multipart body, so the body must be
		 * read before it can be checked: bound how many run at once. */
		if (activeUploads >= MAX_CONCURRENT_UPLOADS) { req.resume(); return send(res, 503, 'Upload capacity exceeded, try again shortly', { 'Content-Type': 'text/plain', 'Retry-After': '10' }); }
		activeUploads++;
		try { form = await formValues(req, url, MAX_UPLOAD); }
		finally { activeUploads--; }
	}
	else {
		form = await formValues(req, url);
	}

	const session = sessions.get(form.sessionid);

	if (!session) return send(res, 403, 'Access to path denied by ACL', { 'Content-Type': 'text/plain' });

	return withSession(session.sid, () => cgiIoAction(res, form, which));
}

function cgiIoAction(res, form, which) {
	switch (which) {
	case 'cgi-exec': {
		const [cmd, ...args] = splitCommand(form.command ?? '');
		const r = fakefs.exec(cmd, args);
		if (r.code === 127) return send(res, 403, 'Access to command denied by ACL', { 'Content-Type': 'text/plain' });
		return send(res, 200, r.stdout + (form.stderr === '1' ? r.stderr : ''), { 'Content-Type': 'text/plain' });
	}

	case 'cgi-download': {
		const data = fakefs.read(form.path);
		if (data == null) return send(res, 404, 'No such file', { 'Content-Type': 'text/plain' });
		/* Never honour the client-supplied mimetype or render inline: the
		 * content was written by a visitor, so serving it as HTML on this
		 * origin would be stored XSS. */
		const name = String(form.filename ?? form.path.split('/').pop() ?? 'download').replace(/[^A-Za-z0-9._-]/g, '_').slice(0, 100) || 'download';
		return send(res, 200, data, {
			'Content-Type': 'application/octet-stream',
			'Content-Disposition': `attachment; filename="${name}"`
		});
	}

	case 'cgi-upload': {
		const data = Buffer.isBuffer(form.filedata) ? form.filedata : Buffer.from(form.filedata ?? '');
		/* The demo never inspects uploads (sysupgrade and restore are
		 * simulated), so keep only a small placeholder, not the bytes. */
		fakefs.write(String(form.filename ?? '/tmp/upload'), `[uploaded ${data.length} bytes]\n`);
		return sendJSON(res, 200, {
			size: data.length,
			checksum: crypto.createHash('md5').update(data).digest('hex'),
			sha256sum: crypto.createHash('sha256').update(data).digest('hex')
		});
	}

	case 'cgi-backup': {
		const files = uci.configNames().map((c) => [`etc/config/${c}`, serialize(uci.committed(c))]);
		for (const f of ['/etc/crontabs/root', '/etc/rc.local', '/etc/sysupgrade.conf', '/etc/dropbear/authorized_keys'])
			files.push([f.slice(1), fakefs.read(f) ?? '']);
		const date = new Date().toISOString().slice(0, 10);
		return send(res, 200, tarGz(files), {
			'Content-Type': 'application/x-targz',
			'Content-Disposition': `attachment; filename="backup-${device.hostname}-${date}.tar.gz"`
		});
	}
	}
}

/* ------------------------------------------------------------- server */

const server = http.createServer(async (req, res) => {
	const url = new URL(req.url, 'http://localhost');
	const p = url.pathname;

	try {
		if (p === '/' || p === '/index.html') return redirect(res, `${SCRIPT}/`);

		if (p.startsWith('/luci-static/')) return serveStatic(req, res, p);

		if (p === '/ubus' || p === '/ubus/') {
			if (req.method !== 'POST') return send(res, 400, '');
			let body;
			const raw = await readBody(req); // throws TooLarge -> 413
			try { body = JSON.parse(raw.toString()); }
			catch { return sendJSON(res, 200, { jsonrpc: '2.0', id: null, error: { code: -32700, message: 'Parse error' } }); }
			return sendJSON(res, 200, ubus.handle(body));
		}

		const cgi = p.match(/^\/cgi-bin\/(cgi-(?:exec|download|upload|backup))$/);
		if (cgi) return await cgiIo(req, res, url, cgi[1]);

		if (p === SCRIPT || p.startsWith(SCRIPT + '/')) {
			const segs = p.slice(SCRIPT.length).split('/').filter(Boolean).map(decodeURIComponent);
			return await withSession(sessionFromCookie(req)?.sid, () => dispatch(req, res, url, segs));
		}

		send(res, 404, 'Not found', { 'Content-Type': 'text/plain' });
	}
	catch (e) {
		if (e instanceof TooLarge) {
			if (!res.headersSent) send(res, 413, 'Request entity too large', { 'Content-Type': 'text/plain', Connection: 'close' });
			return;
		}
		console.error(`[http] ${req.method} ${req.url}:`, e);
		if (!res.headersSent) send(res, 500, 'Internal Server Error', { 'Content-Type': 'text/plain' });
	}
});

server.listen(PORT, HOST, () => {
	const rel = (p) => path.relative(ROOT, p) || '.';
	console.log(`LuCI demo backend listening on http://${HOST === '0.0.0.0' ? 'localhost' : HOST}:${PORT}/`);
	console.log(`  LuCI sources: ${rel(VENDOR)} (${PACKAGES.length} packages)`);
	if (PERSIST)
		console.log(`  Mode:         persist: changes are global and saved to ${rel(path.join(STATE, 'etc/config'))} (--reset to discard)`);
	else
		console.log(`  Mode:         read-only demo: each session edits a private copy of ${rel(path.join(DATA, 'etc/config'))}, discarded on logout (--persist to save)`);
	console.log(`  Login:        root / ${device.password == null ? '<any password>' : '<LUCI_PASSWORD>'}`);
	if (PERSIST && !['127.0.0.1', '::1', 'localhost'].includes(HOST))
		console.warn('  WARNING:      persist mode on a non-loopback address lets any visitor change the device for everyone. Do not expose this publicly.');
});

server.headersTimeout = 20_000;
server.requestTimeout = 120_000;

/* Exit promptly on SIGTERM/SIGINT (e.g. `docker stop`, where Node is PID 1
 * and gets no default signal handling). */
for (const sig of ['SIGTERM', 'SIGINT']) {
	process.on(sig, () => {
		console.log(`[server] ${sig} received, shutting down`);
		server.close(() => process.exit(0));
		server.closeAllConnections();
		setTimeout(() => process.exit(0), 2000).unref();
	});
}
