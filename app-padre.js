import { auth, db, rtdb } from './firebase-config.js';
import { onAuthStateChanged }      from 'https://www.gstatic.com/firebasejs/10.12.2/firebase-auth.js';
import { collection, getDocs }     from 'https://www.gstatic.com/firebasejs/10.12.2/firebase-firestore.js';
import { ref, onValue, set, remove, update } from 'https://www.gstatic.com/firebasejs/10.12.2/firebase-database.js';

const RTDB_PATH = 'eventos/diapadre';

/* ══════════════════════════════════
   FILTROS FIRESTORE
══════════════════════════════════ */
function isActive(r) {
  if (r?.meta && Object.prototype.hasOwnProperty.call(r.meta, 'activo')) return r.meta.activo === true;
  return true;
}

function isMale(r) {
  const g = (r?.personal?.genero ?? '').toLowerCase().trim();
  return ['m', 'masculino', 'male', 'hombre', 'h'].includes(g);
}

function hasChildren(r) {
  if (r?.familia?.tieneHijos === true) return true;
  if (Array.isArray(r?.hijos)          && r.hijos.filter(Boolean).length > 0) return true;
  if (Array.isArray(r?.familia?.hijos) && r.familia.hijos.filter(Boolean).length > 0) return true;
  return false;
}

function countChildren(r) {
  const a = Array.isArray(r?.hijos)          ? r.hijos.filter(Boolean).length          : 0;
  const b = Array.isArray(r?.familia?.hijos) ? r.familia.hijos.filter(Boolean).length  : 0;
  return Math.max(a, b);
}

/* ══════════════════════════════════
   NORMALIZAR FICHA
══════════════════════════════════ */
const safe = s => String(s ?? '').trim();

function normalizePadre(docId, data) {
  const p = data?.personal ?? {};
  const l = data?.laboral  ?? {};
  const apellidos = safe(p.apellidos ?? '');
  const nombres   = safe(p.nombres   ?? '');
  return {
    id:                docId,
    dni:               safe(p.doc ?? p.dni ?? p.documento ?? docId),
    apellidos_nombres: apellidos && nombres ? `${apellidos}, ${nombres}` : apellidos || nombres,
    sede:              safe(l.sede      ?? data?.sede      ?? ''),
    categoria:         safe(l.categoria ?? data?.categoria ?? ''),
    area:              safe(l.area      ?? data?.area      ?? ''),
    n_hijos:           countChildren(data),
    registro:          toDateSafe(data?.createdAt),   // fecha de registro en ficha social
    activo:            isActive(data),
  };
}

/* createdAt de ficha social: Timestamp de Firestore (o similar) → Date | null */
function toDateSafe(v) {
  if (!v) return null;
  if (typeof v.toDate === 'function') return v.toDate();
  if (typeof v.seconds === 'number') return new Date(v.seconds * 1000);
  const d = new Date(v);
  return isNaN(d) ? null : d;
}

/* 'YYYY-MM-DD' → fin de ese día en hora local (el corte es inclusivo) */
function finDelDia(ymd) {
  const [y, m, d] = ymd.split('-').map(Number);
  return new Date(y, m - 1, d, 23, 59, 59, 999);
}

function fmtDia(d) {
  return d ? d.toLocaleDateString('es-PE') : '';
}

function escHtml(s) {
  return safe(s)
    .replace(/&/g, '&amp;').replace(/</g, '&lt;')
    .replace(/>/g, '&gt;').replace(/"/g, '&quot;');
}

function fmtFecha(iso) {
  if (!iso) return '—';
  const d = new Date(iso);
  return isNaN(d) ? '—' : d.toLocaleString('es-PE');
}

/* ══════════════════════════════════
   ESTADO
══════════════════════════════════ */
let padres    = [];
let padresMap = new Map();
let entregas  = {};
let selected  = null;
let unsubRTDB = null;

let activos        = [];     // padres activos, sin aplicar corte
let corte          = '';     // 'YYYY-MM-DD' guardado en RTDB __meta/corte
let fichasCargadas = false;
let metaCargada    = false;
let lastTotal      = null;

/* ══════════════════════════════════
   REFS DOM
══════════════════════════════════ */
const peopleMeta    = document.getElementById('peopleMeta');
const delMeta       = document.getElementById('delMeta');
const qInput        = document.getElementById('q');
const sedeFilter    = document.getElementById('sedeFilter');
const catFilter     = document.getElementById('categoriaFilter');
const areaFilter    = document.getElementById('areaFilter');
const results       = document.getElementById('results');
const toast         = document.getElementById('toast');
const selectedPill  = document.getElementById('selectedPill');
const selectedHint  = document.getElementById('selectedHint');
const modalConfirm  = document.getElementById('modalConfirm');
const btnCloseModal = document.getElementById('btnCloseModalConfirm');
const btnConfirm    = document.getElementById('btnConfirm');
const btnClearSel   = document.getElementById('btnClearSel');
const hist          = document.getElementById('hist');
const histQ         = document.getElementById('histQ');
const corteFecha    = document.getElementById('corteFecha');
const btnQuitarCorte = document.getElementById('btnQuitarCorte');
const corteInfo     = document.getElementById('corteInfo');

/* ══════════════════════════════════
   TOAST
══════════════════════════════════ */
let toastTimer;
function showToast(msg, ms = 2800) {
  toast.textContent   = msg;
  toast.style.display = 'block';
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => { toast.style.display = 'none'; }, ms);
}

/* ══════════════════════════════════
   FILTROS UI
══════════════════════════════════ */
function isDelivered(id) { return !!entregas?.[id]?.entregado; }

function populateFilter(sel, values, placeholder) {
  const prev = sel.value;
  sel.innerHTML = `<option value="">${placeholder}</option>` +
    [...new Set(values.filter(Boolean))].sort()
      .map(v => `<option value="${escHtml(v)}">${escHtml(v)}</option>`).join('');
  // preserva selección si el valor aún existe
  if (prev) sel.value = prev;
}

function applyFilters() {
  const qq   = qInput.value.toLowerCase();
  const sede = sedeFilter.value;
  const cat  = catFilter.value;
  const area = areaFilter.value;

  return padres
    .filter(p => !isDelivered(p.id))
    .filter(p => !sede || p.sede      === sede)
    .filter(p => !cat  || p.categoria === cat)
    .filter(p => !area || p.area      === area)
    .filter(p => !qq   || `${p.dni} ${p.apellidos_nombres}`.toLowerCase().includes(qq));
}

/* ══════════════════════════════════
   META CONTADOR
══════════════════════════════════ */
function refreshMeta() {
  const pendientes = padres.filter(p => !isDelivered(p.id)).length;
  const entregados = Object.values(entregas).filter(e => e?.entregado).length;
  peopleMeta.textContent = `${pendientes} pendiente${pendientes !== 1 ? 's' : ''}`;
  delMeta.textContent    = `${entregados} entrega${entregados !== 1 ? 's' : ''}`;
}

/* ══════════════════════════════════
   RENDER LISTA
══════════════════════════════════ */
function searchPeople() {
  const arr = applyFilters();

  if (!arr.length) {
    results.innerHTML = '<p style="text-align:center;padding:20px;color:var(--muted);font-size:0.85rem">Sin resultados.</p>';
    refreshMeta();
    return;
  }

  results.innerHTML = arr.map((p, idx) => `
    <div class="rowitem">
      <div class="who">
        <strong>${escHtml(p.apellidos_nombres || '(sin nombre)')}</strong>
        <span>${escHtml(p.categoria || '—')} · Sede: ${escHtml(p.sede || '—')} · Área: ${escHtml(p.area || '—')} · ${p.n_hijos} hijo${p.n_hijos !== 1 ? 's' : ''}</span>
      </div>
      <div style="display:flex; gap:10px; align-items:center">
        <span class="mono">${escHtml(p.dni)}</span>
        <button class="btn ok" data-pick="${idx}">Elegir</button>
      </div>
    </div>`).join('');

  // FIX: cierra sobre `arr` para que el índice siempre apunte al elemento correcto
  results.querySelectorAll('[data-pick]').forEach(btn => {
    btn.addEventListener('click', () => setSelected(arr[+btn.dataset.pick]));
  });
  refreshMeta();
}

/* ══════════════════════════════════
   MODAL CONFIRMAR
══════════════════════════════════ */
function openModalConfirm()  { modalConfirm.classList.add('open'); }
function closeModalConfirm() {
  modalConfirm.classList.remove('open');
  selected = null;
  clearSigCanvas();
  selectedPill.style.display = 'none';
  selectedHint.textContent   = 'Selecciona un padre de la lista.';
}

function setSelected(p) {
  selected = p ?? null;
  if (!selected) { closeModalConfirm(); return; }
  selectedPill.style.display = 'flex';
  selectedHint.textContent   = 'Confirma la entrega y recoge la firma.';
  selectedPill.innerHTML = `
    <span class="chip">DNI</span>       <b>${escHtml(selected.dni)}</b>
    <span class="chip">NOMBRE</span>    <b>${escHtml(selected.apellidos_nombres)}</b>
    <span class="chip">CATEGORÍA</span> <b>${escHtml(selected.categoria || '—')}</b>
    <span class="chip">SEDE</span>      <b>${escHtml(selected.sede || '—')}</b>
    <span class="chip">ÁREA</span>      <b>${escHtml(selected.area || '—')}</b>
    <span class="chip">HIJOS</span>     <b>${selected.n_hijos}</b>
  `;
  openModalConfirm();
}

btnConfirm.addEventListener('click', async () => {
  if (btnConfirm.disabled) return;
  if (!selected)           return showToast('Selecciona un padre de la lista.');
  if (!sigStrokes.length)  return showToast('La firma es obligatoria.');

  btnConfirm.disabled    = true;
  const oldText          = btnConfirm.textContent;
  btnConfirm.textContent = 'Confirmando...';

  try {
    const firma = encodeStrokes() || null;
    await set(ref(rtdb, `${RTDB_PATH}/${selected.id}`), {
      entregado: true,
      timestamp: new Date().toISOString(),
      firma:     firma,
    });
    closeModalConfirm();
    showToast('Entrega confirmada ✅');
  } catch (err) {
    console.error(err);
    showToast('Error al confirmar: ' + (err.code ?? err.message));
  } finally {
    btnConfirm.textContent = oldText;
    btnConfirm.disabled    = false;
  }
});

btnClearSel.addEventListener('click', closeModalConfirm);
btnCloseModal.addEventListener('click', closeModalConfirm);
modalConfirm.addEventListener('click', e => { if (e.target === modalConfirm) closeModalConfirm(); });

/* ══════════════════════════════════
   HISTORIAL
══════════════════════════════════ */
function renderHistory() {
  const term = histQ.value.toLowerCase();

  const rows = Object.entries(entregas)
    .filter(([, e]) => e?.entregado)
    .map(([id, e]) => ({ id, ...e }))
    .sort((a, b) => new Date(b.timestamp) - new Date(a.timestamp))
    .filter(e => !term ||
      e.id.includes(term) ||
      (padresMap.get(e.id)?.apellidos_nombres ?? '').toLowerCase().includes(term)
    );

  hist.innerHTML = rows.map(e => {
    const p = padresMap.get(e.id);
    return `
      <tr>
        <td class="mono">${escHtml(fmtFecha(e.timestamp))}</td>
        <td class="mono">${escHtml(p?.dni ?? e.id)}</td>
        <td>${escHtml(p?.apellidos_nombres ?? '—')}</td>
        <td>${escHtml(p?.categoria ?? '—')}</td>
        <td>${escHtml(p?.sede      ?? '—')}</td>
        <td>${escHtml(p?.area      ?? '—')}</td>
        <td style="white-space:nowrap; display:flex; gap:4px">
          ${e.firma ? `<button class="btn" data-firma="${escHtml(e.id)}" title="Ver firma">✍</button>` : ''}
          <button class="btn danger" data-undo="${escHtml(e.id)}">Revertir</button>
        </td>
      </tr>`;
  }).join('');

  hist.querySelectorAll('[data-firma]').forEach(b => {
    b.addEventListener('click', () => {
      const p      = padresMap.get(b.dataset.firma);
      const nombre = p?.apellidos_nombres ?? b.dataset.firma;
      openFirmaModal(entregas[b.dataset.firma]?.firma ?? null, nombre);
    });
  });

  hist.querySelectorAll('[data-undo]').forEach(b => {
    b.addEventListener('click', async () => {
      const p = padresMap.get(b.dataset.undo);
      const quien = p ? p.apellidos_nombres : b.dataset.undo;
      if (!confirm(`¿Revertir entrega de ${quien}?`)) return;
      try {
        await remove(ref(rtdb, `${RTDB_PATH}/${b.dataset.undo}`));
        showToast('Revertido a pendiente.');
      } catch (err) {
        showToast('Error al revertir: ' + (err.code ?? err.message));
      }
    });
  });
}

/* render unificado: un solo refreshMeta por ciclo */
function render() {
  searchPeople();
  renderHistory();
}

/* ══════════════════════════════════
   FECHA DE CORTE (createdAt de la ficha)
══════════════════════════════════ */
function aplicarCorte() {
  const limite = corte ? finDelDia(corte) : null;
  // fichas sin createdAt se consideran antiguas → siempre entran
  padres = limite ? activos.filter(p => !p.registro || p.registro <= limite) : activos;

  corteFecha.value             = corte;
  btnQuitarCorte.style.display = corte ? '' : 'none';
  const ocultas = activos.length - padres.length;
  corteInfo.textContent = corte
    ? `${ocultas} ficha${ocultas !== 1 ? 's' : ''} registrada${ocultas !== 1 ? 's' : ''} después del ${fmtDia(limite)} no se muestra${ocultas !== 1 ? 'n' : ''}.`
    : '';

  // publica el total elegible para la parrilla solo cuando se conocen fichas y corte
  if (fichasCargadas && metaCargada && padres.length !== lastTotal) {
    lastTotal = padres.length;
    update(ref(rtdb, `${RTDB_PATH}/__meta`), { total: padres.length }).catch(() => {});
  }

  populateFilter(sedeFilter, padres.map(p => p.sede),      'Todas las sedes');
  populateFilter(catFilter,  padres.map(p => p.categoria), 'Todas las categorías');
  populateFilter(areaFilter, padres.map(p => p.area),      'Todas las áreas');
  render();
}

async function guardarCorte(valor) {
  try {
    await update(ref(rtdb, `${RTDB_PATH}/__meta`), { corte: valor || null });
    showToast(valor ? `Corte aplicado: fichas registradas hasta el ${fmtDia(finDelDia(valor))}.` : 'Corte quitado.');
  } catch (err) {
    corteFecha.value = corte;
    showToast('Error guardando el corte: ' + (err.code ?? err.message));
  }
}

corteFecha.addEventListener('change', () => guardarCorte(corteFecha.value));
btnQuitarCorte.addEventListener('click', () => guardarCorte(''));

/* ══════════════════════════════════
   EXPORTAR XLSX
══════════════════════════════════ */
document.getElementById('btnExportXlsx').addEventListener('click', () => {
  if (typeof XLSX === 'undefined') { showToast('La librería Excel no cargó. Recarga la página.'); return; }
  if (!padres.length)              { showToast('No hay datos para exportar.'); return; }

  const consolidado = padres.map(p => {
    const e = entregas[p.id];
    return {
      'DNI':                 p.dni,
      'Apellidos y Nombres': p.apellidos_nombres,
      'Categoría':           p.categoria,
      'Sede':                p.sede,
      'Área':                p.area,
      'N° Hijos':            p.n_hijos,
      'F. Registro':         fmtDia(p.registro),
      'Estado':             e?.entregado ? 'ENTREGADO' : 'PENDIENTE',
      'Fecha entrega':       e?.entregado && e.timestamp ? fmtFecha(e.timestamp) : '',
    };
  }).sort((a, b) => {
    if (a['Estado'] !== b['Estado']) return a['Estado'] === 'ENTREGADO' ? -1 : 1;
    return a['Apellidos y Nombres'].localeCompare(b['Apellidos y Nombres'], 'es');
  });

  const ws = XLSX.utils.json_to_sheet(consolidado);
  ws['!cols'] = [
    { wch: 12 }, { wch: 36 }, { wch: 16 }, { wch: 14 },
    { wch: 22 }, { wch: 9  }, { wch: 12 }, { wch: 12 }, { wch: 20 },
  ];
  const wb = XLSX.utils.book_new();
  XLSX.utils.book_append_sheet(wb, ws, 'Consolidado');
  XLSX.writeFile(wb, `DiaDelPadre_${new Date().toISOString().slice(0, 10)}.xlsx`);
});

document.getElementById('btnReload').addEventListener('click', () => location.reload());
document.getElementById('btnVolver').addEventListener('click', () => { location.href = 'parrilla.html'; });

/* ══════════════════════════════════
   FIRMA CANVAS
══════════════════════════════════ */
const sigCanvas   = document.getElementById('sigCanvas');
const sigCtx      = sigCanvas.getContext('2d');
const sigHint     = document.getElementById('sigHint');
const btnClearSig = document.getElementById('btnClearSig');

// FIX: propiedades de trazo fijas — no repetir en cada punto
sigCtx.lineWidth   = 2;
sigCtx.lineCap     = 'round';
sigCtx.lineJoin    = 'round';
sigCtx.strokeStyle = '#0f172a';

let sigStrokes = [], sigCurrent = null, sigDrawing = false;
let resizeTimer;

function resizeSigCanvas() {
  sigCanvas.width  = sigCanvas.offsetWidth  || 400;
  sigCanvas.height = sigCanvas.offsetHeight || 130;
  // restaurar propiedades tras resize (el contexto se resetea)
  sigCtx.lineWidth = 2; sigCtx.lineCap = 'round';
  sigCtx.lineJoin  = 'round'; sigCtx.strokeStyle = '#0f172a';
  redrawSig();
}

function getPos(e) {
  const r   = sigCanvas.getBoundingClientRect();
  const src = e.touches ? e.touches[0] : e;
  return {
    x: Math.round(((src.clientX - r.left) / r.width)  * sigCanvas.width),
    y: Math.round(((src.clientY - r.top)  / r.height) * sigCanvas.height),
  };
}

function drawPoint(x, y) {
  sigCtx.lineTo(x, y);
  sigCtx.stroke();
  sigCtx.beginPath();
  sigCtx.moveTo(x, y);
}

function redrawSig() {
  sigCtx.clearRect(0, 0, sigCanvas.width, sigCanvas.height);
  for (const stroke of sigStrokes) {
    if (!stroke.length) continue;
    sigCtx.beginPath();
    sigCtx.moveTo(stroke[0].x, stroke[0].y);
    for (let i = 1; i < stroke.length; i++) drawPoint(stroke[i].x, stroke[i].y);
  }
}

function clearSigCanvas() {
  sigStrokes = []; sigCurrent = null;
  sigCtx.clearRect(0, 0, sigCanvas.width, sigCanvas.height);
  sigHint.style.display = '';
}

function encodeStrokes() {
  if (!sigStrokes.length) return '';
  const W = sigCanvas.width || 400, H = sigCanvas.height || 130;
  return sigStrokes
    .filter(s => s.length)
    .map(s => s.map(p => `${Math.round((p.x / W) * 999)},${Math.round((p.y / H) * 999)}`).join(','))
    .join('|');
}

function decodeAndDraw(code, canvas) {
  if (!code) return;
  const ctx = canvas.getContext('2d');
  const W = canvas.width, H = canvas.height;
  ctx.clearRect(0, 0, W, H);
  ctx.lineWidth = 2; ctx.lineCap = 'round'; ctx.lineJoin = 'round'; ctx.strokeStyle = '#0f172a';
  for (const stroke of code.split('|')) {
    const nums = stroke.split(',').map(Number);
    if (nums.length < 2) continue;
    ctx.beginPath();
    ctx.moveTo((nums[0] / 999) * W, (nums[1] / 999) * H);
    for (let i = 2; i + 1 < nums.length; i += 2) {
      ctx.lineTo((nums[i] / 999) * W, (nums[i + 1] / 999) * H);
      ctx.stroke();
      ctx.beginPath();
      ctx.moveTo((nums[i] / 999) * W, (nums[i + 1] / 999) * H);
    }
  }
}

// Mouse
sigCanvas.addEventListener('mousedown', e => {
  sigDrawing = true;
  const pos  = getPos(e);
  sigCurrent = [pos];
  sigCtx.beginPath(); sigCtx.moveTo(pos.x, pos.y);
  sigHint.style.display = 'none';
});
sigCanvas.addEventListener('mousemove', e => {
  if (!sigDrawing) return;
  const pos = getPos(e);
  sigCurrent.push(pos);
  drawPoint(pos.x, pos.y);
});
// FIX: escuchar mouseup en window para no perder el trazo al salir del canvas
window.addEventListener('mouseup', () => {
  if (!sigDrawing) return;
  if (sigCurrent?.length) { sigStrokes.push(sigCurrent); sigCurrent = null; }
  sigDrawing = false;
});

// Touch
sigCanvas.addEventListener('touchstart', e => {
  e.preventDefault();
  sigDrawing = true;
  const pos  = getPos(e);
  sigCurrent = [pos];
  sigCtx.beginPath(); sigCtx.moveTo(pos.x, pos.y);
  sigHint.style.display = 'none';
}, { passive: false });
sigCanvas.addEventListener('touchmove', e => {
  e.preventDefault();
  if (!sigDrawing) return;
  const pos = getPos(e);
  sigCurrent.push(pos);
  drawPoint(pos.x, pos.y);
}, { passive: false });
sigCanvas.addEventListener('touchend', () => {
  if (sigCurrent?.length) { sigStrokes.push(sigCurrent); sigCurrent = null; }
  sigDrawing = false;
});

btnClearSig.addEventListener('click', clearSigCanvas);
// FIX: debounce del resize para no redibujar en cada frame
window.addEventListener('resize', () => {
  clearTimeout(resizeTimer);
  resizeTimer = setTimeout(resizeSigCanvas, 120);
});
setTimeout(resizeSigCanvas, 50);

/* ══════════════════════════════════
   MODAL VER FIRMA
══════════════════════════════════ */
const modalFirma       = document.getElementById('modalFirma');
const modalFirmaTitulo = document.getElementById('modalFirmaTitulo');
const sigViewCanvas    = document.getElementById('sigViewCanvas');

function openFirmaModal(code, nombre) {
  modalFirmaTitulo.textContent = `Firma de ${nombre}`;
  modalFirma.classList.add('open');
  setTimeout(() => {
    sigViewCanvas.width  = sigViewCanvas.offsetWidth  || 440;
    sigViewCanvas.height = sigViewCanvas.offsetHeight || 180;
    decodeAndDraw(code, sigViewCanvas);
  }, 30);
}

document.getElementById('btnCloseModalFirma').addEventListener('click',  () => modalFirma.classList.remove('open'));
document.getElementById('btnCloseModalFirma2').addEventListener('click', () => modalFirma.classList.remove('open'));
modalFirma.addEventListener('click', e => { if (e.target === modalFirma) modalFirma.classList.remove('open'); });

/* ══════════════════════════════════
   HAMBURGER
══════════════════════════════════ */
const btnHamburger  = document.getElementById('btnHamburger');
const headerActions = document.getElementById('headerActions');
btnHamburger.addEventListener('click', () => {
  const open = headerActions.classList.toggle('open');
  btnHamburger.classList.toggle('open', open);
  btnHamburger.setAttribute('aria-expanded', open);
});
document.addEventListener('click', e => {
  if (!e.target.closest('.site-header')) {
    headerActions.classList.remove('open');
    btnHamburger.classList.remove('open');
    btnHamburger.setAttribute('aria-expanded', 'false');
  }
});

histQ.addEventListener('input', renderHistory);
qInput.addEventListener('input', searchPeople);
sedeFilter.addEventListener('change', searchPeople);
catFilter.addEventListener('change', searchPeople);
areaFilter.addEventListener('change', searchPeople);

/* ══════════════════════════════════
   AUTH + CARGA
══════════════════════════════════ */
onAuthStateChanged(auth, async user => {
  if (!user) { window.location.href = 'index.html'; return; }

  /* 1. RTDB: entregas + fecha de corte en tiempo real */
  unsubRTDB?.();
  unsubRTDB = onValue(ref(rtdb, RTDB_PATH), snap => {
    const { __meta: meta, ...rest } = snap.val() ?? {};
    entregas    = rest;
    corte       = safe(meta?.corte);
    metaCargada = true;
    aplicarCorte();
  }, err => {
    showToast('Error leyendo entregas: ' + (err.code ?? ''));
  });

  /* 2. Firestore: fichas de padres */
  try {
    const snap = await getDocs(collection(db, 'fichas'));
    const allPadres = snap.docs
      .map(doc => ({ _id: doc.id, ...doc.data() }))
      .filter(row => isMale(row) && hasChildren(row))
      .map(row => normalizePadre(row._id, row))
      .sort((a, b) => a.apellidos_nombres.localeCompare(b.apellidos_nombres, 'es'));

    // pendientes: solo activos (luego se aplica el corte)
    activos   = allPadres.filter(p => p.activo);
    // historial: todos (activos + cesados) para que el nombre siempre aparezca
    padresMap = new Map(allPadres.map(p => [p.id, p]));
    fichasCargadas = true;
    aplicarCorte();
  } catch (err) {
    console.error('Error Firestore:', err);
    showToast('Error cargando fichas: ' + (err.code ?? err.message));
  }
});
