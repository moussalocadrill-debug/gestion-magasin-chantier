'use strict';

const $ = s => document.querySelector(s);
const ls = localStorage;

const STORES = {
  articles: 'article_id',
  stock_live: 'article_id',
  listes_ref: 'k',
  sync_queue: 'seq',
  historique_local: 'tx_id'
};

let db;
let M = { articles: [], stock_live: [], listes_ref: [], sync_queue: [], historique_local: [] };
let tab = 'MAT_PIECE';
let sub = 'STOCK';
let cit = 'RED';
let cat = 'CHANTIER';
let ftype = 'SORTIE';
let busy = false;
let dirty = false;
let tries = 0;
let retryTimer = null;

const esc = v => String(v ?? '').replace(/[&<>"']/g, c => `&#${c.charCodeAt(0)};`);
const today = () => new Date().toLocaleDateString('sv-SE');
const uid = () => `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`;

if (!ls.device_id) ls.device_id = 'IP-' + uid();

// --- IndexedDB ---
const openDB = () => new Promise((resolve, reject) => {
  const req = indexedDB.open('magasin_chantier_db', 1);
  req.onupgradeneeded = () => {
    for (const [name, keyPath] of Object.entries(STORES)) {
      if (!req.result.objectStoreNames.contains(name)) {
        req.result.createObjectStore(name, {
          keyPath,
          autoIncrement: name === 'sync_queue'
        });
      }
    }
  };
  req.onsuccess = () => resolve(req.result);
  req.onerror = () => reject(req.error);
});

const tx = (storeNames, fn) => new Promise((resolve, reject) => {
  const t = db.transaction(storeNames, 'readwrite');
  fn(name => t.objectStore(name));
  t.oncomplete = resolve;
  t.onerror = t.onabort = () => reject(t.error);
});

async function loadAll() {
  for (const name of Object.keys(STORES)) {
    await new Promise(resolve => {
      const req = db.transaction(name, 'readonly').objectStore(name).getAll();
      req.onsuccess = () => {
        M[name] = req.result || [];
        resolve();
      };
    });
  }
}

async function saveSnapshot(data) {
  await tx(['articles', 'stock_live', 'listes_ref', 'historique_local'], store => {
    store('articles').clear();
    (data.Articles || []).forEach(x => store('articles').put(x));

    store('stock_live').clear();
    (data.Stock_Live || []).forEach(x => store('stock_live').put(x));

    store('listes_ref').clear();
    if (data.full) store('historique_local').clear();
    const lr = data.Listes_Ref || {};
    Object.keys(lr).forEach(k => store('listes_ref').put({ k, v: lr[k] }));

    [...(data.Mouvements || []), ...(data.Carburant || [])].forEach(x => {
      if (x && x.tx_id) store('historique_local').put(x);
    });
  });
}

// --- État réseau & Synchronisation ---
const hasConfig = () => Boolean(ls.url && ls.token);
const say = text => { $('#msg').textContent = text; };

function updateStatusBar() {
  $('#net').textContent = navigator.onLine ? '🟢 En ligne' : '🔴 Hors-ligne';
  $('#pend').textContent = `En attente : ${(M.sync_queue || []).length}`;
}

async function sync(manual = false) {
  if (busy || !hasConfig() || !navigator.onLine) {
    return updateStatusBar();
  }

  busy = true;
  clearTimeout(retryTimer);
  say('Synchronisation en cours…');

  try {
    await loadAll();
    const batch = M.sync_queue.slice(0, 30);
    const isPost = batch.length > 0;
    const url = isPost ? ls.url : `${ls.url}?token=${encodeURIComponent(ls.token)}`;

    const res = await fetch(url, isPost ? {
      method: 'POST',
      headers: { 'Content-Type': 'text/plain' },
      body: JSON.stringify({ token: ls.token, ops: batch }),
      signal: AbortSignal.timeout?.(60000)
    } : { signal: AbortSignal.timeout?.(60000) });

    const json = await res.json();
    if (json.status !== 'ok') {
      throw new Error(json.status === 'unauthorized' ? 'Code secret refusé' : (json.message || json.status));
    }

    await saveSnapshot(json.data);

    const errors = [];
    await tx(['sync_queue'], store => {
      (json.results || []).forEach(r => {
        const op = batch.find(o => o.row.tx_id === r.tx_id);
        if (!op) return;
        if (r.status === 'error') {
          errors.push(r.note || r.tx_id);
        } else {
          store('sync_queue').delete(op.seq);
        }
      });
    });

    await loadAll();
    tries = 0;

    if (errors.length) {
      say('Erreur serveur : ' + errors.join(', '));
    } else {
      say('Synchronisé à ' + new Date().toLocaleTimeString('fr-FR'));
      if (M.sync_queue.length > 0) {
        setTimeout(() => sync(false), 500);
      }
    }
  } catch (err) {
    say(`Échec synchro (${err.message}). Les saisies restent sauvegardées en local.`);
    const delay = Math.min(300000, 5000 * Math.pow(2, tries++));
    retryTimer = setTimeout(() => sync(false), delay);
  }

  busy = false;
  updateStatusBar();
  if (!dirty || (manual && sub === 'STOCK')) {
    render();
  }
}

// --- Données & Calcul optimiste du stock ---
const pendingFor = sheet => M.sync_queue.filter(o => o.sheet === sheet);

function getBranchArticles(branch = tab) {
  // Applique les renommages et suppressions pas encore synchronisés
  const edits = M.sync_queue.filter(o => o.art).map(o => o.art);
  return ['MAT_PIECE', 'EPI'].flatMap(baseArticles).map(x => edits.reduce((art, e) =>
    !art || String(art.article_id) !== e.id ? art : e.action === 'delete' ? null : { ...art, ...e.fields }, x))
    .filter(x => x && x.branche === branch);
}
function baseArticles(branch) {
  const list = [...M.articles];
  pendingFor('Mouvements').forEach(o => {
    if (o.new_article && !list.some(x => x.article_id === o.new_article.article_id)) {
      list.push(o.new_article);
    }
  });
  return list.filter(a => a.branche === branch);
}

function computeStock(article) {
  const live = M.stock_live.find(s => s.article_id === article.article_id) || {};
  let totalEntree = Number(live.total_entree) || 0;
  let totalSortie = Number(live.total_sortie) || 0;

  pendingFor('Mouvements').forEach(({ row }) => {
    if (row.article_id === article.article_id) {
      if (row.type === 'ENTREE') totalEntree += Number(row.qte) || 0;
      else totalSortie += Number(row.qte) || 0;
    }
  });

  const initial = Number(article.stock_initial) || 0;
  const actuel = initial + totalEntree - totalSortie;
  const seuil = Number(article.seuil_alerte) || 0;

  return { e: totalEntree, o: totalSortie, n: actuel, low: actuel <= seuil };
}

function getAllHistory() {
  const map = new Map();
  M.historique_local.forEach(r => map.set(r.tx_id, r));
  M.sync_queue.forEach(o => {
    if (!o.delete && !o.art && o.row && o.row.tx_id && !map.has(o.row.tx_id)) {
      map.set(o.row.tx_id, o.row);
    }
  });
  M.sync_queue.forEach(o => o.delete && map.delete(o.delete));
  return [...map.values()];
}

function getSuggestions(fieldKey) {
  const refObj = Object.fromEntries(M.listes_ref.map(x => [x.k, x.v || []]));
  const baseMap = {
    chantier: refObj.Chantiers || [],
    machine: refObj.Machines || [],
    demandeur: refObj.Personnel_Chauffeurs || [],
    livreur: refObj.Personnel_Chauffeurs || [],
    beneficiaire: refObj.Personnel_Chauffeurs || []
  };
  const base = baseMap[fieldKey] || [];
  const used = getAllHistory().map(r => r[fieldKey]);

  return [...new Set([...base, ...used]
    .map(v => String(v ?? '').trim())
    .filter(v => v && v !== '-')
  )].sort((a, b) => a.localeCompare(b));
}

// --- Composants UI ---
const field = (name, label, extra = 'required', withList = true) => {
  const listId = `dl-${name}`;
  const datalist = withList
    ? `<datalist id="${listId}">${getSuggestions(name).map(v => `<option value="${esc(v)}">`).join('')}</datalist>`
    : '';
  return `<label>${label}<input name="${name}" ${extra} ${withList ? `list="${listId}" autocomplete="off"` : ''}></label>${datalist}`;
};

const segmented = (key, current, options) =>
  `<div class="row">${options.map(([val, text]) =>
    `<button type="button" class="${val} ${val === current ? 'on' : ''}" data-${key}="${val}">${text}</button>`
  ).join('')}</div>`;

const numberField = (name, label) =>
  field(name, label, 'required type="number" inputmode="decimal" min="0.01" step="any"', false);

const formTail = () =>
  field('date', 'Date', `required type="date" value="${today()}"`, false) +
  field('commentaire', 'Commentaire (optionnel)', '', false) +
  '<button class="go" type="submit">Enregistrer</button></form>';

// --- Rendu principal ---
function render() {
  dirty = false;
  updateStatusBar();

  const icons = {
    MAT_PIECE: '<circle cx="12" cy="12" r="3"/><path d="M12 2v4M12 18v4M2 12h4M18 12h4M5 5l3 3M16 16l3 3M5 19l3-3M16 8l3-3"/>',
    EPI: '<path d="M3 18h18M5 18v-3a7 7 0 0 1 14 0v3M10 8V5h4v3"/>',
    GAS: '<path d="M4 21V4h10v17M2 21h14M4 10h10M14 8h3l3 3v7a2 2 0 0 1-4 0v-4h-2"/>'
  };
  icons.RAP = '<path d="M4 20V10M10 20V4M16 20v-7M2 20h20"/>';
  icons.HIST = '<circle cx="12" cy="12" r="9"/><path d="M12 7v5l3 2"/>';
  icons.PERS = '<circle cx="12" cy="8" r="4"/><path d="M4 21c1-5 4-7 8-7s7 2 8 7"/>';
  icons.HOME = '<path d="M4 11l8-7 8 7v9h-5v-6H9v6H4z"/>';
  icons.STOCK = '<path d="M3 7l9-4 9 4v10l-9 4-9-4zM3 7l9 4 9-4M12 11v10"/>';
  $('#nav').innerHTML = [['HOME', 'Accueil', 'HOME'], ['MAT_PIECE', 'Stock', 'STOCK'], ['GAS', 'Gasoil', 'GAS'], ['HIST', 'Historique', 'HIST'], ['PERS', 'Personnes', 'PERS']].map(([val, label, icon]) =>
    `<button type="button" class="${val === tab || (val === 'MAT_PIECE' && tab === 'EPI') ? 'on' : ''}" data-tab="${val}"><svg viewBox="0 0 24 24" aria-hidden="true">${icons[icon]}</svg>${label}</button>`
  ).join('');

  const main = $('#main');

  if (!hasConfig()) {
    main.innerHTML = `
      <form id="setup">
        <h2>Configuration initiale</h2>
        <p style="font-size:14px;color:var(--muted)">Ces paramètres sont stockés uniquement sur cet iPhone (localStorage).</p>
        ${field('url', 'URL du Web App Apps Script (…/exec)', 'required type="url" pattern="https://script\.google\.com/.*/exec" placeholder="https://script.google.com/macros/s/.../exec"', false)}
        ${field('token', 'Code secret (SECRET_TOKEN)', 'required type="password"', false)}
        <button class="go" type="submit">Connecter</button>
      </form>`;
    return;
  }

  if (sub === 'DETAIL') return renderDetail(main);
  if (tab === 'HOME') return renderHome(main);
  if (tab === 'GAS') return renderFuel(main);
  if (tab === 'PERS') return renderPeople(main);
  if (tab === 'HIST') return renderHistory(main);

  let html = segmented('tab', tab, [['MAT_PIECE', 'Pièces'], ['EPI', 'EPI']]) +
    segmented('sub', sub, [['STOCK', 'Articles'], ['ENTREE', '+ Entrée'], ['SORTIE', '− Sortie']]);

  if (sub === 'STOCK') {
    main.innerHTML = html +
      '<label>Rechercher<input id="q" type="search" placeholder="Désignation, taille (NQ, 42, XL…)"></label>' +
      '<div id="list"></div>';
    return renderStockList('');
  }

  const names = [...new Set(getBranchArticles().map(a => a.designation))].sort();
  html += `
    <form id="mv">
      <label>Article
        <select name="designation" required>
          <option value="">Choisir…</option>
          ${names.map(n => `<option>${esc(n)}</option>`).join('')}
          ${sub === 'ENTREE' ? '<option value="+">➕ Créer un nouvel article</option>' : ''}
        </select>
      </label>
      <div id="size-zone"></div>
      ${numberField('qte', 'Quantité')}
  `;

  if (sub === 'SORTIE') {
    const who = field('demandeur', tab === 'EPI' ? 'Nom de la personne' : 'Nom du demandeur');
    html = html.replace('<form id="mv">', () => '<form id="mv">' + who);
    if (tab !== 'EPI') {
      html += '<details><summary>Livreur et machine (facultatif)</summary>' +
        field('livreur', 'Livreur', '') + field('machine', 'Machine / Sondeuse', '') + '</details>';
    }
  }

  main.innerHTML = html + formTail() + '<h3>Dernières opérations</h3>' +
    opList(getAllHistory().filter(r => r.branche === tab && r.type === sub), 10);
}

let onlyAlerts = false;
function renderStockList(query) {
  const q = query.trim().toLowerCase();
  const all = getBranchArticles().map(a => ({ a, s: computeStock(a) }));
  const alerts = all.filter(x => x.s.low).length;
  if (!alerts) onlyAlerts = false;
  const groups = {};
  all.filter(({ a, s }) => `${a.designation} ${a.taille}`.toLowerCase().includes(q) && (!onlyAlerts || s.low))
    .forEach(x => (groups[x.a.designation] = groups[x.a.designation] || []).push(x));
  $('#list').innerHTML =
    `<div class="filters"><button type="button" class="${onlyAlerts ? '' : 'on'}" data-f="0">Tous ${all.length}</button><button type="button" class="${onlyAlerts ? 'on' : ''}" data-f="1">En alerte ${alerts}</button></div>` +
    (Object.keys(groups).sort().map(name => `<div class="grp"><b>${esc(name)}</b><div class="chips">${groups[name].map(({ a, s }) =>
      `<button type="button" data-art="${esc(a.article_id)}" class="${s.low ? 'low' : ''}">${esc(a.taille)}<strong>${s.n}</strong></button>`).join('')}</div></div>`).join('') ||
      '<p class="empty">Aucun article trouvé.</p>');
  document.querySelectorAll('[data-f]').forEach(b => {
    b.onclick = () => { onlyAlerts = b.dataset.f === '1'; renderStockList(query); };
  });
}

function renderHome(main) {
  const rows = getAllHistory();
  const low = allArticles().map(a => ({ a, s: computeStock(a) })).filter(x => x.s.low);
  const level = c => Math.round(sum(rows.filter(r => r.citerne === c), 'ENTREE', 'litres') - sum(rows.filter(r => r.citerne === c), 'SORTIE', 'litres'));
  const act = (to, label, cls = '') => `<button type="button" class="act ${cls}" data-quick="${to}">${label}</button>`;
  main.innerHTML = `<div class="tiles">${act('MAT_PIECE:SORTIE', '− Sortie pièce', 'main')}${act('EPI:SORTIE', '− Sortie EPI', 'main')}${act('GAS:STOCK', 'Gasoil')}${act('MAT_PIECE:ENTREE', '+ Entrée stock')}</div>
    <div class="kpis"><div><b class="${low.length ? 'bad' : ''}">${low.length}</b>Alertes</div><div><b>${rows.filter(r => r.date === today()).length}</b>Aujourd’hui</div>
    <div class="red"><b>${level('RED')}</b>L RED</div><div class="blue"><b>${level('BLEU')}</b>L BLEU</div></div>
    <h3>Stock bas</h3><div class="list">${low.sort((x, y) => x.s.n - y.s.n).slice(0, 6).map(({ a, s }) =>
      `<button type="button" data-art="${esc(a.article_id)}"><span>${esc(a.designation)} <small>${esc(a.taille)}</small></span><b class="bad">${s.n}</b></button>`).join('') || '<p class="empty">Aucune alerte.</p>'}</div>
    ${low.length ? '<button type="button" class="link" data-order="1">Envoyer la liste à commander</button>' : ''}
    <h3>Dernières opérations</h3>${opList(rows, 5)}
    <h3>Données</h3><div class="row"><button type="button" id="csv">Export CSV</button><button type="button" id="bak">Backup</button><button type="button" id="cfg">Réglages</button></div>`;
}
tab = 'HOME';

function renderSizes(designation) {
  const zone = $('#size-zone');
  if (!zone) return;

  if (designation === '+') {
    zone.innerHTML =
      field('nom', 'Nom du nouvel article', 'required', false) +
      field('taille', 'Taille / type (STD, 42, NQ, HQ…)', 'required value="STD"', false) +
      field('unite', 'Unité (Pcs, Paire, Kit…)', 'required value="Pcs"', false) +
      field('seuil', 'Seuil d’alerte', 'required type="number" min="0" value="1"', false);
  } else if (designation) {
    const options = getBranchArticles().filter(a => a.designation === designation);
    zone.innerHTML = `
      <label>Taille / type
        <select name="article_id" required>
          ${options.map(a => {
            const s = computeStock(a);
            return `<option value="${esc(a.article_id)}">${esc(a.taille)} — reste ${s.n} ${esc(a.unite || '')}</option>`;
          }).join('')}
        </select>
      </label>`;
  } else {
    zone.innerHTML = '';
  }
}

function renderFuel(main) {
  let html =
    segmented('ftype', ftype, [['SORTIE', 'Distribution (-)'], ['ENTREE', 'Remplissage (+)']]) +
    segmented('cit', cit, [['RED', 'Citerne RED'], ['BLEU', 'Citerne BLEU']]);

  if (ftype === 'SORTIE') {
    html += segmented('cat', cat, [
      ['CHANTIER', 'Chantier / Machine'],
      ['VEHICULE', 'Véhicule / Voiture']
    ]);
  }

  html += '<form id="fuel">';
  if (ftype === 'SORTIE' && cat === 'VEHICULE') {
    html +=
      field('matricule', 'Matricule du véhicule') +
      field('beneficiaire', 'Propriétaire / Chauffeur') +
      numberField('litres', 'Quantité en Litres') +
      field('chantier', 'Chantier') +
      field('km', 'Kilométrage (optionnel)', 'inputmode="numeric"', false);
  } else {
    html +=
      field('beneficiaire', ftype === 'ENTREE' ? 'Réceptionné par' : 'Pris par') +
      numberField('litres', 'Quantité en Litres') +
      (ftype === 'SORTIE' ? field('chantier', 'Chantier') : '');
  }
  html += formTail();

  // Résumé du jour
  const todayOut = getAllHistory().filter(r =>
    r.date === today() && r.type === 'SORTIE' && Number(r.litres) > 0
  );

  const total = list => list.reduce((n, r) => n + Number(r.litres), 0);
  const tiles = ['RED', 'BLEU'].map(c =>
    `<div class="tile ${c}">Citerne ${c}<b>${total(todayOut.filter(r => r.citerne === c))} L</b></div>`).join('');
  const sites = [...new Set(todayOut.map(r => String(r.chantier || '-')))].map(name =>
    `<div class="card"><div class="info"><b>${esc(name)}</b></div><div class="qty">${total(todayOut.filter(r => String(r.chantier || '-') === name))}<small>litres</small></div></div>`).join('');

  main.innerHTML = html +
    '<h3>Reste dans les citernes</h3><div class="tiles">' + ['RED', 'BLEU'].map(c => {
      const mine = getAllHistory().filter(r => r.citerne === c);
      return `<div class="tile ${c}">Citerne ${c}<b>${Math.round((sum(mine, 'ENTREE', 'litres') - sum(mine, 'SORTIE', 'litres')) * 100) / 100} L</b>remplissages moins sorties</div>`;
    }).join('') + '</div>' +
    '<h3>Distribué aujourd’hui</h3><div class="tiles">' + tiles + '</div>' +
    '<h3>Par chantier</h3>' + (sites || '<p class="empty">Aucune distribution aujourd’hui.</p>') +
    '<h3>Historique gasoil</h3>' + dateBox() + '<div id="res"></div>';
  refresh();
}

// --- Historique, détail, rapport ---
let sel = '', br = 'MAT_PIECE', hq = '', dq = '', kind = 'ALL';
// « 1/12/2026 », « 12/2026 » ou « 2026 » → début de date AAAA-MM-JJ
function datePrefix() {
  const p = dq.trim().split(/[\/\-. ]+/);
  const y = p.pop();
  if (!/^\d{4}$/.test(y) || p.length > 2) return '';
  return [y, ...p.reverse().map(v => v.padStart(2, '0'))].join('-');
}
const byDate = rows => rows.filter(r => String(r.date).startsWith(datePrefix()));
const dateBox = () => `<label>Date : jour, mois ou année<input id="dq" value="${esc(dq)}" placeholder="1/12/2026, 12/2026 ou 2026" autocomplete="off"></label>`;
const allArticles = () => ['MAT_PIECE', 'EPI'].flatMap(b => getBranchArticles(b));
const sum = (rows, type, key = 'qte') => rows.filter(r => r.type === type).reduce((n, r) => n + (Number(r[key]) || 0), 0);
const newest = rows => [...rows].sort((x, y) => String(y.date + y.created_at).localeCompare(String(x.date + x.created_at)));
const tile = (label, value) => `<div class="tile">${label}<b>${value}</b></div>`;

function opList(rows, max = 100) {
  const waiting = new Set(M.sync_queue.map(o => o.row.tx_id));
  return newest(rows).slice(0, max).map(r => {
    const fuel = Boolean(r.citerne), out = r.type === 'SORTIE';
    const info = [r.demandeur || r.beneficiaire, r.machine, r.chantier, r.matricule, r.livreur && `livreur ${r.livreur}`, r.commentaire]
      .filter(v => v && !String(v).endsWith('-')).join(', ');
    return `<div class="card ${out ? 'low' : ''}"><div class="info"><b>${esc(fuel ? 'Gasoil ' + r.citerne : r.designation)}</b>${fuel ? '' : ` <span class="size">${esc(r.taille)}</span>`}
      <div class="meta">${esc(info)}</div><div class="meta">${esc(String(r.date).split('-').reverse().join('/'))}${waiting.has(r.tx_id) ? ', en attente' : ''}</div></div>
      <div class="qty">${out ? '−' : '+'}${esc(fuel ? r.litres : r.qte)}<small>${fuel ? 'litres' : out ? 'sortie' : 'entrée'}</small><details class="more"><summary aria-label="Options">⋮</summary><button type="button" data-del="${esc(r.tx_id)}">Supprimer</button></details></div></div>`;
  }).join('') || '<p class="empty">Aucune opération.</p>';
}

function renderDetail(main) {
  const art = allArticles().find(x => String(x.article_id) === sel);
  if (!art) { sub = 'STOCK'; return render(); }
  const s = computeStock(art);
  main.innerHTML = `<button type="button" class="back" data-back="1">‹ Retour</button>
    <h2>${esc(art.designation)} <span class="size">${esc(art.taille)}</span></h2>
    <details class="more"><summary aria-label="Options de la pièce">⋮</summary><button type="button" class="ren" data-ren="1">Modifier le nom</button> <button type="button" data-rm="1">Supprimer la pièce</button></details>
    <div class="tiles">${tile('Stock initial', Number(art.stock_initial) || 0)}${tile('Entrées', s.e)}${tile('Sorties', s.o)}${tile('Reste', s.n)}</div>
    <div class="tiles"><button type="button" class="go in" data-go="ENTREE">+ Ajouter stock</button><button type="button" class="go" data-go="SORTIE">− Sortie</button></div>
    <h3>Qui a pris cette pièce</h3>${dateBox()}<div id="res"></div>`;
  refresh();
}

function renderHistory(main) {
  main.innerHTML = segmented('kind', kind, [['ALL', 'Tout'], ['MAT_PIECE', 'Pièces'], ['EPI', 'EPI'], ['FUEL', 'Gasoil']]) +
    dateBox() + `<label>Nom, pièce, machine, chantier ou matricule<input id="hq" type="search" value="${esc(hq)}"></label><div id="res"></div>`;
  refresh();
}

const fuelTotals = rows => ['RED', 'BLEU'].map(c => {
  const mine = rows.filter(r => r.citerne === c);
  return `<div class="tile ${c}">Sorti ${c}<b>${sum(mine, 'SORTIE', 'litres')} L</b>Rempli : ${sum(mine, 'ENTREE', 'litres')} L</div>`;
}).join('');

// Met à jour seulement les résultats, sans effacer ce qu’on est en train de taper
function refresh() {
  const box = $('#res');
  if (!box) return;
  const q = hq.trim().toLowerCase();
  const history = byDate(getAllHistory());

  if (sub === 'DETAIL') {
    const rows = history.filter(r => String(r.article_id) === sel);
    box.innerHTML = `<div class="tiles">${tile('Sorti sur la période', sum(rows, 'SORTIE'))}${tile('Entré sur la période', sum(rows, 'ENTREE'))}</div>` + opList(rows, 500);
  } else if (tab === 'PERS') {
    box.innerHTML = peopleResult(history);
  } else if (tab === 'GAS') {
    const rows = history.filter(r => r.citerne);
    box.innerHTML = `<div class="tiles">${fuelTotals(rows)}</div>` + opList(rows, 500);
  } else if (tab === 'RAP') {
    box.innerHTML = getBranchArticles(br)
      .filter(x => `${x.designation} ${x.taille}`.toLowerCase().includes(q))
      .map(x => {
        const s = computeStock(x);
        return `<button type="button" data-art="${esc(x.article_id)}" class="card col ${s.low ? 'low' : ''}">
          <div><b>${esc(x.designation)}</b> <span class="size">${esc(x.taille)}</span></div>
          <div class="nums"><span>Initial<b>${Number(x.stock_initial) || 0}</b></span><span>Entrées<b>${s.e}</b></span><span>Sorties<b>${s.o}</b></span><span>Reste<b>${s.n}</b></span></div></button>`;
      }).join('') || '<p class="empty">Aucune pièce.</p>';
  } else {
    const rows = history.filter(r =>
      (kind === 'ALL' || (kind === 'FUEL' ? r.citerne : r.branche === kind)) &&
      [r.designation, r.taille, r.demandeur, r.beneficiaire, r.livreur, r.machine, r.chantier, r.matricule, r.citerne].join(' ').toLowerCase().includes(q));
    box.innerHTML = `<div class="tiles">${tile('Pièces et EPI sortis', sum(rows, 'SORTIE'))}${tile('Opérations', rows.length)}${fuelTotals(rows)}</div>` + opList(rows, 500);
  }
}

// --- Suppression d’une saisie ---
async function removeOp(id) {
  const r = getAllHistory().find(x => x.tx_id === id);
  if (!r) return;
  const what = r.citerne ? `Gasoil ${r.citerne}, ${r.litres} L` : `${r.designation} ${r.taille}, ${r.qte}`;
  if (!confirm(`Voulez-vous vraiment supprimer cette ${r.type === 'SORTIE' ? 'sortie' : 'entrée'} ?\n${what}, ${r.demandeur || r.beneficiaire || ''}`)) return;
  const sheet = r.citerne ? 'Carburant' : 'Mouvements';
  const mine = M.sync_queue.find(o => !o.delete && o.row.tx_id === id);
  // Un nouvel article encore utilisé par une autre saisie en attente doit être conservé
  const heir = mine?.new_article && M.sync_queue.find(o => o !== mine && !o.delete && o.row.article_id === r.article_id);
  await tx(['sync_queue', 'historique_local'], store => {
    if (heir) store('sync_queue').put({ ...heir, new_article: mine.new_article });
    if (mine) store('sync_queue').delete(mine.seq);
    // qte négative = correction immédiate du stock affiché (0 si la saisie n’était pas encore envoyée)
    store('sync_queue').add({ sheet, delete: id, row: { tx_id: 'DEL-' + id, article_id: r.article_id, type: r.type, qte: mine ? 0 : -r.qte } });
  });
  await loadAll();
  render();
  sync();
}

// --- Modifier / supprimer une pièce ---
async function editArticle(action) {
  const art = allArticles().find(x => String(x.article_id) === sel);
  if (!art) return;
  if (action === 'delete') {
    if (getAllHistory().some(r => String(r.article_id) === sel)) {
      return alert('Impossible : cette pièce a des entrées ou des sorties. Supprimez-les d’abord.');
    }
    if (!confirm(`Voulez-vous vraiment supprimer la pièce ?\n${art.designation} ${art.taille}\nStock restant : ${computeStock(art).n}`)) return;
    return queueEdit({ action, id: sel });
  }
  if ($('#edit')) return;
  const input = (name, label, type = 'text') =>
    `<label>${label}<input name="${name}" type="${type}" value="${esc(art[name])}" ${type === 'number' ? 'min="0" step="any"' : ''} required></label>`;
  const form = document.createElement('form');
  form.id = 'edit';
  form.innerHTML = input('designation', 'Nom') + input('taille', 'Taille / type') + input('unite', 'Unité') +
    input('stock_initial', 'Stock initial', 'number') + input('seuil_alerte', 'Seuil d’alerte', 'number') +
    `<label>Catégorie<select name="branche"><option value="MAT_PIECE">Pièces</option><option value="EPI" ${art.branche === 'EPI' ? 'selected' : ''}>EPI</option></select></label>
    <button class="go">Enregistrer les modifications</button><button type="button" class="back" data-back="edit">Annuler</button>`;
  $('#main h2').after(form);
  dirty = true;
  form.onsubmit = e => {
    e.preventDefault(); e.stopPropagation();
    const v = Object.fromEntries(new FormData(form));
    const fields = {
      branche: v.branche, designation: v.designation.trim().toUpperCase(), taille: v.taille.trim(), unite: v.unite.trim(),
      stock_initial: Number(v.stock_initial), seuil_alerte: Number(v.seuil_alerte)
    };
    if (!fields.designation || !fields.taille) return alert('Le nom et la taille sont obligatoires.');
    if (allArticles().some(x => String(x.article_id) !== sel && x.branche === fields.branche &&
        String(x.designation).toUpperCase() === fields.designation && String(x.taille).toUpperCase() === fields.taille.toUpperCase())) {
      return alert('Une autre pièce porte déjà ce nom et cette taille.');
    }
    queueEdit({ action: 'update', id: sel, fields });
  };
}
async function queueEdit(edit) {
  await tx(['sync_queue'], store => store('sync_queue').add({
    sheet: 'Mouvements', art: edit, row: { tx_id: 'ART-' + Date.now() + '-' + Math.random().toString(36).slice(2, 8) }
  }));
  await loadAll();
  if (edit.action === 'delete') sub = 'STOCK';
  render();
  sync();
}

// Liste des articles sous le seuil, à envoyer par WhatsApp
function shareOrder() {
  const lines = allArticles().map(x => ({ x, s: computeStock(x) })).filter(l => l.s.low)
    .map(({ x, s }) => `- ${x.designation} (${x.taille}) : reste ${s.n}, seuil ${x.seuil_alerte}`);
  if (!lines.length) return alert('Aucun article en alerte.');
  const text = `À commander (${today().split('-').reverse().join('/')})\n${lines.join('\n')}`;
  if (navigator.share) return navigator.share({ text }).catch(() => {});
  location.href = 'https://wa.me/?text=' + encodeURIComponent(text);
}

// --- Personnes ---
let who = '';
function renderPeople(main) {
  const names = [...new Set(getAllHistory().map(r => String(r.demandeur || r.beneficiaire || '').trim()).filter(v => v && !v.endsWith('-')))].sort();
  main.innerHTML = `<label>Nom de la personne<input id="who-q" list="people" value="${esc(who)}" autocomplete="off"></label>
    <datalist id="people">${names.map(n => `<option value="${esc(n)}">`).join('')}</datalist>${dateBox()}<div id="res"></div>`;
  refresh();
}
function peopleResult(history) {
  const q = who.trim().toLowerCase();
  if (!q) return '<p class="empty">Écrivez un nom pour voir tout ce qu’il a pris.</p>';
  const rows = history.filter(r => r.type === 'SORTIE' && String(r.demandeur || r.beneficiaire || '').toLowerCase().includes(q));
  const totals = {};
  rows.forEach(r => {
    const key = `${r.demandeur || r.beneficiaire} : ${r.citerne ? 'Gasoil (litres)' : r.designation + ' ' + r.taille}`;
    totals[key] = totals[key] || { n: 0, last: '' };
    totals[key].n += Number(r.citerne ? r.litres : r.qte) || 0;
    if (r.date > totals[key].last) totals[key].last = r.date;
  });
  const lines = Object.entries(totals).map(([name, t]) =>
    `<div class="card"><div class="info"><b>${esc(name)}</b><div class="meta">Dernière fois : ${esc(t.last.split('-').reverse().join('/'))}</div></div><div class="qty">${t.n}</div></div>`).join('');
  return rows.length ? '<h3>Total pris</h3>' + lines + '<h3>Détail</h3>' + opList(rows, 500) : '<p class="empty">Rien trouvé pour ce nom.</p>';
}

// --- Soumission des formulaires ---
async function handleSubmit(form) {
  const values = Object.fromEntries(new FormData(form));
  Object.keys(values).forEach(k => { values[k] = String(values[k] || '').trim(); });

  if (form.id === 'setup') {
    ls.url = values.url;
    ls.token = values.token;
    render();
    return sync(true);
  }

  const base = {
    tx_id: uid(),
    date: values.date || today(),
    commentaire: values.commentaire || '',
    device_id: ls.device_id,
    created_at: new Date().toISOString()
  };

  let op;
  if (form.id === 'fuel') {
    const isOut = ftype === 'SORTIE';
    op = {
      sheet: 'Carburant',
      row: {
        ...base,
        citerne: cit,
        type: ftype,
        categorie: isOut ? cat : 'CHANTIER',
        beneficiaire: values.beneficiaire,
        matricule: values.matricule || '-',
        litres: Number(values.litres),
        chantier: values.chantier || '-',
        km: values.km || '-'
      }
    };
  } else {
    let article;
    let newArticle;

    if (values.designation === '+') {
      const des = values.nom.toUpperCase();
      article = getBranchArticles().find(a =>
        String(a.designation).toUpperCase() === des &&
        String(a.taille).toUpperCase() === values.taille.toUpperCase()
      );
      if (!article) {
        article = newArticle = {
          article_id: `${tab === 'EPI' ? 'EPI' : 'MAT'}-${uid()}`,
          branche: tab,
          designation: des,
          taille: values.taille,
          unite: values.unite,
          stock_initial: 0,
          seuil_alerte: Number(values.seuil) || 0
        };
      }
    } else {
      article = getBranchArticles().find(a => a.article_id === values.article_id);
    }

    if (!article) throw new Error('Veuillez sélectionner un article.');

    if (sub === 'SORTIE' && Number(values.qte) > computeStock(article).n) {
      if (!confirm('Attention : quantité supérieure au stock actuel. Enregistrer quand même ?')) {
        return;
      }
    }

    op = {
      sheet: 'Mouvements',
      new_article: newArticle,
      row: {
        ...base,
        branche: tab,
        type: sub,
        article_id: article.article_id,
        designation: article.designation,
        taille: article.taille,
        qte: Number(values.qte),
        demandeur: values.demandeur || '-',
        livreur: values.livreur || '-',
        machine: values.machine || '-'
      }
    };
  }

  await tx(['sync_queue'], store => store('sync_queue').add(op));
  await loadAll();
  render();
  say('Enregistré en local ✔');
  sync(false);
}

// --- Export CSV / Backup JSON ---
function downloadOrShare(filename, content, mimeType) {
  const file = new File([content], filename, { type: mimeType });
  if (navigator.canShare?.({ files: [file] })) {
    return navigator.share({ files: [file] }).catch(() => {});
  }
  const a = document.createElement('a');
  a.href = URL.createObjectURL(file);
  a.download = filename;
  a.click();
}

// --- Événements globaux ---
document.addEventListener('submit', e => {
  e.preventDefault();
  handleSubmit(e.target).catch(err => say('Non enregistré : ' + err.message));
});

document.addEventListener('input', e => {
  const t = e.target;
  if (t.id === 'q') return renderStockList(t.value);
  if (t.id === 'who-q') { who = t.value; dirty = true; return refresh(); }
  if (t.id === 'hq' || t.id === 'dq') {
    if (t.id === 'hq') hq = t.value; else dq = t.value;
    dirty = true;
    return refresh();
  }
  dirty = true;

  if (t.name === 'demandeur') {
    const name = t.value.trim().toLowerCase();
    let box = $('#who');
    if (!box) { box = document.createElement('div'); box.id = 'who'; t.form.append(box); }
    const rows = getAllHistory().filter(r => String(r.demandeur).toLowerCase() === name);
    box.innerHTML = name && rows.length ? '<h3>Déjà pris par cette personne</h3>' + opList(rows, 5) : '';
  }
  if (t.name === 'designation') {
    renderSizes(t.value);
  }

  // Autocomplétion intelligente par matricule véhicule
  if (t.name === 'matricule' && t.form) {
    const val = t.value.trim().toUpperCase();
    const last = getAllHistory()
      .filter(r => r.matricule && String(r.matricule).toUpperCase() === val)
      .sort((a, b) => String(b.created_at || b.date).localeCompare(String(a.created_at || a.date)))[0];
    if (last) {
      if (t.form.beneficiaire && !t.form.beneficiaire.value) t.form.beneficiaire.value = last.beneficiaire;
      if (t.form.chantier && !t.form.chantier.value) t.form.chantier.value = last.chantier;
    }
  }
});

document.addEventListener('click', e => {
  const btn = e.target.closest('button');
  if (!btn) return;
  const d = btn.dataset;

  if (d.tab) { tab = d.tab; sub = 'STOCK'; hq = dq = who = ''; scrollTo(0, 0); }
  else if (d.kind) kind = d.kind;
  else if (d.del) return removeOp(d.del);
  else if (d.quick) { [tab, sub] = d.quick.split(':'); scrollTo(0, 0); }
  else if (d.ren) return editArticle('rename');
  else if (d.rm) return editArticle('delete');
  else if (d.order) return shareOrder();
  else if (d.back) { if (d.back !== 'edit') sub = 'STOCK'; }
  else if (d.br) br = d.br;
  else if (d.art) { sel = d.art; sub = 'DETAIL'; dq = ''; scrollTo(0, 0); }
  else if (d.go) {
    const art = allArticles().find(x => String(x.article_id) === sel);
    tab = art.branche; sub = d.go; render(); scrollTo(0, 0);
    $('[name=designation]').value = art.designation; renderSizes(art.designation);
    $('[name=article_id]').value = art.article_id; dirty = true; return;
  }
  else if (d.sub) sub = d.sub;
  else if (d.cit) cit = d.cit;
  else if (d.cat) cat = d.cat;
  else if (d.ftype) ftype = d.ftype;
  else if (btn.id === 'sync') return sync(true);
  else if (btn.id === 'cfg') {
    if (confirm('Modifier l’URL du Web App et le code secret ?')) {
      ls.removeItem('url');
      ls.removeItem('token');
      render();
    }
    return;
  } else if (btn.id === 'bak') {
    return downloadOrShare(`backup-magasin-${today()}.json`, JSON.stringify(M, null, 2), 'application/json');
  } else if (btn.id === 'csv') {
    const rows = getAllHistory();
    const keys = [...new Set(rows.flatMap(Object.keys))];
    const cell = v => `"${String(v ?? '').replace(/^([=+@]|-(?=.))/, "'$1").replace(/"/g, '""')}"`;
    const csv = '\ufeff' + [keys, ...rows.map(r => keys.map(k => r[k]))].map(l => l.map(cell).join(';')).join('\n');
    return downloadOrShare(`operations-magasin-${today()}.csv`, csv, 'text/csv');
  } else {
    return;
  }

  render();
});

window.addEventListener('online', () => sync(false));
window.addEventListener('offline', updateStatusBar);
document.addEventListener('visibilitychange', () => { if (!document.hidden) sync(false); });

// --- Initialisation ---
(async () => {
  db = await openDB();
  await loadAll();
  render();
  navigator.storage?.persist?.();
  if ('serviceWorker' in navigator) {
    navigator.serviceWorker.register('sw.js').catch(() => {});
  }
  sync(false);
})();
