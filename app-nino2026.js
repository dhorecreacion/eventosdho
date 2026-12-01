import { auth, rtdb } from './firebase-config.js';
import { onAuthStateChanged } from 'https://www.gstatic.com/firebasejs/10.12.2/firebase-auth.js';
import { ref, onValue, set, remove, update, runTransaction } from 'https://www.gstatic.com/firebasejs/10.12.2/firebase-database.js';

/* ══════════════════════════════════════════════════════════════════
   NIÑO 2026 — NO usa ficha social.
   - Lista propia cargada desde Excel (una fila por HIJO) → RTDB personas/<dniPadre>
       { nombre, genero, sede, categoria, area, departamento,
         hijos: { <hijoKey>: { nombres, apellidos, nacimiento, edad, genero, tipo } } }
   - Una entrega (y una tarjeta) por HIJO → RTDB <dniPadre>__<hijoKey>
       { entregado, timestamp, firma, dni, hijo, hijoNombre, tarjeta?, lote?, exonerado? }
══════════════════════════════════════════════════════════════════ */
const RTDB_PATH     = 'eventos/nino2026';
const PERSONAS_PATH = `${RTDB_PATH}/personas`;
const SEP           = '__';   // separador dniPadre__hijoKey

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

const sinTildes = s => safe(s).toLowerCase().normalize('NFD').replace(/[̀-ͯ]/g, '');

/* encabezado de Excel → clave comparable: "Género padre/madre" → "genero padre/madre" */
const normHeader = s => sinTildes(s).replace(/\s*\/\s*/g, '/').replace(/[_\s]+/g, ' ').trim();

/* clave RTDB del hijo a partir de su nombre (estable entre re-cargas del Excel) */
const slug = s => sinTildes(s).replace(/[^a-z0-9]+/g, '_').replace(/^_+|_+$/g, '') || 'hijo';

function normDni(v) {
  let d = safe(v).replace(/\s+/g, '');
  if (/^\d{7}$/.test(d)) d = '0' + d;          // Excel suele quitar el 0 inicial
  return /^[0-9A-Za-z]+$/.test(d) ? d : '';
}

/* ══════════════════════════════════
   LISTA (padres con sus hijos)
══════════════════════════════════ */
function normalizePadre(dni, data) {
  const hijos = Object.entries(data?.hijos ?? {}).map(([key, h]) => ({
    key,
    id:         `${dni}${SEP}${key}`,
    nombres:    safe(h?.nombres),
    apellidos:  safe(h?.apellidos),
    nombre:     [safe(h?.nombres), safe(h?.apellidos)].filter(Boolean).join(' '),
    nacimiento: safe(h?.nacimiento),
    edad:       safe(h?.edad),
    genero:     safe(h?.genero),
    tipo:       safe(h?.tipo),
  })).sort((a, b) => a.nombre.localeCompare(b.nombre, 'es'));

  return {
    dni,
    apellidos_nombres: safe(data?.nombre),
    genero:       safe(data?.genero),
    sede:         safe(data?.sede),
    categoria:    safe(data?.categoria),
    area:         safe(data?.area),
    departamento: safe(data?.departamento),
    hijos,
  };
}

/* ══════════════════════════════════
   ESTADO
══════════════════════════════════ */
let padres     = [];          // [{ dni, apellidos_nombres, ..., hijos: [...] }]
let padresMap  = new Map();   // dni → padre
let hijosMap   = new Map();   // id (dni__key) → { padre, hijo }
let entregas   = {};          // id → entrega
let selected   = null;        // padre seleccionado
let toastTimer;
let unsubRTDB  = null;
let lastTotal  = null;

/* ══════════════════════════════════
   TARJETAS
   Correlativo DESCENDENTE desde `desde` hasta `hasta` (ambos incluidos), un lote por sede.
   Estado por lote en RTDB __meta/tarjetas/<lote> = { ultima: n, liberadas: { "t<n>": true } }
══════════════════════════════════ */
// Rangos propios de Niño 2026 (no se cruzan con los de aguinaldo). El lote lo define la Sede del padre/madre.
const LOTES = {
  lima:    { nombre: 'Lima',        desde: 99229355, hasta: 99229326 },   // 30 tarjetas
  general: { nombre: 'Demás sedes', desde: 99229645, hasta: 99229356 },   // 290 tarjetas
};
const lotesListos = lote => LOTES[lote].desde != null && LOTES[lote].hasta != null;

let ultimasTarjetas = {};

function estadoLote(raw) {
  if (raw == null) return { ultima: null, liberadas: {} };
  if (typeof raw === 'number') return { ultima: raw, liberadas: {} };
  return { ultima: raw.ultima ?? null, liberadas: raw.liberadas ?? {} };
}

/* devueltas ordenadas: la más antigua primero (número más alto, porque el correlativo baja) */
function liberadasOrdenadas(est) {
  return Object.keys(est.liberadas)
    .map(k => Number(String(k).replace(/^t/, '')))   // prefijo 't' para que RTDB nunca lo convierta en array
    .filter(Number.isFinite)
    .sort((a, b) => b - a);
}

function loteDe(p) {
  return safe(p?.sede).toLowerCase() === 'lima' ? 'lima' : 'general';
}

function siguienteDe(lote, ultima) {
  const L = LOTES[lote];
  if (!lotesListos(lote)) return null;
  const sig = ultima == null ? L.desde : Number(ultima) - 1;
  return sig < L.hasta ? null : sig;              // null = lote agotado
}

function restantesDe(lote) {
  if (!lotesListos(lote)) return 0;
  const est = estadoLote(ultimasTarjetas[lote]);
  const sig = siguienteDe(lote, est.ultima);
  const enCorrelativo = sig == null ? 0 : sig - LOTES[lote].hasta + 1;
  return enCorrelativo + liberadasOrdenadas(est).length;
}

/* próximas n tarjetas que se asignarían en el lote (solo vista previa) */
function proyectar(lote, n) {
  const est = estadoLote(ultimasTarjetas[lote]);
  const out = liberadasOrdenadas(est).slice(0, n);
  let ultima = est.ultima;
  while (out.length < n) {
    const sig = siguienteDe(lote, ultima);
    if (sig == null) break;
    out.push(sig);
    ultima = sig;
  }
  return out;
}

/* Reserva UNA tarjeta del lote de forma atómica (varios equipos a la vez no repiten número) */
async function reservarTarjeta(lote) {
  if (!lotesListos(lote)) throw new Error('Aún no se configuraron los rangos de tarjetas de Niño 2026.');
  let tomada = null;
  const res = await runTransaction(ref(rtdb, `${RTDB_PATH}/__meta/tarjetas/${lote}`), raw => {
    const est = estadoLote(raw);
    const liberada = liberadasOrdenadas(est)[0];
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

/* DNIs de padre/madre exonerados de tarjeta: RTDB __meta/exonerados = { "<dni>": true } */
let exonerados = new Set();
const esExonerado = p => exonerados.has(safe(p?.dni));

/* ══════════════════════════════════
   REFS DOM
══════════════════════════════════ */
const peopleMeta     = document.getElementById('peopleMeta');
const delMeta        = document.getElementById('delMeta');
const qInput         = document.getElementById('q');
const sedeFilter     = document.getElementById('sedeFilter');
const catFilter      = document.getElementById('categoriaFilter');
const areaFilter     = document.getElementById('areaFilter');
const results        = document.getElementById('results');
const toast          = document.getElementById('toast');
const selectedPill   = document.getElementById('selectedPill');
const selectedHint   = document.getElementById('selectedHint');
const hijosChecklist = document.getElementById('hijosChecklist');
const modalConfirm   = document.getElementById('modalConfirm');
const btnCloseModal  = document.getElementById('btnCloseModalConfirm');
const btnConfirm     = document.getElementById('btnConfirm');
const btnClearSel    = document.getElementById('btnClearSel');
const hist           = document.getElementById('hist');
const histQ          = document.getElementById('histQ');
const resumenFiltro  = document.getElementById('resumenFiltro');
const nextTarjeta    = document.getElementById('nextTarjeta');
const modalTarjeta   = document.getElementById('modalTarjeta');
const tarjetaNombre  = document.getElementById('tarjetaNombre');
const tarjetaLista   = document.getElementById('tarjetaLista');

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
   FILTROS
══════════════════════════════════ */
const hijoEntregado = h => !!entregas?.[h.id]?.entregado;
const pendientesDe  = p => p.hijos.filter(h => !hijoEntregado(h));

function populateFilter(sel, values, placeholder) {
  const prev = sel.value;
  sel.innerHTML = `<option value="">${placeholder}</option>` +
    [...new Set(values.filter(Boolean))].sort()
      .map(v => `<option value="${escHtml(v)}">${escHtml(v)}</option>`).join('');
  if (prev) sel.value = prev;
}

/* padres (con o sin pendientes) que cumplen búsqueda + sede + categoría + área */
function filtrados() {
  const qq   = sinTildes(qInput.value);
  const sede = sedeFilter.value;
  const cat  = catFilter.value;
  const area = areaFilter.value;

  return padres
    .filter(p => !sede || p.sede      === sede)
    .filter(p => !cat  || p.categoria === cat)
    .filter(p => !area || p.area      === area)
    .filter(p => !qq || sinTildes(`${p.dni} ${p.apellidos_nombres} ${p.hijos.map(h => h.nombre).join(' ')}`).includes(qq));
}

function renderResumenFiltro() {
  const grupo      = filtrados();
  const hijos      = grupo.flatMap(p => p.hijos);
  const entregados = hijos.filter(hijoEntregado).length;
  const hayFiltro  = !!(qInput.value.trim() || sedeFilter.value || catFilter.value || areaFilter.value);
  const etiqueta   = hayFiltro
    ? [sedeFilter.value, catFilter.value, areaFilter.value].filter(Boolean).join(' · ') || 'Búsqueda'
    : 'Todos';
  const tarjetasHTML = (lotesListos('general') || lotesListos('lima'))
    ? `<span style="margin-left:auto;">Tarjetas disponibles:</span>
       <span class="chip">${LOTES.general.nombre} ${restantesDe('general')}</span>
       <span class="chip">${LOTES.lima.nombre} ${restantesDe('lima')}</span>`
    : `<span style="margin-left:auto; color:var(--danger);">Rangos de tarjeta pendientes</span>`;

  resumenFiltro.innerHTML = `
    <span>${escHtml(etiqueta)}:</span>
    <span class="chip">Padres/madres ${grupo.length}</span>
    <span class="chip">Hijos ${hijos.length}</span>
    <span class="chip" style="color:var(--ok)">Entregados ${entregados}</span>
    <span class="chip" style="color:var(--danger)">Pendientes ${hijos.length - entregados}</span>
    ${exonerados.size ? `<span class="chip">Exonerados ${grupo.filter(esExonerado).length}</span>` : ''}
    ${tarjetasHTML}`;
}

function refreshMeta() {
  const hijosPend  = padres.reduce((n, p) => n + pendientesDe(p).length, 0);
  const padresPend = padres.filter(p => pendientesDe(p).length).length;
  const entregados = Object.values(entregas).filter(e => e?.entregado).length;
  peopleMeta.textContent = `${hijosPend} hijo${hijosPend !== 1 ? 's' : ''} pendiente${hijosPend !== 1 ? 's' : ''} · ${padresPend} padre${padresPend !== 1 ? 's' : ''}/madre${padresPend !== 1 ? 's' : ''}`;
  delMeta.textContent    = `${entregados} entrega${entregados !== 1 ? 's' : ''}`;
}

/* ══════════════════════════════════
   RENDER LISTA (padres con hijos pendientes)
══════════════════════════════════ */
function chipHijo(h) {
  const ok   = hijoEntregado(h);
  const edad = h.edad ? ` (${escHtml(h.edad)})` : '';
  return `<span class="chip" style="${ok ? 'color:var(--ok); text-decoration:line-through;' : ''}">${ok ? '✓ ' : ''}${escHtml(h.nombre || '(sin nombre)')}${edad}</span>`;
}

function searchPeople() {
  renderResumenFiltro();
  const arr = filtrados().filter(p => pendientesDe(p).length);

  if (!arr.length) {
    results.innerHTML = padres.length
      ? '<p style="text-align:center;padding:20px;color:var(--muted);font-size:0.85rem">Sin resultados.</p>'
      : '<p style="text-align:center;padding:20px;color:var(--muted);font-size:0.85rem">No hay lista cargada. Usa <b>Cargar lista (Excel)</b>.</p>';
    refreshMeta();
    return;
  }

  results.innerHTML = arr.map((p, idx) => {
    const pend = pendientesDe(p).length;
    return `
    <div class="rowitem">
      <div class="who">
        <strong>${escHtml(p.apellidos_nombres || '(sin nombre)')}
          ${esExonerado(p) ? '<span class="chip" style="color:var(--danger); margin-left:6px;">Sin tarjeta</span>' : ''}
        </strong>
        <span>
          ${escHtml(p.categoria || '—')} · Sede: ${escHtml(p.sede || '—')} · Área: ${escHtml(p.area || '—')}
          · <b>${p.hijos.length} hijo${p.hijos.length !== 1 ? 's' : ''}</b>${pend !== p.hijos.length ? ` (${pend} pendiente${pend !== 1 ? 's' : ''})` : ''}
        </span>
        <div style="display:flex; flex-wrap:wrap; gap:4px; margin-top:6px;">${p.hijos.map(chipHijo).join('')}</div>
      </div>
      <div style="display:flex; gap:10px; align-items:center">
        <span class="mono">${escHtml(p.dni)}</span>
        <button class="btn ok" data-pick="${idx}">Elegir</button>
      </div>
    </div>`;
  }).join('');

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
  hijosChecklist.innerHTML   = '';
  selectedPill.style.display = 'none';
  selectedHint.textContent   = 'Selecciona un padre / madre de la lista.';
}

const hijosMarcados = () => [...hijosChecklist.querySelectorAll('input[type=checkbox]:checked')]
  .map(c => hijosMap.get(c.value)?.hijo).filter(Boolean);

function setSelected(p) {
  selected = p ?? null;
  if (!selected) { closeModalConfirm(); return; }
  selectedPill.style.display = 'flex';
  selectedHint.textContent   = 'Marca los hijos que reciben hoy y recoge la firma.';
  selectedPill.innerHTML = `
    <span class="chip">DNI</span>         <b>${escHtml(selected.dni)}</b>
    <span class="chip">PADRE/MADRE</span> <b>${escHtml(selected.apellidos_nombres)}</b>
    <span class="chip">SEDE</span>        <b>${escHtml(selected.sede || '—')}</b>
    <span class="chip">HIJOS</span>       <b>${selected.hijos.length}</b>
  `;
  hijosChecklist.innerHTML = selected.hijos.map(h => {
    const ok = hijoEntregado(h);
    const detalle = [h.edad && `${h.edad} años`, h.genero, h.tipo].filter(Boolean).map(escHtml).join(' · ');
    return `
      <label style="display:flex; gap:8px; align-items:center; margin:0; font-weight:400; ${ok ? 'opacity:.55;' : ''}">
        <input type="checkbox" value="${escHtml(h.id)}" ${ok ? 'disabled' : 'checked'} style="width:auto;" />
        <span><b>${escHtml(h.nombre || '(sin nombre)')}</b>
          ${detalle ? `<span style="color:var(--muted); font-size:12px;"> · ${detalle}</span>` : ''}
          ${ok ? `<span style="color:var(--ok); font-size:12px;"> · ya entregado (${escHtml(entregas[h.id]?.tarjeta ?? 'sin tarjeta')})</span>` : ''}
        </span>
      </label>`;
  }).join('');
  hijosChecklist.querySelectorAll('input').forEach(c => c.addEventListener('change', pintarSiguienteTarjeta));
  pintarSiguienteTarjeta();
  openModalConfirm();
}

function pintarSiguienteTarjeta() {
  if (!selected) { nextTarjeta.textContent = '—'; return; }
  const n = hijosMarcados().length;
  if (!n)                    { nextTarjeta.textContent = 'Marca al menos un hijo'; return; }
  if (esExonerado(selected)) { nextTarjeta.textContent = 'Exonerado — sin tarjeta'; return; }
  const lote = loteDe(selected);
  if (!lotesListos(lote))    { nextTarjeta.textContent = 'Rangos de tarjeta pendientes'; return; }
  const prox = proyectar(lote, n);
  nextTarjeta.textContent = prox.length < n
    ? `Solo quedan ${prox.length} en ${LOTES[lote].nombre}`
    : `${prox.join(', ')}  (${LOTES[lote].nombre}, quedan ${restantesDe(lote)})`;
}

function mostrarTarjetas(nombrePadre, asignadas) {
  tarjetaNombre.textContent = nombrePadre;
  tarjetaLista.innerHTML = asignadas.map(a => `
    <div style="display:flex; justify-content:space-between; align-items:center; gap:10px;
                padding:8px 10px; border:1px solid var(--border); border-radius:10px;">
      <span>${escHtml(a.hijo)}</span>
      <b class="mono" style="font-size:1.4rem; color:var(--blue);">${escHtml(a.tarjeta)}</b>
    </div>`).join('');
  modalTarjeta.classList.add('open');
}
document.getElementById('btnCerrarTarjeta').addEventListener('click', () => modalTarjeta.classList.remove('open'));

btnConfirm.addEventListener('click', async () => {
  if (btnConfirm.disabled) return;
  if (!selected)          return showToast('Selecciona un padre / madre.');
  const hijos = hijosMarcados().filter(h => !hijoEntregado(h));
  if (!hijos.length)      return showToast('Marca al menos un hijo pendiente.');
  if (!sigStrokes.length) return showToast('La firma es obligatoria.');

  const padre     = selected;
  const exonerado = esExonerado(padre);
  const lote      = loteDe(padre);
  if (!exonerado && !lotesListos(lote)) return showToast('Aún no se configuraron los rangos de tarjetas de Niño 2026.');

  btnConfirm.disabled    = true;
  const oldText          = btnConfirm.textContent;
  btnConfirm.textContent = 'Confirmando...';

  const firma     = encodeStrokes() || null;
  const asignadas = [];
  try {
    // una entrega (y una tarjeta) por hijo; si algo falla se conserva lo ya asignado
    for (const h of hijos) {
      const base = {
        entregado:  true,
        timestamp:  new Date().toISOString(),
        firma,
        dni:        padre.dni,
        hijo:       h.key,
        hijoNombre: h.nombre,
      };
      if (exonerado) {
        await set(ref(rtdb, `${RTDB_PATH}/${h.id}`), { ...base, exonerado: true });
        asignadas.push({ hijo: h.nombre, tarjeta: 'Sin tarjeta' });
      } else {
        const tarjeta = await reservarTarjeta(lote);
        await set(ref(rtdb, `${RTDB_PATH}/${h.id}`), { ...base, tarjeta, lote });
        asignadas.push({ hijo: h.nombre, tarjeta });
      }
    }
    closeModalConfirm();
  } catch (err) {
    console.error(err);
    showToast('Error al confirmar: ' + (err.code ?? err.message), 5000);
    if (asignadas.length) closeModalConfirm();
  } finally {
    btnConfirm.textContent = oldText;
    btnConfirm.disabled    = false;
  }
  if (asignadas.length) mostrarTarjetas(padre.apellidos_nombres, asignadas);
});

btnClearSel.addEventListener('click', closeModalConfirm);
btnCloseModal.addEventListener('click', closeModalConfirm);
modalConfirm.addEventListener('click', e => { if (e.target === modalConfirm) closeModalConfirm(); });

/* ══════════════════════════════════
   EXONERADOS (por DNI de padre / madre)
══════════════════════════════════ */
const modalExonerados = document.getElementById('modalExonerados');
const txtExonerados   = document.getElementById('txtExonerados');
const exoneradosInfo  = document.getElementById('exoneradosInfo');

const parseDnis = texto => [...new Set(texto.split(/[\s,;]+/).map(normDni).filter(Boolean))];

function infoExonerados() {
  const dnis = parseDnis(txtExonerados.value);
  const sinLista = dnis.filter(d => !padresMap.has(d)).length;
  exoneradosInfo.textContent = `${dnis.length} DNI${dnis.length !== 1 ? 's' : ''}` +
    (sinLista ? ` · ${sinLista} no está${sinLista !== 1 ? 'n' : ''} en la lista cargada` : '');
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
  const conTarjeta = dnis.filter(d => Object.values(entregas).some(e => e?.dni === d && e?.entregado && e?.tarjeta != null));
  if (conTarjeta.length && !confirm(
    `${conTarjeta.length} de estos DNIs ya recibieron tarjetas (${conTarjeta.slice(0, 5).join(', ')}${conTarjeta.length > 5 ? '…' : ''}).\n` +
    `Sus entregas no cambian; la exoneración aplica solo a futuras entregas. ¿Guardar igual?`)) return;
  try {
    await set(ref(rtdb, `${RTDB_PATH}/__meta/exonerados`),
      dnis.length ? Object.fromEntries(dnis.map(d => [d, true])) : null);
    cerrarExonerados();
    showToast(`Lista guardada: ${dnis.length} exonerado${dnis.length !== 1 ? 's' : ''}.`);
  } catch (err) {
    showToast('Error guardando exonerados: ' + (err.code ?? err.message));
  }
});

/* ══════════════════════════════════
   HISTORIAL (una fila por hijo)
══════════════════════════════════ */
function datosEntrega(id, e) {
  const par   = hijosMap.get(id);
  const padre = par?.padre ?? padresMap.get(e?.dni);
  return {
    padre,
    hijo:     par?.hijo,
    dni:      padre?.dni ?? e?.dni ?? id.split(SEP)[0],
    padreNom: padre?.apellidos_nombres ?? '—',
    hijoNom:  par?.hijo?.nombre ?? e?.hijoNombre ?? '—',
  };
}

function renderHistory() {
  const term = sinTildes(histQ.value);

  const rows = Object.entries(entregas)
    .filter(([, e]) => e?.entregado)
    .map(([id, e]) => ({ id, e, ...datosEntrega(id, e) }))
    .sort((a, b) => new Date(b.e.timestamp) - new Date(a.e.timestamp))
    .filter(r => !term ||
      r.dni.includes(term) ||
      String(r.e.tarjeta ?? '') === term ||
      sinTildes(`${r.padreNom} ${r.hijoNom}`).includes(term));

  hist.innerHTML = rows.map(r => `
    <tr>
      <td class="mono"><b>${r.e.exonerado ? 'Exonerado' : escHtml(r.e.tarjeta ?? '—')}</b></td>
      <td class="mono">${escHtml(fmtFecha(r.e.timestamp))}</td>
      <td class="mono">${escHtml(r.dni)}</td>
      <td>${escHtml(r.padreNom)}</td>
      <td>${escHtml(r.hijoNom)}</td>
      <td class="mono">${escHtml(r.hijo?.edad || '—')}</td>
      <td>${escHtml(r.padre?.sede || '—')}</td>
      <td style="white-space:nowrap; display:flex; gap:4px">
        <button class="btn" data-firma="${escHtml(r.id)}" title="Ver firma">✍</button>
        <button class="btn danger" data-undo="${escHtml(r.id)}">Revertir</button>
      </td>
    </tr>`).join('');

  hist.querySelectorAll('[data-firma]').forEach(b => {
    b.addEventListener('click', () => {
      const d = datosEntrega(b.dataset.firma, entregas[b.dataset.firma]);
      openFirmaModal(entregas[b.dataset.firma]?.firma ?? null, `${d.padreNom} (${d.hijoNom})`);
    });
  });

  hist.querySelectorAll('[data-undo]').forEach(b => {
    b.addEventListener('click', async () => {
      const id       = b.dataset.undo;
      const entrega  = entregas[id];
      const d        = datosEntrega(id, entrega);
      const nTarjeta = entrega?.tarjeta;
      if (!confirm(`¿Revertir la entrega de ${d.hijoNom} (${d.padreNom})?`)) return;

      let devuelta = false;
      if (nTarjeta != null) {
        devuelta = confirm(
          `¿Devolvieron físicamente la tarjeta N° ${nTarjeta}?\n\n` +
          `Aceptar = SÍ, la tarjeta vuelve a estar disponible y se asignará a la siguiente persona.\n` +
          `Cancelar = NO, la tarjeta queda anulada y no se volverá a usar.`
        );
      }

      try {
        // primero se quita la entrega; recién después se libera la tarjeta (nunca dos hijos con el mismo número)
        await remove(ref(rtdb, `${RTDB_PATH}/${id}`));
        if (devuelta) {
          await liberarTarjeta(entrega.lote ?? loteDe(d.padre), nTarjeta);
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
   LISTA → FILTROS + TOTAL
══════════════════════════════════ */
function aplicarLista() {
  // total elegible para la parrilla = cantidad de HIJOS (una entrega por hijo)
  const totalHijos = padres.reduce((n, p) => n + p.hijos.length, 0);
  if (totalHijos !== lastTotal) {
    lastTotal = totalHijos;
    update(ref(rtdb, `${RTDB_PATH}/__meta`), { total: totalHijos }).catch(() => {});
  }
  populateFilter(sedeFilter, padres.map(p => p.sede),      'Todas las sedes');
  populateFilter(catFilter,  padres.map(p => p.categoria), 'Todas las categorías');
  populateFilter(areaFilter, padres.map(p => p.area),      'Todas las áreas');
  if (selected) pintarSiguienteTarjeta();
  render();
}

/* ══════════════════════════════════
   CARGAR LISTA DESDE EXCEL (una fila por hijo)
   Encabezados: Hijo Nombres · Hijo Apellidos · Hijo Nacimiento · Hijo Edad · Hijo Género · Hijo Tipo ·
                DNI padre/madre · Padre / Madre · Género padre/madre · Sede · Categoría · Área · Departamento
══════════════════════════════════ */
function pickField(row, ...keys) {
  const entry = Object.entries(row).find(([k]) => keys.includes(normHeader(k)));
  return safe(entry?.[1]);
}

const fileLista = document.getElementById('fileLista');
document.getElementById('btnCargarLista').addEventListener('click', () => fileLista.click());

fileLista.addEventListener('change', async () => {
  const file = fileLista.files[0];
  fileLista.value = '';
  if (!file) return;
  if (typeof XLSX === 'undefined') { showToast('La librería Excel no cargó. Recarga la página.'); return; }

  try {
    const wb   = XLSX.read(await file.arrayBuffer(), { type: 'array' });
    // raw:false → valores tal como se ven en Excel (fechas como texto, DNI sin notación científica)
    const rows = XLSX.utils.sheet_to_json(wb.Sheets[wb.SheetNames[0]], { defval: '', raw: false });

    const lista = {};
    let filasHijo = 0, sinDni = 0;
    for (const row of rows) {
      const dni        = normDni(pickField(row, 'dni padre/madre', 'dni'));
      const hNombres   = pickField(row, 'hijo nombres');
      const hApellidos = pickField(row, 'hijo apellidos');
      if (!hNombres && !hApellidos) continue;      // fila vacía
      if (!dni) { sinDni++; continue; }

      const padre = lista[dni] ??= {
        nombre:       pickField(row, 'padre/madre'),
        genero:       pickField(row, 'genero padre/madre'),
        sede:         pickField(row, 'sede'),
        categoria:    pickField(row, 'categoria'),
        area:         pickField(row, 'area'),
        departamento: pickField(row, 'departamento'),
        hijos:        {},
      };

      const base = slug(`${hApellidos} ${hNombres}`);
      let key = base;
      for (let i = 2; padre.hijos[key]; i++) key = `${base}_${i}`;
      padre.hijos[key] = {
        nombres:    hNombres,
        apellidos:  hApellidos,
        nacimiento: pickField(row, 'hijo nacimiento'),
        edad:       pickField(row, 'hijo edad'),
        genero:     pickField(row, 'hijo genero'),
        tipo:       pickField(row, 'hijo tipo'),
      };
      filasHijo++;
    }

    const nPadres = Object.keys(lista).length;
    if (!nPadres) { showToast('No se encontraron filas válidas (revisa las columnas "DNI padre/madre" e "Hijo Nombres").', 5000); return; }

    const aviso = sinDni ? `\n\n⚠ ${sinDni} fila${sinDni !== 1 ? 's' : ''} sin DNI de padre/madre se omitirán.` : '';
    if (!confirm(
      `Se cargarán ${filasHijo} hijo${filasHijo !== 1 ? 's' : ''} de ${nPadres} padre${nPadres !== 1 ? 's' : ''}/madre${nPadres !== 1 ? 's' : ''}.\n` +
      `Esto REEMPLAZA la lista actual (las entregas ya hechas se conservan).${aviso}\n\n¿Continuar?`)) return;

    await set(ref(rtdb, PERSONAS_PATH), lista);
    showToast(`✓ Lista cargada: ${filasHijo} hijos, ${nPadres} padres/madres.`, 4000);
  } catch (err) {
    console.error(err);
    showToast('Error al leer el Excel: ' + (err.message ?? err.code));
  }
});

/* ══════════════════════════════════
   EXPORTAR XLSX (una fila por hijo)
══════════════════════════════════ */
document.getElementById('btnExportXlsx').addEventListener('click', () => {
  if (typeof XLSX === 'undefined') { showToast('La librería Excel no cargó. Recarga la página.'); return; }
  if (!padres.length)              { showToast('No hay datos para exportar.'); return; }

  const filas = padres.flatMap(p => p.hijos.map(h => {
    const e = entregas[h.id];
    return {
      'N° Tarjeta':         e?.entregado
                              ? (e.exonerado ? 'EXONERADO' : (e.tarjeta ?? ''))
                              : (esExonerado(p) ? 'EXONERADO' : ''),
      'DNI padre/madre':    p.dni,
      'Padre / Madre':      p.apellidos_nombres,
      'Género padre/madre': p.genero,
      'Hijo Nombres':       h.nombres,
      'Hijo Apellidos':     h.apellidos,
      'Hijo Nacimiento':    h.nacimiento,
      'Hijo Edad':          h.edad,
      'Hijo Género':        h.genero,
      'Hijo Tipo':          h.tipo,
      'Sede':               p.sede,
      'Categoría':          p.categoria,
      'Área':               p.area,
      'Departamento':       p.departamento,
      'Estado':             e?.entregado ? 'ENTREGADO' : 'PENDIENTE',
      'Fecha entrega':      e?.entregado && e.timestamp ? fmtFecha(e.timestamp) : '',
    };
  })).sort((a, b) => {
    if (a['Estado'] !== b['Estado']) return a['Estado'] === 'ENTREGADO' ? -1 : 1;
    // entregados en orden de entrega (correlativo descendente); pendientes por padre/madre
    if (a['Estado'] === 'ENTREGADO' && a['N° Tarjeta'] !== b['N° Tarjeta']) {
      return (Number(b['N° Tarjeta']) || 0) - (Number(a['N° Tarjeta']) || 0);
    }
    return a['Padre / Madre'].localeCompare(b['Padre / Madre'], 'es');
  });

  const ws = XLSX.utils.json_to_sheet(filas);
  ws['!cols'] = [
    { wch: 11 }, { wch: 12 }, { wch: 34 }, { wch: 10 }, { wch: 20 }, { wch: 22 }, { wch: 12 },
    { wch: 8 },  { wch: 10 }, { wch: 10 }, { wch: 12 }, { wch: 14 }, { wch: 22 }, { wch: 14 },
    { wch: 12 }, { wch: 20 },
  ];
  const wb = XLSX.utils.book_new();
  XLSX.utils.book_append_sheet(wb, ws, 'Consolidado');
  XLSX.writeFile(wb, `Nino2026_${new Date().toISOString().slice(0, 10)}.xlsx`);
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
   AUTH + CARGA (solo RTDB; nada de ficha social)
══════════════════════════════════ */
onAuthStateChanged(auth, user => {
  if (!user) { window.location.href = 'index.html'; return; }

  unsubRTDB?.();
  unsubRTDB = onValue(ref(rtdb, RTDB_PATH), snap => {
    const { __meta: meta, personas, ...rest } = snap.val() ?? {};
    entregas = rest;

    padres = Object.entries(personas ?? {})
      .map(([dni, data]) => normalizePadre(dni, data))
      .sort((a, b) => a.apellidos_nombres.localeCompare(b.apellidos_nombres, 'es'));
    padresMap = new Map(padres.map(p => [p.dni, p]));
    hijosMap  = new Map(padres.flatMap(p => p.hijos.map(h => [h.id, { padre: p, hijo: h }])));

    ultimasTarjetas = meta?.tarjetas ?? {};
    exonerados      = new Set(Object.keys(meta?.exonerados ?? {}));

    // si otro equipo entregó mientras el modal estaba abierto, refrescar la referencia del padre
    if (selected) selected = padresMap.get(selected.dni) ?? selected;
    aplicarLista();
  }, err => {
    showToast('Error leyendo datos: ' + (err.code ?? ''));
  });
});
