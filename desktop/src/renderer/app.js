'use strict';
/* Interface ClaudeSync — aucune logique de verrouillage ici : tout vient du
   processus principal (vm.view), lui-même calculé à partir de l'état serveur. */

const api = window.claudeSync;
const $ = (id) => document.getElementById(id);

let vm = null;
let currentPage = 'dashboard';
let dashEventsVersion = -1;
let dashEventsTimer = null;
let lastDiag = null;

/** Compteur d'utilisation : un état pour le tableau de bord, un pour l'historique. */
const usage = {
  dash: { period: 'today', data: null, list: 'dash-usage', foot: 'dash-usage-total' },
  hist: { period: 'today', data: null, list: 'hist-usage', foot: null },
};
const PERIOD_LABELS = { today: "aujourd'hui", week: 'sur 7 jours', month: 'sur 30 jours', all: 'au total' };

const PAGES = ['dashboard', 'history', 'settings'];
const PAGE_TITLES = { dashboard: 'Tableau de bord', history: 'Historique', settings: 'Paramètres' };
const CONN_LABELS = {
  idle: 'Hors ligne',
  connecting: 'Connexion…',
  connected: 'Connecté',
  reconnecting: 'Reconnexion…',
  error: 'Erreur de connexion',
};
const STATUS_LABELS = { using: 'Utilise Claude', waiting: 'En attente', online: 'En ligne', offline: 'Hors ligne' };
const BADGES = { free: 'Disponible', busy: 'Occupé', pending: 'En attente', offline: 'Hors ligne' };
const END_REASONS = {
  manual: ['Libérée', 'green'],
  transfer: ['Cédée', 'orange'],
  disconnect: ['Déconnexion', 'red'],
  max_duration: ['Durée max.', 'orange'],
};
/** Journal d'activité : [icône, couleur, texte] */
const EVENT_LABELS = {
  login: ['i-user', '', "s'est connecté à l'application"],
  login_failed: ['i-key', 'red', 'échec de connexion'],
  acquire: ['i-play', 'red', 'a pris Claude'],
  release: ['i-power', 'green', 'a libéré Claude'],
  transfer: ['i-transfer', 'orange', 'a cédé Claude'],
  request: ['i-user-plus', 'orange', "a demandé l'accès"],
  cancel: ['i-x', '', 'a quitté la file'],
  decline: ['i-x', 'red', 'a refusé une demande'],
  reserved: ['i-hourglass', 'orange', 'a reçu une réservation'],
  reservation_expired: ['i-hourglass', '', 'a laissé expirer sa réservation'],
  dequeued_offline: ['i-wifi-off', '', 'a quitté la file (hors ligne)'],
};
const RELEASE_DETAILS = { disconnect: ' (déconnexion)', max_duration: ' (durée max.)' };
const UPDATE_LABELS = {
  idle: '',
  disabled: 'Mises à jour automatiques désactivées',
  checking: 'Recherche de mises à jour…',
  latest: 'ClaudeSync est à jour.',
  available: 'Nouvelle version disponible',
  downloading: 'Téléchargement de la mise à jour…',
  ready: 'Mise à jour prête à être installée',
  error: 'Impossible de vérifier les mises à jour',
};
const TOAST_ICONS = { success: 'i-check-circle', error: 'i-x', warning: 'i-bell', info: 'i-info' };
const RING_CIRC = 2 * Math.PI * 70;

// ------------------------------------------------------------------ utilitaires
const serverNow = () => Date.now() + (vm?.clockOffset || 0);
const meId = () => vm?.auth?.user?.id;

function fmtTime(ts) {
  return ts ? new Date(ts).toLocaleTimeString('fr-FR', { hour: '2-digit', minute: '2-digit' }) : '—';
}
function fmtDateTime(ts) {
  return ts ? new Date(ts).toLocaleString('fr-FR', { day: '2-digit', month: 'short', hour: '2-digit', minute: '2-digit' }) : '—';
}
function fmtDuration(ms) {
  if (ms == null || ms < 0) return '—';
  const s = Math.floor(ms / 1000);
  const h = Math.floor(s / 3600);
  const m = Math.floor((s % 3600) / 60);
  return [h, m, s % 60].map((n) => String(n).padStart(2, '0')).join(':');
}
function fmtHuman(ms) {
  const m = Math.round(ms / 60000);
  if (m < 60) return `${m} min`;
  const h = Math.floor(m / 60);
  return `${h} h ${String(m % 60).padStart(2, '0')}`;
}
function fmtAgo(ts) {
  if (!ts) return 'jamais';
  const s = Math.max(0, Math.floor((serverNow() - ts) / 1000));
  if (s < 60) return "à l'instant";
  if (s < 3600) return `il y a ${Math.floor(s / 60)} min`;
  if (s < 86400) return `il y a ${Math.floor(s / 3600)} h`;
  return `le ${new Date(ts).toLocaleDateString('fr-FR')}`;
}
function fmtSince(ts) {
  const s = Math.max(0, Math.floor((serverNow() - ts) / 1000));
  if (s < 60) return "à l'instant";
  if (s < 3600) return `depuis ${Math.floor(s / 60)} min`;
  return `depuis ${Math.floor(s / 3600)} h`;
}
function initials(name) {
  return String(name || '?')
    .split(/\s+/)
    .filter(Boolean)
    .map((p) => p[0])
    .join('')
    .slice(0, 2)
    .toUpperCase();
}
function colorFor(str) {
  const palette = ['#d97757', '#5865f2', '#23a55a', '#eb459e', '#e0a030', '#3ba5c9', '#9b59b6'];
  let h = 0;
  for (const c of String(str)) h = (h * 31 + c.charCodeAt(0)) >>> 0;
  return palette[h % palette.length];
}

/** Création d'élément sans innerHTML : aucune donnée serveur n'est interprétée comme du HTML. */
function el(tag, props = {}, children = []) {
  const e = document.createElement(tag);
  for (const [k, v] of Object.entries(props)) {
    if (v == null) continue;
    if (k === 'text') e.textContent = v;
    else if (k === 'class') e.className = v;
    else if (k === 'style') Object.assign(e.style, v);
    else if (k.startsWith('data-') || k.startsWith('aria-')) e.setAttribute(k, v);
    else e[k] = v;
  }
  for (const c of children) if (c != null) e.append(c);
  return e;
}
function icon(name, cls = '') {
  const svg = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
  svg.setAttribute('class', `ic ${cls}`.trim());
  const use = document.createElementNS('http://www.w3.org/2000/svg', 'use');
  use.setAttribute('href', `#${name}`);
  svg.append(use);
  return svg;
}
function avatar(name, key, cls = '') {
  return el('span', { class: `avatar ${cls}`.trim(), text: initials(name), style: { background: colorFor(key) } });
}
function setIcon(svgEl, name) {
  svgEl.querySelector('use').setAttribute('href', `#${name}`);
}

function toast(title, body = '', kind = 'info') {
  const t = el('div', { class: `toast ${kind}`, role: 'status' }, [
    el('span', { class: 'toast-ic' }, [icon(TOAST_ICONS[kind] || 'i-info')]),
    el('span', { class: 'toast-text' }, [el('strong', { text: title }), body ? el('span', { text: body }) : null]),
  ]);
  $('toasts').append(t);
  while ($('toasts').children.length > 4) $('toasts').firstElementChild.remove();
  setTimeout(() => {
    t.classList.add('out');
    t.addEventListener('animationend', () => t.remove(), { once: true });
  }, 4500);
}

/** Exécute une action avec état de chargement sur le bouton et message d'erreur. */
async function withButton(btn, fn) {
  if (!btn || btn.classList.contains('loading')) return;
  btn.classList.add('loading');
  btn.disabled = true;
  try {
    await fn();
  } catch (e) {
    toast('Action impossible', e.message, 'error');
  } finally {
    btn.classList.remove('loading');
    btn.disabled = false;
    render(); // ré-applique l'état réel des boutons
  }
}

// ------------------------------------------------------------------ fenêtre modale
let modalResolve = null;
/**
 * @param {{icon?:string, kind?:'danger'|'logo', title:string, body?:string|Node,
 *          actions:{label:string, value:any, kind?:string}[]}} o
 * @returns {Promise<any>} valeur du bouton choisi (null si fermée)
 */
function showModal(o) {
  closeModal(null);
  const wrap = $('modal-ic-wrap');
  wrap.className = `modal-ic ${o.kind || ''}`.trim();
  wrap.replaceChildren(o.kind === 'logo' ? el('img', { src: '../assets/icon.png', alt: '' }) : icon(o.icon || 'i-info'));
  $('modal-title').textContent = o.title;
  const body = $('modal-body');
  body.replaceChildren();
  if (typeof o.body === 'string') body.textContent = o.body;
  else if (o.body) body.append(o.body);
  $('modal-actions').replaceChildren(
    ...o.actions.map((a) => {
      const b = el('button', { class: `btn ${a.kind || 'btn-secondary'}`, text: a.label });
      b.onclick = () => closeModal(a.value);
      return b;
    })
  );
  $('modal').classList.remove('hidden');
  $('modal-actions').lastElementChild?.focus();
  return new Promise((resolve) => (modalResolve = resolve));
}
function closeModal(value) {
  if (!modalResolve) return;
  $('modal').classList.add('hidden');
  const r = modalResolve;
  modalResolve = null;
  r(value);
}

async function confirmLogout() {
  const holding = vm?.view?.flags?.isHolder;
  const ok = await showModal({
    icon: 'i-logout',
    kind: 'danger',
    title: 'Se déconnecter ?',
    body: holding
      ? 'Vous utilisez Claude : votre session sera libérée pour les autres membres.'
      : 'Vous devrez saisir à nouveau votre mot de passe pour vous reconnecter.',
    actions: [
      { label: 'Annuler', value: false, kind: 'btn-ghost' },
      { label: 'Se déconnecter', value: true, kind: 'btn-danger' },
    ],
  });
  if (ok) await api.logout();
}

async function showAbout() {
  if (!lastDiag) await loadDiagnostics();
  const d = lastDiag || {};
  const kv = el('dl', { class: 'kv' }, [
    el('dt', { text: 'Version' }), el('dd', { text: d.version || vm?.version || '—' }),
    el('dt', { text: 'Electron' }), el('dd', { text: d.electron || '—' }),
    el('dt', { text: 'Système' }), el('dd', { text: d.os || '—' }),
  ]);
  const body = el('div', {}, [
    el('p', { text: "Coordination en temps réel de l'accès à Claude entre plusieurs postes Windows et Linux." }),
    kv,
    el('p', { class: 'fine', text: '© 2026 Anthony Godin — Licence MIT. ClaudeSync ne lit ni ne modifie aucune donnée de Claude.' }),
  ]);
  await showModal({ kind: 'logo', title: 'ClaudeSync', body, actions: [{ label: 'Fermer', value: true, kind: 'btn-secondary' }] });
}

// ------------------------------------------------------------------ rendu
function render() {
  if (!vm) return;
  document.body.classList.toggle('native-frame', !vm.customFrame);
  document.body.classList.toggle('reduce-motion', !!vm.settings.reduceMotion);
  const loggedIn = !!vm.auth;
  $('view-login').classList.toggle('hidden', loggedIn);
  $('view-main').classList.toggle('hidden', !loggedIn);
  $('titlebar-status').textContent = loggedIn ? vm.view.label : '';
  if (!loggedIn) return renderLogin();
  renderChrome();
  renderDashboard();
  renderSettings();
  renderUpdate(vm.update);
}

function renderLogin() {
  const s = $('login-server');
  const u = $('login-user');
  if (!s.value && vm.settings.serverUrl) s.value = vm.settings.serverUrl;
  if (!u.value && vm.settings.username) u.value = vm.settings.username;
}

function serverHost() {
  try {
    return new URL(vm.auth.serverUrl).host;
  } catch {
    return vm.auth.serverUrl;
  }
}

function renderChrome() {
  const status = vm.connection.status;
  const connected = status === 'connected';
  $('conn-pill').dataset.status = status;
  $('conn-label').textContent = CONN_LABELS[status] || status;
  $('conn-pill').title = vm.connection.detail || '';
  $('server-badge').dataset.status = status;
  $('server-name').textContent = serverHost();
  $('server-state').textContent = connected ? 'Synchronisé en temps réel' : vm.connection.detail || CONN_LABELS[status];

  const me = vm.auth.user;
  const meState = vm.state?.users.find((u) => u.id === me.id);
  const myStatus = connected ? meState?.status || 'online' : 'offline';
  const av = $('me-avatar');
  av.textContent = initials(me.displayName);
  av.style.background = colorFor(me.username);
  $('me-presence').dataset.s = myStatus;
  $('me-name').textContent = me.displayName;
  $('me-status').textContent = connected ? STATUS_LABELS[myStatus] : 'Hors ligne';

  $('sidebar-status').dataset.state = vm.view.indicator;
  $('sidebar-status-label').textContent = vm.view.label;
  $('nav-open-claude').disabled = !vm.view.actions.openClaude;
  $('nav-open-lock').classList.toggle('hidden', !!vm.view.actions.openClaude);

  if (currentPage === 'dashboard') {
    const users = vm.state?.users || [];
    $('page-subtitle').textContent = connected
      ? `${users.filter((u) => u.online).length} membre(s) en ligne sur ${users.length} · ${serverHost()}`
      : 'Synchronisation interrompue, reconnexion automatique…';
  }
}

function heroText() {
  const { flags, indicator } = vm.view;
  const s = vm.state;
  const status = vm.connection.status;
  if (status !== 'connected' || !s) {
    return {
      title: status === 'error' ? 'Connexion refusée' : 'Connexion au serveur…',
      sub: vm.connection.detail || 'La synchronisation reprendra automatiquement.',
    };
  }
  const head = s.queue[0];
  if (flags.isHolder && flags.incomingRequest) {
    const more = flags.queueLength > 1 ? ` ${flags.queueLength} personnes attendent.` : '';
    return { title: `${head.name} demande l'accès`, sub: `Cédez Claude ou refusez la demande.${more}` };
  }
  if (flags.isHolder) return { title: 'Vous utilisez Claude', sub: "Les autres membres sont verrouillés. Libérez l'accès quand vous avez terminé." };
  if (flags.reservedForMe) return { title: 'Claude vous est réservé', sub: 'Il vient d\'être libéré pour vous : prenez-le maintenant.' };
  if (flags.myRequest) {
    if (flags.reservedForOther) return { title: `En attente après ${s.reservation.name}`, sub: `Vous êtes en position ${flags.myPosition} dans la file.` };
    return flags.myPosition === 1
      ? { title: 'Vous êtes le prochain', sub: `${s.session.holderName} a été prévenu de votre demande.` }
      : { title: `Position ${flags.myPosition} dans la file`, sub: `${s.session.holderName} utilise Claude.` };
  }
  if (flags.reservedForOther) return { title: `Réservé pour ${s.reservation.name}`, sub: 'Claude sera libre si la réservation expire.' };
  if (indicator === 'busy' || indicator === 'pending') {
    return { title: 'Claude est occupé', sub: `Utilisé par ${s.session.holderName}. Rejoignez la file pour être prévenu.` };
  }
  return { title: 'Claude est disponible', sub: "Personne ne l'utilise en ce moment. Il est à vous." };
}

function renderDashboard() {
  const { indicator, actions, flags } = vm.view;
  const s = vm.state;
  const connected = vm.connection.status === 'connected';

  $('hero').dataset.state = indicator;
  const ht = heroText();
  $('hero-title').textContent = ht.title;
  $('hero-sub').textContent = ht.sub;
  $('hero-badge').textContent = BADGES[indicator] || '—';

  // Boutons : on n'affiche que les actions possibles, comme une vraie application.
  const show = (id, visible) => {
    const b = $(id);
    if (!b.classList.contains('loading')) b.classList.toggle('hidden', !visible);
  };
  show('btn-acquire', actions.acquire);
  show('btn-release', actions.release);
  show('btn-request', actions.request);
  show('btn-cancel', actions.cancel);
  show('btn-open', actions.openClaude);
  $('btn-acquire').querySelector('.btn-label').textContent = flags.reservedForMe ? 'Utiliser maintenant' : 'Utiliser Claude';
  $('btn-cancel').querySelector('.btn-label').textContent = flags.reservedForMe ? 'Laisser passer' : 'Quitter la file';

  const hint = $('lock-hint');
  hint.classList.toggle('locked', !!flags.locked);
  hint.replaceChildren();
  let hintText = '';
  if (!connected) hintText = 'Les actions reviendront dès que la connexion sera rétablie.';
  else if (flags.locked && s.session) hintText = `Accès verrouillé : ${s.session.holderName} a une session active.`;
  else if (flags.reservedForOther) hintText = `Accès verrouillé : réservé quelques instants pour ${s.reservation.name}.`;
  if (hintText) hint.append(icon(flags.locked ? 'i-lock' : 'i-info'), hintText);

  $('stat-holder').textContent = !connected || !s ? '—' : s.session ? s.session.holderName : 'Personne';
  $('stat-start').textContent = s?.session ? fmtTime(s.session.startedAt) : '—';
  $('stat-queue').textContent = connected && s ? String(s.queue.length) : '—';

  renderBanner();
  renderQueue();
  renderMembers();
  tickClock();
  maybeRefreshDashActivity();
}

function renderBanner() {
  const { flags } = vm.view;
  const banner = $('banner');
  const box = $('banner-actions');
  const key = vm.connection.status !== 'connected' ? '' : flags.incomingRequest ? 'incoming' : flags.reservedForMe ? 'reserved' : '';
  if (!key) {
    banner.classList.add('hidden');
    banner.dataset.key = '';
    return;
  }
  banner.classList.remove('hidden');
  banner.classList.toggle('reserved', key === 'reserved');
  setIcon($('banner-ic'), key === 'incoming' ? 'i-bell' : 'i-check-circle');
  $('banner-title').textContent = key === 'incoming' ? `${vm.state.queue[0].name} souhaite utiliser Claude` : 'Claude vous est réservé';
  if (banner.dataset.key === key) return; // ne pas recréer les boutons à chaque mise à jour
  banner.dataset.key = key;
  box.replaceChildren();
  if (key === 'incoming') {
    const yes = el('button', { class: 'btn btn-success btn-sm' }, [icon('i-transfer'), el('span', { class: 'btn-label', text: 'Céder Claude' }), el('span', { class: 'spinner' })]);
    const no = el('button', { class: 'btn btn-ghost btn-sm' }, [el('span', { class: 'btn-label', text: 'Refuser' }), el('span', { class: 'spinner' })]);
    yes.onclick = () => withButton(yes, () => api.respond(true));
    no.onclick = () => withButton(no, () => api.respond(false));
    box.append(yes, no);
  } else {
    const go = el('button', { class: 'btn btn-success btn-sm' }, [icon('i-play'), el('span', { class: 'btn-label', text: 'Utiliser maintenant' }), el('span', { class: 'spinner' })]);
    go.onclick = () => withButton(go, () => api.acquire());
    box.append(go);
  }
}

function renderQueue() {
  const queue = vm.connection.status === 'connected' ? vm.state?.queue || [] : [];
  $('queue-empty').classList.toggle('hidden', queue.length > 0);
  $('queue-list').replaceChildren(
    ...queue.map((q) => {
      const me = q.userId === meId();
      const user = vm.state.users.find((u) => u.id === q.userId);
      return el('li', { class: me ? 'me' : '' }, [
        el('span', { class: 'pos', text: String(q.position) }),
        avatar(q.name, user?.username || q.name, 'avatar-sm'),
        el('span', { class: 'name', text: me ? `${q.name} (vous)` : q.name }),
        el('span', { class: 'since', text: fmtSince(q.joinedAt) }),
      ]);
    })
  );
}

function renderMembers() {
  const users = vm.state?.users || [];
  const queue = vm.state?.queue || [];
  const connected = vm.connection.status === 'connected';
  const groups = [
    ['using', 'Utilise Claude'],
    ['waiting', 'En attente'],
    ['online', 'En ligne'],
    ['offline', 'Hors ligne'],
  ];
  const statusOf = (u) => (!connected ? 'offline' : !u.online && u.status !== 'using' ? 'offline' : u.status);
  const container = $('members');
  if (!users.length) {
    container.replaceChildren(
      el('div', { class: 'empty-state' }, [icon('i-wifi-off'), el('span', { text: 'Membres indisponibles hors connexion.' })])
    );
    return;
  }
  container.replaceChildren(
    ...groups
      .map(([key, title]) => {
        const list = users.filter((u) => statusOf(u) === key);
        if (!list.length) return null;
        return el('div', { class: 'member-group' }, [
          el('h4', { text: `${title} — ${list.length}` }),
          ...list.map((u) => {
            const pos = queue.find((q) => q.userId === u.id)?.position;
            let sub = STATUS_LABELS[key];
            if (key === 'using' && vm.state.session) sub = `Depuis ${fmtTime(vm.state.session.startedAt)}`;
            if (key === 'waiting') sub = vm.state.reservation?.userId === u.id ? 'Réservation en cours' : `Position ${pos} dans la file`;
            if (key === 'offline') sub = `Vu ${fmtAgo(u.lastSeen)}`;
            const name = el('span', { class: 'member-name', text: u.displayName });
            if (u.id === meId()) name.append(el('em', { text: '(vous)' }));
            return el('div', { class: `member ${key === 'offline' ? 'offline' : ''}` }, [
              el('span', { class: 'avatar-wrap' }, [avatar(u.displayName, u.username), el('span', { class: 'presence', 'data-s': key })]),
              el('span', { class: 'member-text' }, [name, el('span', { class: 'member-status', 'data-s': key, text: sub })]),
            ]);
          }),
        ]);
      })
      .filter(Boolean)
  );
}

function renderSettings() {
  for (const input of document.querySelectorAll('[data-setting]')) {
    const v = vm.settings[input.dataset.setting];
    if (document.activeElement !== input) input.checked = !!v;
  }
  const me = vm.auth.user;
  const av = $('set-avatar');
  av.textContent = initials(me.displayName);
  av.style.background = colorFor(me.username);
  $('set-user').textContent = `${me.displayName} (${me.username})`;
  $('set-server').textContent = vm.auth.serverUrl;
  $('set-keyring').textContent = vm.canPersistToken
    ? 'Votre session ClaudeSync est chiffrée par le trousseau du système.'
    : 'Aucun trousseau sécurisé détecté : vous devrez vous reconnecter à chaque démarrage.';
}

function renderUpdate(status) {
  if (!status) return;
  let detail = UPDATE_LABELS[status.state] ?? '';
  if (status.version) detail += ` (version ${status.version})`;
  if (status.state === 'downloading' && status.percent != null) detail += ` — ${status.percent} %`;
  if ((status.state === 'error' || status.state === 'disabled') && status.message) detail += ` : ${status.message}`;
  $('update-status').textContent = detail;
  $('btn-update-check').disabled = ['disabled', 'checking', 'downloading'].includes(status.state);

  const visible = status.state === 'ready' || status.state === 'available';
  $('update-banner').classList.toggle('hidden', !visible);
  if (visible) {
    $('update-title').textContent = `ClaudeSync ${status.version} est disponible`;
    $('update-sub').textContent =
      status.state === 'ready'
        ? 'La mise à jour est téléchargée. Elle sera installée au prochain démarrage.'
        : 'Installez le nouveau paquet depuis la page des versions.';
    $('btn-update-install').classList.toggle('hidden', status.state !== 'ready');
  }
}

/** Mise à jour chaque seconde : anneau, durée, comptes à rebours. */
function tickClock() {
  if (!vm?.auth) return;
  if (currentPage === 'dashboard') tickUsage('dash');
  if (currentPage === 'history') tickUsage('hist');
  const s = vm.state;
  const connected = vm.connection.status === 'connected';
  const { flags } = vm.view;
  $('stat-duration').textContent = s?.session ? fmtDuration(serverNow() - s.session.startedAt) : '—';

  // Anneau central
  let fraction = 1;
  let ic = 'i-check-circle';
  let value = '';
  let caption = 'Libre';
  if (!connected || !s) {
    fraction = 0.25;
    ic = 'i-wifi-off';
    caption = 'Hors ligne';
  } else if (s.session) {
    const elapsed = serverNow() - s.session.startedAt;
    fraction = Math.max(0.02, (elapsed % 3_600_000) / 3_600_000); // un tour par heure
    ic = flags.isHolder ? 'i-play' : 'i-lock';
    value = fmtDuration(elapsed);
    caption = flags.isHolder ? 'Votre session' : 'En cours';
  } else if (s.reservation) {
    const left = Math.max(0, s.reservation.expiresAt - serverNow());
    fraction = Math.min(1, left / (s.settings?.reservationMs || 60_000));
    ic = 'i-hourglass';
    value = `${Math.ceil(left / 1000)} s`;
    caption = flags.reservedForMe ? 'Pour vous' : 'Réservé';
  }
  $('ring-arc').style.strokeDashoffset = String(RING_CIRC * (1 - fraction));
  setIcon($('ring-ic'), ic);
  $('ring-ic').classList.toggle('hidden', !!value);
  $('ring-value').textContent = value;
  $('ring-caption').textContent = caption;

  if (!$('banner').classList.contains('hidden')) {
    if (flags.reservedForMe && s?.reservation) {
      $('banner-sub').textContent = `Réservation valable encore ${Math.max(0, Math.ceil((s.reservation.expiresAt - serverNow()) / 1000))} s.`;
    } else if (flags.incomingRequest && s?.queue[0]) {
      $('banner-sub').textContent = `Demande reçue ${fmtSince(s.queue[0].joinedAt)}.`;
    }
  }
}

// ------------------------------------------------------------------ activité
function eventItem(e, relative) {
  const [ic, color, text] = EVENT_LABELS[e.type] || ['i-info', '', e.type];
  const suffix = e.type === 'release' ? RELEASE_DETAILS[e.detail?.reason] || '' : '';
  return el('li', {}, [
    el('span', { class: `ev-ic ${color}` }, [icon(ic)]),
    el('span', { class: 'ev-text' }, [el('strong', { text: e.user || 'Inconnu' }), ` ${text}${suffix}`]),
    el('time', { text: relative ? fmtAgo(e.at) : fmtDateTime(e.at) }),
  ]);
}
const skeletonRows = (n) =>
  Array.from({ length: n }, () => el('li', {}, [el('span', { class: 'ev-ic' }), el('span', { class: 'skeleton', style: { flex: '1' } })]));

/** Rafraîchit l'activité du tableau de bord quand l'état change (au plus toutes les 2 s). */
function maybeRefreshDashActivity() {
  if (currentPage !== 'dashboard') return;
  if (!vm?.state || vm.connection.status !== 'connected') {
    if (!$('dash-activity').children.length || dashEventsVersion !== -3) {
      $('dash-activity').replaceChildren(el('li', { class: 'empty', text: 'Activité indisponible hors connexion.' }));
      $('dash-usage').replaceChildren(el('div', { class: 'empty-state' }, [icon('i-wifi-off'), el('span', { text: 'Compteur indisponible hors connexion.' })]));
      $('dash-usage')._data = null;
      usage.dash.data = null;
      $('dash-usage-total').textContent = '';
      dashEventsVersion = -3;
    }
    return;
  }
  if (vm.state.version === dashEventsVersion) return;
  if (dashEventsVersion === -1) $('dash-activity').replaceChildren(...skeletonRows(4));
  dashEventsVersion = vm.state.version;
  clearTimeout(dashEventsTimer);
  dashEventsTimer = setTimeout(async () => {
    fetchUsage('dash');
    try {
      const { events } = await api.events();
      const list = events.filter((e) => e.type !== 'login').slice(0, 6);
      $('dash-activity').replaceChildren(
        ...(list.length ? list.map((e) => eventItem(e, true)) : [el('li', { class: 'empty', text: 'Aucune activité pour le moment.' })])
      );
    } catch {
      /* réessayé au prochain changement d'état */
      dashEventsVersion = -2;
    }
  }, 400);
}

// ------------------------------------------------------------------ historique
const emptyRow = (text, cols = 5) => el('tr', {}, [el('td', { class: 'empty', colSpan: cols, text })]);

async function loadHistory() {
  fetchUsage('hist');
  const body = $('history-body');
  body.replaceChildren(emptyRow('Chargement…'));
  $('activity-list').replaceChildren(...skeletonRows(5));
  const [hist, evts] = await Promise.allSettled([api.history(), api.events()]);

  if (hist.status === 'fulfilled') {
    const sessions = hist.value.sessions;
    body.replaceChildren(
      ...(sessions.length
        ? sessions.map((r) => {
            const [label, color] = r.endedAt ? END_REASONS[r.endReason] || [r.endReason || '—', ''] : ['En cours', 'red'];
            const user = vm.state?.users.find((u) => u.displayName === r.user);
            return el('tr', {}, [
              el('td', {}, [el('span', { class: 'user-cell' }, [avatar(r.user, user?.username || r.user, 'avatar-sm'), r.user])]),
              el('td', { text: fmtDateTime(r.startedAt) }),
              el('td', { text: r.endedAt ? fmtDateTime(r.endedAt) : '—' }),
              el('td', { class: 'mono', text: fmtDuration((r.endedAt || serverNow()) - r.startedAt) }),
              el('td', {}, [el('span', { class: `pill ${color}`, text: label })]),
            ]);
          })
        : [emptyRow('Aucune session pour le moment.')])
    );
  } else {
    body.replaceChildren(emptyRow(hist.reason.message));
  }

  if (evts.status === 'fulfilled') {
    const events = evts.value.events;
    $('activity-list').replaceChildren(
      ...(events.length ? events.map((e) => eventItem(e, false)) : [el('li', { class: 'empty', text: 'Aucune activité.' })])
    );
  } else {
    $('activity-list').replaceChildren(el('li', { class: 'empty', text: evts.reason.message }));
  }
}

// ------------------------------------------------------------------ compteur d'utilisation
/** Début de la période, exprimé en heure du serveur. */
function periodSince(period) {
  const offset = vm?.clockOffset || 0;
  if (period === 'today') {
    const d = new Date();
    d.setHours(0, 0, 0, 0);
    return d.getTime() + offset;
  }
  if (period === 'week') return serverNow() - 7 * 86_400_000;
  if (period === 'month') return serverNow() - 30 * 86_400_000;
  return 0;
}

/** Temps d'un membre, en ajoutant en direct la session en cours depuis le dernier calcul du serveur. */
function liveMs(u, data) {
  const s = vm?.state?.session;
  const live = vm?.connection.status === 'connected' && s && s.holderId === u.id;
  return u.ms + (live ? Math.max(0, serverNow() - data.generatedAt) : 0);
}

async function fetchUsage(which) {
  const st = usage[which];
  const container = $(st.list);
  if (!st.data) container.replaceChildren(...Array.from({ length: 2 }, () => el('div', { class: 'usage-row' }, [el('span', { class: 'avatar' }), el('span', { class: 'skeleton' }), el('span', { class: 'skeleton' })])));
  try {
    st.data = await api.stats(periodSince(st.period));
    st.data.period = st.period;
  } catch (e) {
    if (!st.data) container.replaceChildren(el('div', { class: 'empty-state' }, [icon('i-wifi-off'), el('span', { text: e.message })]));
    return;
  }
  renderUsage(which);
}

function renderUsage(which) {
  const st = usage[which];
  const data = st.data;
  const container = $(st.list);
  if (!data) return;
  const rows = data.users.map((u) => ({ u, ms: liveMs(u, data) })).sort((a, b) => b.ms - a.ms);
  const refs = [];
  container.replaceChildren(
    ...rows.map(({ u }) => {
      const isMe = u.id === meId();
      const name = el('strong', { text: isMe ? `${u.displayName} (vous)` : u.displayName });
      const sub = el('small');
      const fill = el('div', { class: 'bar-fill', style: { background: colorFor(u.username) } });
      const time = el('span', { class: 'usage-time' });
      const pct = el('span', { class: 'usage-pct' });
      refs.push({ u, sub, fill, time, pct });
      return el('div', { class: 'usage-row' }, [
        avatar(u.displayName, u.username),
        el('span', { class: 'usage-who' }, [name, sub]),
        el('div', { class: 'bar-track' }, [fill]),
        time,
        pct,
      ]);
    })
  );
  container._refs = refs;
  container._data = data;
  if (!rows.length) container.replaceChildren(el('div', { class: 'empty-state' }, [icon('i-users'), el('span', { text: 'Aucun membre.' })]));
  requestAnimationFrame(() => tickUsage(which));
}

/** Met à jour chaque seconde les valeurs affichées (sans recréer les lignes). */
function tickUsage(which) {
  const st = usage[which];
  const container = $(st.list);
  const data = container._data;
  if (!data || !container._refs) return;
  const values = container._refs.map((r) => liveMs(r.u, data));
  const total = values.reduce((a, b) => a + b, 0);
  const max = Math.max(1, ...values);
  container._refs.forEach((r, i) => {
    const live = vm?.connection.status === 'connected' && vm.state?.session?.holderId === r.u.id;
    r.time.textContent = fmtDuration(values[i]);
    r.pct.textContent = total ? `${Math.round((values[i] / total) * 100)} %` : '—';
    r.fill.style.width = `${values[i] ? Math.max(2, (values[i] / max) * 100) : 0}%`;
    r.sub.className = live ? 'live' : '';
    r.sub.textContent = live ? 'En cours' : `${r.u.sessions} session${r.u.sessions > 1 ? 's' : ''}`;
  });
  if (st.foot) {
    $(st.foot).textContent = `Total ${PERIOD_LABELS[data.period]} : ${fmtHuman(total)} · ${data.totalSessions} session${data.totalSessions > 1 ? 's' : ''}`;
  }
  if (which === 'hist') {
    $('hist-count').textContent = String(data.totalSessions);
    $('hist-total').textContent = fmtHuman(total);
    const topIdx = values.indexOf(Math.max(...values));
    $('hist-top').textContent = total ? container._refs[topIdx].u.displayName : '—';
  }
}

function selectPeriod(which, period) {
  usage[which].period = period;
  const bar = which === 'dash' ? 'dash-periods' : 'hist-periods';
  for (const t of $(bar).querySelectorAll('.tab')) t.classList.toggle('active', t.dataset.period === period);
  fetchUsage(which);
}

// ------------------------------------------------------------------ diagnostic
async function loadDiagnostics() {
  try {
    const d = await api.diagnostics();
    lastDiag = d;
    const rows = [
      ['Version', `${d.version} (Electron ${d.electron})`],
      ['Système', d.desktop ? `${d.os} — ${d.desktop}` : d.os],
      ['Trousseau', d.keyring],
      ['Notifications', d.notifications ? 'Disponibles' : 'Indisponibles'],
      ['Démarrage auto', d.autoStart ? 'Activé' : 'Désactivé'],
    ];
    $('diag-list').replaceChildren(...rows.flatMap(([k, v]) => [el('dt', { text: k }), el('dd', { text: String(v) })]));
  } catch (e) {
    $('diag-list').replaceChildren(el('dd', { text: e.message }));
  }
}

// ------------------------------------------------------------------ navigation
function showPage(page) {
  if (!PAGES.includes(page) || !vm?.auth) return;
  currentPage = page;
  document.body.classList.toggle('page-not-dashboard', page !== 'dashboard');
  for (const btn of document.querySelectorAll('.nav-item[data-page]')) btn.classList.toggle('active', btn.dataset.page === page);
  for (const p of PAGES) $(`page-${p}`).classList.toggle('hidden', p !== page);
  $('page-title').textContent = PAGE_TITLES[page];
  if (page === 'history') {
    $('page-subtitle').textContent = 'Sessions et activité des 50 dernières utilisations';
    loadHistory();
  }
  if (page === 'settings') {
    $('page-subtitle').textContent = 'Application, compte et diagnostic';
    loadDiagnostics();
  }
  if (page === 'dashboard') {
    dashEventsVersion = -1;
    render();
  }
}

function selectTab(tab) {
  for (const t of document.querySelectorAll('.tab[data-tab]')) t.classList.toggle('active', t.dataset.tab === tab);
  $('tab-sessions').classList.toggle('hidden', tab !== 'sessions');
  $('tab-activity').classList.toggle('hidden', tab !== 'activity');
}

// ------------------------------------------------------------------ événements
function bind() {
  // Fenêtre
  for (const b of document.querySelectorAll('[data-wc]')) b.addEventListener('click', () => api.windowControl(b.dataset.wc));
  $('titlebar').addEventListener('dblclick', (e) => {
    if (!e.target.closest('.window-controls')) api.windowControl('maximize');
  });

  // Connexion
  $('login-form').addEventListener('submit', async (e) => {
    e.preventDefault();
    const btn = $('login-submit');
    $('login-error').textContent = '';
    btn.classList.add('loading');
    btn.disabled = true;
    try {
      const r = await api.login($('login-server').value, $('login-user').value, $('login-pass').value);
      $('login-pass').value = '';
      if (!r.persisted) toast('Connexion non mémorisée', 'Aucun trousseau sécurisé détecté sur ce système.', 'warning');
      else toast('Bienvenue !', 'Vous êtes connecté au serveur.', 'success');
      showPage('dashboard');
    } catch (err) {
      $('login-error').textContent = err.message;
    } finally {
      btn.classList.remove('loading');
      btn.disabled = false;
    }
  });
  $('login-probe').onclick = async (e) => {
    const out = $('probe-result');
    out.className = 'probe-result';
    out.textContent = '';
    await withButton(e.currentTarget, async () => {
      try {
        const r = await api.probe($('login-server').value);
        $('login-server').value = r.serverUrl;
        out.className = 'probe-result ok';
        out.textContent = '✓ Serveur ClaudeSync joignable et compatible.';
      } catch (err) {
        out.className = 'probe-result err';
        out.textContent = err.message;
      }
    });
  };

  // Navigation
  for (const btn of document.querySelectorAll('.nav-item[data-page]')) btn.addEventListener('click', () => showPage(btn.dataset.page));
  $('nav-open-claude').onclick = () => api.openClaude().catch((err) => toast('Claude est verrouillé', err.message, 'error'));
  $('nav-about').onclick = showAbout;
  $('btn-user-settings').onclick = () => showPage('settings');
  $('btn-user-logout').onclick = confirmLogout;
  $('btn-see-history').onclick = () => {
    showPage('history');
    selectTab('activity');
  };
  for (const t of document.querySelectorAll('.tab[data-tab]')) t.addEventListener('click', () => selectTab(t.dataset.tab));
  for (const t of $('dash-periods').querySelectorAll('.tab')) t.addEventListener('click', () => selectPeriod('dash', t.dataset.period));
  for (const t of $('hist-periods').querySelectorAll('.tab')) t.addEventListener('click', () => selectPeriod('hist', t.dataset.period));

  // Actions
  $('btn-acquire').onclick = (e) => withButton(e.currentTarget, () => api.acquire());
  $('btn-release').onclick = (e) => withButton(e.currentTarget, () => api.release());
  $('btn-request').onclick = (e) =>
    withButton(e.currentTarget, async () => {
      await api.requestAccess();
      toast('Demande envoyée', 'Vous êtes dans la file : vous serez prévenu dès que c\'est votre tour.', 'success');
    });
  $('btn-cancel').onclick = (e) => withButton(e.currentTarget, () => api.cancelRequest());
  $('btn-open').onclick = (e) => withButton(e.currentTarget, () => api.openClaude());
  $('btn-history-refresh').onclick = (e) => withButton(e.currentTarget, loadHistory);
  $('btn-logout').onclick = confirmLogout;

  // Mises à jour et diagnostic
  $('btn-update-check').onclick = (e) => withButton(e.currentTarget, async () => renderUpdate(await api.checkUpdate()));
  $('btn-update-install').onclick = (e) => withButton(e.currentTarget, () => api.installUpdate());
  $('btn-open-logs').onclick = () => api.openLogs().catch((err) => toast('Journaux', err.message, 'error'));
  $('btn-copy-diag').onclick = async () => {
    if (!lastDiag) await loadDiagnostics();
    const text = Object.entries(lastDiag || {})
      .map(([k, v]) => `${k}: ${v}`)
      .join('\n');
    try {
      await navigator.clipboard.writeText(text);
      toast('Diagnostic copié', 'Collez-le dans votre message de support.', 'success');
    } catch {
      toast('Copie impossible', 'Le presse-papiers est indisponible.', 'error');
    }
  };

  // Paramètres
  for (const input of document.querySelectorAll('[data-setting]')) {
    input.addEventListener('change', async () => {
      const key = input.dataset.setting;
      try {
        await api.setSettings({ [key]: input.checked });
        if (key === 'autoStart') loadDiagnostics();
        if (key === 'nativeFrame') {
          const restart = await showModal({
            icon: 'i-refresh',
            title: 'Redémarrer ClaudeSync ?',
            body: 'La nouvelle barre de titre sera appliquée au prochain démarrage.',
            actions: [
              { label: 'Plus tard', value: false, kind: 'btn-ghost' },
              { label: 'Redémarrer', value: true, kind: 'btn-primary' },
            ],
          });
          if (restart) await api.relaunch();
        }
      } catch (err) {
        input.checked = !input.checked;
        toast('Paramètre non enregistré', err.message, 'error');
      }
    });
  }

  // Modale
  $('modal').addEventListener('click', (e) => {
    if (e.target === $('modal')) closeModal(null);
  });

  // Clavier
  document.addEventListener('keydown', (e) => {
    if (e.key === 'Escape' && modalResolve) return closeModal(null);
    if (!vm?.auth || !(e.ctrlKey || e.metaKey)) return;
    const page = PAGES[Number(e.key) - 1];
    if (page) {
      e.preventDefault();
      showPage(page);
    }
  });

  window.addEventListener('focus', () => api.focusHandled().catch(() => {}));
}

const NOTICE_KINDS = {
  available: 'success',
  reserved: 'success',
  request_accepted: 'success',
  access_requested: 'warning',
  queue_position: 'info',
  request_declined: 'error',
  request_expired: 'warning',
  auto_released: 'warning',
};

async function start() {
  bind();
  api.onUpdate((next) => {
    const wasLoggedIn = !!vm?.auth;
    vm = next;
    if (!wasLoggedIn && vm.auth) currentPage = 'dashboard';
    render();
  });
  api.onNotice((n) => toast(n.title, n.body, NOTICE_KINDS[n.type] || 'info'));
  api.onToast((t) => toast(t.kind === 'error' ? 'Attention' : 'Information', t.message, t.kind));
  api.onUpdateStatus((s) => {
    if (vm) vm.update = s;
    renderUpdate(s);
  });
  api.onWindowState((w) => {
    document.body.classList.toggle('maximized', !!w.maximized);
    document.body.classList.toggle('blurred', !w.focused);
  });
  vm = await api.get();
  render();
  setInterval(tickClock, 1000);
  setInterval(() => {
    if (vm?.auth && currentPage === 'dashboard') {
      renderMembers();
      renderQueue();
      if (vm.connection.status === 'connected') fetchUsage('dash');
    }
  }, 60_000);
}

start();
