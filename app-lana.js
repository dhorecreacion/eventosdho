import { auth, rtdb } from './firebase-config.js';
import { onAuthStateChanged }       from 'https://www.gstatic.com/firebasejs/10.12.2/firebase-auth.js';
import { ref, onValue, set, remove, update } from 'https://www.gstatic.com/firebasejs/10.12.2/firebase-database.js';

const RTDB_PATH     = 'eventos/entregachompas'; // entregas; aislado por evento, clave = DNI
const PERSONAS_PATH = `${RTDB_PATH}/personas`;  // roster cargado desde Excel; clave = DNI

/* ══════════════════════════════════
   HELPERS
══════════════════════════════════ */
const safe = s => String(s ?? '').trim();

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
   ROSTER (dni, nombre, talla, tipo)
══════════════════════════════════ */
function normalizePerson(dni, data) {
  return {
    id:                dni,
    dni:               safe(data?.dni ?? dni),
    apellidos_nombres: safe(data?.nombre ?? ''),
    tallaCasaca:       safe(data?.talla  ?? ''),
    tipo:              safe(data?.tipo   ?? ''),
  };
}

/* ══════════════════════════════════
   ESTADO
══════════════════════════════════ */
let people    = [];
let peopleMap = new Map();
let entregas  = {};
let selected  = null;
let toastTimer;
let unsubRTDB     = null;
let unsubPersonas = null;

/* ══════════════════════════════════
   REFS DOM
══════════════════════════════════ */
const peopleMeta    = document.getElementById('peopleMeta');
const delMeta       = document.getElementById('delMeta');
const qInput        = document.getElementById('q');
const tipoFilter    = document.getElementById('tipoFilter');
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

/* ══════════════════════════════════
   TOAST
══════════════════════════════════ */
function showToast(msg, ms = 2800) {
  toast.textContent   = msg;
  toast.style.display = 'block';
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => { toast.style.display = 'none'; }, ms);
}

/* ══════════════════════════════════
   FILTROS UI
══════════════════════════════════ */
function isDelivered(dni) { return !!entregas?.[dni]?.entregado; }

function populateFilter(sel, values, placeholder) {
  const prev = sel.value;
  sel.innerHTML = `<option value="">${placeholder}</option>` +
    [...new Set(values.filter(Boolean))].sort()
      .map(v => `<option value="${escHtml(v)}">${escHtml(v)}</option>`).join('');
  if (prev) sel.value = prev;
}

function applyFilters() {
  const qq   = qInput.value.trim().toLowerCase();
  const tipo = tipoFilter.value;

  return people
    .filter(p => !isDelivered(p.dni))
    .filter(p => !tipo || p.tipo === tipo)
    .filter(p => !qq   || `${p.dni} ${p.apellidos_nombres}`.toLowerCase().includes(qq));
}

/* ══════════════════════════════════
   META
══════════════════════════════════ */
function refreshMeta() {
  const pendientes = people.filter(p => !isDelivered(p.dni)).length;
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
        <span>
          Talla: ${escHtml(p.tallaCasaca || '—')} · Tipo: ${escHtml(p.tipo || '—')}
        </span>
      </div>
      <div style="display:flex; gap:10px; align-items:center">
        <span class="mono">${escHtml(p.dni)}</span>
        <button class="btn ok" data-pick="${idx}">Elegir</button>
      </div>
    </div>`).join('');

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
  selectedHint.textContent   = 'Selecciona una persona de la lista.';
}

function setSelected(p) {
  selected = p ?? null;
  if (!selected) { closeModalConfirm(); return; }
  selectedPill.style.display = 'flex';
  selectedHint.textContent   = 'Confirma la entrega y recoge la firma.';
  selectedPill.innerHTML = `
    <span class="chip">DNI</span>    <b>${escHtml(selected.dni)}</b>
    <span class="chip">NOMBRE</span> <b>${escHtml(selected.apellidos_nombres)}</b>
    <span class="chip">TALLA</span>  <b>${escHtml(selected.tallaCasaca || '—')}</b>
    <span class="chip">TIPO</span>   <b>${escHtml(selected.tipo || '—')}</b>
  `;
  openModalConfirm();
}

btnConfirm.addEventListener('click', async () => {
  if (btnConfirm.disabled) return;
  if (!selected)           return showToast('Selecciona una persona.');
  if (!sigStrokes.length)  return showToast('La firma es obligatoria.');

  btnConfirm.disabled    = true;
  const oldText          = btnConfirm.textContent;
  btnConfirm.textContent = 'Confirmando...';

  try {
    const firma = encodeStrokes() || null;
    await set(ref(rtdb, `${RTDB_PATH}/${selected.dni}`), {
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
  const term = histQ.value.trim().toLowerCase();

  const rows = Object.entries(entregas)
    .filter(([, e]) => e?.entregado)
    .map(([id, e]) => ({ id, ...e }))
    .sort((a, b) => new Date(b.timestamp) - new Date(a.timestamp))
    .filter(e => !term ||
      e.id.includes(term) ||
      (peopleMap.get(e.id)?.apellidos_nombres ?? '').toLowerCase().includes(term)
    );

  // e.id = DNI (clave RTDB); peopleMap también está indexado por DNI → coinciden
  hist.innerHTML = rows.map(e => {
    const p = peopleMap.get(e.id);
    return `
      <tr>
        <td class="mono">${escHtml(fmtFecha(e.timestamp))}</td>
        <td class="mono">${escHtml(p?.dni ?? e.id)}</td>
        <td>${escHtml(p?.apellidos_nombres ?? '—')}</td>
        <td class="mono">${escHtml(p?.tallaCasaca ?? '—')}</td>
        <td>${escHtml(p?.tipo ?? '—')}</td>
        <td style="white-space:nowrap; display:flex; gap:4px">
          <button class="btn" data-firma="${escHtml(e.id)}" title="Ver firma">✍</button>
          <button class="btn danger" data-undo="${escHtml(e.id)}">Revertir</button>
        </td>
      </tr>`;
  }).join('');

  hist.querySelectorAll('[data-firma]').forEach(b => {
    b.addEventListener('click', () => {
      const dni    = b.dataset.firma;
      const p      = peopleMap.get(dni);
      const nombre = p?.apellidos_nombres ?? dni;
      openFirmaModal(entregas[dni]?.firma ?? null, nombre);
    });
  });

  hist.querySelectorAll('[data-undo]').forEach(b => {
    b.addEventListener('click', async () => {
      const p = peopleMap.get(b.dataset.undo);
      const quien = p ? p.apellidos_nombres : `DNI ${b.dataset.undo}`;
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

function render() {
  searchPeople();
  renderHistory();
}

/* ══════════════════════════════════
   CARGAR EXCEL (dni, nombre, talla, tipo)
══════════════════════════════════ */
function pickField(row, ...keys) {
  const entry = Object.entries(row).find(([k]) => keys.includes(k.trim().toLowerCase()));
  return safe(entry?.[1]);
}

const fileExcel = document.getElementById('fileExcel');

document.getElementById('btnExportXlsx').addEventListener('click', () => fileExcel.click());

fileExcel.addEventListener('change', async () => {
  const file = fileExcel.files[0];
  fileExcel.value = '';
  if (!file) return;
  if (typeof XLSX === 'undefined') { showToast('La librería Excel no cargó. Recarga la página.'); return; }

  try {
    const buf  = await file.arrayBuffer();
    const wb   = XLSX.read(buf, { type: 'array' });
    const ws   = wb.Sheets[wb.SheetNames[0]];
    const rows = XLSX.utils.sheet_to_json(ws, { defval: '' });

    const updates = {};
    for (const row of rows) {
      const dni = pickField(row, 'dni');
      if (!dni) continue;
      updates[dni] = {
        nombre: pickField(row, 'nombre', 'nombres'),
        talla:  pickField(row, 'talla'),
        tipo:   pickField(row, 'tipo'),
      };
    }

    const total = Object.keys(updates).length;
    if (!total) { showToast('El archivo no tiene filas válidas (falta columna "dni").'); return; }

    await update(ref(rtdb, PERSONAS_PATH), updates);
    showToast(`✓ ${total} registro${total !== 1 ? 's' : ''} cargado${total !== 1 ? 's' : ''}.`);
  } catch (err) {
    console.error(err);
    showToast('Error al leer el Excel: ' + (err.message ?? err.code));
  }
});

/* ══════════════════════════════════
   REPORTE EXCEL (entregados / pendientes)
══════════════════════════════════ */
function buildSheet(header, rows, widths) {
  const ws = XLSX.utils.aoa_to_sheet([header, ...rows]);
  ws['!cols'] = widths.map(wch => ({ wch }));
  return ws;
}

document.getElementById('btnReporte').addEventListener('click', () => {
  if (typeof XLSX === 'undefined') { showToast('La librería Excel no cargó. Recarga la página.'); return; }
  if (!people.length && !Object.keys(entregas).length) { showToast('No hay datos para exportar.'); return; }

  // Entregados: se parte de las entregas para incluir también DNIs que ya no estén en el roster
  const entregados = Object.entries(entregas)
    .filter(([, e]) => e?.entregado)
    .sort(([, a], [, b]) => new Date(a.timestamp) - new Date(b.timestamp))
    .map(([dni, e], i) => {
      const p = peopleMap.get(dni);
      return [i + 1, p?.dni ?? dni, p?.apellidos_nombres ?? '', p?.tallaCasaca ?? '', p?.tipo ?? '', fmtFecha(e.timestamp)];
    });

  const pendientes = people
    .filter(p => !isDelivered(p.dni))
    .map((p, i) => [i + 1, p.dni, p.apellidos_nombres, p.tallaCasaca, p.tipo]);

  // Resumen por tipo
  const tipos = [...new Set(people.map(p => p.tipo || '(sin tipo)'))].sort();
  const resumen = tipos.map(t => {
    const grupo = people.filter(p => (p.tipo || '(sin tipo)') === t);
    const ent   = grupo.filter(p => isDelivered(p.dni)).length;
    return [t, grupo.length, ent, grupo.length - ent];
  });
  const entRoster = people.filter(p => isDelivered(p.dni)).length;
  resumen.push(['TOTAL', people.length, entRoster, people.length - entRoster]);

  const wb = XLSX.utils.book_new();
  XLSX.utils.book_append_sheet(wb,
    buildSheet(['Tipo', 'Total', 'Entregados', 'Pendientes'], resumen, [22, 10, 12, 12]), 'Resumen');
  XLSX.utils.book_append_sheet(wb,
    buildSheet(['N°', 'DNI', 'Apellidos y nombres', 'Talla', 'Tipo', 'Fecha de entrega'], entregados, [6, 12, 40, 8, 18, 22]), 'Entregados');
  XLSX.utils.book_append_sheet(wb,
    buildSheet(['N°', 'DNI', 'Apellidos y nombres', 'Talla', 'Tipo'], pendientes, [6, 12, 40, 8, 18]), 'Pendientes');

  const d     = new Date();
  const fecha = `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
  XLSX.writeFile(wb, `reporte-lana-${fecha}.xlsx`);
  showToast(`Reporte descargado: ${entregados.length} entregados, ${pendientes.length} pendientes.`);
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

sigCtx.lineWidth = 2; sigCtx.lineCap = 'round';
sigCtx.lineJoin  = 'round'; sigCtx.strokeStyle = '#0f172a';

let sigStrokes = [], sigCurrent = null, sigDrawing = false, resizeTimer;

function resizeSigCanvas() {
  sigCanvas.width  = sigCanvas.offsetWidth  || 400;
  sigCanvas.height = sigCanvas.offsetHeight || 130;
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
  sigCtx.lineTo(x, y); sigCtx.stroke();
  sigCtx.beginPath(); sigCtx.moveTo(x, y);
}

function redrawSig() {
  sigCtx.clearRect(0, 0, sigCanvas.width, sigCanvas.height);
  for (const stroke of sigStrokes) {
    if (!stroke.length) continue;
    sigCtx.beginPath(); sigCtx.moveTo(stroke[0].x, stroke[0].y);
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
  return sigStrokes.filter(s => s.length)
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
    ctx.beginPath(); ctx.moveTo((nums[0] / 999) * W, (nums[1] / 999) * H);
    for (let i = 2; i + 1 < nums.length; i += 2) {
      ctx.lineTo((nums[i] / 999) * W, (nums[i + 1] / 999) * H);
      ctx.stroke(); ctx.beginPath();
      ctx.moveTo((nums[i] / 999) * W, (nums[i + 1] / 999) * H);
    }
  }
}

sigCanvas.addEventListener('mousedown', e => {
  sigDrawing = true; const pos = getPos(e);
  sigCurrent = [pos]; sigCtx.beginPath(); sigCtx.moveTo(pos.x, pos.y);
  sigHint.style.display = 'none';
});
sigCanvas.addEventListener('mousemove', e => {
  if (!sigDrawing) return; const pos = getPos(e);
  sigCurrent.push(pos); drawPoint(pos.x, pos.y);
});
window.addEventListener('mouseup', () => {
  if (!sigDrawing) return;
  if (sigCurrent?.length) { sigStrokes.push(sigCurrent); sigCurrent = null; }
  sigDrawing = false;
});
sigCanvas.addEventListener('touchstart', e => {
  e.preventDefault(); sigDrawing = true; const pos = getPos(e);
  sigCurrent = [pos]; sigCtx.beginPath(); sigCtx.moveTo(pos.x, pos.y);
  sigHint.style.display = 'none';
}, { passive: false });
sigCanvas.addEventListener('touchmove', e => {
  e.preventDefault(); if (!sigDrawing) return; const pos = getPos(e);
  sigCurrent.push(pos); drawPoint(pos.x, pos.y);
}, { passive: false });
sigCanvas.addEventListener('touchend', () => {
  if (sigCurrent?.length) { sigStrokes.push(sigCurrent); sigCurrent = null; }
  sigDrawing = false;
});
btnClearSig.addEventListener('click', clearSigCanvas);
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
tipoFilter.addEventListener('change', searchPeople);

/* ══════════════════════════════════
   AUTH + CARGA
══════════════════════════════════ */
onAuthStateChanged(auth, user => {
  if (!user) { window.location.href = 'index.html'; return; }

  /* 1. RTDB: roster (dni, nombre, talla, tipo), cargado por Excel, en tiempo real */
  unsubPersonas?.();
  unsubPersonas = onValue(ref(rtdb, PERSONAS_PATH), snap => {
    const raw = snap.val() ?? {};
    const allPeople = Object.entries(raw)
      .map(([dni, data]) => normalizePerson(dni, data))
      .sort((a, b) => a.apellidos_nombres.localeCompare(b.apellidos_nombres, 'es'));

    people    = allPeople;
    peopleMap = new Map(allPeople.map(p => [p.dni, p]));

    // publica el total elegible para que parrilla.html muestre el progreso real
    update(ref(rtdb, `${RTDB_PATH}/__meta`), { total: people.length }).catch(() => {});

    populateFilter(tipoFilter, people.map(p => p.tipo), 'Todos los tipos');
    render();
  }, err => {
    showToast('Error leyendo roster: ' + (err.code ?? ''));
  });

  /* 2. RTDB: entregas en tiempo real */
  unsubRTDB?.();
  unsubRTDB = onValue(ref(rtdb, RTDB_PATH), snap => {
    const { __meta: _, personas: __, ...rest } = snap.val() ?? {};
    entregas = rest;
    render();
  }, err => {
    showToast('Error leyendo entregas: ' + (err.code ?? ''));
  });
});
