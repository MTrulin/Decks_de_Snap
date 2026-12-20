const SNAP_API_URL =
  'https://script.google.com/macros/s/AKfycbx6-SXVoMbr4SGtBkJJyGMAh-jELJb2wc7e-TyTcFViDMuXfcun3Qx4Nxdvp-97Sb_D/exec?mode=decks';

const CATEGORY_LABELS = [
  'Criaturas',
  'Planeswalkers',
  'Instants',
  'Sorceries',
  'Artefatos',
  'Encantamentos',
  'Terrenos',
  'Outros'
];

const SCRYFALL_CACHE_KEY = 'snap_scryfall_cache_v3';
const SCRYFALL_CACHE_TTL_MS = 7 * 24 * 60 * 60 * 1000;
const BASIC_LAND_NAMES = new Set(['plains', 'island', 'swamp', 'mountain', 'forest']);

const isMobileViewport = () => window.innerWidth <= 900;

function safeGetStorage(key) {
  try {
    return window.localStorage ? window.localStorage.getItem(key) : null;
  } catch {
    return null;
  }
}

function safeSetStorage(key, val) {
  try {
    if (window.localStorage) window.localStorage.setItem(key, val);
  } catch {
    // ignore iOS Private Mode / WebView storage restrictions
  }
}

let allDecks = [];
let filteredDecks = [];
let selectedDeckId = null;
let currentView = isMobileViewport() ? 'table' : (safeGetStorage('snap_view_mode') || 'visual');
let activeEventFilter = 'all';
let searchTerm = '';
let scryfallCache = loadScryfallCache();
let modalCardData = null;
let modalFaceIdx = 0;

// DOM elements
const layoutEl = document.querySelector('.layout');
const mobileBackBtn = document.getElementById('mobileBackBtn');
const syncBadge = document.getElementById('syncBadge');
const refreshBtn = document.getElementById('refreshBtn');
const searchInput = document.getElementById('searchInput');
const eventFilters = document.getElementById('eventFilters');
const deckCountLine = document.getElementById('deckCountLine');
const deckListEl = document.getElementById('deckList');
const loadingState = document.getElementById('loadingState');
const errorState = document.getElementById('errorState');
const errorMsg = document.getElementById('errorMsg');
const retryBtn = document.getElementById('retryBtn');
const deckView = document.getElementById('deckView');
const deckPips = document.getElementById('deckPips');
const deckTitle = document.getElementById('deckTitle');
const deckSubtitle = document.getElementById('deckSubtitle');
const deckResultRow = document.getElementById('deckResultRow');
const deckStats = document.getElementById('deckStats');
const manaCurve = document.getElementById('manaCurve');
const visualContainer = document.getElementById('visualContainer');
const tableContainer = document.getElementById('tableContainer');
const btnViewVisual = document.getElementById('btnViewVisual');
const btnViewTable = document.getElementById('btnViewTable');
const shareBtn = document.getElementById('shareBtn');
const copyBtn = document.getElementById('copyBtn');
const downloadBtn = document.getElementById('downloadBtn');
const hoverPreview = document.getElementById('hoverPreview');
const hoverPreviewImg = document.getElementById('hoverPreviewImg');
const cardModal = document.getElementById('cardModal');
const modalBackdrop = document.getElementById('modalBackdrop');
const modalClose = document.getElementById('modalClose');
const modalImg = document.getElementById('modalImg');
const modalTitle = document.getElementById('modalTitle');
const modalMeta = document.getElementById('modalMeta');
const modalFlipBtn = document.getElementById('modalFlipBtn');
const modalScryfallLink = document.getElementById('modalScryfallLink');
const toastEl = document.getElementById('toast');

function loadScryfallCache() {
  try {
    const raw = safeGetStorage(SCRYFALL_CACHE_KEY);
    if (!raw) return {};
    const parsed = JSON.parse(raw);
    const now = Date.now();
    const clean = {};
    for (const [k, v] of Object.entries(parsed)) {
      if (v && v.ts && now - v.ts < SCRYFALL_CACHE_TTL_MS) {
        clean[k] = v;
      }
    }
    return clean;
  } catch {
    return {};
  }
}

function saveScryfallCache() {
  safeSetStorage(SCRYFALL_CACHE_KEY, JSON.stringify(scryfallCache));
}

function normalizeQueryName(cardName) {
  const s = String(cardName || '').trim();
  if (s.includes('/') && !s.includes('//')) {
    return s.replace(/\s*\/\s*/g, ' // ');
  }
  return s;
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
let hydrationInFlight = null;

async function hydrateScryfallCards(cardNames) {
  if (hydrationInFlight) {
    await hydrationInFlight;
  }
  const uniqueBasics = [];
  const uniqueOthers = [];
  const seen = new Set();
  for (const name of cardNames) {
    const key = name.toLowerCase();
    if (!seen.has(key) && !scryfallCache[key]) {
      seen.add(key);
      if (BASIC_LAND_NAMES.has(key)) uniqueBasics.push(name);
      else uniqueOthers.push(name);
    }
  }
  if (uniqueBasics.length === 0 && uniqueOthers.length === 0) return;

  hydrationInFlight = (async () => {
    const now = Date.now();

    // 1) Terrenos básicos -> sempre arte de Unstable (set: ust)
    if (uniqueBasics.length > 0) {
      const basicIds = uniqueBasics.map((n) => ({ name: n, set: 'ust' }));
      const body = await fetchScryfallCollectionWithRetry(basicIds);
      if (body) {
        for (const obj of body.data || []) {
          const entry = buildCardEntry(obj, now);
          registerEntryKeys(entry, obj);
        }
      }
    }

    // 2) Demais cartas -> versão mais antiga (arte original) via Scryfall is:firstprinting + unique=prints
    const SEARCH_CHUNK = 16;
    const stillMissing = [];
    for (let i = 0; i < uniqueOthers.length; i += SEARCH_CHUNK) {
      if (i > 0 || uniqueBasics.length > 0) await sleep(150);
      const chunk = uniqueOthers.slice(i, i + SEARCH_CHUNK);
      const orClause = chunk.map((n) => `!"${normalizeQueryName(n).replace(/"/g, '')}"`).join(' OR ');
      const q = `(${orClause}) is:firstprinting -is:oversized -border:gold -is:promo -is:etched -is:borderless -is:extendedart -frame:showcase`;
      const url = `https://api.scryfall.com/cards/search?q=${encodeURIComponent(q)}&unique=prints&order=released&dir=asc`;

      let dataList = null;
      for (let attempt = 0; attempt < 2; attempt++) {
        if (attempt > 0) await sleep(650);
        try {
          const resp = await fetch(url);
          if (resp.ok) {
            const body = await resp.json();
            dataList = body.data || [];
            break;
          }
        } catch {
          // retry once
        }
      }

      if (dataList) {
        for (const obj of dataList) {
          // Mantém sempre a PRIMEIRA (mais antiga / frame regular) impressão encontrada para cada carta
          const primaryKey = String(obj.name || '').toLowerCase();
          if (primaryKey && scryfallCache[primaryKey]) continue;
          const entry = buildCardEntry(obj, now);
          registerEntryKeys(entry, obj);
        }
      }

      for (const orig of chunk) {
        const origKey = orig.toLowerCase();
        const normKey = normalizeQueryName(orig).toLowerCase();
        if (!scryfallCache[origKey] && scryfallCache[normKey]) {
          scryfallCache[origKey] = scryfallCache[normKey];
        }
        if (!scryfallCache[origKey]) {
          stillMissing.push(orig);
        }
      }
    }

    // 2b) Segunda passada is:firstprinting sem excluir borderless/showcase (para cartas que só saíram assim)
    const fallbackCollection = [];
    if (stillMissing.length > 0) {
      for (let i = 0; i < stillMissing.length; i += SEARCH_CHUNK) {
        await sleep(150);
        const chunk = stillMissing.slice(i, i + SEARCH_CHUNK);
        const orClause = chunk.map((n) => `!"${normalizeQueryName(n).replace(/"/g, '')}"`).join(' OR ');
        const q = `(${orClause}) is:firstprinting -is:oversized -border:gold`;
        const url = `https://api.scryfall.com/cards/search?q=${encodeURIComponent(q)}&unique=prints&order=released&dir=asc`;
        try {
          const resp = await fetch(url);
          if (resp.ok) {
            const body = await resp.json();
            for (const obj of body.data || []) {
              const primaryKey = String(obj.name || '').toLowerCase();
              if (primaryKey && scryfallCache[primaryKey]) continue;
              const entry = buildCardEntry(obj, now);
              registerEntryKeys(entry, obj);
            }
          }
        } catch {
          // fallback below
        }
        for (const orig of chunk) {
          const origKey = orig.toLowerCase();
          const normKey = normalizeQueryName(orig).toLowerCase();
          if (!scryfallCache[origKey] && scryfallCache[normKey]) {
            scryfallCache[origKey] = scryfallCache[normKey];
          }
          if (!scryfallCache[origKey]) {
            fallbackCollection.push(orig);
          }
        }
      }
    }

    // 3) Fallback /cards/collection + fuzzy para qualquer carta restante
    if (fallbackCollection.length > 0) {
      await sleep(150);
      const CHUNK = 70;
      for (let i = 0; i < fallbackCollection.length; i += CHUNK) {
        if (i > 0) await sleep(180);
        const chunk = fallbackCollection.slice(i, i + CHUNK);
        const identifiers = chunk.map((n) => ({ name: normalizeQueryName(n) }));
        const body = await fetchScryfallCollectionWithRetry(identifiers);
        if (!body) continue;

        for (const obj of body.data || []) {
          const entry = buildCardEntry(obj, now);
          registerEntryKeys(entry, obj);
        }
        for (const orig of chunk) {
          const origKey = orig.toLowerCase();
          const normKey = normalizeQueryName(orig).toLowerCase();
          if (!scryfallCache[origKey] && scryfallCache[normKey]) {
            scryfallCache[origKey] = scryfallCache[normKey];
          }
        }
        for (const nf of body.not_found || []) {
          if (!nf || !nf.name) continue;
          await sleep(140);
          try {
            const r2 = await fetch(`https://api.scryfall.com/cards/named?fuzzy=${encodeURIComponent(nf.name)}`);
            if (r2.ok) {
              const obj2 = await r2.json();
              const entry2 = buildCardEntry(obj2, now);
              registerEntryKeys(entry2, obj2);
              scryfallCache[nf.name.toLowerCase()] = entry2;
            }
          } catch {
            // ignore
          }
        }
      }
    }

    saveScryfallCache();
  })();

  try {
    await hydrationInFlight;
  } finally {
    hydrationInFlight = null;
  }
}

async function fetchScryfallCollectionWithRetry(identifiers) {
  for (let attempt = 0; attempt < 2; attempt++) {
    if (attempt > 0) await sleep(700);
    try {
      const resp = await fetch('https://api.scryfall.com/cards/collection', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ identifiers })
      });
      if (resp.ok) return await resp.json();
    } catch {
      // retry once
    }
  }
  return null;
}

function buildCardEntry(obj, ts) {
  const faces = [];
  if (obj.image_uris && obj.image_uris.normal) {
    faces.push(obj.image_uris.normal);
  } else if (Array.isArray(obj.card_faces)) {
    for (const f of obj.card_faces) {
      if (f.image_uris && f.image_uris.normal) faces.push(f.image_uris.normal);
    }
  }
  const manaCost =
    obj.mana_cost ||
    (Array.isArray(obj.card_faces) && obj.card_faces[0] ? obj.card_faces[0].mana_cost || '' : '');
  const typeLine =
    (Array.isArray(obj.card_faces) && obj.card_faces[0] && obj.card_faces[0].type_line) ||
    obj.type_line ||
    '';

  return {
    name: obj.name || '',
    faces,
    mana_cost: manaCost,
    type_line: typeLine,
    cmc: Number(obj.cmc || 0),
    uri: obj.scryfall_uri || '',
    ts
  };
}

function registerEntryKeys(entry, obj) {
  if (!obj || !obj.name) return;
  const full = obj.name.toLowerCase();
  scryfallCache[full] = entry;
  if (full.includes(' // ')) {
    scryfallCache[full.replace(/\s*\/\/\s*/g, '/')] = entry;
    scryfallCache[full.split(' // ')[0].trim()] = entry;
  }
  if (Array.isArray(obj.card_faces) && obj.card_faces[0] && obj.card_faces[0].name) {
    scryfallCache[obj.card_faces[0].name.toLowerCase()] = entry;
  }
}

function getCardMeta(cardName) {
  const key = cardName.toLowerCase();
  const hit = scryfallCache[key] || scryfallCache[normalizeQueryName(cardName).toLowerCase()];
  if (hit && hit.faces && hit.faces.length > 0) return hit;
  return {
    name: cardName,
    faces: [],
    mana_cost: '',
    type_line: '',
    cmc: 0,
    uri: `https://scryfall.com/search?q=${encodeURIComponent(`!"${normalizeQueryName(cardName)}"`)}`
  };
}

function manaSymbolSvgUrl(sym) {
  const code = String(sym || '').replace(/\//g, '').toUpperCase();
  return `https://svgs.scryfall.io/card-symbols/${encodeURIComponent(code)}.svg`;
}

function renderPipsHtml(colors) {
  return (colors || ['U'])
    .map((c) => `<img class="mana-svg-pip" src="${manaSymbolSvgUrl(c)}" alt="${escapeHtml(c)}" title="${escapeHtml(c)}" />`)
    .join('');
}

function renderManaCostHtml(manaCost) {
  if (!manaCost) return '';
  const tokens = manaCost.match(/\{[^}]+\}/g);
  if (!tokens) return '';
  return `<span class="mana-cost">${tokens
    .map((t) => {
      const sym = t.slice(1, -1);
      return `<img class="mana-svg-cost" src="${manaSymbolSvgUrl(sym)}" alt="{${escapeHtml(sym)}}" />`;
    })
    .join('')}</span>`;
}

function escapeHtml(str) {
  return String(str || '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

function sumQty(arr) {
  return (arr || []).reduce((acc, item) => acc + Number(item.qty || 0), 0);
}

function showToast(msg) {
  toastEl.textContent = msg;
  toastEl.classList.remove('hidden');
  clearTimeout(showToast._t);
  showToast._t = setTimeout(() => toastEl.classList.add('hidden'), 2400);
}

function applyFilters() {
  const q = searchTerm.trim().toLowerCase();
  filteredDecks = allDecks.filter((d) => {
    const isLeague = /league/i.test(d.event);
    if (activeEventFilter === 'league' && !isLeague) return false;
    if (activeEventFilter === 'challenge' && isLeague) return false;

    if (!q) return true;
    if (d.player.toLowerCase().includes(q)) return true;
    if (d.archetype.toLowerCase().includes(q)) return true;
    if (d.event.toLowerCase().includes(q)) return true;
    if (d.date_br.toLowerCase().includes(q)) return true;
    const hasCard = [...d.main, ...d.side].some((c) => c.card.toLowerCase().includes(q));
    return hasCard;
  });

  renderDeckSidebar();

  if (filteredDecks.length === 0) {
    deckView.classList.add('hidden');
    errorMsg.textContent = 'Nenhum deck encontrado para esse filtro.';
    errorState.classList.remove('hidden');
    retryBtn.classList.add('hidden');
    return;
  }

  errorState.classList.add('hidden');
  retryBtn.classList.remove('hidden');

  const stillVisible = filteredDecks.some((d) => d.id === selectedDeckId);
  if (!stillVisible && !isMobileViewport()) {
    selectDeck(filteredDecks[0].id, { openMobile: false });
  }
}

function resultBadgeClass(resultStr, isLeague) {
  if (isLeague || resultStr === '5-0') return 'league-res';
  const m = /^(\d+)/.exec(String(resultStr || '').trim());
  if (m && Number(m[1]) <= 8) return 'top8';
  return '';
}

function renderDeckSidebar() {
  deckCountLine.textContent = `${filteredDecks.length} deck${filteredDecks.length === 1 ? '' : 's'} nos últimos 30 dias`;
  deckListEl.innerHTML = filteredDecks
    .map((d) => {
      const isLeague = /league/i.test(d.event);
      const evShort = isLeague ? 'League' : d.event.replace(/^Modern\s+/i, '');
      const badgeCls = isLeague ? 'league' : 'challenge';
      const resTxt = String(d.result || (isLeague ? '5-0' : '')).trim();
      const resHtml = resTxt
        ? `<span class="result-badge ${resultBadgeClass(resTxt, isLeague)}">${escapeHtml(resTxt)}</span>`
        : '';
      const activeCls = d.id === selectedDeckId ? 'active' : '';
      return `
        <button class="deck-item ${activeCls}" data-id="${escapeHtml(d.id)}" role="option" aria-selected="${d.id === selectedDeckId}">
          <div class="deck-item-top">
            <span class="deck-item-arch">
              <span class="mana-pips">${renderPipsHtml(d.colors)}</span>
              ${escapeHtml(d.archetype)}
            </span>
            <span class="deck-item-date">${escapeHtml(d.date_br.slice(0, 5))}</span>
          </div>
          <div class="deck-item-bottom">
            <span class="deck-item-meta">
              <span class="event-badge ${badgeCls}">${escapeHtml(evShort)}</span>
              ${resHtml}
            </span>
            <span class="deck-item-player">${escapeHtml(d.player)}</span>
          </div>
        </button>
      `;
    })
    .join('');

  deckListEl.querySelectorAll('.deck-item').forEach((btn) => {
    btn.addEventListener('click', () => selectDeck(btn.dataset.id, { openMobile: true, pushHistory: true }));
  });
}

function showMobileDeckList(fromPopState = false) {
  layoutEl.classList.remove('mobile-deck-open');
  if (!fromPopState && window.location.hash) {
    history.replaceState(null, '', window.location.pathname + window.location.search);
  }
  window.scrollTo(0, 0);
}

async function selectDeck(deckId, opts = {}) {
  const deck = allDecks.find((d) => d.id === deckId);
  if (!deck) return;
  selectedDeckId = deck.id;

  if (isMobileViewport() && opts.openMobile) {
    layoutEl.classList.add('mobile-deck-open');
    window.scrollTo(0, 0);
    if (opts.pushHistory) {
      history.pushState({ deckId: deck.id }, '', `#${deck.id}`);
    } else if (window.location.hash !== `#${deck.id}`) {
      history.replaceState({ deckId: deck.id }, '', `#${deck.id}`);
    }
  } else if (!isMobileViewport() && window.location.hash !== `#${deck.id}`) {
    history.replaceState(null, '', `#${deck.id}`);
  }

  deckListEl.querySelectorAll('.deck-item').forEach((el) => {
    el.classList.toggle('active', el.dataset.id === deckId);
  });

  // Render header immediately
  deckView.classList.remove('hidden');
  deckPips.innerHTML = renderPipsHtml(deck.colors);
  deckTitle.textContent = deck.archetype;
  const isLeague = /league/i.test(deck.event);
  deckSubtitle.innerHTML = `
    <span class="event-badge ${isLeague ? 'league' : 'challenge'}">${escapeHtml(deck.event)}</span>
    <span>Piloto: <strong>${escapeHtml(deck.player)}</strong></span>
    <span>·</span>
    <span>${escapeHtml(deck.date_br)}</span>
  `;

  const resTxt = String(deck.result || (isLeague ? '5-0' : '')).trim();
  if (deckResultRow && resTxt) {
    deckResultRow.innerHTML = `<span class="result-badge ${resultBadgeClass(resTxt, isLeague)}">${escapeHtml(resTxt)}</span>`;
    deckResultRow.classList.remove('hidden');
  } else if (deckResultRow) {
    deckResultRow.innerHTML = '';
    deckResultRow.classList.add('hidden');
  }

  renderStatsAndCurve(deck);

  // Hidrata metadados/URLs CDN da Scryfall ANTES de renderizar imagens para evitar rate-limit (HTTP 429)
  const names = [...deck.main, ...deck.side].map((c) => c.card);
  const hadMissing = names.some((n) => !getCardMeta(n).faces.length);
  if (hadMissing) {
    renderDeckBody(deck); // mostra skeletons limpos sem disparar /cards/named
    await hydrateScryfallCards(names);
  }
  if (selectedDeckId === deck.id) {
    renderDeckBody(deck);
  }
}

function renderStatsAndCurve(deck) {
  const mainCount = sumQty(deck.main);
  const byCat = {};
  for (const c of deck.main) {
    byCat[c.cat] = (byCat[c.cat] || 0) + Number(c.qty || 0);
  }
  const chips = [
    `<span class="stat-chip"><strong>${mainCount}</strong> Main</span>`
  ];
  [0, 1, 2, 3, 4, 5, 6].forEach((cat) => {
    if (byCat[cat]) {
      chips.push(`<span class="stat-chip"><strong>${byCat[cat]}</strong> ${CATEGORY_LABELS[cat]}</span>`);
    }
  });
  deckStats.innerHTML = chips.join('');

  // Mana curve (non-land Main Deck cards: cat !== 6)
  const buckets = { 0: 0, 1: 0, 2: 0, 3: 0, 4: 0, 5: 0 };
  for (const c of deck.main) {
    if (c.cat === 6) continue;
    const b = Math.min(5, Math.max(0, Math.floor(Number(c.cmc || 0))));
    buckets[b] += Number(c.qty || 0);
  }
  const maxVal = Math.max(1, ...Object.values(buckets));
  manaCurve.innerHTML = [0, 1, 2, 3, 4, 5]
    .map((b) => {
      const val = buckets[b];
      const h = Math.round((val / maxVal) * 34);
      return `
        <div class="curve-col">
          <span class="curve-count">${val || ''}</span>
          <div class="curve-bar" style="height:${Math.max(2, h)}px"></div>
          <span class="curve-cmc">${b === 5 ? '5+' : b}</span>
        </div>
      `;
    })
    .join('');
}

function groupMainByCategory(mainCards) {
  const groups = new Map();
  for (const c of mainCards) {
    const cat = Number(c.cat ?? 7);
    if (!groups.has(cat)) groups.set(cat, []);
    groups.get(cat).push(c);
  }
  return Array.from(groups.entries()).sort((a, b) => a[0] - b[0]);
}

function renderDeckBody(deck) {
  const groups = groupMainByCategory(deck.main);

  // 1) VISUAL VIEW
  let visualHtml = '';
  for (const [cat, cards] of groups) {
    const total = sumQty(cards);
    visualHtml += `
      <div class="visual-section">
        <div class="visual-section-header">
          <h3>${CATEGORY_LABELS[cat] || 'Outros'}</h3>
          <span>(${total})</span>
        </div>
        <div class="card-grid">
          ${cards.map((c) => renderCardTileHtml(c)).join('')}
        </div>
      </div>
    `;
  }
  if (deck.side.length > 0) {
    visualHtml += `
      <div class="visual-section sideboard">
        <div class="visual-section-header">
          <h3>Sideboard</h3>
          <span>(${sumQty(deck.side)})</span>
        </div>
        <div class="card-grid">
          ${deck.side.map((c) => renderCardTileHtml(c)).join('')}
        </div>
      </div>
    `;
  }
  visualContainer.innerHTML = visualHtml;

  // 2) TABLE VIEW (MTGGoldfish style)
  const leftGroups = [];
  const rightGroups = [];
  // Main deck spells on left, lands + sideboard on right for balanced 2-column reading
  for (const [cat, cards] of groups) {
    if (cat === 6) rightGroups.push({ title: CATEGORY_LABELS[cat], cards, isSide: false });
    else leftGroups.push({ title: CATEGORY_LABELS[cat] || 'Outros', cards, isSide: false });
  }
  if (deck.side.length > 0) {
    rightGroups.push({ title: 'Sideboard', cards: deck.side, isSide: true });
  }

  tableContainer.innerHTML = `
    <div class="table-columns">
      <div>${leftGroups.map(renderTableGroupHtml).join('')}</div>
      <div>${rightGroups.map(renderTableGroupHtml).join('')}</div>
    </div>
  `;

  bindCardInteractions();
  syncViewToggleUi();
}

function renderCardTileHtml(c) {
  const meta = getCardMeta(c.card);
  const imgUrl = meta.faces[0] || '';
  const isDfc = meta.faces.length > 1;
  const inner = imgUrl
    ? `<img src="${escapeHtml(imgUrl)}" alt="${escapeHtml(c.card)}" loading="lazy" />`
    : `<div class="card-tile-placeholder"><span>${escapeHtml(c.card)}</span></div>`;
  return `
    <div class="card-tile" data-card="${escapeHtml(c.card)}" title="${escapeHtml(c.qty + 'x ' + c.card)}">
      ${inner}
      <span class="qty-badge">${c.qty}x</span>
      ${isDfc ? '<span class="dfc-badge">↻ DFC</span>' : ''}
    </div>
  `;
}

function renderTableGroupHtml(g) {
  const total = sumQty(g.cards);
  return `
    <div class="table-group ${g.isSide ? 'sideboard' : ''}">
      <div class="table-group-head">
        <span>${escapeHtml(g.title)}</span>
        <span>${total}</span>
      </div>
      ${g.cards
        .map((c) => {
          const meta = getCardMeta(c.card);
          return `
            <div class="table-row" data-card="${escapeHtml(c.card)}">
              <span class="table-qty">${c.qty}</span>
              <span class="table-name">${escapeHtml(c.card)}</span>
              <span>${renderManaCostHtml(meta.mana_cost)}</span>
            </div>
          `;
        })
        .join('')}
    </div>
  `;
}

function bindCardInteractions() {
  visualContainer.querySelectorAll('.card-tile').forEach((tile) => {
    tile.addEventListener('click', () => openCardModal(tile.dataset.card));
  });

  tableContainer.querySelectorAll('.table-row').forEach((row) => {
    const cardName = row.dataset.card;
    row.addEventListener('click', () => openCardModal(cardName));
    row.addEventListener('mouseenter', (ev) => showHoverPreview(cardName, ev));
    row.addEventListener('mousemove', (ev) => positionHoverPreview(ev));
    row.addEventListener('mouseleave', () => hoverPreview.classList.add('hidden'));
  });
}

function showHoverPreview(cardName, ev) {
  if (window.innerWidth <= 900) return;
  const meta = getCardMeta(cardName);
  if (!meta.faces[0]) return;
  hoverPreviewImg.src = meta.faces[0];
  hoverPreview.classList.remove('hidden');
  positionHoverPreview(ev);
}

function positionHoverPreview(ev) {
  const pad = 18;
  const w = 245;
  const h = 342;
  let x = ev.clientX + pad;
  let y = ev.clientY - h / 3;
  if (x + w > window.innerWidth - 10) x = ev.clientX - w - pad;
  if (y + h > window.innerHeight - 10) y = window.innerHeight - h - 10;
  if (y < 10) y = 10;
  hoverPreview.style.left = `${x}px`;
  hoverPreview.style.top = `${y}px`;
}

function openCardModal(cardName) {
  hoverPreview.classList.add('hidden');
  modalCardData = getCardMeta(cardName);
  modalFaceIdx = 0;
  updateModalUi();
  cardModal.classList.remove('hidden');
}

function updateModalUi() {
  if (!modalCardData) return;
  if (modalCardData.faces[modalFaceIdx] || modalCardData.faces[0]) {
    modalImg.src = modalCardData.faces[modalFaceIdx] || modalCardData.faces[0];
    modalImg.classList.remove('hidden');
  } else {
    modalImg.removeAttribute('src');
    modalImg.classList.add('hidden');
  }
  modalTitle.textContent = modalCardData.name;
  modalMeta.textContent = modalCardData.type_line || '';
  modalScryfallLink.href = modalCardData.uri || 'https://scryfall.com';
  if (modalCardData.faces.length > 1) {
    modalFlipBtn.classList.remove('hidden');
  } else {
    modalFlipBtn.classList.add('hidden');
  }
}

function closeCardModal() {
  cardModal.classList.add('hidden');
}

function syncViewToggleUi() {
  const isVisual = currentView === 'visual';
  btnViewVisual.classList.toggle('active', isVisual);
  btnViewTable.classList.toggle('active', !isVisual);
  visualContainer.classList.toggle('hidden', !isVisual);
  tableContainer.classList.toggle('hidden', isVisual);
}

function deckToPlainText(deck) {
  const lines = deck.main.map((c) => `${c.qty} ${c.card}`);
  if (deck.side.length > 0) {
    lines.push('');
    lines.push('Sideboard');
    for (const c of deck.side) lines.push(`${c.qty} ${c.card}`);
  }
  return lines.join('\n');
}

function fetchDecksJsonp(baseUrl) {
  return new Promise((resolve, reject) => {
    const cbName = '__snapDecksCb_' + Date.now() + '_' + Math.floor(Math.random() * 100000);
    const script = document.createElement('script');
    const timer = setTimeout(() => {
      cleanup();
      reject(new Error('Timeout JSONP'));
    }, 20000);

    function cleanup() {
      clearTimeout(timer);
      delete window[cbName];
      if (script.parentNode) script.parentNode.removeChild(script);
    }

    window[cbName] = (data) => {
      cleanup();
      resolve(data);
    };
    script.onerror = () => {
      cleanup();
      reject(new Error('Falha ao carregar script JSONP'));
    };
    script.src = `${baseUrl}&callback=${encodeURIComponent(cbName)}&_t=${Date.now()}`;
    document.head.appendChild(script);
  });
}

async function fetchDecksPayload() {
  // 1) Tenta fetch simples (sem headers extras nem cache: no-store que quebram no iOS Safari)
  try {
    const resp = await fetch(`${SNAP_API_URL}&_t=${Date.now()}`, {
      redirect: 'follow',
      credentials: 'omit'
    });
    if (resp.ok) {
      return await resp.json();
    }
  } catch {
    // fallback para JSONP (contorna bloqueio de redirect cross-site / ITP no iOS Safari)
  }
  return await fetchDecksJsonp(SNAP_API_URL);
}

async function loadDecks() {
  loadingState.classList.remove('hidden');
  errorState.classList.add('hidden');
  deckView.classList.add('hidden');
  syncBadge.textContent = 'Atualizando...';
  deckCountLine.textContent = 'Carregando decks...';

  try {
    const payload = await fetchDecksPayload();
    allDecks = Array.isArray(payload.decks) ? payload.decks : [];

    syncBadge.textContent = payload.updated_at
      ? `Última varredura: ${payload.updated_at}`
      : `${allDecks.length} decks (30d)`;

    loadingState.classList.add('hidden');

    if (allDecks.length === 0) {
      errorMsg.textContent = 'Nenhum deck com 2+ Snapcaster Mage encontrado nos últimos 30 dias.';
      errorState.classList.remove('hidden');
      return;
    }

    const hashId = window.location.hash ? window.location.hash.slice(1) : '';
    const hasHashDeck = Boolean(hashId && allDecks.some((d) => d.id === hashId));
    selectedDeckId = hasHashDeck ? hashId : allDecks[0].id;

    applyFilters();
    if (isMobileViewport()) {
      if (hasHashDeck) {
        await selectDeck(selectedDeckId, { openMobile: true });
      } else {
        showMobileDeckList(true);
      }
    } else if (selectedDeckId && filteredDecks.some((d) => d.id === selectedDeckId)) {
      await selectDeck(selectedDeckId, { openMobile: false });
    }

    // Pré-hidrata todas as cartas únicas dos demais decks em lote (apenas 1-2 chamadas /cards/collection)
    const allCardNames = [];
    for (const dk of allDecks) {
      for (const c of dk.main) allCardNames.push(c.card);
      for (const c of dk.side) allCardNames.push(c.card);
    }
    hydrateScryfallCards(allCardNames);
  } catch (err) {
    loadingState.classList.add('hidden');
    syncBadge.textContent = 'Erro ao carregar';
    deckCountLine.textContent = 'Erro ao carregar decks';
    errorMsg.textContent = `Não foi possível carregar os decks (${err.message}).`;
    errorState.classList.remove('hidden');
    if (isMobileViewport()) layoutEl.classList.add('mobile-deck-open');
  }
}

// Event Listeners
btnViewVisual.addEventListener('click', () => {
  currentView = 'visual';
  if (!isMobileViewport()) safeSetStorage('snap_view_mode', 'visual');
  syncViewToggleUi();
});

btnViewTable.addEventListener('click', () => {
  currentView = 'table';
  if (!isMobileViewport()) safeSetStorage('snap_view_mode', 'table');
  syncViewToggleUi();
});

if (mobileBackBtn) {
  mobileBackBtn.addEventListener('click', () => showMobileDeckList(false));
}

window.addEventListener('popstate', () => {
  if (!isMobileViewport()) return;
  const hashId = window.location.hash ? window.location.hash.slice(1) : '';
  if (hashId && allDecks.some((d) => d.id === hashId)) {
    selectDeck(hashId, { openMobile: true, pushHistory: false });
  } else {
    showMobileDeckList(true);
  }
});

searchInput.addEventListener('input', (e) => {
  searchTerm = e.target.value;
  applyFilters();
});

eventFilters.querySelectorAll('.chip').forEach((chip) => {
  chip.addEventListener('click', () => {
    eventFilters.querySelectorAll('.chip').forEach((c) => c.classList.remove('active'));
    chip.classList.add('active');
    activeEventFilter = chip.dataset.filter;
    applyFilters();
  });
});

function fallbackCopyText(text) {
  const ta = document.createElement('textarea');
  ta.value = text;
  ta.setAttribute('readonly', '');
  ta.style.position = 'fixed';
  ta.style.opacity = '0';
  document.body.appendChild(ta);
  ta.select();
  let ok = false;
  try {
    ok = document.execCommand('copy');
  } catch {
    ok = false;
  }
  document.body.removeChild(ta);
  return ok;
}

async function copyTextSafe(text) {
  try {
    if (navigator.clipboard && navigator.clipboard.writeText) {
      await navigator.clipboard.writeText(text);
      return true;
    }
  } catch {
    // fallback below
  }
  return fallbackCopyText(text);
}

if (shareBtn) {
  shareBtn.addEventListener('click', async () => {
    const deck = allDecks.find((d) => d.id === selectedDeckId);
    if (!deck) return;
    const shareUrl = `${window.location.origin}${window.location.pathname}#${deck.id}`;
    const title = `${deck.archetype} — ${deck.player} (${deck.date_br})`;

    if (navigator.share && isMobileViewport()) {
      try {
        await navigator.share({ title, text: `${deck.archetype} (${deck.event} · ${deck.date_br})`, url: shareUrl });
        return;
      } catch (err) {
        if (err && err.name === 'AbortError') return;
      }
    }

    const copied = await copyTextSafe(shareUrl);
    showToast(copied ? 'Link do deck copiado!' : shareUrl);
  });
}

copyBtn.addEventListener('click', async () => {
  const deck = allDecks.find((d) => d.id === selectedDeckId);
  if (!deck) return;
  const copied = await copyTextSafe(deckToPlainText(deck));
  showToast(copied ? 'Lista copiada!' : 'Não foi possível copiar automaticamente.');
});

downloadBtn.addEventListener('click', () => {
  const deck = allDecks.find((d) => d.id === selectedDeckId);
  if (!deck) return;
  const blob = new Blob([deckToPlainText(deck)], { type: 'text/plain;charset=utf-8' });
  const a = document.createElement('a');
  a.href = URL.createObjectURL(blob);
  const safeName = `${deck.date}_${deck.player}_${deck.archetype}`.replace(/[^a-zA-Z0-9_-]+/g, '_');
  a.download = `${safeName}.txt`;
  a.click();
  URL.revokeObjectURL(a.href);
});

refreshBtn.addEventListener('click', loadDecks);
retryBtn.addEventListener('click', loadDecks);

modalBackdrop.addEventListener('click', closeCardModal);
modalClose.addEventListener('click', closeCardModal);
modalFlipBtn.addEventListener('click', () => {
  if (!modalCardData || modalCardData.faces.length < 2) return;
  modalFaceIdx = (modalFaceIdx + 1) % modalCardData.faces.length;
  updateModalUi();
});
document.addEventListener('keydown', (e) => {
  if (e.key === 'Escape') closeCardModal();
});

loadDecks();
