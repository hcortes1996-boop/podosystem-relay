/**
 * nombre-sede.js — El nombre con el que se ENSEÑA una consulta que está en un grupo (punto 127, 21-12-2026).
 *
 * Las clínicas con varias consultas se llaman «nombre + localidad» (Francisco, 19-12-2026): «Clínica
 * Merino Sevilla», «Clínica Merino Dos Hermanas». Pero el nombre que guarda el relay lo puso el alta o
 * el panel, y `sync-agenda` no lo toca. Así que en la prueba de Merino una web decía «Clínica del Pie
 * Merino — Sede Sevilla» (el alta de entonces) y la otra solo «Clínica del Pie Merino» (la original).
 *
 * La regla es la misma que `conNombresVisibles` del PC (grupo_consultas.js, punto 123), para que el
 * PC y la web digan lo mismo:
 *   · Se saca el nombre común de cada consulta: sin el «— Sede X» del formato antiguo y sin la
 *     localidad final si ya la lleva («Clínica Merino Sevilla» con ciudad Sevilla → «Clínica Merino»).
 *   · Si dos consultas del grupo tienen el mismo nombre común, se enseña «común + localidad».
 *   · Si no se repite, se enseña tal cual, salvo el «— Sede X» antiguo, que pasa a «común X».
 *   · Sin localidad conocida no se inventa nada: se queda el nombre guardado.
 *
 * ⚠️ Solo cambia lo que se ENSEÑA. No escribe en `clinicas.nombre`: ese campo lo pone el panel y lo
 * leen el correo de recuperación, el panel y Stripe; reescribirlo sería tocar datos para arreglar una
 * presentación.
 */
'use strict';

const norm = s => String(s || '').normalize('NFD').replace(/[\u0300-\u036f]/g, '')
  .trim().toLowerCase().replace(/\s+/g, ' ');

const SEDE_ANTIGUA = /\s+[—–-]\s+Sede\s+(.+)$/i;

/** { comun, localidad, antiguo } de una consulta. */
function partes(nombre, ciudad) {
  let comun = String(nombre || '').trim().replace(/\s+/g, ' ');
  let localidad = String(ciudad || '').trim().replace(/\s+/g, ' ');
  let antiguo = false;
  const m = comun.match(SEDE_ANTIGUA);
  if (m) {
    antiguo = true;
    comun = comun.slice(0, m.index).trim();
    if (!localidad) localidad = m[1].trim();
  }
  if (localidad && norm(comun).endsWith(' ' + norm(localidad))) {
    comun = comun.slice(0, comun.length - localidad.length).trim();
  }
  return { comun, localidad, antiguo };
}

/**
 * Recibe las consultas de un grupo ({ id|clinicaId, nombre, ciudad }) y devuelve un Map id → nombre
 * para enseñar.
 */
function nombresVisibles(consultas) {
  const lista = (Array.isArray(consultas) ? consultas : []).map(c => ({
    id: c.clinicaId || c.id, nombre: String(c.nombre || '').trim(), ...partes(c.nombre, c.ciudad),
  }));
  const veces = new Map();
  for (const c of lista) if (c.comun) veces.set(norm(c.comun), (veces.get(norm(c.comun)) || 0) + 1);
  const out = new Map();
  for (const c of lista) {
    const repetido = (veces.get(norm(c.comun)) || 0) > 1;
    if (c.localidad && (repetido || c.antiguo)) out.set(c.id, `${c.comun} ${c.localidad}`);
    else out.set(c.id, c.nombre);
  }
  return out;
}

/** El nombre para enseñar de UNA consulta, mirando su grupo. Sin grupo, su nombre tal cual. */
function nombreVisible(db, clinica) {
  const nombre = String(clinica?.nombre || '');
  try {
    const g = db.prepare('SELECT grupoId FROM grupo_miembros WHERE clinicaId = ?').get(clinica.id);
    if (!g) return nombre;
    const filas = db.prepare(`SELECT c.id, c.nombre, c.ciudad FROM grupo_miembros m JOIN clinicas c ON c.id = m.clinicaId
                               WHERE m.grupoId = ?`).all(g.grupoId);
    return nombresVisibles(filas).get(clinica.id) || nombre;
  } catch (_) {
    // Una base sin las tablas del grupo (pruebas antiguas, restauración vieja) no tumba la web.
    return nombre;
  }
}

/**
 * Las OTRAS consultas activas del grupo de una clínica, con su nombre para enseñar
 * ([{ id, nombre }], en el orden del nombre). Sin grupo, o solo ella, lista vacía.
 * Lo usa la web de citas para que el paciente pueda cambiar de sede (21-12-2026).
 */
function otrasSedes(db, clinica) {
  try {
    const g = db.prepare('SELECT grupoId FROM grupo_miembros WHERE clinicaId = ?').get(clinica.id);
    if (!g) return [];
    const filas = db.prepare(`SELECT c.id, c.nombre, c.ciudad, c.activa FROM grupo_miembros m JOIN clinicas c ON c.id = m.clinicaId
                               WHERE m.grupoId = ?`).all(g.grupoId);
    const visibles = nombresVisibles(filas);
    return filas
      .filter(f => f.id !== clinica.id && Number(f.activa) === 1)
      .map(f => ({ id: f.id, nombre: visibles.get(f.id) || f.nombre || '' }))
      .sort((a, b) => a.nombre.localeCompare(b.nombre, 'es'));
  } catch (_) {
    return [];
  }
}

/**
 * La localidad de ESTA consulta si en su grupo se distingue por ella (el nombre común se repite, o
 * lleva el «— Sede X» antiguo); si no, null. Francisco, 22-12-2026: en el móvil la cabecera esconde
 * el nombre y no se veía en qué sede estaba el paciente — «que ponga Sevilla o Dos Hermanas si el
 * nombre coincide».
 */
function localidadSiSeRepite(db, clinica) {
  try {
    const g = db.prepare('SELECT grupoId FROM grupo_miembros WHERE clinicaId = ?').get(clinica.id);
    if (!g) return null;
    const filas = db.prepare(`SELECT c.id, c.nombre, c.ciudad FROM grupo_miembros m JOIN clinicas c ON c.id = m.clinicaId
                               WHERE m.grupoId = ?`).all(g.grupoId);
    const yo = filas.find(f => f.id === clinica.id);
    if (!yo) return null;
    // La misma condición que `nombresVisibles`: hay localidad, y el nombre común se repite en el
    // grupo o venía con el «— Sede X» antiguo. (No vale comparar con el nombre guardado: «Clínica
    // Merino Sevilla» ya lleva la localidad y también hay que decirla.)
    const mia = partes(yo.nombre, yo.ciudad);
    if (!mia.localidad) return null;
    const repetido = filas.filter(f => norm(partes(f.nombre, f.ciudad).comun) === norm(mia.comun)).length > 1;
    return (repetido || mia.antiguo) ? mia.localidad : null;
  } catch (_) {
    return null;
  }
}

module.exports = { nombresVisibles, nombreVisible, otrasSedes, localidadSiSeRepite, partes };
