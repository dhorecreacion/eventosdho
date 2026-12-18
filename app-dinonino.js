import { auth, rtdb } from './firebase-config.js';
import { onAuthStateChanged } from 'https://www.gstatic.com/firebasejs/10.12.2/firebase-auth.js';
import { ref, onValue, set, remove, update, get, runTransaction } from 'https://www.gstatic.com/firebasejs/10.12.2/firebase-database.js';

/* ══════════════════════════════════════════════════════════════════
   NAVIDAD DINOPARK 2026 — entrega de brazaletes. NO usa ficha social.
   - Lista propia desde Excel (una fila por COLABORADOR) → RTDB personas/<dni>
       { nombre, celular, area, confirma, ninos, adultos, manual? }
     "confirma", "ninos" y "adultos" son lo DECLARADO: solo informativo.
     manual: true → persona agregada desde la página (se conserva al recargar el Excel).
   - Una entrega por colaborador → RTDB <dni>
       { entregado, timestamp, ninos, adultos, brazaletes, comentario }
     ninos / adultos = brazaletes realmente entregados (adultos máx. 2, niños sin límite).
══════════════════════════════════════════════════════════════════ */
const RTDB_PATH     = 'eventos/dinoninos';
const PERSONAS_PATH = `${RTDB_PATH}/personas`;
const MAX_ADULTOS   = 2;
const STOCK_INICIAL = 410;          // total de brazaletes disponibles (se puede cambiar en la página → __meta/stock)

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

/* encabezado de Excel → texto comparable (sin tildes, comillas, saltos ni espacios dobles) */
const normHeader = s => sinTildes(s).replace(/["'¿?]/g, '').replace(/\s+/g, ' ').trim();

const entero = v => { const n = parseInt(safe(v), 10); return Number.isFinite(n) && n > 0 ? n : 0; };

function normDni(v) {
  let d = safe(v).replace(/\s+/g, '');
  if (/^\d{7}$/.test(d)) d = '0' + d;          // Excel suele quitar el 0 inicial
  return /^[0-9A-Za-z]+$/.test(d) ? d : '';
}

/* ══════════════════════════════════
   ESTADO
══════════════════════════════════ */
let people    = [];          // [{ dni, nombre, celular, area, confirma, ninos, adultos, manual }]
let peopleMap = new Map();
let entregas  = {};          // dni → entrega
let selected  = null;
let toastTimer;
let unsubRTDB = null;
let lastTotal = null;
let stock     = STOCK_INICIAL;

function normalizePerson(dni, d) {
  return {
    dni,
    nombre:   safe(d?.nombre),
    celular:  safe(d?.celular),
    area:     safe(d?.area),
    confirma: safe(d?.confirma),
    ninos:    entero(d?.ninos),       // declarado (informativo)
    adultos:  entero(d?.adultos),     // declarado (informativo)
    manual:   d?.manual === true,
  };
}

const isDelivered = dni => !!entregas?.[dni]?.entregado;

/* ══════════════════════════════════
   REFS DOM
══════════════════════════════════ */
const $ = id => document.getElementById(id);
const peopleMeta    = $('peopleMeta');
const delMeta       = $('delMeta');
const qInput        = $('q');
const areaFilter    = $('areaFilter');
const results       = $('results');
const toast         = $('toast');
const resumenFiltro = $('resumenFiltro');
const hist          = $('hist');
const histQ         = $('histQ');
const modalConfirm  = $('modalConfirm');
const selectedPill  = $('selectedPill');
const bNinosLista   = $('bNinosLista');
const bAdultosLista = $('bAdultosLista');
const notaAdLista   = $('notaAdultosLista');
const chkAdicional  = $('chkAdicional');
const boxAdicional  = $('boxAdicional');
const inpNinosAd    = $('inpNinosAd');
const inpAdultosAd  = $('inpAdultosAd');
const tituloLista   = $('tituloLista');
const stNinosM      = $('stNinosM');
const stAdultosM    = $('stAdultosM');
const inpNinosM     = $('inpNinosM');
const inpAdultosM   = $('inpAdultosM');
const bTotal        = $('bTotal');
const detTotal      = $('detTotal');

// contadores del modal: lninos/ladultos = brazaletes (solo agregados a mano); ninos/adultos = adicionales (info)
const STEPPERS = {
  lninos:   { inp: inpNinosM,    max: Infinity },
  ladultos: { inp: inpAdultosM,  max: MAX_ADULTOS },
  ninos:    { inp: inpNinosAd,   max: Infinity },
  adultos:  { inp: inpAdultosAd, max: Infinity },
};
const txtComentario = $('txtComentario');
const chkEntrega    = $('chkEntrega');
const btnConfirm    = $('btnConfirm');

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
   FILTROS + RESUMEN
══════════════════════════════════ */
function populateFilter(sel, values, placeholder) {
  const prev = sel.value;
  sel.innerHTML = `<option value="">${placeholder}</option>` +
    [...new Set(values.filter(Boolean))].sort()
      .map(v => `<option value="${escHtml(v)}">${escHtml(v)}</option>`).join('');
  if (prev) sel.value = prev;
}

function filtrados() {
  const qq   = sinTildes(qInput.value);
  const area = areaFilter.value;
  return people
    .filter(p => !area || p.area === area)
    .filter(p => !qq || sinTildes(`${p.dni} ${p.nombre}`).includes(qq));
}

const sum = (arr, f) => arr.reduce((n, x) => n + f(x), 0);

function renderResumenFiltro() {
  const grupo = filtrados();
  const ent   = grupo.filter(p => isDelivered(p.dni)).map(p => entregas[p.dni]);
  const hayFiltro = !!(qInput.value.trim() || areaFilter.value);
  resumenFiltro.innerHTML = `
    <span>${escHtml(hayFiltro ? (areaFilter.value || 'Búsqueda') : 'Todos')}:</span>
    <span class="chip">Colaboradores ${grupo.length}</span>
    <span class="chip" style="color:var(--ok)">Entregados ${ent.length}</span>
    <span class="chip" style="color:var(--danger)">Pendientes ${grupo.length - ent.length}</span>
    <span style="margin-left:auto;">Brazaletes entregados:</span>
    <span class="chip">Niños ${sum(ent, e => entero(e.ninos))}</span>
    <span class="chip">Adultos ${sum(ent, e => entero(e.adultos))}</span>
    <span class="chip" style="color:var(--ok)">Total ${sum(ent, e => entero(e.brazaletes))}</span>`;
}

/* ══════════════════════════════════
   CONTADOR GENERAL DE BRAZALETES (todas las entregas, sin filtros)
══════════════════════════════════ */
const totalesEntregados = () => Object.values(entregas).filter(e => e?.entregado).reduce((t, e) => ({
  ninos:   t.ninos   + entero(e.ninos),
  adultos: t.adultos + entero(e.adultos),
  total:   t.total   + entero(e.brazaletes),
}), { ninos: 0, adultos: 0, total: 0 });

const quedan = () => stock - totalesEntregados().total;

function renderContador() {
  const t = totalesEntregados();
  const q = stock - t.total;
  $('cntEntregados').textContent = t.total;
  $('cntStock').textContent      = stock;
  $('cntQuedan').textContent     = q;
  $('cntQuedan').style.color     = q <= 0 ? 'var(--danger)' : q <= 20 ? 'var(--blue-dk)' : 'var(--ok)';
  $('cntBarra').style.width      = `${Math.min(100, stock ? (t.total / stock) * 100 : 0)}%`;
  $('cntBarra').style.background = q < 0 ? 'var(--danger)' : 'var(--blue)';
  $('cntDetalle').textContent    = `Niños ${t.ninos} · Adultos ${t.adultos}` +
    (q < 0 ? ` · ⚠ Se entregaron ${-q} más de los disponibles` : '');
}

$('btnEditarStock').addEventListener('click', async () => {
  const v = prompt('Total de brazaletes disponibles:', stock);
  if (v === null) return;
  const n = parseInt(v, 10);
  if (!Number.isFinite(n) || n < 0) return showToast('Ingresa un número válido.');
  try {
    await update(ref(rtdb, `${RTDB_PATH}/__meta`), { stock: n });
    showToast(`Total de brazaletes: ${n}`);
  } catch (err) {
    showToast('Error al guardar: ' + (err.code ?? err.message));
  }
});

function refreshMeta() {
  renderContador();
  const pend = people.filter(p => !isDelivered(p.dni)).length;
  const ent  = Object.values(entregas).filter(e => e?.entregado).length;
  peopleMeta.textContent = `${pend} pendiente${pend !== 1 ? 's' : ''}`;
  delMeta.textContent    = `${ent} entrega${ent !== 1 ? 's' : ''}`;
}

/* ══════════════════════════════════
   LISTA DE PENDIENTES
══════════════════════════════════ */
function chipConfirma(p) {
  if (p.manual)    return '<span class="chip tag-manual">Agregado en el evento</span>';
  if (!p.confirma) return '';
  const si = sinTildes(p.confirma).startsWith('si');
  return `<span class="chip" style="color:${si ? 'var(--ok)' : 'var(--danger)'}">${escHtml(p.confirma)}</span>`;
}

function searchPeople() {
  renderResumenFiltro();
  const arr = filtrados().filter(p => !isDelivered(p.dni));

  if (!arr.length) {
    results.innerHTML = people.length
      ? '<p style="text-align:center;padding:20px;color:var(--muted);font-size:0.85rem">Sin resultados. Si no está en la lista, usa <b>+ Agregar persona</b>.</p>'
      : '<p style="text-align:center;padding:20px;color:var(--muted);font-size:0.85rem">No hay lista cargada. Usa <b>Cargar lista (Excel)</b>.</p>';
    refreshMeta();
    return;
  }

  results.innerHTML = arr.map((p, idx) => `
    <div class="rowitem">
      <div class="who">
        <strong>${escHtml(p.nombre || '(sin nombre)')}</strong>
        <span>
          Área: ${escHtml(p.area || '—')}
          ${p.manual ? '' : ` · Declaró: niños <b>${p.ninos}</b>, adultos <b>${p.adultos}</b>`}
        </span>
        <div style="display:flex; flex-wrap:wrap; gap:4px; margin-top:4px;">${chipConfirma(p)}</div>
      </div>
      <div class="row-acciones">
        <span class="mono">${escHtml(p.dni)}</span>
        <button class="btn ok" data-pick="${idx}">Elegir</button>
        ${p.manual ? `<button class="btn danger" data-borrar="${idx}" title="Eliminar persona agregada">Eliminar</button>` : ''}
      </div>
    </div>`).join('');

  results.querySelectorAll('[data-pick]').forEach(btn => {
    btn.addEventListener('click', () => abrirModal(arr[+btn.dataset.pick]));
  });
  results.querySelectorAll('[data-borrar]').forEach(btn => {
    btn.addEventListener('click', () => borrarPersona(arr[+btn.dataset.borrar]));
  });
  refreshMeta();
}

/* ══════════════════════════════════
   MODAL DE ENTREGA
══════════════════════════════════ */
/* Cantidades:
   - BRAZALETES = lo de la lista cargada (adultos con tope 2). Fijo para los del Excel.
     Para personas agregadas a mano se ingresa aquí (niños sin límite, adultos máx. 2).
   - ADICIONALES = personas extra que trae. Solo información para el reporte:
     NO suman brazaletes. */
const leer = inp => Math.max(0, parseInt(inp.value, 10) || 0);

// cantidades editables: agregados a mano, o del Excel que declararon 0 niños y 0 adultos
// (si no, alguien que marcó "No" y vino igual no podría recibir brazaletes)
const editable     = p => !!p && (p.manual || p.ninos + p.adultos === 0);
const listaNinos   = () => (editable(selected) ? leer(inpNinosM) : selected?.ninos ?? 0);
const listaAdultos = () => Math.min(MAX_ADULTOS, editable(selected) ? leer(inpAdultosM) : selected?.adultos ?? 0);
const adNinos      = () => (chkAdicional.checked ? leer(inpNinosAd) : 0);
const adAdultos    = () => (chkAdicional.checked ? leer(inpAdultosAd) : 0);

function pintarTotal() {
  const n = listaNinos(), a = listaAdultos();
  bTotal.textContent   = n + a;
  detTotal.textContent = `${n} niño${n !== 1 ? 's' : ''} · ${a} adulto${a !== 1 ? 's' : ''}`;
}

function mostrarAdicional(on) {
  chkAdicional.checked       = on;
  boxAdicional.style.display = on ? 'grid' : 'none';
  if (!on) { inpNinosAd.value = 0; inpAdultosAd.value = 0; }
}
chkAdicional.addEventListener('change', () => mostrarAdicional(chkAdicional.checked));

function abrirModal(p) {
  selected = p;
  selectedPill.innerHTML = `
    <span class="chip">DNI</span>         <b>${escHtml(p.dni)}</b>
    <span class="chip">COLABORADOR</span> <b>${escHtml(p.nombre)}</b>
    <span class="chip">ÁREA</span>        <b>${escHtml(p.area || '—')}</b>
    ${p.celular ? `<span class="chip">CEL.</span> <b>${escHtml(p.celular)}</b>` : ''}
    ${chipConfirma(p)}`;
  // los del Excel: cantidades fijas; agregados a mano: se ingresan con los contadores
  const edit = editable(p);
  bNinosLista.style.display   = bAdultosLista.style.display = edit ? 'none' : 'block';
  stNinosM.style.display      = stAdultosM.style.display    = edit ? 'flex' : 'none';
  bNinosLista.textContent     = p.ninos;
  bAdultosLista.textContent   = Math.min(MAX_ADULTOS, p.adultos);
  inpNinosM.value = 0;
  inpAdultosM.value = 0;
  tituloLista.textContent     = p.manual ? 'BRAZALETES A ENTREGAR (agregado en el evento)'
                              : edit     ? 'BRAZALETES A ENTREGAR (en la lista declaró 0 niños y 0 adultos)'
                              :            'BRAZALETES SEGÚN LA LISTA CARGADA';
  notaAdLista.textContent     = edit ? `Máx. ${MAX_ADULTOS}`
                              : p.adultos > MAX_ADULTOS ? `Declaró ${p.adultos}, máx. ${MAX_ADULTOS}` : '';
  txtComentario.value = '';
  chkEntrega.checked  = false;
  mostrarAdicional(false);
  pintarTotal();
  modalConfirm.classList.add('open');
}

function cerrarModal() {
  modalConfirm.classList.remove('open');
  selected = null;
}

document.querySelectorAll('[data-step]').forEach(b => {
  b.addEventListener('click', () => {
    const { inp, max } = STEPPERS[b.dataset.step];
    inp.value = Math.min(max, Math.max(0, leer(inp) + Number(b.dataset.delta)));
    pintarTotal();
  });
});
[inpNinosM, inpNinosAd, inpAdultosAd].forEach(i => i.addEventListener('input', pintarTotal));
inpAdultosM.addEventListener('input', () => {
  if (leer(inpAdultosM) > MAX_ADULTOS) {
    inpAdultosM.value = MAX_ADULTOS;
    showToast(`Máximo ${MAX_ADULTOS} brazaletes de adulto.`);
  }
  pintarTotal();
});

btnConfirm.addEventListener('click', async () => {
  if (btnConfirm.disabled || !selected) return;
  const ninos   = listaNinos();
  const adultos = listaAdultos();
  if (ninos + adultos === 0) return showToast('Indica al menos un brazalete.');
  if (!chkEntrega.checked)   return showToast('Marca el check de entrega para confirmar.');
  const q = quedan();
  if (ninos + adultos > q &&
      !confirm(`Solo quedan ${Math.max(0, q)} brazaletes y vas a entregar ${ninos + adultos}.\n¿Registrar la entrega de todas formas?`)) return;

  const p     = selected;
  const datos = {
    entregado:   true,
    timestamp:   new Date().toISOString(),
    ninos,                              // brazaletes de niño
    adultos,                            // brazaletes de adulto
    brazaletes:  ninos + adultos,
    ninosAdic:   adNinos(),             // personas adicionales: solo informativo
    adultosAdic: adAdultos(),
    comentario: safe(txtComentario.value) || null,
  };

  btnConfirm.disabled    = true;
  const oldText          = btnConfirm.textContent;
  btnConfirm.textContent = 'Confirmando...';
  try {
    // registro atómico: si otro equipo ya lo entregó, no se duplica
    const res = await runTransaction(ref(rtdb, `${RTDB_PATH}/${p.dni}`), actual => (actual?.entregado ? undefined : datos));
    cerrarModal();
    showToast(res.committed
      ? `Entregado ✅ ${datos.brazaletes} brazalete${datos.brazaletes !== 1 ? 's' : ''} (${ninos} niño${ninos !== 1 ? 's' : ''}, ${adultos} adulto${adultos !== 1 ? 's' : ''}) a ${p.nombre}`
      : `${p.nombre} ya fue registrado por otro equipo.`, 4500);
  } catch (err) {
    console.error(err);
    showToast('Error al confirmar: ' + (err.code ?? err.message), 5000);
  } finally {
    btnConfirm.textContent = oldText;
    btnConfirm.disabled    = false;
  }
});

$('btnClearSel').addEventListener('click', cerrarModal);
$('btnCloseModalConfirm').addEventListener('click', cerrarModal);
modalConfirm.addEventListener('click', e => { if (e.target === modalConfirm) cerrarModal(); });

/* ══════════════════════════════════
   AGREGAR PERSONA (no está en la lista)
══════════════════════════════════ */
const modalNueva = $('modalNueva');
const nvDni      = $('nvDni');
const nvNombre   = $('nvNombre');
const nvArea     = $('nvArea');
const nvCelular  = $('nvCelular');
const nvError    = $('nvError');

function errorNueva(msg) {
  nvError.textContent   = msg;
  nvError.style.display = msg ? 'block' : 'none';
}

$('btnNuevaPersona').addEventListener('click', () => {
  // si lo buscado parece un DNI, se prellena
  const q = safe(qInput.value);
  nvDni.value     = /^\d{7,8}$/.test(q) ? normDni(q) : '';
  nvNombre.value  = /^\d+$/.test(q) ? '' : q;
  nvArea.value    = '';
  nvCelular.value = '';
  $('areasList').innerHTML = [...new Set(people.map(p => p.area).filter(Boolean))].sort()
    .map(a => `<option value="${escHtml(a)}"></option>`).join('');
  errorNueva('');
  modalNueva.classList.add('open');
  (nvDni.value ? nvNombre : nvDni).focus();
});

/* Solo se pueden borrar personas creadas en la app (manual: true) y sin entrega registrada.
   Las que vienen del Excel no se borran desde aquí. */
async function borrarPersona(p) {
  if (!p?.manual) return showToast('Solo se pueden eliminar personas agregadas en la app.');
  if (isDelivered(p.dni)) return showToast('Ya tiene entrega registrada: primero revierte la entrega en el historial.', 5000);
  if (!confirm(`¿Eliminar a ${p.nombre} (DNI ${p.dni})?\nFue agregado en la app; se quitará de la lista.`)) return;
  try {
    // se vuelve a verificar en la base por si otro equipo lo entregó o vino en un Excel nuevo
    const [snapP, snapE] = await Promise.all([
      get(ref(rtdb, `${PERSONAS_PATH}/${p.dni}`)),
      get(ref(rtdb, `${RTDB_PATH}/${p.dni}`)),
    ]);
    if (snapP.val()?.manual !== true) return showToast('Esta persona ya no figura como agregada en la app; no se eliminó.', 5000);
    if (snapE.val()?.entregado)       return showToast('Otro equipo ya registró su entrega; no se eliminó.', 5000);
    await remove(ref(rtdb, `${PERSONAS_PATH}/${p.dni}`));
    showToast(`${p.nombre} eliminado.`);
  } catch (err) {
    showToast('Error al eliminar: ' + (err.code ?? err.message));
  }
}

const cerrarNueva = () => modalNueva.classList.remove('open');
$('btnCerrarNueva').addEventListener('click', cerrarNueva);
$('btnCancelarNueva').addEventListener('click', cerrarNueva);

$('btnGuardarNueva').addEventListener('click', async () => {
  const dni    = normDni(nvDni.value);
  const nombre = safe(nvNombre.value);
  if (!dni)    return errorNueva('Ingresa un DNI válido (solo números o letras).');
  if (!nombre) return errorNueva('Ingresa los nombres y apellidos.');

  const existente = peopleMap.get(dni);
  if (existente) {
    errorNueva('');
    cerrarNueva();
    if (isDelivered(dni)) return showToast(`${existente.nombre} ya está en la lista y ya recibió sus brazaletes.`, 5000);
    showToast(`${existente.nombre} ya estaba en la lista.`);
    return abrirModal(existente);
  }

  const persona = { nombre, area: safe(nvArea.value), celular: safe(nvCelular.value), ninos: 0, adultos: 0, manual: true };
  try {
    // atómico: si otro equipo creó ese DNI al mismo tiempo (o vino en un Excel recién cargado), no se pisa
    const res = await runTransaction(ref(rtdb, `${PERSONAS_PATH}/${dni}`), actual => (actual ? undefined : persona));
    if (!res.committed) return errorNueva('Ese DNI acaba de registrarse desde otro equipo. Búscalo en la lista.');
    cerrarNueva();
    showToast(`✓ ${nombre} agregado.`);
    abrirModal(normalizePerson(dni, persona));
  } catch (err) {
    errorNueva('Error al guardar: ' + (err.code ?? err.message));
  }
});

/* ══════════════════════════════════
   HISTORIAL
══════════════════════════════════ */
/* personas adicionales (solo informativo) → "1 niño, 2 adultos" */
function adicionalesTxt(e) {
  const n = entero(e.ninosAdic), a = entero(e.adultosAdic);
  return [n && `${n} niño${n !== 1 ? 's' : ''}`, a && `${a} adulto${a !== 1 ? 's' : ''}`].filter(Boolean).join(', ');
}

function renderHistory() {
  const term = sinTildes(histQ.value);
  const rows = Object.entries(entregas)
    .filter(([, e]) => e?.entregado)
    .map(([dni, e]) => ({ dni, e, p: peopleMap.get(dni) }))
    .sort((a, b) => new Date(b.e.timestamp) - new Date(a.e.timestamp))
    .filter(r => !term || r.dni.includes(term) || sinTildes(r.p?.nombre).includes(term));

  hist.innerHTML = rows.map(r => `
    <tr>
      <td class="mono">${escHtml(fmtFecha(r.e.timestamp))}</td>
      <td class="mono">${escHtml(r.dni)}</td>
      <td>${escHtml(r.p?.nombre ?? '—')}${r.p?.manual ? ' <span class="chip tag-manual">nuevo</span>' : ''}</td>
      <td>${escHtml(r.p?.area ?? '—')}</td>
      <td class="mono">${entero(r.e.ninos)}</td>
      <td class="mono">${entero(r.e.adultos)}</td>
      <td class="mono"><b>${entero(r.e.brazaletes)}</b></td>
      <td style="font-size:12px;">${adicionalesTxt(r.e)}</td>
      <td style="max-width:240px;">${escHtml(r.e.comentario || '')}</td>
      <td><button class="btn danger" data-undo="${escHtml(r.dni)}">Revertir</button></td>
    </tr>`).join('');

  hist.querySelectorAll('[data-undo]').forEach(b => {
    b.addEventListener('click', async () => {
      const dni = b.dataset.undo;
      const nombre = peopleMap.get(dni)?.nombre ?? `DNI ${dni}`;
      if (!confirm(`¿Revertir la entrega de ${nombre}? Volverá a pendientes.`)) return;
      try {
        await remove(ref(rtdb, `${RTDB_PATH}/${dni}`));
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
   LISTA → FILTRO + TOTAL PARRILLA
══════════════════════════════════ */
function aplicarLista() {
  if (people.length !== lastTotal) {
    lastTotal = people.length;
    update(ref(rtdb, `${RTDB_PATH}/__meta`), { total: people.length }).catch(() => {});
  }
  populateFilter(areaFilter, people.map(p => p.area), 'Todas las áreas');
  render();
}

/* ══════════════════════════════════
   CARGAR LISTA DESDE EXCEL (una fila por colaborador)
   Encabezados (se reconocen por cómo empiezan):
   Numero · Datos del colaborador… · DNI - Colaborador · Área · ¿Confirmas tu participación… ·
   ¿Cuántos hijos… · Cuantos adultos…
   Se cargan TODOS (participen o no): la confirmación solo se muestra como dato.
══════════════════════════════════ */
function pickField(row, ...prefijos) {
  const entry = Object.entries(row).find(([k]) => prefijos.some(p => normHeader(k).startsWith(p)));
  return safe(entry?.[1]);
}

const fileLista = $('fileLista');
$('btnCargarLista').addEventListener('click', () => fileLista.click());

fileLista.addEventListener('change', async () => {
  const file = fileLista.files[0];
  fileLista.value = '';
  if (!file) return;
  if (typeof XLSX === 'undefined') { showToast('La librería Excel no cargó. Recarga la página.'); return; }

  try {
    const wb   = XLSX.read(await file.arrayBuffer(), { type: 'array' });
    // raw:false → valores tal como se ven en Excel (DNI con su 0 inicial)
    const rows = XLSX.utils.sheet_to_json(wb.Sheets[wb.SheetNames[0]], { defval: '', raw: false });

    const lista = {};
    let sinDni = 0, repetidos = 0;
    for (const row of rows) {
      const dni    = normDni(pickField(row, 'dni'));
      const nombre = pickField(row, 'datos del colaborador', 'nombre');
      if (!dni && !nombre) continue;                         // fila vacía
      if (!dni) { sinDni++; continue; }
      if (lista[dni]) repetidos++;                           // si se repite, queda la última fila

      lista[dni] = {
        nombre,
        celular:  pickField(row, 'numero', 'celular'),
        area:     pickField(row, 'area'),
        confirma: pickField(row, 'confirmas'),
        ninos:    entero(pickField(row, 'cuantos hijos')),
        adultos:  entero(pickField(row, 'cuantos adultos')),
      };
    }

    const total = Object.keys(lista).length;
    if (!total) { showToast('No se encontraron filas válidas (revisa la columna "DNI - Colaborador").', 5000); return; }

    // que no vienen en el Excel pero se conservan:
    //  - personas agregadas a mano en la página
    //  - personas que YA recibieron brazaletes (si no, la entrega quedaría sin nombre en historial y reporte)
    const actuales   = (await get(ref(rtdb, PERSONAS_PATH))).val() ?? {};
    const manuales   = Object.entries(actuales).filter(([dni, d]) => d?.manual === true && !lista[dni]);
    const conEntrega = Object.entries(actuales).filter(([dni, d]) => d?.manual !== true && !lista[dni] && isDelivered(dni));
    for (const [dni, d] of [...manuales, ...conEntrega]) lista[dni] = d;

    const avisos = [
      sinDni            && `• ${sinDni} fila(s) sin DNI (no se cargan)`,
      repetidos         && `• ${repetidos} DNI repetido(s): se usa la última fila`,
      manuales.length   && `• Se conservan ${manuales.length} persona(s) agregadas a mano`,
      conEntrega.length && `• Se conservan ${conEntrega.length} persona(s) que no están en el Excel pero ya recibieron brazaletes`,
    ].filter(Boolean).join('\n');
    if (!confirm(
      `Se cargarán ${total} colaborador${total !== 1 ? 'es' : ''}.\n` +
      (avisos ? `${avisos}\n` : '') +
      `\nEsto REEMPLAZA la lista actual (las entregas ya hechas se conservan). ¿Continuar?`)) return;

    await set(ref(rtdb, PERSONAS_PATH), lista);
    showToast(`✓ Lista cargada: ${total} colaboradores.`, 4000);
  } catch (err) {
    console.error(err);
    showToast('Error al leer el Excel: ' + (err.message ?? err.code));
  }
});

/* ══════════════════════════════════
   EXPORTAR XLSX
══════════════════════════════════ */
$('btnExportXlsx').addEventListener('click', () => {
  if (typeof XLSX === 'undefined') { showToast('La librería Excel no cargó. Recarga la página.'); return; }
  if (!people.length)              { showToast('No hay datos para exportar.'); return; }

  // entregas cuya persona ya no está en la lista: igual van al reporte
  const huerfanos = Object.keys(entregas)
    .filter(dni => entregas[dni]?.entregado && !peopleMap.has(dni))
    .map(dni => normalizePerson(dni, { nombre: '(no está en la lista)' }));

  const filas = [...people, ...huerfanos].map(p => {
    const e = entregas[p.dni];
    return {
      'DNI - Colaborador':      p.dni,
      'Colaborador':            p.nombre,
      'Celular':                p.celular,
      'Área':                   p.area,
      'Confirmó participación': p.manual ? 'Agregado en el evento' : p.confirma,
      'Niños declarados':       p.manual ? '' : p.ninos,
      'Adultos declarados':     p.manual ? '' : p.adultos,
      'Niños adicionales (info)': e?.entregado ? (e.ninosAdic ?? 0) : '',
      'Adultos adicionales (info)':e?.entregado ? (e.adultosAdic ?? 0) : '',
      'Niños entregados':       e?.entregado ? (e.ninos ?? 0) : '',
      'Adultos entregados':     e?.entregado ? (e.adultos ?? 0) : '',
      'Brazaletes entregados':  e?.entregado ? (e.brazaletes ?? 0) : '',
      'Comentario':             e?.comentario ?? '',
      'Estado':                 e?.entregado ? 'ENTREGADO' : 'PENDIENTE',
      'Fecha entrega':          e?.entregado && e.timestamp ? fmtFecha(e.timestamp) : '',
      _ts:                      e?.timestamp ?? '',
    };
  }).sort((a, b) => {
    if (a['Estado'] !== b['Estado']) return a['Estado'] === 'ENTREGADO' ? -1 : 1;
    if (a['Estado'] === 'ENTREGADO') return a._ts.localeCompare(b._ts);
    return a['Colaborador'].localeCompare(b['Colaborador'], 'es');
  });

  const ws = XLSX.utils.json_to_sheet(filas.map(({ _ts, ...f }) => f));
  ws['!cols'] = [
    { wch: 12 }, { wch: 34 }, { wch: 12 }, { wch: 26 }, { wch: 20 }, { wch: 9 }, { wch: 9 },
    { wch: 10 }, { wch: 10 }, { wch: 9 },  { wch: 9 },  { wch: 11 }, { wch: 36 }, { wch: 12 }, { wch: 20 },
  ];
  const wb = XLSX.utils.book_new();
  XLSX.utils.book_append_sheet(wb, ws, 'Brazaletes');
  XLSX.writeFile(wb, `DinoPark2026_${new Date().toISOString().slice(0, 10)}.xlsx`);
});

$('btnReload').addEventListener('click', () => location.reload());
$('btnVolver').addEventListener('click', () => { location.href = 'parrilla.html'; });

/* ══════════════════════════════════
   HAMBURGER
══════════════════════════════════ */
const btnHamburger  = $('btnHamburger');
const headerActions = $('headerActions');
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
areaFilter.addEventListener('change', searchPeople);

/* ══════════════════════════════════
   AUTH + CARGA (solo RTDB; nada de ficha social)
══════════════════════════════════ */
onAuthStateChanged(auth, user => {
  if (!user) { window.location.href = 'index.html'; return; }

  unsubRTDB?.();
  unsubRTDB = onValue(ref(rtdb, RTDB_PATH), snap => {
    const { __meta, personas, ...rest } = snap.val() ?? {};
    stock     = Number.isFinite(__meta?.stock) ? __meta.stock : STOCK_INICIAL;
    entregas  = rest;
    people    = Object.entries(personas ?? {})
      .map(([dni, d]) => normalizePerson(dni, d))
      .sort((a, b) => a.nombre.localeCompare(b.nombre, 'es'));
    peopleMap = new Map(people.map(p => [p.dni, p]));
    aplicarLista();
  }, err => {
    showToast('Error leyendo datos: ' + (err.code ?? ''));
  });
});
