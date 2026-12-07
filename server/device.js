// The simulated router. Combines static facts from data/device.json and
// data/board.json with the committed UCI configuration, and keeps live
// counters (traffic, load, uptime) ticking so status pages and realtime
// graphs look alive.

import fs from 'node:fs';
import path from 'node:path';
import { bag, peek, isShared } from './scope.js';

const HISTORY = 120; // luci-bwc keeps roughly two minutes of 1s samples

const rand = (lo, hi) => lo + Math.random() * (hi - lo);
const cidrToMask = (n) => [0, 8, 16, 24].map((s) => (n >= s + 8 ? 255 : n <= s ? 0 : (256 - 2 ** (8 - (n - s))) & 255)).join('.');
const maskToCidr = (m) => (/^\d+$/.test(String(m)) ? +m : String(m).split('.').reduce((a, o) => a + (+o).toString(2).split('1').length - 1, 0));

function ipNetwork(ip, mask) {
	const a = ip.split('.').map(Number);
	const m = cidrToMask(mask).split('.').map(Number);
	return a.map((o, i) => o & m[i]).join('.');
}

export class Device {
	constructor({ dataDir, uci }) {
		this.dataDir = dataDir;
		this.uci = uci;
		this.facts = JSON.parse(fs.readFileSync(path.join(dataDir, 'device.json'), 'utf8'));
		this.board = JSON.parse(fs.readFileSync(path.join(dataDir, 'board.json'), 'utf8'));
		this.boot = Date.now() - (3 * 86400 + 4 * 3600 + 17 * 60) * 1000;
		this.password = process.env.LUCI_PASSWORD ?? null;
		this.counters = {};
		this.history = { load: [], conntrack: [], iface: {}, wireless: {} };
		this.load = [0.18, 0.12, 0.09];
		this.conntrack = { udp: 38, tcp: 112, other: 4 };

		for (const dev of this.netdevNames()) this.counters[dev] = this.seedCounters(dev);

		this.tick();
		this.timer = setInterval(() => this.tick(), 1000);
		this.timer.unref();
	}

	get uptime() { return Math.floor((Date.now() - this.boot) / 1000); }

	/* A reboot only resets the uptime in persist mode; in the read-only demo
	 * one visitor rebooting must not affect what everyone else sees. */
	reboot() {
		if (isShared()) setTimeout(() => { this.boot = Date.now(); }, 500);
		console.log(`[system] reboot requested${isShared() ? ' (uptime reset)' : ' (ignored: read-only demo)'}`);
	}

	/* Init script table with this session's enable/disable toggles applied. */
	initScripts() {
		const toggles = peek()?.initEnabled ?? {};
		return this.facts.init_scripts.map(([name, start, stop, enabled]) => [name, start, stop, toggles[name] ?? enabled]);
	}

	setInitEnabled(name, enabled) {
		const b = bag();
		if (b) (b.initEnabled ??= {})[name] = enabled;
	}

	get hostname() {
		return this.uci.getOption('system', '@system[0]', 'hostname') || 'OpenWrt';
	}

	/* ------------------------------------------------------- netdevs */

	netdevNames() {
		const names = new Set(['lo']);
		for (const p of this.board.network?.lan?.ports ?? []) names.add(p);
		if (this.board.network?.wan?.device) names.add(this.board.network.wan.device);
		for (const d of this.uci.sections('network', 'device')) if (d.name) names.add(d.name);
		for (const w of this.wifiIfaces()) names.add(w.ifname);
		return [...names];
	}

	seedCounters(dev) {
		const scale = dev === 'lo' ? 0.01 : dev.startsWith('lan') || dev === 'br-lan' || dev.startsWith('phy') ? 0.6 : 1;
		const rx = Math.floor(rand(4e9, 9e9) * scale);
		const tx = Math.floor(rand(0.4e9, 1.4e9) * scale);
		return { rx_bytes: rx, tx_bytes: tx, rx_packets: Math.floor(rx / 900), tx_packets: Math.floor(tx / 600), rx_errors: 0, tx_errors: 0, rx_dropped: Math.floor(rand(0, 40)), tx_dropped: 0, multicast: Math.floor(rand(1000, 9000)) };
	}

	linkUp(dev) {
		const speed = this.facts.link_speeds?.[dev];
		return speed == null || speed > 0;
	}

	tick() {
		const now = Math.floor(Date.now() / 1000);
		const t = Date.now() / 1000;

		/* bursty, roughly diurnal traffic on wan; lan mirrors it in reverse */
		const burst = Math.max(0, Math.sin(t / 23) + Math.sin(t / 7.3) * 0.5 + rand(-0.3, 0.6));
		const down = (2e5 + burst * 3.2e6) * rand(0.8, 1.2);
		const up = (4e4 + burst * 4.5e5) * rand(0.8, 1.2);

		for (const dev of this.netdevNames()) {
			const c = (this.counters[dev] ??= this.seedCounters(dev));
			if (!this.linkUp(dev)) continue;

			let rx = 0, tx = 0;
			if (dev === 'wan') { rx = down; tx = up; }
			else if (dev === 'br-lan') { rx = up; tx = down; }
			else if (dev === 'lo') { rx = tx = rand(200, 900); }
			else if (dev.startsWith('phy1')) { rx = up * 0.55; tx = down * 0.6; }
			else if (dev.startsWith('phy0')) { rx = up * 0.1; tx = down * 0.08; }
			else if (dev === 'lan4') { rx = up * 0.25; tx = down * 0.2; }
			else if (dev === 'lan2') { rx = up * 0.1; tx = down * 0.12; }
			else if (dev.startsWith('lan')) { rx = rand(60, 400); tx = rand(60, 400); }

			c.rx_bytes += Math.floor(rx); c.tx_bytes += Math.floor(tx);
			c.rx_packets += Math.floor(rx / 900) + 1; c.tx_packets += Math.floor(tx / 600) + 1;

			const h = (this.history.iface[dev] ??= []);
			h.push([now, c.rx_bytes, c.rx_packets, c.tx_bytes, c.tx_packets]);
			if (h.length > HISTORY) h.shift();
		}

		for (const w of this.wifiIfaces()) {
			const stas = this.stations(w.ifname);
			const rate = stas.length ? Math.max(...stas.map((s) => s.tx.rate)) : 0;
			const sig = stas.length ? Math.max(...stas.map((s) => s.signal)) : -95;
			const h = (this.history.wireless[w.ifname] ??= []);
			h.push([now, Math.floor(rate * rand(0.85, 1)), 255 + sig + Math.round(rand(-2, 2)), 255 - 92 + Math.round(rand(-1, 1))]);
			if (h.length > HISTORY) h.shift();
		}

		const target = 0.08 + burst * 0.22;
		this.load[0] = Math.max(0, this.load[0] + (target - this.load[0]) * 0.2 + rand(-0.03, 0.03));
		this.load[1] += (this.load[0] - this.load[1]) / 60;
		this.load[2] += (this.load[0] - this.load[2]) / 180;
		this.history.load.push([now, ...this.load.map((l) => Math.round(l * 100))]);
		if (this.history.load.length > HISTORY) this.history.load.shift();

		this.conntrack.tcp = Math.max(20, Math.round(this.conntrack.tcp + rand(-6, 6) + burst));
		this.conntrack.udp = Math.max(8, Math.round(this.conntrack.udp + rand(-3, 3)));
		this.conntrack.other = Math.max(0, Math.round(this.conntrack.other + rand(-1, 1)));
		this.history.conntrack.push([now, this.conntrack.udp, this.conntrack.tcp, this.conntrack.other]);
		if (this.history.conntrack.length > HISTORY) this.history.conntrack.shift();
	}

	realtime(mode, device) {
		switch (mode) {
		case 'interface': return this.history.iface[device] ?? [];
		case 'wireless': return this.history.wireless[device] ?? [];
		case 'load': return this.history.load;
		case 'conntrack': return this.history.conntrack;
		}
		return null;
	}

	/* -------------------------------------------------------- system */

	systemBoard() {
		return {
			kernel: this.facts.kernel,
			hostname: this.hostname,
			system: this.facts.system,
			model: this.board.model.name,
			board_name: this.board.model.id,
			rootfs_type: this.facts.rootfs_type,
			release: { ...this.facts.release }
		};
	}

	systemInfo() {
		const total = this.facts.memory_total;
		const wobble = Math.sin(Date.now() / 60000) * 6e6;
		const available = Math.floor(total * 0.78 + wobble);
		const root = this.facts.mounts.find((m) => m.mount === '/overlay');
		const tmp = this.facts.mounts.find((m) => m.mount === '/tmp');
		const kb = (m) => ({ total: Math.floor(m.size / 1024), free: Math.floor((m.size - m.used) / 1024), used: Math.floor(m.used / 1024), avail: Math.floor((m.size - m.used) / 1024) });

		return {
			localtime: Math.floor(Date.now() / 1000) - new Date().getTimezoneOffset() * 60,
			uptime: this.uptime,
			load: this.load.map((l) => Math.round(l * 65536)),
			memory: {
				total,
				free: Math.floor(available * 0.83),
				shared: 1302528,
				buffered: 0,
				available,
				cached: Math.floor(available * 0.12)
			},
			root: kb(root),
			tmp: kb(tmp),
			swap: { total: 0, free: 0 }
		};
	}

	/* ------------------------------------------------------- network */

	ifaceSections() { return this.uci.sections('network', 'interface'); }

	interfaceDump() {
		const w = this.facts.wan;
		const out = [];

		for (const s of this.ifaceSections()) {
			const name = s['.name'];
			const proto = s.proto ?? 'none';
			const dev = s.device ?? null;
			const disabled = s.disabled === '1' || s.auto === '0';
			const up = !disabled && (dev == null || this.linkUp(dev) || dev.startsWith('br-') || dev === 'lo');

			const e = {
				interface: name, up, pending: false, available: true, autostart: s.auto !== '0', dynamic: false,
				proto, device: dev, metric: +(s.metric ?? 0), dns_metric: 0, delegation: true,
				'ipv4-address': [], 'ipv6-address': [], 'ipv6-prefix': [], 'ipv6-prefix-assignment': [],
				route: [], 'dns-server': [], 'dns-search': [], neighbors: [], inactive: { 'ipv4-address': [], 'ipv6-address': [], route: [], 'dns-server': [], 'dns-search': [], neighbors: [] }, data: {}
			};

			if (up) {
				e.uptime = this.uptime - (name === 'loopback' || name === 'lan' ? 9 : 14);
				e.l3_device = dev;
				e.updated = ['addresses', 'routes'];
			}

			if (up && proto === 'static') {
				const addrs = Array.isArray(s.ipaddr) ? s.ipaddr : s.ipaddr ? [s.ipaddr] : [];
				for (const a of addrs) {
					const [ip, pfx] = a.split('/');
					e['ipv4-address'].push({ address: ip, mask: pfx ? +pfx : maskToCidr(s.netmask ?? '255.255.255.0') });
				}
				if (s.gateway) e.route.push({ target: '0.0.0.0', mask: 0, nexthop: s.gateway, source: '0.0.0.0/0' });
				for (const d of [].concat(s.dns ?? [])) e['dns-server'].push(d);

				if (s.ip6assign && name !== 'loopback') {
					const ula = this.uci.getOption('network', 'globals', 'ula_prefix');
					if (ula) e['ipv6-prefix-assignment'].push({ address: ula.replace(/::\/48$/, '::'), mask: 64, 'local-address': { address: ula.replace(/::\/48$/, '::1'), mask: 64 } });
					e['ipv6-prefix-assignment'].push({ address: w.ip6prefix.replace(/::\/56$/, '::'), mask: 64, 'local-address': { address: w.ip6prefix.replace(/::\/56$/, '::1'), mask: 64 } });
				}
			}
			else if (up && proto === 'dhcp') {
				e['ipv4-address'].push({ address: w.ipaddr, mask: w.mask });
				e.route.push({ target: '0.0.0.0', mask: 0, nexthop: w.gateway, source: `${w.ipaddr}/32` });
				e['dns-server'] = [...w.dns];
				e.data = { leasetime: 86400 };
			}
			else if (up && proto === 'dhcpv6') {
				e['ipv6-address'].push({ address: w.ip6addr, mask: 128, preferred: 3407, valid: 7007 });
				e['ipv6-prefix'].push({ address: w.ip6prefix.split('/')[0], mask: +w.ip6prefix.split('/')[1], preferred: 3407, valid: 7007, class: name, assigned: { lan: { address: w.ip6prefix.replace(/::\/56$/, '::'), mask: 64 } } });
				e.route.push({ target: '::', mask: 0, nexthop: w.ip6gw, metric: 512, valid: 1607, source: `${w.ip6prefix.split('/')[0]}/${w.ip6prefix.split('/')[1]}` });
				e['dns-server'] = ['2001:db8::53'];
			}

			out.push(e);
		}

		return { interface: out };
	}

	bridgeMembers(name) {
		const d = this.uci.sections('network', 'device').find((x) => x.name === name);
		const ports = [].concat(d?.ports ?? []);
		for (const w of this.wifiIfaces()) {
			const net = this.ifaceSections().find((s) => s['.name'] === w.network);
			if (net?.device === name) ports.push(w.ifname);
		}
		return ports;
	}

	deviceStatus(name) {
		const all = {};

		for (const dev of this.netdevNames()) {
			const isBridge = this.uci.sections('network', 'device').some((d) => d.name === dev && d.type === 'bridge');
			const speed = this.facts.link_speeds?.[dev];
			const c = this.counters[dev] ?? this.seedCounters(dev);
			const carrier = dev === 'lo' || isBridge || dev.startsWith('phy') ? true : this.linkUp(dev);

			const e = {
				external: dev.startsWith('phy'), present: true, type: isBridge ? 'bridge' : 'Network device',
				up: true, carrier, auth_status: false,
				mtu: dev === 'lo' ? 65536 : 1500, mtu6: dev === 'lo' ? 65536 : 1500,
				macaddr: this.facts.macs?.[dev] ?? '00:00:00:00:00:00', txqueuelen: 1000,
				ipv6: true, ip6segmentrouting: false, promisc: false, rpfilter: 0, acceptlocal: false,
				igmpversion: 0, mldversion: 0, neigh4reachabletime: 30000, neigh6reachabletime: 30000,
				neigh4gcstaletime: 60, neigh6gcstaletime: 60, neigh4locktime: 100, dadtransmits: 1,
				multicast: true, sendredirects: true, drop_v4_unicast_in_l2_multicast: false,
				drop_v6_unicast_in_l2_multicast: false, drop_gratuitous_arp: false, drop_unsolicited_na: false,
				arp_accept: false, gro: true,
				statistics: {
					collisions: 0, rx_frame_errors: 0, tx_compressed: 0, multicast: c.multicast, rx_length_errors: 0,
					tx_dropped: c.tx_dropped, rx_bytes: c.rx_bytes, rx_missed_errors: 0, tx_errors: 0, rx_compressed: 0,
					rx_over_errors: 0, tx_fifo_errors: 0, rx_crc_errors: 0, rx_packets: c.rx_packets, tx_heartbeat_errors: 0,
					rx_dropped: c.rx_dropped, tx_aborted_errors: 0, tx_packets: c.tx_packets, rx_errors: 0, tx_bytes: c.tx_bytes,
					tx_window_errors: 0, rx_fifo_errors: 0, tx_carrier_errors: 0
				}
			};

			if (dev === 'lo') e.type = 'Network device';
			if (isBridge) {
				e['bridge-members'] = this.bridgeMembers(dev);
				e['bridge-attributes'] = { stp: false, forward_delay: 8, priority: 32767, ageing_time: 30, hello_time: 2, max_age: 20, vlan_filtering: false };
			}
			if (speed != null) {
				e.speed = speed > 0 ? `${speed}F` : '-1F';
				e.autoneg = true;
				e['link-advertising'] = ['10baseT-H', '10baseT-F', '100baseT-H', '100baseT-F', '1000baseT-F', ...(speed >= 2500 ? ['2500baseT-F'] : [])];
				e['link-partner-advertising'] = speed > 0 ? e['link-advertising'] : [];
				e['link-supported'] = e['link-advertising'];
				e.devtype = 'dsa';
				e.conduit = 'eth0';
			}
			if (dev.startsWith('phy')) e.devtype = 'wlan';

			all[dev] = e;
		}

		if (name != null) return all[name] ?? null;
		return all;
	}

	/* the luci-rpc getNetworkDevices view of netdevs (sysfs-ish) */
	networkDevices() {
		const out = {};
		const dump = this.interfaceDump().interface;
		let ifindex = 1;

		for (const [dev, st] of Object.entries(this.deviceStatus())) {
			const ips = dump.filter((i) => i.l3_device === dev).flatMap((i) => i['ipv4-address']);
			const ip6s = dump.filter((i) => i.l3_device === dev).flatMap((i) => [...i['ipv6-address'], ...i['ipv6-prefix-assignment'].map((p) => p['local-address']).filter(Boolean)]);
			const speed = this.facts.link_speeds?.[dev];

			const e = {
				name: dev,
				up: st.carrier,
				mtu: st.mtu, qlen: 1000,
				devtype: st.devtype === 'wlan' ? 'wlan' : st.type === 'bridge' ? 'bridge' : st.devtype === 'dsa' ? 'dsa' : 'ethernet',
				ipaddrs: ips.map((a) => ({ address: a.address, netmask: cidrToMask(a.mask) })),
				ip6addrs: ip6s.map((a) => ({ address: a.address, netmask: `ffff:ffff:ffff:ffff::` })),
				type: dev === 'lo' ? 772 : 1, ifindex: ifindex++,
				stats: { ...st.statistics },
				flags: { up: true, broadcast: dev !== 'lo', promisc: false, loopback: dev === 'lo', noarp: false, multicast: dev !== 'lo', pointtopoint: false },
				link: { speed: speed > 0 ? speed : -1, duplex: speed > 0 ? 'full' : 'unknown', carrier: st.carrier, changes: 2, up_count: 1, down_count: 0 },
				wireless: dev.startsWith('phy')
			};

			if (dev !== 'lo') e.mac = st.macaddr;
			if (st.type === 'bridge') { e.bridge = true; e.ports = st['bridge-members']; e.id = '7fff.' + st.macaddr.replace(/:/g, ''); e.stp = false; }
			if (speed != null) e.parent = 'eth0';
			for (const [br, bst] of Object.entries(this.deviceStatus())) if (bst['bridge-members']?.includes(dev)) e.master = br;

			out[dev] = e;
		}

		return out;
	}

	/* ------------------------------------------------------ wireless */

	wifiRadios() { return this.uci.sections('wireless', 'wifi-device'); }

	wifiIfaces() {
		const counts = {};
		const out = [];

		for (const s of this.uci.sections('wireless', 'wifi-iface')) {
			const radio = this.wifiRadios().find((r) => r['.name'] === s.device);
			if (!radio) continue;
			const phy = radio['.name'].replace(/^radio/, 'phy');
			const mode = s.mode ?? 'ap';
			const key = `${phy}-${mode}`;
			const n = counts[key] = (counts[key] ?? -1) + 1;
			const disabled = s.disabled === '1' || radio.disabled === '1';
			out.push({ section: s['.name'], radio: radio['.name'], ifname: s.ifname ?? `${key}${n}`, phy, mode, network: [].concat(s.network ?? [])[0], disabled, cfg: s, radioCfg: radio });
		}

		return out.filter((w) => !w.disabled);
	}

	encryptionInfo(enc) {
		const e = String(enc ?? 'none');
		if (e === 'none' || e === '') return { enabled: false };
		if (e.startsWith('owe')) return { enabled: true, wpa: [3], authentication: ['owe'], ciphers: ['ccmp'] };
		if (e.startsWith('sae-mixed')) return { enabled: true, wpa: [2, 3], authentication: ['psk', 'sae'], ciphers: ['ccmp'] };
		if (e.startsWith('sae')) return { enabled: true, wpa: [3], authentication: ['sae'], ciphers: ['ccmp'] };
		if (e.startsWith('psk-mixed')) return { enabled: true, wpa: [1, 2], authentication: ['psk'], ciphers: ['tkip', 'ccmp'] };
		if (e.startsWith('psk')) return { enabled: true, wpa: [2], authentication: ['psk'], ciphers: ['ccmp'] };
		if (e.startsWith('wpa3')) return { enabled: true, wpa: [3], authentication: ['802.1x'], ciphers: ['ccmp'] };
		if (e.startsWith('wpa')) return { enabled: true, wpa: [2], authentication: ['802.1x'], ciphers: ['ccmp'] };
		if (e.startsWith('wep')) return { enabled: true, wep: ['open', 'shared'], ciphers: ['wep-40', 'wep-104'] };
		return { enabled: true, wpa: [2], authentication: ['psk'], ciphers: ['ccmp'] };
	}

	radioIwinfo(radio) {
		const is5 = radio.band === '5g';
		const ch = radio.channel === 'auto' || !radio.channel ? (is5 ? 36 : 1) : +radio.channel;
		const freq = is5 ? 5000 + ch * 5 : (ch === 14 ? 2484 : 2407 + ch * 5);
		const htmodes = is5 ? ['HT20', 'HT40', 'VHT20', 'VHT40', 'VHT80', 'VHT160', 'HE20', 'HE40', 'HE80', 'HE160'] : ['HT20', 'HT40', 'HE20', 'HE40'];
		const hwmodes = is5 ? ['a', 'n', 'ac', 'ax'] : ['b', 'g', 'n', 'ax'];
		return {
			phy: radio['.name'].replace(/^radio/, 'phy'),
			channel: ch, frequency: freq, frequency_offset: 0,
			txpower: radio.txpower ? +radio.txpower : (is5 ? 23 : 20), txpower_offset: 0,
			country: radio.country ?? '00', noise: -92,
			hwmodes, hwmodes_text: hwmodes.join('/'), htmodes, htmode: radio.htmode ?? (is5 ? 'HE80' : 'HE20'),
			hwmode: is5 ? 'ax' : 'ax',
			hardware: { id: [0x14c3, is5 ? 0x7986 : 0x7986, 0x14c3, is5 ? 0x7986 : 0x7986], name: 'MediaTek MT7986' }
		};
	}

	ifaceIwinfo(w) {
		const r = this.radioIwinfo(w.radioCfg);
		const stas = this.stations(w.ifname);
		const best = stas.length ? Math.max(...stas.map((s) => s.signal)) : 0;
		return {
			...r,
			ssid: w.cfg.ssid ?? 'OpenWrt', bssid: (this.facts.macs?.[w.ifname] ?? '00:00:00:00:00:00').toUpperCase(),
			mode: w.mode === 'ap' ? 'Master' : w.mode === 'sta' ? 'Client' : w.mode === 'mesh' ? 'Mesh Point' : 'Master',
			center_chan1: r.channel + (w.radioCfg.htmode?.endsWith('80') ? 6 : 0),
			signal: best, quality: best ? Math.max(0, Math.min(70, best + 110)) : 0, quality_max: 70,
			bitrate: stas.length ? Math.max(...stas.map((s) => s.tx.rate)) : 0,
			encryption: this.encryptionInfo(w.cfg.encryption)
		};
	}

	wirelessStatus() {
		const out = {};
		for (const radio of this.wifiRadios()) {
			const name = radio['.name'];
			const { ['.name']: _n, ['.type']: _t, ['.anonymous']: _a, ...cfg } = radio;
			out[name] = {
				up: radio.disabled !== '1', pending: false, autostart: true, disabled: radio.disabled === '1', retry_setup_failed: false,
				config: cfg,
				interfaces: this.wifiIfaces().filter((w) => w.radio === name).map((w) => {
					const { ['.name']: _n2, ['.type']: _t2, ['.anonymous']: _a2, ...icfg } = w.cfg;
					return { section: w.section, ifname: w.ifname, config: { ...icfg, network: [].concat(icfg.network ?? []), mode: w.mode }, vlans: [], stations: [] };
				})
			};
		}
		return out;
	}

	wirelessDevices() {
		const st = this.wirelessStatus();
		for (const [name, radio] of Object.entries(st)) {
			radio.iwinfo = this.radioIwinfo(this.wifiRadios().find((r) => r['.name'] === name));
			for (const i of radio.interfaces) {
				const w = this.wifiIfaces().find((x) => x.ifname === i.ifname);
				if (w) i.iwinfo = this.ifaceIwinfo(w);
			}
		}
		return st;
	}

	stations(ifname) {
		const t = Date.now() / 1000;
		return this.facts.clients.filter((c) => c.via === ifname).map((c, i) => {
			const sig = Math.round(c.signal + Math.sin(t / 9 + i) * 2.5);
			const c2 = this.counters[`sta:${c.mac}`] ??= { rx: Math.floor(rand(2e8, 3e9)), tx: Math.floor(rand(1e9, 2e10)), rxp: 0, txp: 0 };
			c2.rx += Math.floor(rand(1e3, 6e4)); c2.tx += Math.floor(rand(1e4, 3e5));
			const is5 = ifname.startsWith('phy1');
			const rate = (r) => ({ rate: r, mcs: is5 ? 9 : 7, mhz: is5 ? 80 : 20, he: true, nss: is5 ? 2 : 1, he_gi: 0, he_dcm: 0 });
			return {
				mac: c.mac.toUpperCase(), signal: sig, signal_avg: c.signal, noise: -92, inactive: Math.floor(rand(0, 900)),
				connected_time: this.uptime - 30 - i * 600, thr: Math.floor(c.rate_tx * 0.7),
				authorized: true, authenticated: true, preamble: 'long', wme: true, mfp: true, tdls: false,
				'mesh llid': 0, 'mesh plid': 0, 'mesh plink': '', 'mesh local PS': '', 'mesh peer PS': '', 'mesh non-peer PS': '',
				rx: { ...rate(c.rate_rx), drop_misc: 0, packets: Math.floor(c2.rx / 800), bytes: c2.rx },
				tx: { ...rate(c.rate_tx), failed: 0, retries: Math.floor(rand(0, 200)), packets: Math.floor(c2.tx / 1200), bytes: c2.tx }
			};
		});
	}

	scan(ifname) {
		const is5 = ifname.startsWith('phy1') || ifname === 'radio1';
		const names = ['Kiwi-Net', 'Pukeko_5G', 'FreeWifi', '', 'DIRECT-7B-Printer', 'Neighbour-House', 'TP-Link_0F2C'];
		return names.map((ssid, i) => ({
			ssid: ssid || undefined, bssid: `02:5a:${(16 + i).toString(16)}:3c:9d:${(32 + i * 7).toString(16).padStart(2, '0')}`.toUpperCase(),
			mode: 'Master', channel: is5 ? [36, 40, 44, 100, 149, 52, 157][i] : [1, 6, 11, 6, 3, 9, 1][i],
			signal: -45 - i * 7, quality: Math.max(10, 65 - i * 7), quality_max: 70,
			encryption: i === 2 ? { enabled: false } : { enabled: true, wpa: [2], authentication: ['psk'], ciphers: ['ccmp'] }
		})).filter((x, i) => is5 ? i !== 4 : true);
	}

	/* ---------------------------------------------- clients & leases */

	dhcpLeases() {
		const now = Math.floor(Date.now() / 1000);
		const hosts = this.uci.sections('dhcp', 'host');
		return {
			dhcp_leases: this.facts.clients.map((c, i) => ({
				expires: hosts.some((h) => String(h.mac).toLowerCase() === c.mac) ? false : 43200 - ((now + i * 3700) % 43200),
				hostname: c.hostname || undefined, macaddr: c.mac, ipaddr: c.ip
			})),
			dhcp6_leases: this.facts.clients.filter((c) => c.ip6).map((c, i) => ({
				expires: 3600 - ((now + i * 911) % 3600), hostname: c.hostname || undefined,
				duid: `000100012c${c.mac.replace(/:/g, '')}`, iaid: String(1000 + i), ip6addr: c.ip6, ip6addrs: [`${c.ip6}/128`]
			}))
		};
	}

	hostHints() {
		const out = {};
		for (const c of this.facts.clients) {
			out[c.mac.toUpperCase()] = { ipaddrs: [c.ip], ip6addrs: c.ip6 ? [c.ip6] : [], ...(c.hostname ? { name: c.hostname } : {}) };
		}
		for (const h of this.uci.sections('dhcp', 'host')) {
			if (!h.mac) continue;
			const k = String(h.mac).toUpperCase();
			out[k] ??= { ipaddrs: [], ip6addrs: [] };
			if (h.name) out[k].name ??= h.name;
			if (h.ip && !out[k].ipaddrs.includes(h.ip)) out[k].ipaddrs.push(h.ip);
		}
		return out;
	}

	duidHints() {
		const out = {};
		for (const [i, c] of this.facts.clients.filter((c) => c.ip6).entries())
			out[`000100012c${c.mac.replace(/:/g, '')}`] = { interface: 'lan', device: 'br-lan', duid: `000100012c${c.mac.replace(/:/g, '')}`, iaid: String(1000 + i), hostname: c.hostname, macaddr: c.mac, ip6addrs: [c.ip6] };
		return out;
	}

	rrdns(addrs) {
		const out = {};
		for (const c of this.facts.clients) {
			if (!c.hostname) continue;
			if (addrs.includes(c.ip)) out[c.ip] = `${c.hostname}.lan`;
			if (c.ip6 && addrs.includes(c.ip6)) out[c.ip6] = `${c.hostname}.lan`;
		}
		const lan = this.uci.getOption('network', 'lan', 'ipaddr');
		if (lan && addrs.includes(lan)) out[lan] = `${this.hostname}.lan`;
		return out;
	}

	/* ----------------------------------------------------- processes */

	processList() {
		const total = this.facts.memory_total / 1024;
		return this.facts.processes.map(([pid, ppid, user, stat, vsz, cmd]) => ({
			PID: String(pid), PPID: String(ppid), USER: user, STAT: stat.padEnd(3, ' '), VSZ: String(vsz),
			'%MEM': `${Math.floor((vsz * 0.6 * 100) / total)}%`,
			'%CPU': `${cmd.includes('hostapd') || cmd.includes('netifd') ? Math.floor(rand(0, 3)) : 0}%`, COMMAND: cmd
		}));
	}

	conntrackList() {
		const list = [];
		const proto = ['tcp', 'tcp', 'tcp', 'udp', 'udp', 'tcp', 'icmp'];
		const dsts = ['142.250.70.110', '151.101.1.69', '104.16.132.229', '1.1.1.1', '203.0.113.53', '140.82.112.4', '8.8.8.8'];
		this.facts.clients.forEach((c, ci) => {
			for (let i = 0; i < 4 + (ci % 3) * 3; i++) {
				const p = proto[(ci + i) % proto.length];
				const e = { bytes: Math.floor(rand(400, 6e6)), packets: Math.floor(rand(4, 6000)), layer3: 'ipv4', layer4: p, timeout: Math.floor(rand(10, 7440)), src: c.ip, dst: dsts[(ci * 3 + i) % dsts.length], zone: '0', mark: '0', use: '1' };
				if (p !== 'icmp') { e.sport = 40000 + ((ci * 977 + i * 131) % 20000); e.dport = p === 'udp' ? (i % 2 ? 53 : 443) : [443, 443, 80, 22][i % 4]; }
				if (p === 'tcp') e.state = 'ESTABLISHED';
				list.push(e);
			}
		});
		return list;
	}

	syslog() {
		const bootMs = this.boot;
		const prio = { kern: 0, user: 1, daemon: 3, auth: 4, syslog: 5, cron: 9, authpriv: 10 };
		const sev = { emerg: 0, alert: 1, crit: 2, err: 3, warn: 4, notice: 5, info: 6, debug: 7 };
		const entries = this.facts.syslog.map(([off, fac, msg], i) => {
			const [f, s] = fac.split('.');
			return { msg, id: i + 1, priority: prio[f] * 8 + sev[s], source: f === 'kern' ? 0 : 1, time: bootMs + off * 1000 };
		});
		const hours = Math.floor(this.uptime / 3600);
		for (let h = 1; h <= Math.min(hours, 6); h++) {
			entries.push({ msg: `dnsmasq-dhcp[1]: DHCPACK(br-lan) 192.168.1.163 d2:1f:6a:0e:33:41 pixel-9`, id: entries.length + 1, priority: 30, source: 1, time: Date.now() - (6 - h) * 3600e3 - 60e3 });
		}
		return entries.sort((a, b) => a.time - b.time);
	}

	syslogText() {
		const fac = ['kern', 'user', 'mail', 'daemon', 'auth', 'syslog', 'lpr', 'news', 'uucp', 'cron', 'authpriv'];
		const sev = ['emerg', 'alert', 'crit', 'err', 'warn', 'notice', 'info', 'debug'];
		return this.syslog().map((e) => `${new Date(e.time).toString().slice(0, 24)} ${fac[e.priority >> 3]}.${sev[e.priority & 7]} ${e.msg}`).join('\n') + '\n';
	}

	dmesg() {
		return this.facts.dmesg.join('\n') + '\n';
	}

	/* ------------------------------------------------------- routes */

	routes4() {
		const out = [];
		for (const i of this.interfaceDump().interface) {
			if (!i.up || i.interface === 'loopback') continue;
			for (const a of i['ipv4-address']) out.push({ dst: `${ipNetwork(a.address, a.mask)}/${a.mask}`, dev: i.l3_device, protocol: 'kernel', scope: 'link', prefsrc: a.address, flags: [] });
			for (const r of i.route) out.push({ dst: r.mask ? `${r.target}/${r.mask}` : 'default', gateway: r.nexthop, dev: i.l3_device, protocol: i.proto === 'static' ? 'static' : 'dhcp', prefsrc: i['ipv4-address'][0]?.address, metric: i.metric || undefined, flags: [] });
		}
		return out;
	}

	routes6() {
		const w = this.facts.wan;
		return [
			{ dst: 'default', gateway: w.ip6gw, dev: 'wan', protocol: 'static', metric: 512, pref: 'medium', flags: [] },
			{ dst: w.ip6prefix, dev: 'lo', protocol: 'static', type: 'unreachable', metric: 2147483647, pref: 'medium', flags: [] },
			{ dst: w.ip6prefix.replace(/::\/56$/, '::/64'), dev: 'br-lan', protocol: 'static', metric: 1024, pref: 'medium', flags: [] },
			{ dst: 'fe80::/64', dev: 'br-lan', protocol: 'kernel', metric: 256, pref: 'medium', flags: [] },
			{ dst: 'fe80::/64', dev: 'wan', protocol: 'kernel', metric: 256, pref: 'medium', flags: [] }
		];
	}

	neigh4() {
		const out = this.facts.clients.map((c) => ({ dst: c.ip, dev: 'br-lan', lladdr: c.mac, state: ['REACHABLE'] }));
		out.push({ dst: this.facts.wan.gateway, dev: 'wan', lladdr: '00:1b:21:3a:4f:01', state: ['REACHABLE'] });
		return out;
	}

	neigh6() {
		const out = this.facts.clients.filter((c) => c.ip6).map((c) => ({ dst: c.ip6, dev: 'br-lan', lladdr: c.mac, state: ['STALE'] }));
		out.push({ dst: this.facts.wan.ip6gw, dev: 'wan', lladdr: '00:1b:21:3a:4f:01', router: null, state: ['REACHABLE'] });
		return out;
	}

	rules(v6) {
		return [
			{ priority: 0, src: 'all', table: 'local' },
			{ priority: 32766, src: 'all', table: 'main' },
			...(v6 ? [] : [{ priority: 32767, src: 'all', table: 'default' }])
		];
	}
}
