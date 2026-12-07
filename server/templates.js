// JavaScript ports of the server-side ucode templates LuCI renders: the
// shared header/footer, the bootstrap theme's page chrome and login screen,
// the generic `view` page and the status overview page.

const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const striptags = (s) => String(s ?? '').replace(/<[^>]*>/g, '');
const json = (v) => JSON.stringify(v).replace(/\//g, '\\/').replace(/</g, '\\u003c');

export function renderPage(env, body, opts = {}) {
	return header(env, opts) + body + footer(env, opts);
}

function header(env, { blankPage = false } = {}) {
	const { hostname, media, resource, theme, ctx, dispatched } = env;
	const darkpref = theme === 'bootstrap-dark' ? 'true' : theme === 'bootstrap-light' ? 'false' : null;
	const title = striptags(`${hostname}${dispatched?.title ? ` | ${dispatched.title}` : ''}`);
	const page = (ctx.request_path?.length ? ctx.request_path : ctx.path ?? []).join('-');

	let h = `<!DOCTYPE html>
<html lang="en" ${darkpref ? `data-darkmode="${darkpref}"` : ''}>
	<head>
		<meta charset="utf-8">
		<title>${esc(title)}</title>
		${darkpref ? '' : `<script>
			var mediaQuery = window.matchMedia('(prefers-color-scheme: dark)'),
			    rootElement = document.querySelector(':root'),
			    setDarkMode = function(match) { rootElement.setAttribute('data-darkmode', match.matches) };

			mediaQuery.addEventListener('change', setDarkMode);
			setDarkMode(mediaQuery);
		</script>`}
		<meta name="viewport" content="width=device-width, initial-scale=1">
		<meta name="darkreader-lock">
		<link rel="stylesheet" href="${media}/cascade.css">
		<link rel="stylesheet" media="only screen and (max-device-width: 854px)" href="${media}/mobile.css" />
		<link rel="icon" href="${media}/logo_48.png" sizes="48x48">
		<link rel="icon" href="${media}/logo.svg" sizes="any">
		${dispatched?.css ? `<link rel="stylesheet" href="${resource}/${esc(dispatched.css)}">` : ''}
		<script src="${env.scriptname}/admin/translations/en"></script>
		<script src="${resource}/cbi.js"></script>
	</head>

	<body class="lang_en" data-page="${esc(page)}">
`;

	if (!blankPage) {
		h += `		<header>
			<a class="brand" href="/">${esc(striptags(hostname))}</a>
			<ul class="nav" id="topmenu" style="display:none"></ul>
			<div id="indicators" class="pull-right"></div>
		</header>

		<div id="maincontent" class="container">
			${env.noPassword ? `<div class="alert-message warning">
				<h4>No password set!</h4>
				<p>There is no password set on this router. Please configure a root password to protect the web interface.</p>
				<div class="right"><a class="btn" href="${env.scriptname}/admin/system/admin">Go to password configuration...</a></div>
			</div>` : ''}
			<noscript>
				<div class="alert-message warning">
					<h4>JavaScript required!</h4>
					<p>You must enable JavaScript in your browser or LuCI will not work properly.</p>
				</div>
			</noscript>

			<div id="tabmenu" style="display:none"></div>
`;
	}

	/* luci-base header.ut: boot the client runtime */
	h += `
<script src="${resource}/luci.js?v=${esc(env.version.luciversion)}-${env.pkgsUpdateTime}"></script>
<script>
	L = new LuCI(${json({
		media,
		resource,
		scriptname: env.scriptname,
		pathinfo: env.pathinfo,
		documentroot: '/www',
		requestpath: ctx.request_path,
		dispatchpath: ctx.path,
		pollinterval: env.pollinterval,
		ubuspath: env.ubuspath,
		sessionid: ctx.authsession,
		token: ctx.authtoken,
		nodespec: dispatched,
		apply_rollback: Math.max(env.apply.rollback, 90),
		apply_holdoff: Math.max(env.apply.holdoff, 1),
		apply_timeout: Math.max(env.apply.timeout, 1),
		apply_display: Math.max(env.apply.display, 1),
		rollback_token: env.rollbackToken ?? null
	})});
</script>
`;

	return h;
}

function footer(env, { blankPage = false } = {}) {
	let f = '';

	if (env.rollbackPending) {
		f += `<script>
		document.addEventListener("luci-loaded", function() {
			L.ui.changes.confirm(true, Date.now() + ${env.rollbackPending.remaining * 1000}, ${JSON.stringify(env.rollbackPending.token)});
		});
	</script>`;
	}

	if (!blankPage) {
		const v = env.version;
		f += `
		</div>
		<footer>
			<span>
				Powered by
				<a href="https://github.com/openwrt/luci" target="_blank" rel="noreferrer">
					${esc(v.luciname)} (${esc(v.luciversion)})</a>
				/
				<a href="${esc(v.disturl)}" target="_blank" rel="noreferrer">
					${esc(v.distname)} ${esc(v.distversion)} (${esc(v.distrevision)})</a>
				/ <span title="Served by openwrt-luci-demo-webui; no real device behind this page">Demo backend</span>
			</span>
			<ul class="breadcrumb pull-right" id="modemenu" style="display:none"></ul>
		</footer>
		<script>L.require('menu-bootstrap')</script>
`;
	}

	return f + `	</body>
</html>
`;
}

export function viewPage(env, view) {
	return renderPage(env, `
<div id="view">
	<div class="spinning">Loading view…</div>
	<script>
		L.require('ui').then(function(ui) {
			ui.instantiateView(${JSON.stringify(view)});
		});
	</script>
</div>
`);
}

export function statusIndexPage(env) {
	return renderPage(env, `
<h2 name="content">Status</h2>

<div id="view">
	<div class="spinning">Loading view…</div>
</div>

<script>
function progressbar(query, value, max, byte)
{
	var pg = document.querySelector(query),
	    vn = parseInt(value) || 0,
	    mn = parseInt(max) || 100,
	    fv = byte ? String.format('%1024.2mB', value) : value,
	    fm = byte ? String.format('%1024.2mB', max) : max,
	    pc = Math.floor((100 / mn) * vn);

	if (pg) {
		pg.firstElementChild.style.width = pc + '%';
		pg.setAttribute('title', '%s / %s (%d%%)'.format(fv, fm, pc));
	}
}

function renderBox(title, active, childs) {
	childs = childs || [];
	childs.unshift(L.itemlist(E('span'), [].slice.call(arguments, 3)));

	return E('div', { class: 'ifacebox' }, [
		E('div', { class: 'ifacebox-head center ' + (active ? 'active' : '') },
			E('strong', title)),
		E('div', { class: 'ifacebox-body left' }, childs)
	]);
}

function renderBadge(icon, title) {
	return E('span', { class: 'ifacebadge' }, [
		E('img', { src: icon, title: title || '' }),
		L.itemlist(E('span'), [].slice.call(arguments, 2))
	]);
}
</script>

<div class="includes" style="display:none"></div>

<script>
	L.require('ui').then(function(ui) {
		ui.instantiateView('status/index');
	});
</script>
`);
}

/* luci-theme-bootstrap sysauth.ut */
export function sysauthPage(env, { duser = 'root', fuser = null } = {}) {
	return renderPage(env, `
<section hidden>
	<form method="post" class="cbi-map">
		<div class="cbi-section">
			<div class="cbi-section-node">
				<div class="cbi-value">
					<label class="cbi-value-title" for="luci_username">Username</label>
					<div class="cbi-value-field">
						<input name="luci_username" id="luci_username" type="text" autocomplete="username" value="${esc(duser)}">
					</div>
				</div>
				<div class="cbi-value">
					<label class="cbi-value-title" for="luci_password">Password</label>
					<div class="cbi-value-field">
						<input name="luci_password" id="luci_password" type="password" autocomplete="current-password">
					</div>
				</div>
			</div>
		</div>
	</form>

	<hr>

	${fuser != null ? `<div class="alert-message error">
		Invalid username and/or password! Please try again.
	</div>` : env.loginHint ? `<div class="alert-message">${esc(env.loginHint)}</div>` : ''}

	<button class="btn cbi-button-positive important">Log in</button>
</section>

<div id="view">
	<div class="spinning">Loading view…</div>
	<script>
		L.require('ui').then(function(ui) {
			ui.instantiateView('bootstrap.sysauth');
		});
	</script>
</div>
`, { blankPage: true });
}

export function errorPage(env, code, heading, message) {
	return renderPage(env, `
<h2 name="content">${code} ${esc(heading)}</h2>
<p>${code === 404 ? 'Sorry, the object you requested was not found.' : 'Sorry, the server encountered an unexpected error.'}</p>
<p>${esc(message)}</p>
<tt>Unable to dispatch: ${esc(env.scriptname + '/' + (env.ctx.request_path ?? []).join('/'))}</tt>
`);
}

export function csrfPage(env) {
	return renderPage(env, `
<h2 name="content">Form token mismatch</h2>
<br />
<p class="alert-message">The submitted security token is invalid or already expired!</p>
<p>In order to prevent unauthorized access to the system, your request has been blocked. Click "Continue »" below to return to the previous page.</p>
<hr />
<p class="right"><strong><a href="#" onclick="window.history.back();">Continue »</a></strong></p>
`);
}
