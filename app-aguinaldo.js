import { auth, db, rtdb } from './firebase-config.js';
import { onAuthStateChanged }       from 'https://www.gstatic.com/firebasejs/10.12.2/firebase-auth.js';
import { collection, getDocs }      from 'https://www.gstatic.com/firebasejs/10.12.2/firebase-firestore.js';
import { ref, onValue, set, remove, update, runTransaction } from 'https://www.gstatic.com/firebasejs/10.12.2/firebase-database.js';

const RTDB_PATH = 'eventos/aguinaldo';   // aislado por evento; clave = DNI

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

/* ══════════════════════════════════
   FILTRO FIRESTORE
══════════════════════════════════ */
function isActive(r) {
  if (r?.meta && Object.prototype.hasOwnProperty.call(r.meta, 'activo')) return r.meta.activo === true;
  return true;
}

function normalizePerson(docId, data) {
  const p = data?.personal ?? {};
  const l = data?.laboral  ?? {};
  const apellidos = safe(p.apellidos ?? '');
  const nombres   = safe(p.nombres   ?? '');
  return {
    id:                docId,
    dni:               safe(p.doc ?? p.dni ?? p.documento ?? docId),
    apellidos_nombres: apellidos && nombres ? `${apellidos}, ${nombres}` : apellidos || nombres,
    sede:              safe(l.sede         ?? data?.sede      ?? ''),
    categoria:         safe(l.categoria    ?? data?.categoria ?? ''),
    area:              safe(l.area         ?? data?.area      ?? ''),
    registro:          toDateSafe(data?.createdAt),   // fecha de registro en ficha social
    activo:           isActive(data),   // para filtrar pendientes sin perder el dato en historial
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
let unsubRTDB = null;

let activos        = [];     // fichas activas, sin aplicar corte
let corte          = '';     // 'YYYY-MM-DD' guardado en RTDB __meta/corte
/* Lotes de tarjetas: correlativo DESCENDENTE desde `desde` hasta `hasta` (ambos incluidos).
   El último número entregado de cada lote se guarda en RTDB __meta/tarjetas/<lote>. */
const LOTES = {
  lima:    { nombre: 'Lima',          desde: 99229698, hasta: 99229646 },
  general: { nombre: 'Demás sedes',   desde: 99230097, hasta: 99229699 },
};
/* estado por lote en RTDB __meta/tarjetas/<lote> = { ultima: n, liberadas: { "t<n>": true } }
   - ultima:    último número tomado del correlativo
   - liberadas: tarjetas devueltas al revertir; se reasignan antes de seguir el correlativo */
let ultimasTarjetas = {};

/* DNIs exonerados de tarjeta: RTDB __meta/exonerados = { "<dni>": true } */
let exonerados = new Set();
function esExonerado(p) { return exonerados.has(safe(p?.dni)); }

function estadoLote(raw) {
  if (raw == null) return { ultima: null, liberadas: {} };
  if (typeof raw === 'number') return { ultima: raw, liberadas: {} };
  return { ultima: raw.ultima ?? null, liberadas: raw.liberadas ?? {} };
}

/* devuelta más antigua primero (número más alto, porque el correlativo baja) */
function primeraLiberada(est) {
  // claves con prefijo 't' para que RTDB nunca las convierta en array
  const nums = Object.keys(est.liberadas).map(k => Number(String(k).replace(/^t/, ''))).filter(Number.isFinite);
  return nums.length ? Math.max(...nums) : null;
}

function loteDe(p) {
  return safe(p?.sede).toLowerCase() === 'lima' ? 'lima' : 'general';
}

function siguienteDe(lote, ultima) {
  const L = LOTES[lote];
  const sig = ultima == null ? L.desde : Number(ultima) - 1;
  return sig < L.hasta ? null : sig;              // null = lote agotado
}

/* próxima tarjeta que se asignaría en el lote (devuelta o del correlativo) */
function proximaDe(lote) {
  const est = estadoLote(ultimasTarjetas[lote]);
  return primeraLiberada(est) ?? siguienteDe(lote, est.ultima);
}

function restantesDe(lote) {
  const est = estadoLote(ultimasTarjetas[lote]);
  const sig = siguienteDe(lote, est.ultima);
  const enCorrelativo = sig == null ? 0 : sig - LOTES[lote].hasta + 1;
  return enCorrelativo + Object.keys(est.liberadas).length;
}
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
const resumenFiltro = document.getElementById('resumenFiltro');
const nextTarjeta   = document.getElementById('nextTarjeta');
const modalTarjeta  = document.getElementById('modalTarjeta');
const tarjetaNumero = document.getElementById('tarjetaNumero');
const tarjetaNombre = document.getElementById('tarjetaNombre');
const corteFecha    = document.getElementById('corteFecha');
const btnQuitarCorte = document.getElementById('btnQuitarCorte');
const corteInfo     = document.getElementById('corteInfo');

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

/* personas (entregadas o no) que cumplen búsqueda + sede + categoría + área */
function filtrados() {
  const qq   = qInput.value.toLowerCase();
  const sede = sedeFilter.value;
  const cat  = catFilter.value;
  const area = areaFilter.value;

  return people
    .filter(p => !sede || p.sede      === sede)
    .filter(p => !cat  || p.categoria === cat)
    .filter(p => !area || p.area      === area)
    .filter(p => !qq   || `${p.dni} ${p.apellidos_nombres}`.toLowerCase().includes(qq));
}

function applyFilters() {
  return filtrados().filter(p => !isDelivered(p.dni));
}

/* resumen de cantidades del filtro activo */
function renderResumenFiltro() {
  const grupo      = filtrados();
  const entregados = grupo.filter(p => isDelivered(p.dni)).length;
  const pendientes = grupo.length - entregados;
  const hayFiltro  = !!(qInput.value.trim() || sedeFilter.value || catFilter.value || areaFilter.value);
  const etiqueta   = hayFiltro
    ? [sedeFilter.value, catFilter.value, areaFilter.value].filter(Boolean).join(' · ') || 'Búsqueda'
    : 'Todos';
  resumenFiltro.innerHTML = `
    <span>${escHtml(etiqueta)}:</span>
    <span class="chip">Total ${grupo.length}</span>
    <span class="chip" style="color:var(--ok, #16a34a)">Entregados ${entregados}</span>
    <span class="chip" style="color:var(--danger)">Pendientes ${pendientes}</span>
    ${exonerados.size ? `<span class="chip">Exonerados ${grupo.filter(esExonerado).length}</span>` : ''}
    <span style="margin-left:auto;">Tarjetas disponibles:</span>
    <span class="chip">${LOTES.general.nombre} ${restantesDe('general')}</span>
    <span class="chip">${LOTES.lima.nombre} ${restantesDe('lima')}</span>`;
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
  renderResumenFiltro();

  if (!arr.length) {
    results.innerHTML = '<p style="text-align:center;padding:20px;color:var(--muted);font-size:0.85rem">Sin resultados.</p>';
    refreshMeta();
    return;
  }

  results.innerHTML = arr.map((p, idx) => `
    <div class="rowitem">
      <div class="who">
        <strong>${escHtml(p.apellidos_nombres || '(sin nombre)')}
          ${esExonerado(p) ? '<span class="chip" style="color:var(--danger); margin-left:6px;">Sin tarjeta</span>' : ''}
        </strong>
        <span>
          ${escHtml(p.categoria || '—')} · Sede: ${escHtml(p.sede || '—')} · Área: ${escHtml(p.area || '—')}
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
    <span class="chip">DNI</span>       <b>${escHtml(selected.dni)}</b>
    <span class="chip">NOMBRE</span>    <b>${escHtml(selected.apellidos_nombres)}</b>
    <span class="chip">CATEGORÍA</span> <b>${escHtml(selected.categoria || '—')}</b>
    <span class="chip">SEDE</span>      <b>${escHtml(selected.sede || '—')}</b>
    <span class="chip">ÁREA</span>      <b>${escHtml(selected.area || '—')}</b>
  `;
  pintarSiguienteTarjeta();
  openModalConfirm();
}

function pintarSiguienteTarjeta() {
  if (!selected) { nextTarjeta.textContent = '—'; return; }
  if (esExonerado(selected)) { nextTarjeta.textContent = 'Exonerado — sin tarjeta'; return; }
  const lote = loteDe(selected);
  const sig  = proximaDe(lote);
  nextTarjeta.textContent = sig == null
    ? `Lote ${LOTES[lote].nombre} agotado`
    : `${sig}  (${LOTES[lote].nombre}, quedan ${restantesDe(lote)})`;
}

/* Reserva el siguiente correlativo del lote de forma atómica (varios equipos a la vez no repiten número) */
async function reservarTarjeta(lote) {
  let tomada = null;
  const res = await runTransaction(ref(rtdb, `${RTDB_PATH}/__meta/tarjetas/${lote}`), raw => {
    const est = estadoLote(raw);
    const liberada = primeraLiberada(est);
    if (liberada != null) {                        // primero se reusan las devueltas
      delete est.liberadas[`t${liberada}`];
      tomada = liberada;
    } else {
      const sig = siguienteDe(lote, est.ultima);
      if (sig == null) return;                     // undefined = abortar (lote agotado)
      est.ultima = sig;
      tomada = sig;
    }
    return { ultima: est.ultima, liberadas: est.liberadas };
  });
  if (!res.committed || tomada == null) throw new Error(`Se acabaron las tarjetas del lote ${LOTES[lote].nombre}.`);
  return tomada;
}

/* devuelve una tarjeta al lote para reasignarla */
async function liberarTarjeta(lote, numero) {
  await runTransaction(ref(rtdb, `${RTDB_PATH}/__meta/tarjetas/${lote}`), raw => {
    const est = estadoLote(raw);
    est.liberadas[`t${numero}`] = true;
    return { ultima: est.ultima, liberadas: est.liberadas };
  });
}

function mostrarTarjeta(numero, nombre) {
  tarjetaNumero.textContent = numero;
  tarjetaNombre.textContent = nombre;
  modalTarjeta.classList.add('open');
}
/* ══════════════════════════════════
   EXONERADOS DE TARJETA
══════════════════════════════════ */
const modalExonerados = document.getElementById('modalExonerados');
const txtExonerados   = document.getElementById('txtExonerados');
const exoneradosInfo  = document.getElementById('exoneradosInfo');

function parseDnis(texto) {
  return [...new Set(texto.split(/[\s,;]+/)
    .map(s => s.trim())
    .filter(s => /^[0-9A-Za-z]+$/.test(s))
    .map(s => /^\d{7}$/.test(s) ? '0' + s : s))];   // Excel suele quitar el 0 inicial del DNI
}

function infoExonerados() {
  const dnis = parseDnis(txtExonerados.value);
  const sinFicha = dnis.filter(d => !peopleMap.has(d)).length;
  exoneradosInfo.textContent = `${dnis.length} DNI${dnis.length !== 1 ? 's' : ''}` +
    (sinFicha ? ` · ${sinFicha} no coincide${sinFicha !== 1 ? 'n' : ''} con ninguna ficha` : '');
}

document.getElementById('btnExonerados').addEventListener('click', () => {
  txtExonerados.value = [...exonerados].sort().join('\n');
  infoExonerados();
  modalExonerados.classList.add('open');
});
txtExonerados.addEventListener('input', infoExonerados);
const cerrarExonerados = () => modalExonerados.classList.remove('open');
document.getElementById('btnCerrarExonerados').addEventListener('click', cerrarExonerados);
document.getElementById('btnCancelarExonerados').addEventListener('click', cerrarExonerados);

document.getElementById('btnGuardarExonerados').addEventListener('click', async () => {
  const dnis = parseDnis(txtExonerados.value);
  const conTarjeta = dnis.filter(d => entregas[d]?.entregado && entregas[d]?.tarjeta != null);
  if (conTarjeta.length && !confirm(
    `${conTarjeta.length} de estos DNIs ya recibieron tarjeta (${conTarjeta.slice(0, 5).join(', ')}${conTarjeta.length > 5 ? '…' : ''}).\n` +
    `Su entrega no cambia; la exoneración aplica solo a futuras entregas. ¿Guardar igual?`)) return;
  try {
    await set(ref(rtdb, `${RTDB_PATH}/__meta/exonerados`),
      dnis.length ? Object.fromEntries(dnis.map(d => [d, true])) : null);
    cerrarExonerados();
    showToast(`Lista guardada: ${dnis.length} exonerado${dnis.length !== 1 ? 's' : ''}.`);
  } catch (err) {
    showToast('Error guardando exonerados: ' + (err.code ?? err.message));
  }
});

document.getElementById('btnCerrarTarjeta').addEventListener('click', () => modalTarjeta.classList.remove('open'));

btnConfirm.addEventListener('click', async () => {
  if (btnConfirm.disabled) return;
  if (!selected)           return showToast('Selecciona una persona.');
  if (!sigStrokes.length)  return showToast('La firma es obligatoria.');
  if (isDelivered(selected.dni)) {
    closeModalConfirm();
    return showToast('Esta persona ya recibió su tarjeta.');
  }

  btnConfirm.disabled    = true;
  const oldText          = btnConfirm.textContent;
  btnConfirm.textContent = 'Confirmando...';

  try {
    const firma   = encodeStrokes() || null;
    const nombre  = selected.apellidos_nombres;
    if (esExonerado(selected)) {
      await set(ref(rtdb, `${RTDB_PATH}/${selected.dni}`), {
        entregado: true,
        timestamp: new Date().toISOString(),
        firma:     firma,
        exonerado: true,                       // sin tarjeta: no consume correlativo
      });
      closeModalConfirm();
      showToast('Entrega confirmada (exonerado, sin tarjeta) ✅');
      return;
    }
    const lote    = loteDe(selected);
    const tarjeta = await reservarTarjeta(lote);
    await set(ref(rtdb, `${RTDB_PATH}/${selected.dni}`), {
      entregado: true,
      timestamp: new Date().toISOString(),
      firma:     firma,
      tarjeta:   tarjeta,
      lote:      lote,
    });
    closeModalConfirm();
    mostrarTarjeta(tarjeta, nombre);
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
      String(e.tarjeta ?? '') === term ||
      (peopleMap.get(e.id)?.apellidos_nombres ?? '').toLowerCase().includes(term)
    );

  // e.id = DNI (clave RTDB); peopleMap también está indexado por DNI → coinciden
  hist.innerHTML = rows.map(e => {
    const p = peopleMap.get(e.id);
    return `
      <tr>
        <td class="mono"><b>${e.exonerado ? 'Exonerado' : escHtml(e.tarjeta ?? '—')}</b></td>
        <td class="mono">${escHtml(fmtFecha(e.timestamp))}</td>
        <td class="mono">${escHtml(p?.dni ?? e.id)}</td>
        <td>${escHtml(p?.apellidos_nombres ?? '—')}</td>
        <td>${escHtml(p?.categoria  ?? '—')}</td>
        <td>${escHtml(p?.sede       ?? '—')}</td>
        <td>${escHtml(p?.area       ?? '—')}</td>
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
      const entrega  = entregas[b.dataset.undo];
      const nTarjeta = entrega?.tarjeta;
      if (!confirm(`¿Revertir entrega de ${quien}?`)) return;

      let devuelta = false;
      if (nTarjeta != null) {
        devuelta = confirm(
          `¿Devolvieron físicamente la tarjeta N° ${nTarjeta}?\n\n` +
          `Aceptar = SÍ, la tarjeta vuelve a estar disponible y se asignará a la siguiente persona.\n` +
          `Cancelar = NO, la tarjeta queda anulada y no se volverá a usar.`
        );
      }

      try {
        // primero se quita la entrega; recién después se libera la tarjeta (nunca dos personas con el mismo número)
        await remove(ref(rtdb, `${RTDB_PATH}/${b.dataset.undo}`));
        if (devuelta) {
          const lote = entrega.lote ?? loteDe(p);
          await liberarTarjeta(lote, nTarjeta);
          showToast(`Revertido. La tarjeta N° ${nTarjeta} vuelve a estar disponible.`);
        } else {
          showToast(nTarjeta != null ? `Revertido. La tarjeta N° ${nTarjeta} quedó anulada.` : 'Revertido a pendiente.');
        }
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
   FECHA DE CORTE (createdAt de la ficha)
══════════════════════════════════ */
function aplicarCorte() {
  const limite = corte ? finDelDia(corte) : null;
  // fichas sin createdAt se consideran antiguas → siempre entran
  people = limite ? activos.filter(p => !p.registro || p.registro <= limite) : activos;

  corteFecha.value             = corte;
  btnQuitarCorte.style.display = corte ? '' : 'none';
  const ocultas = activos.length - people.length;
  corteInfo.textContent = corte
    ? `${ocultas} ficha${ocultas !== 1 ? 's' : ''} registrada${ocultas !== 1 ? 's' : ''} después del ${fmtDia(limite)} no se muestra${ocultas !== 1 ? 'n' : ''}.`
    : '';

  // publica el total elegible para la parrilla solo cuando se conocen fichas y corte
  if (fichasCargadas && metaCargada && people.length !== lastTotal) {
    lastTotal = people.length;
    update(ref(rtdb, `${RTDB_PATH}/__meta`), { total: people.length }).catch(() => {});
  }

  populateFilter(sedeFilter, people.map(p => p.sede),      'Todas las sedes');
  populateFilter(catFilter,  people.map(p => p.categoria), 'Todas las categorías');
  populateFilter(areaFilter, people.map(p => p.area),      'Todas las áreas');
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
  if (!people.length)              { showToast('No hay datos para exportar.'); return; }

  const consolidado = people.map(p => {
    const e = entregas[p.dni];
    return {
      'N° Tarjeta':          e?.entregado
                               ? (e.exonerado ? 'EXONERADO' : (e.tarjeta ?? ''))
                               : (esExonerado(p) ? 'EXONERADO' : ''),
      'DNI':                 p.dni,
      'Apellidos y Nombres': p.apellidos_nombres,
      'Categoría':           p.categoria,
      'Sede':                p.sede,
      'Área':                p.area,
      'F. Registro':         fmtDia(p.registro),
      'Estado':             e?.entregado ? 'ENTREGADO' : 'PENDIENTE',
      'Fecha entrega':       e?.entregado && e.timestamp ? fmtFecha(e.timestamp) : '',
    };
  }).sort((a, b) => {
    if (a['Estado'] !== b['Estado']) return a['Estado'] === 'ENTREGADO' ? -1 : 1;
    // entregados en orden de entrega (correlativo descendente); pendientes por nombre
    if (a['Estado'] === 'ENTREGADO' && a['N° Tarjeta'] !== b['N° Tarjeta']) {
      return (Number(b['N° Tarjeta']) || 0) - (Number(a['N° Tarjeta']) || 0);
    }
    return a['Apellidos y Nombres'].localeCompare(b['Apellidos y Nombres'], 'es');
  });

  const ws = XLSX.utils.json_to_sheet(consolidado);
  ws['!cols'] = [
    { wch: 10 }, { wch: 12 }, { wch: 36 }, { wch: 16 }, { wch: 14 },
    { wch: 22 }, { wch: 12 }, { wch: 12 }, { wch: 20 },
  ];
  const wb = XLSX.utils.book_new();
  XLSX.utils.book_append_sheet(wb, ws, 'Consolidado');
  XLSX.writeFile(wb, `Aguinaldo_${new Date().toISOString().slice(0, 10)}.xlsx`);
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
    ultimasTarjetas = meta?.tarjetas ?? {};
    exonerados      = new Set(Object.keys(meta?.exonerados ?? {}));
    pintarSiguienteTarjeta();
    metaCargada = true;
    aplicarCorte();
  }, err => {
    showToast('Error leyendo entregas: ' + (err.code ?? ''));
  });

  /* 2. Firestore: todas las fichas, siempre fresco (F5 = datos actualizados) */
  try {
    const snap = await getDocs(collection(db, 'fichas'));
    const allPeople = snap.docs
      .map(doc => ({ _id: doc.id, ...doc.data() }))
      .map(row => normalizePerson(row._id, row))
      .sort((a, b) => a.apellidos_nombres.localeCompare(b.apellidos_nombres, 'es'));

    // pendientes: solo activos (luego se aplica el corte)
    activos   = allPeople.filter(p => p.activo);
    // historial: todos (activos + cesados) para que el nombre siempre aparezca
    peopleMap = new Map(allPeople.map(p => [p.dni, p]));
    fichasCargadas = true;
    aplicarCorte();
  } catch (err) {
    console.error('Error Firestore:', err);
    showToast('Error cargando fichas: ' + (err.code ?? err.message));
  }
});
