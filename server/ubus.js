// ubus JSON-RPC emulation: the objects and methods LuCI's client code calls
// through /ubus (or the /cgi-bin/luci/admin/ubus fallback).

import zoneinfo from './zoneinfo.js';
import { withSession, isShared } from './scope.js';

const OK = 0, INVALID_ARGUMENT = 2, METHOD_NOT_FOUND = 3, NOT_FOUND = 4, NO_DATA = 5, PERMISSION_DENIED = 6;

export class Ubus {
	constructor({ uci, device, sessions, fakefs, protocols }) {
		this.protocols = protocols ?? new Set(['static', 'dhcp', 'none']);
		this.uci = uci;
		this.device = device;
		this.sessions = sessions;
		this.fs = fakefs;
		this.objects = this.buildObjects();
	}

	/* Signatures for `list`; value types are only informational. */
	signatures() {
		const out = {};
		for (const [obj, methods] of Object.entries(this.objects)) {
			out[obj] = {};
			for (const m of Object.keys(methods)) out[obj][m] = {};
		}
		return out;
	}

	call(sid, object, method, args) {
		if (object === 'session' && method === 'login') return this.objects.session.login(args, sid);

		/* rpcd's "unauthenticated" ACL (luci-base acl.d) plus session.access */
		const anonymous = (object === 'luci' && method === 'getFeatures') || (object === 'session' && method === 'access');

		if (!this.sessions.get(sid) && !anonymous)
			return { error: { code: -32002, message: 'Access denied' } };

		/* own properties only: never reach Object.prototype via names like
		 * "constructor" or "__proto__" */
		const methods = typeof object === 'string' && Object.hasOwn(this.objects, object) ? this.objects[object] : null;
		const fn = methods && typeof method === 'string' && Object.hasOwn(methods, method) ? methods[method] : null;
		if (typeof fn !== 'function') return { result: [methods ? METHOD_NOT_FOUND : NOT_FOUND] };
		if (args != null && (typeof args !== 'object' || Array.isArray(args))) return { result: [INVALID_ARGUMENT] };

		try {
			const r = withSession(sid, () => fn(args ?? {}, sid));
			if (Array.isArray(r)) return { result: r };
			if (r === undefined) return { result: [OK] };
			return { result: [OK, r] };
		}
		catch (e) {
			console.error(`[ubus] ${object}.${method} failed:`, e);
			return { result: [9] }; // UNKNOWN_ERROR
		}
	}

	/* JSON-RPC envelope handling, including batches. */
	handle(body, fallbackSid) {
		const one = (req) => {
			if (req?.jsonrpc !== '2.0' || typeof req.method !== 'string' || req.id == null)
				return { jsonrpc: '2.0', id: null, error: { code: -32600, message: 'Invalid request' } };

			if (req.method === 'list') {
				const sigs = this.signatures();
				if (req.params == null || (Array.isArray(req.params) && !req.params.length))
					return { jsonrpc: '2.0', id: req.id, result: Object.keys(sigs) };
				const rv = {};
				for (const p of [].concat(req.params)) if (typeof p === 'string' && Object.hasOwn(sigs, p)) rv[p] = sigs[p];
				return { jsonrpc: '2.0', id: req.id, result: rv };
			}

			if (req.method === 'call') {
				if (!Array.isArray(req.params) || req.params.length < 3)
					return { jsonrpc: '2.0', id: req.id, error: { code: -32600, message: 'Invalid parameters' } };

				let [sid, obj, fun, arg] = req.params;
				if (sid === '00000000000000000000000000000000' && fallbackSid) sid = fallbackSid;
				const r = this.call(sid, obj, fun, arg);
				return { jsonrpc: '2.0', id: req.id, ...r };
			}

			return { jsonrpc: '2.0', id: req.id, error: { code: -32601, message: 'Method not found' } };
		};

		if (Array.isArray(body) && body.length > 64)
			return { jsonrpc: '2.0', id: null, error: { code: -32600, message: 'Batch too large' } };

		return Array.isArray(body) ? body.map(one) : one(body);
	}

	buildObjects() {
		const { uci, device: dev, sessions, fs, protocols } = this;

		const uciMethods = {};
		for (const m of ['configs', 'get', 'state', 'add', 'set', 'delete', 'rename', 'order', 'changes', 'revert', 'commit', 'apply', 'confirm', 'rollback'])
			uciMethods[m] = (args, sid) => uci.ubus(sid, m, args);

		return {
			session: {
				login: (args) => {
					const s = sessions.login(args.username, args.password, args.timeout);
					return s ? { result: [OK, sessions.describe(s)] } : { result: [PERMISSION_DENIED] };
				},
				access: (args, sid) => ({ access: !!sessions.get(sid) }),
				get: (args, sid) => ({ values: sessions.get(sid)?.values ?? {} }),
				/* Only free-form keys: username and the CSRF token are server-owned. */
				set: (args, sid) => {
					const s = sessions.get(sid);
					if (!s || typeof args.values !== 'object' || args.values === null) return [INVALID_ARGUMENT];
					for (const [k, v] of Object.entries(args.values))
						if (/^[A-Za-z0-9_]{1,32}$/.test(k) && !['username', 'token', '__proto__', 'constructor', 'prototype'].includes(k) && Object.keys(s.values).length < 32)
							s.values[k] = typeof v === 'string' ? v.slice(0, 1024) : null;
				},
				destroy: (args, sid) => { sessions.destroy(sid); },
				list: (args, sid) => sessions.describe(sessions.get(sid))
			},

			uci: uciMethods,

			system: {
				board: () => dev.systemBoard(),
				info: () => dev.systemInfo(),
				reboot: () => { dev.reboot(); },
				validate_firmware_image: () => ({ tests: { fwtool_signature: true, fwtool_device_match: true }, valid: true, forceable: true, allow_backup: true })
			},

			luci: {
				getVersion: () => ({ revision: dev.facts.luci.revision, branch: dev.facts.luci.branch }),
				getFeatures: () => features(),
				getUnixtime: () => ({ result: Math.floor(Date.now() / 1000) }),
				setLocaltime: (a) => ({ result: a.localtime }),
				getTimezones: () => {
					const zn = uci.getOption('system', '@system[0]', 'zonename');
					const out = {};
					for (const [zone, tzstring] of zoneinfo) out[zone] = zn === zone ? { tzstring, active: true } : { tzstring };
					return out;
				},
				getInitList: (a) => {
					const out = {};
					for (const [name, start, stop, enabled] of dev.initScripts())
						if (!a.name || a.name === name) out[name] = { index: start, stop, enabled };
					return Object.keys(out).length ? out : { error: 'No such init script' };
				},
				setInitAction: () => ({ result: true }),
				getLEDs: () => structuredClone(dev.facts.leds),
				getUSBDevices: () => ({ devices: [{ id: '1-1', vid: '0781', pid: '5583', vendor: 'SanDisk', product: 'Ultra Fit', speed: 480 }], ports: [{ port: 'usb1-port1', device: '1-1' }] }),
				getConntrackHelpers: () => ({ result: [
					{ name: 'ftp', description: 'FTP passive connection tracking', module: 'nf_conntrack_ftp', family: 'any', proto: 'tcp', port: 21 },
					{ name: 'sip', description: 'SIP VoIP connection tracking', module: 'nf_conntrack_sip', family: 'any', proto: 'udp', port: 5060 },
					{ name: 'tftp', description: 'TFTP connection tracking', module: 'nf_conntrack_tftp', family: 'any', proto: 'udp', port: 69 }
				] }),
				getSwconfigFeatures: () => [NOT_FOUND],
				getSwconfigPortState: () => [NOT_FOUND],
				setPassword: (a) => {
					/* In the read-only demo, pretend: changing the real login
					 * password would lock every other visitor out. */
					if (isShared()) dev.password = a.password;
					console.log(`[luci] root password change ${isShared() ? 'applied' : 'ignored (read-only demo)'}`);
					return { result: true };
				},
				getBlockDevices: () => structuredClone(dev.facts.block),
				setBlockDetect: () => ({ result: true }),
				getMountPoints: () => ({ result: dev.facts.mounts.map((m) => ({ device: m.device, mount: m.mount, size: m.size, avail: m.size - m.used, free: m.size - m.used })) }),
				getRealtimeStats: (a) => {
					const r = dev.realtime(a.mode ?? 'interface', a.device ?? 'eth0');
					return r ? { result: r } : { error: 'Invalid mode' };
				},
				getConntrackList: () => ({ result: dev.conntrackList() }),
				getProcessList: () => ({ result: dev.processList() }),
				getBuiltinEthernetPorts: () => {
					const ports = [];
					for (const role of ['lan', 'wan']) {
						const n = dev.board.network?.[role];
						if (Array.isArray(n?.ports)) n.ports.forEach((d) => ports.push({ role, device: d }));
						else if (n?.device) ports.push({ role, device: n.device });
					}
					return { result: ports };
				},
				getOdhcp6cStats: () => ({ result: { wan: { dhcp_solicit: 1, dhcp_advertise: 1, dhcp_request: 1, dhcp_confirm: 0, dhcp_renew: 41, dhcp_rebind: 0, dhcp_reply: 42, dhcp_release: 0, dhcp_decline: 0, dhcp_reconfigure: 0, dhcp_information_request: 0, dhcp_discarded_packets: 0, dhcp_transmit_failures: 0 } } })
			},

			'luci-rpc': {
				getBoardJSON: () => structuredClone(dev.board),
				getNetworkDevices: () => dev.networkDevices(),
				getWirelessDevices: () => dev.wirelessDevices(),
				getHostHints: () => dev.hostHints(),
				getDUIDHints: () => dev.duidHints(),
				getDHCPLeases: () => dev.dhcpLeases()
			},

			network: {
				get_proto_handlers: () => protoHandlers(),
				restart: () => {},
				reload: () => {}
			},

			'network.interface': {
				dump: () => dev.interfaceDump(),
				status: (a) => dev.interfaceDump().interface.find((i) => i.interface === a.interface) ?? [NOT_FOUND],
				up: () => {}, down: () => {}, renew: () => {}
			},

			'network.device': {
				status: (a) => {
					const r = dev.deviceStatus(a.name);
					return r ?? [NOT_FOUND];
				},
				set_state: () => {}
			},

			'network.wireless': {
				status: () => dev.wirelessStatus(),
				up: () => {}, down: () => {}, reconf: () => {}
			},

			'network.rrdns': {
				lookup: (a) => dev.rrdns([].concat(a.addrs ?? []))
			},

			iwinfo: {
				devices: () => ({ devices: dev.wifiIfaces().map((w) => w.ifname) }),
				info: (a) => {
					const w = dev.wifiIfaces().find((x) => x.ifname === a.device);
					if (w) return dev.ifaceIwinfo(w);
					const r = dev.wifiRadios().find((x) => x['.name'] === a.device || x['.name'].replace('radio', 'phy') === a.device);
					return r ? dev.radioIwinfo(r) : [NOT_FOUND];
				},
				assoclist: (a) => ({ results: dev.stations(a.device) }),
				scan: (a) => ({ results: dev.scan(a.device) }),
				freqlist: (a) => {
					const w = dev.wifiIfaces().find((x) => x.ifname === a.device || x.radio === a.device || x.phy === a.device);
					const band = w?.radioCfg.band ?? (String(a.device).includes('1') ? '5g' : '2g');
					const cur = w ? dev.radioIwinfo(w.radioCfg).channel : 0;
					const chans = band === '5g' ? [36, 40, 44, 48, 52, 56, 60, 64, 100, 104, 108, 112, 116, 120, 124, 128, 132, 136, 140, 144, 149, 153, 157, 161, 165] : [1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13];
					return { results: chans.map((c) => ({
						band: band === '5g' ? 5 : 2, channel: c, mhz: band === '5g' ? 5000 + c * 5 : 2407 + c * 5, restricted: false, active: c === cur,
						no_ht40minus: false, no_ht40plus: false, no_80mhz: false, no_160mhz: band !== '5g', no_ir: band === '5g' && c >= 52 && c <= 144,
						dfs: band === '5g' && c >= 52 && c <= 144
					})) };
				},
				txpowerlist: (a) => {
					const is5 = String(a.device).includes('1');
					const max = is5 ? 23 : 20;
					const cur = dev.wifiIfaces().find((x) => x.ifname === a.device || x.radio === a.device || x.phy === a.device);
					const active = cur ? dev.radioIwinfo(cur.radioCfg).txpower : max;
					return { results: Array.from({ length: max + 1 }, (_, i) => ({ dbm: i, mw: Math.round(10 ** (i / 10)), active: i === active })) };
				},
				countrylist: () => ({ results: [
					['00', 'World'], ['AU', 'Australia'], ['CA', 'Canada'], ['DE', 'Germany'], ['FR', 'France'], ['GB', 'United Kingdom'],
					['JP', 'Japan'], ['NL', 'Netherlands'], ['NZ', 'New Zealand'], ['US', 'United States']
				].map(([code, country]) => ({ code, iso3166: code, country, active: code === 'NZ' })) }),
				survey: () => ({ results: [] }),
				phyname: (a) => ({ phyname: String(a.section ?? 'radio0').replace('radio', 'phy') })
			},

			file: {
				read: (a) => {
					const r = fs.read(a.path);
					return r == null ? [NOT_FOUND] : { data: r };
				},
				write: (a) => (fs.write(a.path, String(a.data ?? ''), a.append) ? undefined : [INVALID_ARGUMENT]),
				list: (a) => {
					const r = fs.list(a.path);
					return r == null ? [NOT_FOUND] : { entries: r };
				},
				stat: (a) => fs.stat(a.path) ?? [NOT_FOUND],
				lstat: (a) => fs.stat(a.path) ?? [NOT_FOUND],
				remove: (a) => { fs.remove(a.path); },
				exec: (a) => fs.exec(a.command, a.params ?? [], a.env),
				md5: () => ({ md5: 'd41d8cd98f00b204e9800998ecf8427e' })
			},

			rc: {
				list: () => {
					const out = {};
					for (const [name, start, stop, enabled] of dev.initScripts())
						out[name] = { start, stop, enabled, running: enabled && !['boot', 'done', 'umount', 'sysfixtime', 'gpio_switch', 'led', 'sysctl'].includes(name) };
					return out;
				},
				init: (a) => {
					if (!dev.facts.init_scripts.some((x) => x[0] === a.name)) return [NOT_FOUND];
					if (a.action === 'enable') dev.setInitEnabled(a.name, true);
					if (a.action === 'disable') dev.setInitEnabled(a.name, false);
					console.log(`[rc] /etc/init.d/${a.name} ${a.action}`);
				}
			},

			service: {
				list: () => ({})
			},

			log: {
				read: (a) => {
					const all = dev.syslog();
					const n = +a.lines;
					return { log: n > 0 ? all.slice(-n) : all };
				}
			},

			dhcp: {
				ipv4leases: () => ({ device: { 'br-lan': { leases: [] } } }),
				ipv6leases: () => ({ device: {} })
			}
		};

		function features() {
			const wifi = { cli: true, '11ac': true, '11ax': true, '11be': false, '11r': true, acs: true, eap: true, mesh: true, ocv: true, owe: true, sae: true, suiteb192: true, wep: false, wps: true };
			return {
				firewall: true, firewall4: true, opkg: false, apk: true, bonding: false, mii_tool: false, offloading: true,
				br2684ctl: false, swconfig: false, zram: false, sysntpd: true, ipv6: true, dropbear: true, cabundle: true,
				relayd: false, wifi: true, vrf: false, netifd_vrf: true, mptcp: false,
				hostapd: { ...wifi }, wpasupplicant: { ...wifi },
				dnsmasq: { ipv6: true, dhcp: true, dhcpv6: true, tftp: true, auth: true, dnssec: true, nftset: true, ipset: false, conntrack: true, id: true, ubus: true, broken_rtc: true },
				odhcpd: { ipv6pd: true, dhcpv4: true, ubus: true },
				ufpd: false, batctl_json: false
			};
		}

		function protoHandlers() {
			/* netifd reports the handlers installed on the device; advertise
			 * only those whose LuCI protocol module is available. */
			const noDevice = new Set(['6in4', '6rd', '6to4', 'dslite', 'map', '464xlat', 'ipip6', 'wireguard', 'l2tp', 'pptp']);
			const out = {};
			for (const p of protocols)
				out[p] = { no_device: noDevice.has(p), no_device_config: false, immediate: false, no_proto_task: false };
			return out;
		}
	}
}
