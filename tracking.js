// ===================================================================
// Urmărire livrare + istoric — pagina clientului.
// UN SINGUR link, permanent, per client (tracking.html?c={clientId} —
// vezi app.js resolveClientId/ensureCourierRun, potrivit după telefon).
// Arată comanda curentă/cea mai recentă LIVE (hartă, ETA, confirmare,
// observație) în partea de sus, și istoricul comenzilor anterioare
// dedesubt, pe aceeași pagină — un client primea inițial două linkuri
// separate (urmărire + istoric) și a fost confuz, deci acum e unul
// singur. clients/{clientId} doar ține o listă de stopId-uri (vezi
// firestore.rules) — fiecare comandă (curentă sau trecută) e citită din
// stops/{stopId}, un document restrâns deliberat: STRICT datele acestui
// client, niciodată alți clienți sau traseul complet.
// ===================================================================

const db = firebase.firestore();
let currentClientId = null;
let loadingClient = true;
let clientNotFound = false;

let currentStopId = null;   // ultimul stopId din clients/{id}.stopIds — comanda curentă/cea mai recentă
let stopData = null;        // datele live ale comenzii curente (stops/{currentStopId})
let currentStopUnsub = null;

let historyStopIds = [];    // toate stopId-urile în afară de cel curent, cele mai noi primele
const historyCache = {};    // stopId -> date (fetch o singură dată per id — o comandă trecută e stabilă)

function escapeHtml(str){
  const div = document.createElement('div');
  div.textContent = str ?? '';
  return div.innerHTML;
}

/** Mirrors app.js/curier.js's formatProductsWithKg, reading straight off a stops doc's fields. */
function formatProductsWithKg(data){
  if (!data.products) return '';
  if (data.productsKg == null) return escapeHtml(data.products);
  const rounded = Math.round(data.productsKg * 100) / 100;
  const kgText = rounded % 1 === 0 ? rounded : rounded.toFixed(2);
  return `${escapeHtml(data.products)} · Total: ${kgText} kg`;
}

function timeAgo(iso){
  if (!iso) return '';
  const then = new Date(iso).getTime();
  if (Number.isNaN(then)) return '';
  const diffSec = Math.max(0, Math.round((Date.now() - then) / 1000));
  if (diffSec < 20) return 'chiar acum';
  if (diffSec < 60) return `acum ${diffSec}s`;
  const min = Math.round(diffSec / 60);
  if (min < 60) return `acum ${min} min`;
  const h = Math.round(min / 60);
  return `acum ${h} ${h === 1 ? 'oră' : 'ore'}`;
}

const LUNI_RO = ['ianuarie', 'februarie', 'martie', 'aprilie', 'mai', 'iunie', 'iulie', 'august', 'septembrie', 'octombrie', 'noiembrie', 'decembrie'];
function formatDateRo(dateStr){
  if (!dateStr) return '';
  const [y, m, d] = dateStr.split('-').map(Number);
  if (!y || !m || !d) return dateStr;
  return `${d} ${LUNI_RO[m - 1]} ${y}`;
}

const ICONS = {
  clock: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><circle cx="12" cy="12" r="9"/><path d="M12 7v5l3 3"/></svg>',
  cash: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><rect x="2.5" y="6" width="19" height="12" rx="2"/><circle cx="12" cy="12" r="2.5"/></svg>',
  apple: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M12 8c-2 0-4 1.6-4 5 0 3 2 7 4 7s2-1 4-1 2 1 4 1c1.6 0 3.4-3 3.7-5"/><path d="M12 8c0-1.8 1-3.4 3-4"/></svg>',
  building: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M5 21V6a1 1 0 0 1 1-1h6a1 1 0 0 1 1 1v15"/><path d="M13 21v-9a1 1 0 0 1 1-1h4a1 1 0 0 1 1 1v9"/><path d="M9 9h0M9 13h0M9 17h0"/></svg>',
  check: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.5" stroke-linecap="round" stroke-linejoin="round"><path d="M4 12.5l5 5L20 6"/></svg>',
  x: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.5" stroke-linecap="round" stroke-linejoin="round"><path d="M6 6l12 12M18 6L6 18"/></svg>',
  warn: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M12 3.5L22 20H2L12 3.5z"/><path d="M12 10v4.5M12 17.5h0"/></svg>',
  note: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M21 11.5a8.4 8.4 0 0 1-8.6 8.4A9 9 0 0 1 8 19l-4 1 1.3-3.7A8.3 8.3 0 0 1 4 11.5 8.4 8.4 0 0 1 12.5 3 8.4 8.4 0 0 1 21 11.5z"/></svg>'
};

// ---- Map: client's fixed home pin + the courier's live position, plus the REAL remaining
// driving route (through any stops still ahead, not a straight line to this client — see
// formatEtaText/computeCourierEtas in functions/index.js) and neutral, unlabeled dots for those
// intermediate stops. Never the dispatcher's full multi-stop geometry with names/addresses
// attached — stops/{stopId} only ever gets bare coordinates for stops ahead, nothing else
// (see firestore.rules / app.js ensureCourierRun). ----
let trackMap = null;
let homeMarker = null;
let courierMarker = null;
let routeLineLayer = null;
let intermediateStopsLayer = null;

function initMapIfNeeded(){
  if (trackMap) return;
  trackMap = L.map('trackMap', { zoomControl: true, attributionControl: false });
  L.maplibreGL({
    style: 'https://tiles.openfreemap.org/styles/liberty',
    attribution: '© OpenStreetMap contributors © OpenFreeMap'
  }).addTo(trackMap);
  routeLineLayer = L.layerGroup().addTo(trackMap);
  intermediateStopsLayer = L.layerGroup().addTo(trackMap);
}

/**
 * Timpul/distanța/geometria traseului NU se mai calculează aici — vin gata calculate din
 * Firestore (courierEtaMinutes/courierEtaKm/courierRouteGeometry pe stops/{stopId}), scrise de
 * Cloud Function-ul syncCourierRunToStops (functions/index.js), singurul loc cu acces la tot
 * traseul curierului — un client nu are voie (vezi firestore.rules), și de-aia varianta veche
 * calcula aici o rută DIRECTĂ curier->client, care ignora complet opririle dintre ei și arăta
 * un timp greșit. Sincron, fără fetch — se actualizează automat la fiecare snapshot Firestore.
 */
function formatEtaText(data){
  if (data.courierEtaMinutes == null) return '';
  const arrival = new Date(Date.now() + data.courierEtaMinutes * 60000);
  const arrivalStr = `${arrival.getHours().toString().padStart(2, '0')}:${arrival.getMinutes().toString().padStart(2, '0')}`;
  const kmPart = data.courierEtaKm != null ? ` · ${data.courierEtaKm} km` : '';
  return `⏱ ~${data.courierEtaMinutes} min (sosire ~${arrivalStr})${kmPart}`;
}

function updateMap(data){
  if (data.lat == null || data.lng == null) return;
  document.getElementById('mapWrap').style.display = 'block';
  const firstInit = !trackMap;
  initMapIfNeeded();
  if (firstInit) setTimeout(() => trackMap.invalidateSize(), 50);

  if (!homeMarker){
    homeMarker = L.marker([data.lat, data.lng], {
      icon: L.divIcon({ className: '', html: '<div class="home-pin"></div>', iconSize: [30, 30], iconAnchor: [15, 28] })
    }).addTo(trackMap);
  }

  const showCourier = (data.status || 'pending') === 'pending' && courierActiveToday(data) && deliveryDayState(data) !== 'future';
  let courierJustAppeared = false;
  if (showCourier){
    const latlng = [data.courierLat, data.courierLng];
    if (!courierMarker){
      courierMarker = L.marker(latlng, {
        icon: L.divIcon({ className: '', html: '<div class="me-dot"></div>', iconSize: [18, 18], iconAnchor: [9, 9] })
      }).addTo(trackMap);
      courierJustAppeared = true;
    } else {
      courierMarker.setLatLng(latlng);
    }
  } else if (courierMarker){
    trackMap.removeLayer(courierMarker);
    courierMarker = null;
  }

  // Only auto-fit on first load / when the courier marker first shows up — never again after
  // that, so a client who's zoomed/panned to look around isn't yanked back every ~15s as the
  // courier's position keeps updating.
  if (firstInit || courierJustAppeared){
    if (showCourier) trackMap.fitBounds([[data.lat, data.lng], [data.courierLat, data.courierLng]], { padding: [40, 50], maxZoom: 15 });
    else trackMap.setView([data.lat, data.lng], 15);
  }

  routeLineLayer.clearLayers();
  intermediateStopsLayer.clearLayers();
  if (showCourier){
    if (Array.isArray(data.courierRouteGeometry) && data.courierRouteGeometry.length > 1){
      const latlngs = data.courierRouteGeometry.map((p) => [p.lat, p.lng]);
      L.polyline(latlngs, { color: '#FF5A1F', weight: 4, opacity: 0.75 }).addTo(routeLineLayer);
    }
    // Puncte neutre (fără nume/adresă/orice alt detaliu) pentru opririle curierului dinaintea
    // acestui client — arată vizual "cât mai are de mers", fără să dezvăluie cine/ce e acolo.
    (data.courierIntermediateStops || []).forEach((p) => {
      L.circleMarker([p.lat, p.lng], {
        radius: 4, weight: 1, color: '#fff', fillColor: '#8B9A9B', fillOpacity: 0.9, interactive: false
      }).addTo(intermediateStopsLayer);
    });
  }
}

// -------------------------------------------------------------------
// ZIUA LIVRĂRII — mesajele se trimit de obicei cu o zi înainte, iar traseele (courierRuns) se
// refolosesc de la o zi la alta, deci fără data livrării pagina arăta „Curierul e în drum spre
// tine” încă din ziua de dinainte, uneori cu poziția curierului de ieri. deliveryDate (YYYY-MM-DD)
// e setat de dispecer în fereastra „Mesaje clienți” și propagat aici de functions/index.js.
// -------------------------------------------------------------------
function localDateStr(d){
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
}

/** 'future' (livrare într-o zi viitoare) | 'today' | null (fără dată / dată trecută — comportamentul de până acum). */
function deliveryDayState(data){
  if (!data.deliveryDate) return null;
  const today = localDateStr(new Date());
  if (data.deliveryDate > today) return 'future';
  if (data.deliveryDate === today) return 'today';
  return null;
}

/** Poziția curierului contează doar dacă e de AZI — un traseu refolosit poate păstra poziția de ieri. */
function courierActiveToday(data){
  if (data.courierLat == null || data.courierLng == null || !data.courierUpdatedAt) return false;
  return localDateStr(new Date(data.courierUpdatedAt)) === localDateStr(new Date());
}

function windowRangeText(data){
  if (!data.winStart) return '';
  const [h, m] = data.winStart.split(':').map(Number);
  const end = `${String((h + 2) % 24).padStart(2, '0')}:${String(m || 0).padStart(2, '0')}`;
  return `${data.winStart} – ${end}`;
}

function deliveryDayPhrase(dateStr){
  const today = new Date(); today.setHours(0, 0, 0, 0);
  const [y, mo, d] = dateStr.split('-').map(Number);
  const target = new Date(y, mo - 1, d);
  const diffDays = Math.round((target - today) / 86400000);
  if (diffDays === 0) return 'azi';
  if (diffDays === 1) return 'mâine';
  return target.toLocaleDateString('ro-RO', { weekday: 'long', day: 'numeric', month: 'long' });
}

function buildStatusCardInner(data){
  const status = data.status || 'pending';
  const dayState = status === 'pending' ? deliveryDayState(data) : null;
  if (dayState === 'future' || (dayState === 'today' && !courierActiveToday(data))){
    const range = windowRangeText(data);
    const title = dayState === 'future'
      ? `Comanda ta va fi livrată ${deliveryDayPhrase(data.deliveryDate)}${range ? `, în intervalul ${range}` : ''}`
      : `Comanda ta se livrează azi${range ? `, în intervalul ${range}` : ''}`;
    const sub = dayState === 'future'
      ? 'În ziua livrării vei putea urmări aici curierul, în timp real.'
      : 'Vei putea urmări curierul aici imediat ce pornește la drum.';
    return {
      statusClass: 'pending',
      html: `
        <div class="status-icon pending">${ICONS.clock}</div>
        <div class="status-title">${escapeHtml(title)}</div>
        <div class="status-sub">${escapeHtml(sub)}</div>
      `
    };
  }
  let statusClass = 'pending', icon = ICONS.clock, title, sub = '';
  if (status === 'delivered'){
    statusClass = 'done'; icon = ICONS.check;
    title = 'Comanda a fost livrată';
  } else if (status === 'failed'){
    statusClass = 'failed'; icon = ICONS.x;
    title = 'Livrarea nu s-a putut finaliza';
    sub = 'Te vom contacta pentru a stabili o nouă livrare.';
  } else if (status === 'cancelled'){
    statusClass = 'failed'; icon = ICONS.x;
    title = 'Comanda a fost anulată';
  } else {
    const ahead = data.stopsAhead || 0;
    if (ahead <= 0){
      title = 'Curierul e în drum spre tine!';
      sub = 'Ești următoarea oprire.';
    } else {
      title = 'Coletul tău este pe drum';
      sub = `Mai sunt ${ahead} ${ahead === 1 ? 'oprire' : 'opriri'} până la tine.`;
    }
  }
  const showCourier = status === 'pending' && courierActiveToday(data);
  const etaLine = showCourier
    ? `<div class="status-eta">${formatEtaText(data) || 'Se calculează timpul estimat…'}</div>`
    : '';
  const updatedLine = showCourier
    ? `<div class="status-updated">Poziție actualizată ${timeAgo(data.courierUpdatedAt)}</div>`
    : '';
  return {
    statusClass,
    html: `
      <div class="status-icon ${statusClass}">${icon}</div>
      <div class="status-title">${escapeHtml(title)}</div>
      ${sub ? `<div class="status-sub">${escapeHtml(sub)}</div>` : ''}
      ${etaLine}
      ${updatedLine}
    `
  };
}

function updateStatusCard(data){
  const card = document.getElementById('statusCard');
  if (!card) return;
  const { statusClass, html } = buildStatusCardInner(data);
  card.className = `status-card ${statusClass}`;
  card.innerHTML = html;
}

/** Writes directly to stops/{currentStopId} — firestore.rules allows the client to update only clientConfirmed/clientNote here. */
function updateStopField(fields){
  if (!currentStopId) return;
  db.collection('stops').doc(currentStopId).update(fields)
    .catch(e => console.error('Nu am putut trimite răspunsul', e));
}

// Ultima observație TRIMISĂ (nu ce e în casetă acum) — butonul „Trimite” e activ doar când diferă.
let sentClientNote = null;

function wireActions(){
  const confirmBtn = document.getElementById('confirmBtn');
  if (confirmBtn){
    confirmBtn.addEventListener('click', () => {
      const newVal = stopData.clientConfirmed === true ? null : true;
      stopData.clientConfirmed = newVal;
      confirmBtn.classList.toggle('active', newVal === true);
      confirmBtn.innerHTML = `${ICONS.check} ${newVal === true ? 'Ai confirmat: voi fi acasă' : 'Voi fi acasă'}`;
      const hint = document.getElementById('winChangedHint');
      if (hint) hint.style.display = stopData.winStartChanged && newVal !== true ? '' : 'none';
      updateStopField({ clientConfirmed: newVal });
    });
  }
  // 2026-12-10: observația se trimitea automat la 0,8 s după ultima tastă — la orice pauză
  // pleca un text pe jumătate (și o notificare către curier cu el). Acum se trimite doar la
  // „Trimite” sau Enter (Shift+Enter = rând nou).
  const noteInput = document.getElementById('noteInput');
  const noteSendBtn = document.getElementById('noteSendBtn');
  const noteStatus = document.getElementById('noteStatus');
  if (noteInput && noteSendBtn){
    sentClientNote = (stopData && stopData.clientNote) || '';
    const refresh = (justSent) => {
      const dirty = noteInput.value.trim() !== sentClientNote.trim();
      noteSendBtn.disabled = !dirty;
      noteStatus.className = 'note-status' + (dirty ? ' unsent' : (justSent ? ' sent' : ''));
      noteStatus.textContent = dirty ? 'Netrimisă' : (justSent ? 'Trimisă ✓' : '');
    };
    const send = () => {
      const val = noteInput.value.trim();
      if (val === sentClientNote.trim()) return;
      updateStopField({ clientNote: val });
      sentClientNote = val;
      if (stopData) stopData.clientNote = val;
      noteInput.value = val;
      refresh(true);
      noteInput.blur();
    };
    noteInput.addEventListener('input', () => refresh(false));
    noteInput.addEventListener('keydown', (e) => {
      if (e.key === 'Enter' && !e.shiftKey && !e.isComposing){ e.preventDefault(); send(); }
    });
    noteSendBtn.addEventListener('click', send);
  }
}

function historyStatusBadge(status){
  if (status === 'delivered') return { cls: 'delivered', label: 'Livrată' };
  if (status === 'failed') return { cls: 'failed', label: 'Nelivrată' };
  if (status === 'cancelled') return { cls: 'failed', label: 'Anulată' };
  return { cls: 'pending', label: 'În curs' };
}

function historyOrderCardHtml(stop){
  const { cls, label } = historyStatusBadge(stop.status);
  const paymentText = (stop.amount != null || stop.payment)
    ? `${stop.amount != null ? Number(stop.amount).toFixed(2) + ' lei' : ''}${stop.amount != null && stop.payment ? ' · ' : ''}${escapeHtml(stop.payment || '')}`
    : '';
  const windowText = stop.winStart ? ` · interval ${escapeHtml(stop.winStart)}` : '';
  return `
    <div class="order-card">
      <div class="order-card-top">
        <div class="order-date">${escapeHtml(formatDateRo(stop.date))}</div>
        <span class="order-badge ${cls}">${label}</span>
      </div>
      ${stop.products ? `<div class="order-products">${formatProductsWithKg(stop)}</div>` : ''}
      ${paymentText || windowText ? `<div class="order-meta">${paymentText}${windowText}</div>` : ''}
    </div>
  `;
}

/** Previous orders only (the current one is already shown in full above), capped to the MAX_HISTORY_ENTRIES most recent — empty string if this is the client's first order. */
function historySectionInnerHtml(){
  const cards = historyStopIds.map(id => historyCache[id]).filter(Boolean);
  if (!cards.length) return '';
  const label = historyTruncated ? `Ultimele ${MAX_HISTORY_ENTRIES} comenzi anterioare` : 'Comenzi anterioare';
  return `<div class="section-label">${label}</div>${cards.map(historyOrderCardHtml).join('')}`;
}

/**
 * Wrapped in its own container (#historySection) so a status change on one of them — a courier
 * can mark delivered/failed, but can also UNDO that (see curier.js's data-mark toggle), so a
 * past order is NOT actually immutable once it's no longer "current" — only refreshes that one
 * section (see updateHistorySection), never the live status/order/actions card above it (would
 * otherwise risk wiping out an in-progress note edit for no reason — see shellHtml).
 */
function historySectionHtml(){
  return `<div id="historySection">${historySectionInnerHtml()}</div>`;
}

function updateHistorySection(){
  const el = document.getElementById('historySection');
  if (!el) return; // shell not built yet — historySectionHtml() will read the same (already up to date) historyCache once it is
  el.innerHTML = historySectionInnerHtml();
}

/**
 * Built ONCE per current order — order details (name/address/products/window) never change
 * after the dispatcher creates the run, and clientConfirmed/clientNote are only ever written
 * by this same client (the Cloud Function that syncs courier position/status back never
 * touches them — see functions/index.js), so rebuilding this on every ~15s position ping would
 * only risk interrupting someone mid-typing in the note box for no reason. Only the status card
 * (built separately, see updateStatusCard) and the map need to react to those frequent updates.
 * Rebuilt (contentBuilt reset to false) whenever currentStopId itself changes — see
 * handleStopIdsChange — which also covers the history list below it changing.
 */
function shellHtml(data){
  const { statusClass, html: statusInner } = buildStatusCardInner(data);
  const windowChip = `<span class="chip time" id="windowChip" style="display:${data.winStart ? '' : 'none'};">${ICONS.clock}<span id="windowChipText">${escapeHtml(data.winStart || '')}</span></span>`;
  const paymentChip = (data.amount != null || data.payment)
    ? `<span class="chip cash">${ICONS.cash}${data.amount != null ? Number(data.amount).toFixed(2) + ' lei' : ''}${data.amount != null && data.payment ? ' · ' : ''}${escapeHtml(data.payment || '')}</span>`
    : '';
  const productsChip = data.products ? `<span class="chip products">${ICONS.apple}${formatProductsWithKg(data)}</span>` : '';
  const confirmed = data.clientConfirmed === true;

  return `
    <div class="content">
      <div class="status-card ${statusClass}" id="statusCard">${statusInner}</div>

      <div class="card">
        <div class="card-title">Comanda ta</div>
        <div class="order-name">${escapeHtml(data.clientName || data.addr || '')}</div>
        ${data.clientName ? `<div class="order-addr">${escapeHtml(data.addr || '')}</div>` : ''}
        ${data.details ? `<div class="details-line">${ICONS.building}${escapeHtml(data.details)}</div>` : ''}
        <div class="chip-row">${windowChip}${paymentChip}${productsChip}</div>
      </div>

      <div class="card" id="actionsCard" style="display:${data.status === 'pending' ? '' : 'none'};">
        <div class="details-line" id="winChangedHint" style="display:${data.winStartChanged && !confirmed ? '' : 'none'}; margin-bottom:8px;">${ICONS.clock}Intervalul de livrare s-a modificat. Te rugăm să confirmi din nou că vei fi acasă.</div>
        <button class="confirm-btn ${confirmed ? 'active' : ''}" id="confirmBtn">${ICONS.check} ${confirmed ? 'Ai confirmat: voi fi acasă' : 'Voi fi acasă'}</button>
        <div class="note-editor">
          <label class="note-label">${ICONS.note}Observație pentru curier (opțional)</label>
          <textarea class="note-input" id="noteInput" rows="2" placeholder="ex: disponibil doar până la ora 15:00">${escapeHtml(data.clientNote || '')}</textarea>
          <div class="note-actions">
            <span class="note-status" id="noteStatus"></span>
            <button class="note-send-btn" id="noteSendBtn" disabled>Trimite</button>
          </div>
        </div>
      </div>

      ${historySectionHtml()}

      <div class="foot-note">Crăița Merelor — cu tradiție din Voinești!</div>
    </div>
  `;
}

let contentBuilt = false;

function render(){
  const root = document.getElementById('root');
  const mapWrap = document.getElementById('mapWrap');

  const stillLoadingCurrentStop = !clientNotFound && currentStopId && !stopData;
  if (loadingClient || stillLoadingCurrentStop){
    mapWrap.style.display = 'none';
    contentBuilt = false;
    root.innerHTML = `
      <div class="empty-state">
        <div class="es-icon">${ICONS.clock}</div>
        <div class="es-title">Se încarcă…</div>
      </div>`;
    return;
  }

  if (clientNotFound || !currentStopId){
    mapWrap.style.display = 'none';
    contentBuilt = false;
    root.innerHTML = clientNotFound ? `
      <div class="empty-state">
        <div class="es-icon">${ICONS.warn}</div>
        <div class="es-title">Link invalid</div>
        <div class="es-sub">Acest link nu mai este valabil. Contactează-ne dacă ai nevoie de ajutor.</div>
      </div>` : `
      <div class="empty-state">
        <div class="es-icon">${ICONS.clock}</div>
        <div class="es-title">Nicio comandă încă</div>
        <div class="es-sub">Comenzile tale vor apărea aici pe măsură ce le plasezi.</div>
      </div>`;
    return;
  }

  updateMap(stopData);

  if (!contentBuilt){
    root.innerHTML = shellHtml(stopData);
    contentBuilt = true;
    wireActions();
  } else {
    updateStatusCard(stopData);
    const actionsCard = document.getElementById('actionsCard');
    if (actionsCard) actionsCard.style.display = stopData.status === 'pending' ? '' : 'none';
    updateWindowAndConfirm(stopData);
  }
}

/**
 * Intervalul (winStart) și confirmarea pot fi schimbate din afară după ce pagina e deja deschisă:
 * dispecerul mută ora de plecare, iar functions/index.js syncCourierRunToStops actualizează
 * intervalul și resetează confirmarea. Actualizăm doar aceste elemente punctual, fără să
 * reconstruim cardul (ar întrerupe clientul dacă scrie o observație).
 */
function updateWindowAndConfirm(data){
  const chip = document.getElementById('windowChip');
  const chipText = document.getElementById('windowChipText');
  if (chip && chipText){
    chip.style.display = data.winStart ? '' : 'none';
    chipText.textContent = data.winStart || '';
  }
  const confirmed = data.clientConfirmed === true;
  const confirmBtn = document.getElementById('confirmBtn');
  if (confirmBtn && confirmBtn.classList.contains('active') !== confirmed){
    confirmBtn.classList.toggle('active', confirmed);
    confirmBtn.innerHTML = `${ICONS.check} ${confirmed ? 'Ai confirmat: voi fi acasă' : 'Voi fi acasă'}`;
  }
  const hint = document.getElementById('winChangedHint');
  if (hint) hint.style.display = data.winStartChanged && !confirmed ? '' : 'none';
}

// Keeps "actualizat acum X min" fresh even between snapshots (courier may be stationary for a while).
setInterval(() => { if (stopData) updateStatusCard(stopData); }, 30000);

// Live per-stop listeners for history entries — NOT a one-time fetch. A stop demoted to
// "history" (a newer order became current) isn't necessarily finished yet, and even a
// delivered/failed mark can be undone by the courier (curier.js's data-mark toggle), so a
// cached snapshot would go silently stale — exactly the bug reported: an order stayed "În
// curs" in the history list after the courier had actually marked it delivered. Capped to the
// MAX_HISTORY_ENTRIES most recent (see handleStopIdsChange) — a client with a long order
// history shouldn't get a live listener (or a wall of cards) per order ever placed.
const MAX_HISTORY_ENTRIES = 5;
const historyUnsubs = {};
let historyTruncated = false;

function subscribeHistoryStop(id){
  if (historyUnsubs[id]) return;
  historyUnsubs[id] = db.collection('stops').doc(id).onSnapshot(
    (doc) => {
      if (doc.exists) historyCache[id] = doc.data();
      updateHistorySection();
    },
    (err) => console.error('Nu am putut sincroniza o comandă din istoric', err)
  );
}

function unsubscribeHistoryStop(id){
  if (historyUnsubs[id]){ historyUnsubs[id](); delete historyUnsubs[id]; }
}

/**
 * Reacts to clients/{clientId}.stopIds changing (a new order placed, possibly while this page
 * is already open) — the LAST id is always the current/most recent order (arrayUnion only
 * appends, see app.js ensureCourierRun), everything before it is history. Re-subscribes the
 * live per-stop listener only when the current stop id actually changes, so an unrelated
 * history-list refresh never interrupts the live view.
 */
function handleStopIdsChange(stopIds){
  const newCurrentId = stopIds.length ? stopIds[stopIds.length - 1] : null;
  const allHistoryIds = stopIds.slice(0, -1).reverse();
  historyStopIds = allHistoryIds.slice(0, MAX_HISTORY_ENTRIES);
  historyTruncated = allHistoryIds.length > MAX_HISTORY_ENTRIES;

  Object.keys(historyUnsubs).forEach(id => { if (!historyStopIds.includes(id)) unsubscribeHistoryStop(id); });
  historyStopIds.forEach(subscribeHistoryStop);
  updateHistorySection();

  if (newCurrentId === currentStopId){
    render();
    return;
  }

  if (currentStopUnsub){ currentStopUnsub(); currentStopUnsub = null; }
  currentStopId = newCurrentId;
  stopData = null;
  contentBuilt = false;

  if (!currentStopId){
    render();
    return;
  }
  currentStopUnsub = db.collection('stops').doc(currentStopId).onSnapshot(
    (doc) => { stopData = doc.exists ? doc.data() : null; render(); },
    (err) => { console.error('Nu am putut încărca urmărirea livrării', err); stopData = null; render(); }
  );
}

function initTracking(){
  currentClientId = new URLSearchParams(location.search).get('c');
  if (!currentClientId){
    loadingClient = false;
    clientNotFound = true;
    render();
    return;
  }
  firebase.auth().setPersistence(firebase.auth.Auth.Persistence.SESSION)
    .then(() => firebase.auth().signInAnonymously())
    .then(() => {
      db.collection('clients').doc(currentClientId).onSnapshot(
        (doc) => {
          loadingClient = false;
          if (!doc.exists){
            clientNotFound = true;
            render();
            return;
          }
          clientNotFound = false;
          handleStopIdsChange(doc.data().stopIds || []);
        },
        (err) => {
          console.error('Nu am putut încărca istoricul comenzilor', err);
          loadingClient = false;
          clientNotFound = true;
          render();
        }
      );
    })
    .catch((err) => {
      console.error('Autentificare anonimă eșuată', err);
      loadingClient = false;
      clientNotFound = true;
      render();
    });
}

document.addEventListener('DOMContentLoaded', () => {
  render();
  initTracking();
});
