// A small fake filesystem and command runner backing the `file` ubus object,
// the cgi-io endpoints (cgi-exec, cgi-download, cgi-upload, cgi-backup) and
// the menu's "fs" dependency checks.

import nodefs from 'node:fs';
import nodepath from 'node:path';
import { serialize } from './uci.js';
import { bag, peek, isShared } from './scope.js';

const EXECUTABLES = [
	'/sbin/fw3', '/sbin/fw4', '/usr/sbin/nft', '/usr/sbin/dnsmasq', '/usr/sbin/odhcpd', '/usr/sbin/dropbear',
	'/usr/sbin/uhttpd', '/sbin/block', '/sbin/ip', '/usr/libexec/ip-full', '/sbin/wifi', '/usr/sbin/hostapd',
	'/usr/sbin/wpa_supplicant', '/bin/ping', '/bin/ping6', '/usr/bin/traceroute', '/bin/traceroute6', '/usr/bin/nslookup',
	'/bin/dmesg', '/bin/kill', '/sbin/reboot', '/sbin/sysupgrade', '/sbin/firstboot', '/bin/tar', '/bin/umount',
	'/sbin/ifup', '/sbin/ifdown', '/usr/libexec/luci-peeraddr', '/usr/bin/apk', '/etc/init.d/cron',
	'/etc/init.d/firewall', '/etc/init.d/network', '/etc/init.d/dnsmasq', '/etc/init.d/uhttpd', '/etc/init.d/dropbear',
	'/usr/share/fw3/helpers.conf'
];

const DIRECTORIES = ['/', '/etc', '/etc/config', '/etc/init.d', '/etc/apk', '/etc/apk/keys', '/etc/dropbear', '/sys/class/leds', '/www', '/tmp', '/mnt', '/mnt/usb', '/proc', '/usr', '/usr/share'];

export class FakeFS {
	constructor({ device, uci, htdocs = [] }) {
		this.device = device;
		this.uci = uci;
		this.htdocs = htdocs; // /www is the union of the vendored packages' htdocs
		/* Written/removed paths live in the session bag (see scope.js), so a
		 * visitor's edits to crontab, SSH keys etc. stay private to them. */
		this.mtime = Math.floor(Date.now() / 1000) - 86400;
	}

	builtin(path) {
		const d = this.device;
		const f = d.facts;

		switch (path) {
		case '/etc/board.json': return JSON.stringify(d.board, null, '\t') + '\n';
		case '/etc/crontabs/root': return f.crontab;
		case '/etc/rc.local': return f.rc_local;
		case '/etc/sysupgrade.conf': return f.sysupgrade_conf;
		case '/proc/sys/kernel/hostname': return d.hostname + '\n';
		case '/proc/sys/net/netfilter/nf_conntrack_count': return `${d.conntrack.tcp + d.conntrack.udp + d.conntrack.other}\n`;
		case '/proc/sys/net/netfilter/nf_conntrack_max': return '65536\n';
		case '/etc/dropbear/authorized_keys': return '';
		case '/etc/apk/keys/openwrt-25.12.pem': return '-----BEGIN PUBLIC KEY-----\nMFkwEwYHKoZIzj0CAQYIKoZIzj0DAQcDQgAEdemoKeyOnlyNotARealKeyPleaseIgnore0\n00000000000000000000000000000000000000000000000000000000000000000000A==\n-----END PUBLIC KEY-----\n';
		case '/etc/openwrt_release': return `DISTRIB_ID='${f.release.distribution}'\nDISTRIB_RELEASE='${f.release.version}'\nDISTRIB_REVISION='${f.release.revision}'\nDISTRIB_TARGET='${f.release.target}'\nDISTRIB_DESCRIPTION='${f.release.description}'\n`;
		case '/usr/share/fw3/helpers.conf': return '';
		}

		const m = path.match(/^\/etc\/config\/([^/]+)$/);
		if (m && this.uci.committed(m[1])) return serialize(this.uci.committed(m[1]));

		return null;
	}

	/* Real files under /www, looked up across all package htdocs roots. */
	www(path) {
		if (path !== '/www' && !path.startsWith('/www/')) return null;
		const rel = nodepath.posix.normalize(path.slice(4) || '/');
		if (rel.startsWith('/..')) return null;
		const hits = [];
		for (const root of this.htdocs) {
			const full = nodepath.join(root, rel);
			try { hits.push({ full, st: nodefs.statSync(full) }); } catch {}
		}
		return hits.length ? hits : null;
	}

	get written() { return peek()?.files ?? new Map(); }
	get removed() { return peek()?.removedFiles ?? new Set(); }

	read(path) {
		if (this.removed.has(path)) return null;
		const www = this.www(path)?.find((h) => h.st.isFile());
		if (www) return nodefs.readFileSync(www.full, 'utf8');
		if (this.written.has(path)) return this.written.get(path);
		return this.builtin(path);
	}

	write(path, data, append) {
		const b = bag();
		if (!b || typeof path !== 'string' || path.length > 256) return false;
		const prev = append ? (this.read(path) ?? '') : '';
		/* per-session bounds: written files are visitor-controlled memory */
		if (prev.length + String(data).length > 256 * 1024) return false;
		if (!b.files?.has(path) && (b.files?.size ?? 0) >= 64) return false;
		b.removedFiles?.delete(path);
		(b.files ??= new Map()).set(path, prev + data);
		return true;
	}

	remove(path) {
		const b = bag();
		if (!b) return;
		b.files?.delete(path);
		(b.removedFiles ??= new Set()).add(path);
	}

	stat(path) {
		path = path.replace(/\/+$/, '') || '/';
		if (this.removed.has(path)) return null;

		const base = { path, inode: 1000 + path.length, uid: 0, gid: 0, atime: this.mtime, mtime: this.mtime, ctime: this.mtime };

		const www = this.www(path);
		if (www) {
			const dir = www.find((h) => h.st.isDirectory());
			if (dir) return { ...base, type: 'directory', size: 4096, mode: 0o40755 };
			return { ...base, type: 'file', size: www[0].st.size, mode: 0o100644 };
		}

		if (DIRECTORIES.includes(path)) return { ...base, type: 'directory', size: 4096, mode: 0o40755 };
		if (EXECUTABLES.includes(path)) return { ...base, type: 'file', size: 12345, mode: 0o100755, user_exec: true };
		if (path === '/tmp/firmware.bin' || path === '/tmp/backup.tar.gz' || this.read(path) != null) {
			const data = this.read(path) ?? '';
			return { ...base, type: 'file', size: data.length, mode: 0o100644 };
		}
		return null;
	}

	list(path) {
		path = path.replace(/\/+$/, '') || '/';

		const www = this.www(path)?.filter((h) => h.st.isDirectory());
		if (www?.length) {
			const seen = new Map();
			for (const { full } of www) {
				for (const d of nodefs.readdirSync(full, { withFileTypes: true })) {
					if (seen.has(d.name)) continue;
					const st = nodefs.statSync(nodepath.join(full, d.name));
					seen.set(d.name, { name: d.name, type: st.isDirectory() ? 'directory' : 'file', size: st.size, mode: st.isDirectory() ? 0o40755 : 0o100644, atime: this.mtime, mtime: this.mtime, ctime: this.mtime, inode: 1, uid: 0, gid: 0 });
				}
			}
			return [...seen.values()].sort((a, b) => a.name.localeCompare(b.name));
		}

		if (!DIRECTORIES.includes(path)) return null;

		const names = new Set();
		const prefix = path === '/' ? '/' : path + '/';
		const candidates = [...EXECUTABLES, ...DIRECTORIES, ...this.written.keys(),
			'/etc/board.json', '/etc/crontabs', '/etc/rc.local', '/etc/sysupgrade.conf', '/etc/apk/keys/openwrt-25.12.pem',
			...this.uci.configNames().map((c) => `/etc/config/${c}`)];

		for (const p of candidates) {
			if (!p.startsWith(prefix) || p === path || this.removed.has(p)) continue;
			names.add(p.slice(prefix.length).split('/')[0]);
		}

		if (path === '/sys/class/leds') Object.keys(this.device.facts.leds).forEach((l) => names.add(l));

		return [...names].sort().map((name) => {
			const full = prefix + name;
			const st = this.stat(full) ?? { type: 'directory', size: 0, mode: 0o40755 };
			return { name, type: st.type, size: st.size, mode: st.mode, atime: this.mtime, mtime: this.mtime, ctime: this.mtime, inode: 1, uid: 0, gid: 0 };
		});
	}

	/* -------------------------------------------------------- commands */

	exec(command, params = [], env = {}) {
		const out = (stdout, code = 0, stderr = '') => ({ code, stdout, stderr });
		const d = this.device;
		const args = params.map(String);
		const name = String(command).split('/').pop();

		switch (name) {
		case 'ip': {
			const v6 = args.includes('-6');
			const json = args.includes('-j');
			const what = args.find((a) => ['neigh', 'route', 'rule', 'addr', 'link'].includes(a));
			let data;
			if (what === 'neigh') data = v6 ? d.neigh6() : d.neigh4();
			else if (what === 'route') data = v6 ? d.routes6() : d.routes4();
			else if (what === 'rule') data = d.rules(v6);
			else data = [];
			if (json) return out(JSON.stringify(data) + '\n');
			return out(ipText(what, data));
		}

		case 'nft':
			return out(JSON.stringify(nftRuleset(this.uci)) + '\n');

		case 'dmesg':
			return out(d.facts.dmesg.map((l) => `<6>${l}`).join('\n') + '\n');

		case 'syslog-wrapper':
		case 'logread':
			return out(d.syslogText());

		case 'luci-peeraddr':
			return out(JSON.stringify({ remote_addr: '192.168.1.142', inbound_devices: ['br-lan'], inbound_interfaces: ['lan'] }) + '\n');

		case 'ping':
		case 'ping6': {
			const host = args.filter((a) => !a.startsWith('-') && !/^\d+$/.test(a)).pop() ?? 'openwrt.org';
			const ip = name === 'ping6' ? '2a03:b0c0:3:d0::1af1:1' : '64.226.122.113';
			const lines = [`PING ${host} (${ip}): 56 data bytes`];
			const times = [];
			for (let i = 0; i < 5; i++) { const t = 18 + Math.random() * 6; times.push(t); lines.push(`64 bytes from ${ip}: seq=${i} ttl=52 time=${t.toFixed(3)} ms`); }
			lines.push('', `--- ${host} ping statistics ---`, '5 packets transmitted, 5 packets received, 0% packet loss',
				`round-trip min/avg/max = ${Math.min(...times).toFixed(3)}/${(times.reduce((a, b) => a + b) / 5).toFixed(3)}/${Math.max(...times).toFixed(3)} ms`);
			return out(lines.join('\n') + '\n');
		}

		case 'traceroute':
		case 'traceroute6': {
			const host = args.filter((a) => !a.startsWith('-') && !/^\d+$/.test(a)).pop() ?? 'openwrt.org';
			const hops = ['203.0.113.1', '198.51.100.17', '198.51.100.94', '192.0.2.33', '64.226.122.113'];
			return out([`traceroute to ${host} (64.226.122.113), 20 hops max, 46 byte packets`,
				...hops.map((h, i) => ` ${i + 1}  ${h}  ${(2 + i * 4.1).toFixed(3)} ms  ${(2.3 + i * 4).toFixed(3)} ms  ${(2.1 + i * 4.2).toFixed(3)} ms`)].join('\n') + '\n');
		}

		case 'nslookup': {
			const host = args.filter((a) => !a.startsWith('-')).shift() ?? 'openwrt.org';
			return out(`Server:\t\t127.0.0.1\nAddress:\t127.0.0.1:53\n\nNon-authoritative answer:\nName:\t${host}\nAddress: 64.226.122.113\n\nNon-authoritative answer:\nName:\t${host}\nAddress: 2a03:b0c0:3:d0::1af1:1\n\n`);
		}

		case 'sysupgrade':
			if (args.includes('--list-backup'))
				return out(['/etc/config/dhcp', '/etc/config/dropbear', '/etc/config/firewall', '/etc/config/luci', '/etc/config/network', '/etc/config/system', '/etc/config/uhttpd', '/etc/config/wireless', '/etc/crontabs/root', '/etc/dropbear/dropbear_ed25519_host_key', '/etc/group', '/etc/passwd', '/etc/rc.local', '/etc/shadow', '/etc/sysupgrade.conf'].join('\n') + '\n');
			if (args.includes('--test')) return out('');
			console.log('[sysupgrade] pretending to flash/restore:', args.join(' '));
			return out('');

		case 'tar':
			return out('etc/config/\netc/config/network\netc/config/system\netc/config/wireless\n');

		case 'reboot':
			d.reboot();
			return out('');

		case 'firstboot':
			console.log('[system] factory reset requested (ignored in demo)');
			return out('');

		case 'iptables-save':
		case 'ip6tables-save':
			return out(''); // fw4 device: no legacy iptables rules

		case 'block':
		case 'umount':
		case 'kill':
		case 'ifup':
		case 'ifdown':
		case 'wifi':
		case 'mkdir':
			return out('');
		}

		if (String(command).startsWith('/etc/init.d/')) {
			console.log(`[rc] ${command} ${args.join(' ')}`);
			return out('');
		}

		return { code: 127, stdout: '', stderr: `sh: ${command}: not found\n` };
	}
}

function ipText(what, data) {
	return data.map((e) => {
		if (what === 'neigh') return `${e.dst} dev ${e.dev} lladdr ${e.lladdr} ${e.state.join(' ')}`;
		if (what === 'rule') return `${e.priority}:\tfrom ${e.src} lookup ${e.table}`;
		return [e.type, e.dst, e.gateway && `via ${e.gateway}`, `dev ${e.dev}`, e.protocol && `proto ${e.protocol}`, e.scope && `scope ${e.scope}`, e.prefsrc && `src ${e.prefsrc}`, e.metric && `metric ${e.metric}`].filter(Boolean).join(' ');
	}).join('\n') + '\n';
}

function nftRuleset(uci) {
	const items = [{ metainfo: { version: '1.1.1', release_name: 'Commodore Bullmoose #2', json_schema_version: 1 } }];
	let handle = 1;
	const T = { family: 'inet', table: 'fw4' };
	const rnd = (n) => Math.floor(Math.random() * n);
	const counter = () => ({ counter: { packets: rnd(90000), bytes: rnd(9e7) } });
	const chain = (name, extra = {}) => items.push({ chain: { ...T, name, handle: handle++, ...extra } });
	const rule = (chainName, expr, comment) => items.push({ rule: { ...T, chain: chainName, handle: handle++, expr, ...(comment ? { comment } : {}) } });
	const iif = (n) => ({ match: { op: '==', left: { meta: { key: 'iifname' } }, right: n } });
	const oif = (n) => ({ match: { op: '==', left: { meta: { key: 'oifname' } }, right: n } });
	const ctstate = (s) => ({ match: { op: 'in', left: { ct: { key: 'state' } }, right: s } });

	items.push({ table: { family: 'inet', name: 'fw4', handle: handle++ } });
	chain('input', { type: 'filter', hook: 'input', prio: 0, policy: 'accept' });
	chain('forward', { type: 'filter', hook: 'forward', prio: 0, policy: 'drop' });
	chain('output', { type: 'filter', hook: 'output', prio: 0, policy: 'accept' });
	chain('srcnat', { type: 'nat', hook: 'postrouting', prio: 100, policy: 'accept' });
	chain('dstnat', { type: 'nat', hook: 'prerouting', prio: -100, policy: 'accept' });

	rule('input', [iif('lo'), counter(), { accept: null }], '!fw4: Accept traffic from loopback');
	rule('input', [ctstate(['established', 'related']), counter(), { accept: null }], '!fw4: Allow inbound established and related flows');
	rule('forward', [ctstate(['established', 'related']), counter(), { accept: null }], '!fw4: Allow forwarded established and related flows');

	for (const z of uci.sections('firewall', 'zone')) {
		const devs = z.name === 'lan' ? ['br-lan'] : ['wan'];
		chain(`input_${z.name}`); chain(`forward_${z.name}`); chain(`output_${z.name}`);
		rule('input', [{ match: { op: '==', left: { meta: { key: 'iifname' } }, right: { set: devs } } }, { jump: { target: `input_${z.name}` } }], `!fw4: Handle ${z.name} IPv4/IPv6 input traffic`);
		rule('forward', [{ match: { op: '==', left: { meta: { key: 'iifname' } }, right: { set: devs } } }, { jump: { target: `forward_${z.name}` } }], `!fw4: Handle ${z.name} IPv4/IPv6 forward traffic`);
		rule(`input_${z.name}`, [counter(), { [z.input === 'ACCEPT' ? 'accept' : 'jump']: z.input === 'ACCEPT' ? null : { target: `reject_from_${z.name}` } }]);
		if (z.masq === '1') rule('srcnat', [oif(devs[0]), counter(), { masquerade: null }], `!fw4: Masquerade IPv4 ${z.name} traffic`);
	}

	for (const r of uci.sections('firewall', 'rule')) {
		if (!r.src) continue;
		const expr = [];
		if (r.proto && r.proto !== 'all') expr.push({ match: { op: '==', left: { meta: { key: 'l4proto' } }, right: r.proto === 'icmp' ? 'icmp' : r.proto } });
		if (r.dest_port) expr.push({ match: { op: '==', left: { payload: { protocol: r.proto === 'tcp' ? 'tcp' : 'udp', field: 'dport' } }, right: +r.dest_port } });
		expr.push(counter(), { [String(r.target ?? 'ACCEPT').toLowerCase() === 'accept' ? 'accept' : 'drop']: null });
		rule(`input_${r.src}`, expr, `!fw4: ${r.name ?? 'rule'}`);
	}

	return { nftables: items };
}
