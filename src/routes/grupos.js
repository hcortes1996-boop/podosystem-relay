/**
 * grupos.js — Varias consultas del mismo podólogo (11-12-2026)
 *
 *   POST   /api/grupo/invitacion          (X-Api-Key) — crea un código para que otra consulta se una
 *   POST   /api/grupo/unirse              (X-Api-Key) — se une con ese código
 *   GET    /api/grupo                     (X-Api-Key) — mi grupo: las consultas y sus podólogos
 *   DELETE /api/grupo                     (X-Api-Key) — salir del grupo
 *   GET    /api/grupo/huecos/:clinicaId   (X-Api-Key) — la semana de otra consulta, libre/ocupado
 *   POST   /api/grupo/cita                (X-Api-Key) — dar una cita en otra consulta
 *
 * ── Qué se comparte y qué no ─────────────────────────────────────────────────
 *
 * Decidido por Francisco el 11-12-2026: cada consulta tiene SUS pacientes en SU PC; las
 * consultas no comparten fichas ni historiales. Entre ellas solo viaja lo imprescindible:
 * los huecos (libre/ocupado, sin nombres, lo mismo que ya ve cualquiera en la web de citas),
 * los podólogos (nombre y color, también públicos en la web) y la cita que una consulta da
 * para la otra.
 *
 * Esa cita sí lleva nombre y teléfono, y por eso **llega cifrada**: la cifra el PC que la da
 * con la clave del grupo y solo la descifra el PC que la recibe. El relay la guarda como texto
 * ilegible hasta que el PC de destino la recoge, y entonces la borra (`/reservas/:id/sincronizar`).
 *
 * ── La clave del grupo nunca pasa por aquí ───────────────────────────────────
 *
 * El código de invitación tiene dos partes: `id` (lo que el relay ve, para encontrar la
 * invitación) y `secreto` (que no sale nunca de los dos PC). Del secreto, el PC deriva dos
 * claves con scrypt: una ENVUELVE la clave del grupo y la otra es la PRUEBA de que quien se
 * une tiene el código entero. El relay guarda la clave envuelta y el hash de la prueba; con
 * eso no puede ni desenvolver la clave ni hacerse pasar por una consulta.
 *
 * La prueba existe para que no baste con el `id`: sin ella, quien adivinara un id de ocho
 * letras en la media hora que vive se colaría en el grupo y vería los huecos de las consultas.
 *
 * ── Las citas entran por la puerta de siempre ────────────────────────────────
 *
 * Una cita dada desde otra consulta es una fila más de `reservas` (`origen = 'grupo'`), así
 * que el PC de destino la recoge con `/reservas-nuevas`, igual que una reserva web: el mismo
 * bloqueo atómico, la misma recogida de una en una, el mismo «si no se guardó, no se marca».
 * Lo que NO hace, a diferencia de la web: ni veto de faltas (quien la da es personal de la
 * clínica, que decide), ni días mínimos de antelación (se puede dar para hoy).
 */
'use strict';

const crypto = require('crypto');
const router = require('express').Router();
const auth   = require('../middleware/auth');
const { helpers } = require('./agenda');
const { genId, genApiKey } = require('../db');   // ids internos (grupo, reserva) y la clave de una consulta nueva
const rateLimit = require('express-rate-limit');
const { nombresVisibles } = require('../lib/nombre-sede');

const MINUTOS_INVITACION = 30;
const MAX_PAQUETE = 1_900_000;
const MAX_INTENTOS_INVITACION = 5;

/* ── Utilidades ───────────────────────────────────────────────── */

const grupoDe = (db, clinicaId) =>
  db.prepare('SELECT grupoId FROM grupo_miembros WHERE clinicaId = ?').get(clinicaId)?.grupoId || null;

const mismoGrupo = (db, a, b) => {
  const ga = grupoDe(db, a);
  return !!ga && ga === grupoDe(db, b);
};

const sha256 = (s) => crypto.createHash('sha256').update(String(s)).digest('hex');

/** Comparación en tiempo constante de dos hex de igual longitud. */
function igualesHex(a, b) {
  if (typeof a !== 'string' || typeof b !== 'string' || a.length !== b.length) return false;
  return crypto.timingSafeEqual(Buffer.from(a, 'hex'), Buffer.from(b, 'hex'));
}

const esFecha = (s) => typeof s === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(s);
const esHora  = (s) => typeof s === 'string' && /^\d{2}:\d{2}$/.test(s);

/** Fecha y minuto de ahora en España: las horas de la agenda son las de la consulta, no las del servidor. */
function ahoraEnEspana(ahora = new Date()) {
  const p = Object.fromEntries(new Intl.DateTimeFormat('en-CA', {
    timeZone: 'Europe/Madrid', year: 'numeric', month: '2-digit', day: '2-digit',
    hour: '2-digit', minute: '2-digit', hour12: false,
  }).formatToParts(ahora).map(x => [x.type, x.value]));
  const hora = p.hour === '24' ? '00' : p.hour;
  return { fecha: `${p.year}-${p.month}-${p.day}`, minutos: Number(hora) * 60 + Number(p.minute) };
}

function leerConfig(db, clinicaId) {
  const row = db.prepare('SELECT config FROM agenda_config WHERE clinicaId = ?').get(clinicaId);
  if (!row) return null;
  try { return JSON.parse(row.config); } catch (_) { return null; }
}

/** Podólogos ACTIVOS de una consulta, se publiquen o no en su web: quien da la cita es personal. */
function podologosDe(db, clinicaId) {
  return db.prepare(`SELECT id, nombre, apellido, color, horarioPublico FROM podologos_publicos
                      WHERE clinicaId = ? AND activo = 1 ORDER BY orden, nombre`).all(clinicaId);
}

function horarioPara(cfg, pod) {
  if (pod && pod.horarioPublico) {
    try { const h = JSON.parse(pod.horarioPublico); if (h && typeof h === 'object') return h; } catch (_) {}
  }
  return cfg.horario || {};
}

/**
 * Lo que ocupa un hueco para esta consulta y este podólogo: lo agregado (bloquea a todos),
 * lo de ese podólogo y las reservas que su PC aún no ha recogido. Mismas tres fuentes que
 * `/reservar-slot`, en el mismo orden de importancia.
 */
function ocupadas(db, clinicaId, podologoId, fecha) {
  const base = podologoId
    ? helpers.ocupadasPodologo(db, clinicaId, podologoId, fecha)
    : db.prepare('SELECT hora, duracion FROM citas_ocupadas WHERE clinicaId = ? AND fecha = ?').all(clinicaId, fecha);
  const pendientes = db.prepare(`SELECT hora, duracion FROM reservas
                                  WHERE clinicaId = ? AND fecha = ? AND estado = 'pendiente_pc'
                                    AND (podologoId IS NULL OR ? IS NULL OR podologoId = ?)`)
    .all(clinicaId, fecha, podologoId || null, podologoId || null);
  return [...base, ...pendientes];
}

/** Último día del que el relay conoce la ocupación de esa consulta (ver ventanaFin en agenda.js). */
function finDeVentana(cfg, horario, hoyStr) {
  const hoy = new Date(hoyStr + 'T00:00:00Z');
  const fin = helpers.ventanaFin(hoy, cfg.diasMax || 14, horario, cfg.ventana);
  return fin.toISOString().slice(0, 10);
}

/* ── Invitar y unirse ─────────────────────────────────────────── */

router.post('/grupo/invitacion', auth, (req, res) => {
  const { claveEnvuelta, pruebaHash, paquete } = req.body || {};
  if (paquete != null && (typeof paquete !== 'string' || paquete.length < 40 || paquete.length > MAX_PAQUETE)) {
    return res.status(400).json({ ok: false, error: 'La configuración tiene que ir cifrada (y no pasar de 1,9 MB)' });
  }
  if (typeof claveEnvuelta !== 'string' || claveEnvuelta.length < 40 || claveEnvuelta.length > 400
      || typeof pruebaHash !== 'string' || !/^[0-9a-f]{64}$/.test(pruebaHash)) {
    return res.status(400).json({ ok: false, error: 'Invitación mal formada' });
  }

  // La primera invitación crea el grupo. Quien invita queda dentro desde ese momento.
  let grupoId = grupoDe(req.db, req.clinicaId);
  // Base32 de Crockford (sin I, L, O ni U), igual que el secreto que pone el PC: el código
  // se dicta por teléfono o se copia de una pantalla, y una O por un 0 no debe romperlo.
  const ALF = '0123456789ABCDEFGHJKMNPQRSTVWXYZ';
  const id = [...crypto.randomBytes(8)].map(b => ALF[b % 32]).join('');
  const expiraEn = new Date(Date.now() + MINUTOS_INVITACION * 60000).toISOString();

  req.db.transaction(() => {
    if (!grupoId) {
      grupoId = 'g_' + genId(12);
      req.db.prepare('INSERT INTO grupos (id) VALUES (?)').run(grupoId);
      req.db.prepare('INSERT INTO grupo_miembros (clinicaId, grupoId) VALUES (?, ?)').run(req.clinicaId, grupoId);
    }
    // Una invitación viva por consulta: la nueva sustituye a la anterior sin usar.
    req.db.prepare('DELETE FROM grupo_invitaciones WHERE clinicaId = ? AND usadaEn IS NULL AND paraClinicaId IS NULL').run(req.clinicaId);
    req.db.prepare(`INSERT INTO grupo_invitaciones (id, grupoId, clinicaId, claveEnvuelta, pruebaHash, expiraEn, paquete)
                    VALUES (?,?,?,?,?,?,?)`).run(id, grupoId, req.clinicaId, claveEnvuelta, pruebaHash, expiraEn, paquete || null);
    // Las configuraciones de invitaciones caducadas no se guardan más de lo necesario.
    req.db.prepare('UPDATE grupo_invitaciones SET paquete = NULL WHERE paquete IS NOT NULL AND (expiraEn < ? OR usadaEn IS NOT NULL)').run(new Date().toISOString());
  })();

  console.log(`🏥 [grupo] invitación ${id} de ${req.clinicaId} (grupo ${grupoId})`);
  res.status(201).json({ ok: true, invitacionId: id, grupoId, expiraEn });
});

router.post('/grupo/unirse', auth, (req, res) => {
  const { invitacionId, prueba } = req.body || {};
  if (typeof invitacionId !== 'string' || typeof prueba !== 'string' || !/^[0-9a-f]{64}$/.test(prueba)) {
    return res.status(400).json({ ok: false, error: 'Código mal formado' });
  }

  const idLeido = invitacionId.trim().toUpperCase().replace(/O/g, '0').replace(/[IL]/g, '1');
  const inv = req.db.prepare('SELECT * FROM grupo_invitaciones WHERE id = ?').get(idLeido);
  // Un solo mensaje para «no existe», «caducada» y «ya usada»: no se da pista de cuál.
  const invalida = () => res.status(404).json({ ok: false, error: 'El código no es válido o ha caducado. Pide uno nuevo en la otra consulta.' });
  if (!inv || inv.usadaEn || new Date(inv.expiraEn) < new Date() || inv.intentos >= MAX_INTENTOS_INVITACION) return invalida();

  if (!igualesHex(sha256(prueba), inv.pruebaHash)) {
    req.db.prepare('UPDATE grupo_invitaciones SET intentos = intentos + 1 WHERE id = ?').run(inv.id);
    return invalida();
  }
  if (inv.clinicaId === req.clinicaId) {
    return res.status(409).json({ ok: false, error: 'Ese código es de esta misma consulta: hay que escribirlo en el PC de la otra.' });
  }
  if (inv.paraClinicaId) {
    return res.status(409).json({ ok: false, error: 'Ese código es de una sede nueva: se pega al instalar el ordenador de esa sede, en la pantalla de la licencia.' });
  }

  const actual = grupoDe(req.db, req.clinicaId);
  if (actual && actual !== inv.grupoId) {
    return res.status(409).json({ ok: false, error: 'Esta consulta ya está en otro grupo. Sal de él antes de unirte a este.' });
  }

  req.db.transaction(() => {
    if (!actual) req.db.prepare('INSERT INTO grupo_miembros (clinicaId, grupoId) VALUES (?, ?)').run(req.clinicaId, inv.grupoId);
    req.db.prepare('UPDATE grupo_invitaciones SET usadaEn = ?, usadaPor = ?, paquete = NULL WHERE id = ?')
      .run(new Date().toISOString(), req.clinicaId, inv.id);
  })();

  console.log(`🏥 [grupo] ${req.clinicaId} se une al grupo ${inv.grupoId}`);
  res.json({ ok: true, grupoId: inv.grupoId, claveEnvuelta: inv.claveEnvuelta });
});

router.get('/grupo', auth, (req, res) => {
  const grupoId = grupoDe(req.db, req.clinicaId);
  if (!grupoId) return res.json({ ok: true, grupoId: null, yo: req.clinicaId, consultas: [] });

  const filas = req.db.prepare(`SELECT c.id, c.nombre, c.direccion, c.ciudad, c.telefono, c.fuente, m.unidaEn
                                  FROM grupo_miembros m JOIN clinicas c ON c.id = m.clinicaId
                                 WHERE m.grupoId = ? ORDER BY m.unidaEn`).all(grupoId);
  // «Nombre + localidad» cuando dos consultas se llaman igual, lo que enseña la web (punto 127), va
  // APARTE en `nombreVisible`. `nombre` sigue siendo el guardado: el PC (3.16.7) saca de él y de la
  // ciudad la etiqueta corta «📍 Sevilla» (`conNombresVisibles`), y si le llegara ya con la
  // localidad pegada los nombres dejarían de repetirse y la etiqueta sería el nombre entero.
  const visibles = nombresVisibles(filas);
  const consultas = filas.map(c => {
    const cfg = leerConfig(req.db, c.id);
    return {
      clinicaId: c.id, nombre: c.nombre, nombreVisible: visibles.get(c.id) || c.nombre, direccion: c.direccion || '', ciudad: c.ciudad || '',
      telefono: c.telefono || '', unidaEn: c.unidaEn, esEsta: c.id === req.clinicaId,
      // Sede creada desde otra consulta y cuyo ordenador aún no se ha instalado.
      sinInstalar: c.fuente === 'sede',
      // Sin horario sincronizado no hay huecos que enseñar: el PC de esa consulta no ha
      // conectado nunca con el relay, o no tiene Citas Web activado.
      tieneAgenda: !!(cfg && cfg.horario),
      podologos: podologosDe(req.db, c.id).map(p => ({ id: p.id, nombre: p.nombre, apellido: p.apellido || '', color: p.color })),
    };
  });
  res.json({ ok: true, grupoId, yo: req.clinicaId, consultas, planGrupo: planDelGrupo(req.db, grupoId) });
});

/**
 * El plan con el que trabaja el grupo: el mayor entre las licencias ACTIVAS de sus consultas
 * (14-12-2026). Una sede aún sin licencia propia trabaja con él, y si la central cambia de plan
 * la sede lo sigue sola. null si ninguna consulta del grupo tiene licencia activa enlazada: el PC
 * entonces se queda con lo que tenía, porque un `licencias.clinicaId` sin rellenar (ya pasó el
 * 27-08) no debe bajarle el plan a nadie.
 */
const ORDEN_PLANES = ['basico', 'clinica', 'red'];
function planDelGrupo(db, grupoId) {
  try {
    const planes = db.prepare(`SELECT l.plan FROM licencias l JOIN grupo_miembros m ON m.clinicaId = l.clinicaId
                                WHERE m.grupoId = ? AND l.estado = 'active'`).all(grupoId).map(r => r.plan);
    return planes.filter(p => ORDEN_PLANES.includes(p)).sort((a, b) => ORDEN_PLANES.indexOf(b) - ORDEN_PLANES.indexOf(a))[0] || null;
  } catch (_) { return null; }
}

router.delete('/grupo', auth, (req, res) => {
  const grupoId = grupoDe(req.db, req.clinicaId);
  if (!grupoId) return res.json({ ok: true, salida: false });
  req.db.transaction(() => {
    req.db.prepare('DELETE FROM grupo_miembros WHERE clinicaId = ?').run(req.clinicaId);
    req.db.prepare('DELETE FROM grupo_invitaciones WHERE clinicaId = ? AND usadaEn IS NULL').run(req.clinicaId);
    // Su agenda compartida, sus perfiles vinculados y lo que tenía por recoger salen con ella.
    req.db.prepare('DELETE FROM grupo_agendas WHERE clinicaId = ?').run(req.clinicaId);
    req.db.prepare('DELETE FROM grupo_personas_perfiles WHERE clinicaId = ?').run(req.clinicaId);
    req.db.prepare('DELETE FROM grupo_ordenes WHERE (clinicaId = ? OR desdeClinicaId = ?) AND hechaEn IS NULL').run(req.clinicaId, req.clinicaId);
    req.db.prepare('DELETE FROM grupo_datos WHERE clinicaId = ?').run(req.clinicaId);
    req.db.prepare('DELETE FROM grupo_envios WHERE para = ? OR desde = ?').run(req.clinicaId, req.clinicaId);
    limpiarPersonasHuerfanas(req.db, grupoId);
    const quedan = req.db.prepare('SELECT COUNT(*) n FROM grupo_miembros WHERE grupoId = ?').get(grupoId).n;
    if (!quedan) {
      req.db.prepare('DELETE FROM grupos WHERE id = ?').run(grupoId);
      req.db.prepare('DELETE FROM grupo_invitaciones WHERE grupoId = ?').run(grupoId);
      req.db.prepare('DELETE FROM grupo_personas WHERE grupoId = ?').run(grupoId);
    }
  })();
  console.log(`🏥 [grupo] ${req.clinicaId} sale del grupo ${grupoId}`);
  res.json({ ok: true, salida: true });
});

/* ── Huecos de otra consulta ──────────────────────────────────── */

/**
 * La semana de otra consulta del grupo, hueco a hueco: libre u ocupado, sin nombres.
 *
 * A diferencia de la rejilla de la web: sin días mínimos de antelación (la consulta puede dar
 * cita para hoy) y con TODOS los podólogos activos, se publiquen o no en la web. Lo que sí se
 * respeta igual: la ventana de la que el relay conoce la ocupación —más allá no se sabe qué
 * hay y no se ofrece, que es la lección de agosto— y los días bloqueados.
 */
function calcularHuecos(db, clinicaId, { desde, podologoId, duracion, ahora } = {}) {
  const cfg = leerConfig(db, clinicaId);
  if (!cfg || !cfg.horario) return { ok: true, dias: [], sinAgenda: true };

  const pods = podologosDe(db, clinicaId);
  let pod = null;
  if (podologoId) {
    pod = pods.find(p => p.id === podologoId);
    if (!pod) return { ok: false, status: 400, error: 'Ese podólogo no está en esa consulta' };
  } else if (pods.length > 1) {
    // Con varios podólogos, «libre» depende de con quién: se exige elegir. Con uno solo, es él.
    return { ok: false, status: 400, error: 'Elige el podólogo', podologos: pods.map(p => p.id) };
  } else if (pods.length === 1) {
    pod = pods[0];
  }

  const paso = Number(cfg.duracionSlot) || 30;
  const dur = Math.min(240, Math.max(5, Number(duracion) || paso));
  const horario = horarioPara(cfg, pod);
  const { fecha: hoy, minutos: minAhora } = ahoraEnEspana(ahora);
  const fin = finDeVentana(cfg, horario, hoy);
  const inicio = esFecha(desde) && desde >= hoy ? desde : hoy;

  const NOMBRES = ['Dom', 'Lun', 'Mar', 'Mié', 'Jue', 'Vie', 'Sáb'];
  const dias = [];
  for (let i = 0; i < 7; i++) {
    const d = new Date(inicio + 'T12:00:00Z');
    d.setUTCDate(d.getUTCDate() + i);
    const fecha = d.toISOString().slice(0, 10);
    const franjas = horario[String(d.getUTCDay())] || [];
    const enVentana = fecha >= hoy && fecha <= fin;
    const bloqueada = !!db.prepare('SELECT 1 FROM bloqueos WHERE clinicaId = ? AND fecha = ?').get(clinicaId, fecha);

    let slots = [];
    if (franjas.length) {
      const todos = helpers.generarSlots(franjas, paso, dur);
      if (enVentana && !bloqueada) {
        const libres = new Set(helpers.slotLibres(todos, ocupadas(db, clinicaId, pod?.id || null, fecha), dur));
        slots = todos.map(hora => {
          const pasada = fecha === hoy && helpers.timeToMinutes(hora) <= minAhora;
          return { hora, libre: libres.has(hora) && !pasada };
        });
      } else {
        slots = todos.map(hora => ({ hora, libre: false, motivo: bloqueada ? 'bloqueado' : 'fuera_ventana' }));
      }
    }
    dias.push({ fecha, nombre: NOMBRES[d.getUTCDay()], trabajado: franjas.length > 0, enVentana, bloqueada, slots });
  }
  return { ok: true, dias, duracionSlot: paso, duracion: dur, podologoId: pod?.id || null, ventanaFin: fin };
}

router.get('/grupo/huecos/:clinicaId', auth, (req, res) => {
  const destino = req.params.clinicaId;
  if (!mismoGrupo(req.db, req.clinicaId, destino)) {
    return res.status(403).json({ ok: false, error: 'Esa consulta no está en tu grupo' });
  }
  const r = calcularHuecos(req.db, destino, {
    desde: req.query.desde, podologoId: req.query.podologoId || null, duracion: req.query.duracion,
  });
  if (!r.ok) return res.status(r.status || 400).json(r);
  res.json(r);
});

/* ── Dar una cita en otra consulta ────────────────────────────── */

router.post('/grupo/cita', auth, (req, res) => {
  const { para, fecha, hora, podologoId, cifrado } = req.body || {};
  if (!para || !esFecha(fecha) || !esHora(hora)) {
    return res.status(400).json({ ok: false, error: 'Faltan la consulta, el día o la hora' });
  }
  // Nombre y teléfono van DENTRO del cifrado; aquí no se aceptan en claro.
  if (typeof cifrado !== 'string' || cifrado.length < 40 || cifrado.length > 8000) {
    return res.status(400).json({ ok: false, error: 'La cita tiene que ir cifrada' });
  }
  if (para === req.clinicaId) {
    return res.status(400).json({ ok: false, error: 'Para esta misma consulta, la cita se da en su agenda' });
  }
  if (!mismoGrupo(req.db, req.clinicaId, para)) {
    return res.status(403).json({ ok: false, error: 'Esa consulta no está en tu grupo' });
  }
  const destino = req.db.prepare('SELECT id FROM clinicas WHERE id = ? AND activa = 1').get(para);
  if (!destino) return res.status(404).json({ ok: false, error: 'Esa consulta no está activa' });

  const id = 'res_' + genId(10);
  try {
    const resultado = req.db.transaction(() => {
      // Se recalcula AQUÍ, dentro de la transacción, con la misma función que pintó la
      // rejilla: la última defensa no puede ser más débil que la pantalla.
      const h = calcularHuecos(req.db, para, { desde: fecha, podologoId: podologoId || null, duracion: req.body.duracion });
      if (!h.ok) return { error: h.error, status: h.status || 400 };
      const dia = h.dias[0];
      if (!dia || dia.fecha !== fecha) return { error: 'Ese día ya ha pasado', status: 409 };
      if (!dia.enVentana) return { error: 'Ese día no se puede dar todavía: la otra consulta no ha enviado su agenda hasta esa fecha.', status: 409 };
      const slot = dia.slots.find(s => s.hora === hora);
      if (!slot) return { error: 'Esa hora no está en el horario de la otra consulta', status: 409 };
      if (!slot.libre) return { error: 'Esa hora ya está ocupada. Elige otra.', status: 409 };

      const pod = h.podologoId;
      // Dónde se bloquea depende de cómo lee la ocupación la WEB de esa consulta, no de
      // cómo la lee esta pantalla. Sin podólogos publicados, la web solo mira
      // `citas_ocupadas` (agregada): un bloqueo en `citas_podologo` no lo vería y ofrecería
      // la misma hora a un paciente. Lo destapó test_grupos.js el 11-12-2026.
      const webPorPodologo = !!req.db.prepare(
        'SELECT 1 FROM podologos_publicos WHERE clinicaId = ? AND visibleEnWeb = 1 AND activo = 1').get(para);
      if (pod && webPorPodologo) {
        req.db.prepare('INSERT OR IGNORE INTO citas_podologo (clinicaId, fecha, hora, duracion, podologoId) VALUES (?,?,?,?,?)')
          .run(para, fecha, hora, h.duracion, pod);
      } else {
        req.db.prepare('INSERT OR IGNORE INTO citas_ocupadas (clinicaId, fecha, hora, duracion) VALUES (?,?,?,?)')
          .run(para, fecha, hora, h.duracion);
      }
      req.db.prepare(`INSERT INTO reservas (id, clinicaId, fecha, hora, duracion, nombre, telefono, podologoId, origen, desdeClinicaId, cifrado)
                      VALUES (?,?,?,?,?,?,?,?,?,?,?)`)
        .run(id, para, fecha, hora, h.duracion, '🔒', '', pod, 'grupo', req.clinicaId, cifrado);
      return { ok: true, duracion: h.duracion, podologoId: pod };
    })();

    if (!resultado.ok) return res.status(resultado.status).json({ ok: false, error: resultado.error });
    console.log(`🏥 [grupo] cita ${id}: ${req.clinicaId} → ${para} ${fecha} ${hora}`);
    res.status(201).json({ ok: true, reservaId: id, fecha, hora, duracion: resultado.duracion, podologoId: resultado.podologoId });
  } catch (e) {
    console.error('[grupo/cita]', e);
    res.status(500).json({ ok: false, error: 'No se pudo dar la cita' });
  }
});

/* ── Agenda única por persona (13-12-2026) ─────────────────────────────────────
 *
 *   GET    /api/grupo/personas            — quién es la misma persona en varias consultas, y su reparto
 *   PUT    /api/grupo/personas            — vincular perfiles y fijar el reparto
 *   DELETE /api/grupo/personas/:id        — deshacer el vínculo
 *   PUT    /api/grupo/agenda              — subir MI agenda (cifrada) para las otras consultas
 *   GET    /api/grupo/agendas             — bajar la de las otras (cifradas)
 *   POST   /api/grupo/anular              — pedir a otra consulta que anule una cita suya
 *   GET    /api/grupo/ordenes             — lo que otras consultas me piden
 *   POST   /api/grupo/ordenes/:id/hecha   — darlo por hecho (o decir por qué no)
 *
 * Decidido con Francisco: «la agenda es de la persona, no del local». Un podólogo que va a las
 * dos consultas tiene un perfil en cada PC; aquí se dice que son la misma persona y qué días
 * (mañana o tarde) está en cada una. El reparto lo aplica cada PC al horario que manda a la web,
 * así que la web y `calcularHuecos` lo respetan sin cambiar aquí nada de cómo se calculan.
 *
 * Cada cita sigue viviendo en el PC de su consulta. Lo que la otra ve de ella (hora, nombre,
 * teléfono) llega cifrado con la clave del grupo, y anularla desde la otra es una ORDEN que el
 * PC dueño recoge y aplica: aquí nunca se toca la cita. */

const BLOQUES = ['m', 't'];
const MAX_AGENDA = 1_500_000;

function validarReparto(reparto, clinicasDelGrupo) {
  if (reparto === null || reparto === undefined) return { ok: true, valor: null };
  if (typeof reparto !== 'object' || Array.isArray(reparto)) return { ok: false };
  const limpio = {};
  for (const [dia, bloques] of Object.entries(reparto)) {
    if (!/^[0-6]$/.test(dia) || !bloques || typeof bloques !== 'object') return { ok: false };
    limpio[dia] = {};
    for (const b of BLOQUES) {
      const v = bloques[b] == null ? '' : String(bloques[b]);
      if (v && !clinicasDelGrupo.has(v)) return { ok: false };
      limpio[dia][b] = v;           // '' = ese bloque no trabaja en ninguna
    }
  }
  return { ok: true, valor: limpio };
}

function personasDelGrupo(db, grupoId) {
  const personas = db.prepare('SELECT id, reparto FROM grupo_personas WHERE grupoId = ? ORDER BY creadaEn').all(grupoId);
  const perfiles = db.prepare('SELECT clinicaId, podologoId, personaId FROM grupo_personas_perfiles WHERE grupoId = ?').all(grupoId);
  return personas.map(p => ({
    id: p.id,
    reparto: p.reparto ? JSON.parse(p.reparto) : null,
    perfiles: perfiles.filter(f => f.personaId === p.id).map(f => ({ clinicaId: f.clinicaId, podologoId: f.podologoId || '' })),
  }));
}

function limpiarPersonasHuerfanas(db, grupoId) {
  db.prepare(`DELETE FROM grupo_personas WHERE grupoId = ? AND id NOT IN
                (SELECT personaId FROM grupo_personas_perfiles WHERE grupoId = ? GROUP BY personaId HAVING COUNT(*) >= 2)`)
    .run(grupoId, grupoId);
  db.prepare(`DELETE FROM grupo_personas_perfiles WHERE grupoId = ? AND personaId NOT IN (SELECT id FROM grupo_personas)`).run(grupoId);
}

router.get('/grupo/personas', auth, (req, res) => {
  const grupoId = grupoDe(req.db, req.clinicaId);
  if (!grupoId) return res.json({ ok: true, personas: [] });
  res.json({ ok: true, personas: personasDelGrupo(req.db, grupoId) });
});

router.put('/grupo/personas', auth, (req, res) => {
  const grupoId = grupoDe(req.db, req.clinicaId);
  if (!grupoId) return res.status(409).json({ ok: false, error: 'Esta consulta no está en ningún grupo' });
  const { id, perfiles, reparto } = req.body || {};
  const miembros = new Set(req.db.prepare('SELECT clinicaId FROM grupo_miembros WHERE grupoId = ?').all(grupoId).map(r => r.clinicaId));

  if (!Array.isArray(perfiles) || perfiles.length < 2 || perfiles.length > 10) {
    return res.status(400).json({ ok: false, error: 'Hacen falta al menos dos perfiles, de consultas distintas' });
  }
  const limpios = perfiles.map(p => ({ clinicaId: String(p?.clinicaId || ''), podologoId: String(p?.podologoId || '').slice(0, 64) }));
  if (limpios.some(p => !miembros.has(p.clinicaId))) return res.status(403).json({ ok: false, error: 'Un perfil es de una consulta que no está en tu grupo' });
  if (new Set(limpios.map(p => p.clinicaId)).size !== limpios.length) {
    return res.status(400).json({ ok: false, error: 'Una persona tiene un solo perfil en cada consulta' });
  }
  if (!limpios.some(p => p.clinicaId === req.clinicaId)) {
    return res.status(403).json({ ok: false, error: 'Solo se vinculan perfiles desde una de sus consultas' });
  }
  const r = validarReparto(reparto, miembros);
  if (!r.ok) return res.status(400).json({ ok: false, error: 'Reparto mal formado' });

  let personaId = id ? String(id) : null;
  if (personaId && !req.db.prepare('SELECT 1 FROM grupo_personas WHERE id = ? AND grupoId = ?').get(personaId, grupoId)) {
    return res.status(404).json({ ok: false, error: 'Ese vínculo ya no existe' });
  }
  req.db.transaction(() => {
    if (!personaId) {
      personaId = 'per_' + genId(10);
      req.db.prepare('INSERT INTO grupo_personas (id, grupoId, reparto) VALUES (?,?,?)').run(personaId, grupoId, r.valor ? JSON.stringify(r.valor) : null);
    } else {
      req.db.prepare('UPDATE grupo_personas SET reparto = ? WHERE id = ?').run(r.valor ? JSON.stringify(r.valor) : null, personaId);
    }
    // Un perfil está, como mucho, en una persona: vincularlo aquí lo saca de la que tuviera.
    req.db.prepare('DELETE FROM grupo_personas_perfiles WHERE personaId = ?').run(personaId);
    const ins = req.db.prepare(`INSERT INTO grupo_personas_perfiles (clinicaId, podologoId, personaId, grupoId) VALUES (?,?,?,?)
                                 ON CONFLICT(clinicaId, podologoId) DO UPDATE SET personaId = excluded.personaId, grupoId = excluded.grupoId`);
    for (const p of limpios) ins.run(p.clinicaId, p.podologoId, personaId, grupoId);
    limpiarPersonasHuerfanas(req.db, grupoId);
  })();
  console.log(`🏥 [grupo] persona ${personaId}: ${limpios.length} perfiles${r.valor ? ', con reparto' : ''}`);
  res.json({ ok: true, id: personaId, personas: personasDelGrupo(req.db, grupoId) });
});

router.delete('/grupo/personas/:id', auth, (req, res) => {
  const grupoId = grupoDe(req.db, req.clinicaId);
  if (!grupoId) return res.json({ ok: true });
  req.db.transaction(() => {
    req.db.prepare('DELETE FROM grupo_personas_perfiles WHERE personaId = ? AND grupoId = ?').run(req.params.id, grupoId);
    req.db.prepare('DELETE FROM grupo_personas WHERE id = ? AND grupoId = ?').run(req.params.id, grupoId);
  })();
  res.json({ ok: true, personas: personasDelGrupo(req.db, grupoId) });
});

router.put('/grupo/agenda', auth, (req, res) => {
  const grupoId = grupoDe(req.db, req.clinicaId);
  if (!grupoId) return res.status(409).json({ ok: false, error: 'Esta consulta no está en ningún grupo' });
  const { cifrado } = req.body || {};
  if (typeof cifrado !== 'string' || cifrado.length < 40 || cifrado.length > MAX_AGENDA) {
    return res.status(400).json({ ok: false, error: 'La agenda tiene que ir cifrada (y no pasar de 1,5 MB)' });
  }
  const ahora = new Date().toISOString();
  req.db.prepare(`INSERT INTO grupo_agendas (clinicaId, grupoId, cifrado, actualizadaEn) VALUES (?,?,?,?)
                  ON CONFLICT(clinicaId) DO UPDATE SET grupoId = excluded.grupoId, cifrado = excluded.cifrado, actualizadaEn = excluded.actualizadaEn`)
    .run(req.clinicaId, grupoId, cifrado, ahora);
  res.json({ ok: true, actualizadaEn: ahora });
});

router.get('/grupo/agendas', auth, (req, res) => {
  const grupoId = grupoDe(req.db, req.clinicaId);
  if (!grupoId) return res.json({ ok: true, agendas: [] });
  const agendas = req.db.prepare(`SELECT a.clinicaId, a.cifrado, a.actualizadaEn FROM grupo_agendas a
                                    JOIN grupo_miembros m ON m.clinicaId = a.clinicaId AND m.grupoId = ?
                                   WHERE a.clinicaId != ?`).all(grupoId, req.clinicaId);
  res.json({ ok: true, agendas });
});

router.post('/grupo/anular', auth, (req, res) => {
  const { para, citaId, cifrado } = req.body || {};
  if (!para || typeof citaId !== 'string' || !citaId || citaId.length > 80) {
    return res.status(400).json({ ok: false, error: 'Faltan la consulta o la cita' });
  }
  if (cifrado != null && (typeof cifrado !== 'string' || cifrado.length > 4000)) {
    return res.status(400).json({ ok: false, error: 'Motivo mal formado' });
  }
  if (para === req.clinicaId) return res.status(400).json({ ok: false, error: 'Una cita de esta consulta se anula en su agenda' });
  if (!mismoGrupo(req.db, req.clinicaId, para)) return res.status(403).json({ ok: false, error: 'Esa consulta no está en tu grupo' });
  const grupoId = grupoDe(req.db, req.clinicaId);
  // Pedirlo dos veces no crea dos órdenes.
  const ya = req.db.prepare("SELECT id FROM grupo_ordenes WHERE clinicaId = ? AND citaId = ? AND tipo = 'anular' AND hechaEn IS NULL").get(para, citaId);
  if (ya) return res.json({ ok: true, ordenId: ya.id, repetida: true });
  const id = 'ord_' + genId(10);
  req.db.prepare(`INSERT INTO grupo_ordenes (id, grupoId, clinicaId, desdeClinicaId, tipo, citaId, cifrado) VALUES (?,?,?,?,?,?,?)`)
    .run(id, grupoId, para, req.clinicaId, 'anular', citaId, cifrado || null);
  console.log(`🏥 [grupo] orden ${id}: ${req.clinicaId} pide anular ${citaId} en ${para}`);
  res.status(201).json({ ok: true, ordenId: id });
});

router.get('/grupo/ordenes', auth, (req, res) => {
  const ordenes = req.db.prepare(`SELECT id, desdeClinicaId, tipo, citaId, cifrado, creadaEn FROM grupo_ordenes
                                   WHERE clinicaId = ? AND hechaEn IS NULL ORDER BY creadaEn`).all(req.clinicaId);
  res.json({ ok: true, ordenes });
});

router.post('/grupo/ordenes/:id/hecha', auth, (req, res) => {
  const resultado = String(req.body?.resultado || 'hecha').slice(0, 200);
  const r = req.db.prepare('UPDATE grupo_ordenes SET hechaEn = ?, resultado = ? WHERE id = ? AND clinicaId = ? AND hechaEn IS NULL')
    .run(new Date().toISOString(), resultado, req.params.id, req.clinicaId);
  res.json({ ok: true, cambiada: r.changes > 0 });
});

/* ── Paso 3: facturación del grupo (13-12-2026) ──────────────────
 * Cada consulta sube, cifrada con la clave del grupo, su facturación de cada trimestre (el libro
 * de facturas y las visitas por mes). El relay no puede leerla: solo la guarda y se la da a las
 * otras consultas del grupo, para las estadísticas conjuntas y el libro trimestral de la gestoría.
 * Solo sube quien lo ha activado en su PC; al desactivarlo, su PC la borra de aquí. */

const MAX_DATOS = 1_900_000;           // el cuerpo admite 2 MB
const TIPO_DATOS = /^facturacion-\d{4}-T[1-4]$/;
const PREFIJO_DATOS = /^facturacion(-\d{4}(-T[1-4])?)?$/;

router.put('/grupo/datos/:tipo', auth, (req, res) => {
  const grupoId = grupoDe(req.db, req.clinicaId);
  if (!grupoId) return res.status(409).json({ ok: false, error: 'Esta consulta no está en ningún grupo' });
  const tipo = String(req.params.tipo || '');
  if (!TIPO_DATOS.test(tipo)) return res.status(400).json({ ok: false, error: 'Tipo de datos desconocido' });
  const { cifrado } = req.body || {};
  if (typeof cifrado !== 'string' || cifrado.length < 40 || cifrado.length > MAX_DATOS) {
    return res.status(400).json({ ok: false, error: 'Los datos tienen que ir cifrados (y no pasar de 1,9 MB)' });
  }
  const ahora = new Date().toISOString();
  req.db.prepare(`INSERT INTO grupo_datos (clinicaId, tipo, grupoId, cifrado, actualizadaEn) VALUES (?,?,?,?,?)
                  ON CONFLICT(clinicaId, tipo) DO UPDATE SET grupoId = excluded.grupoId, cifrado = excluded.cifrado, actualizadaEn = excluded.actualizadaEn`)
    .run(req.clinicaId, tipo, grupoId, cifrado, ahora);
  res.json({ ok: true, actualizadaEn: ahora });
});

/** Los de las OTRAS consultas del grupo cuyo tipo empieza por `prefijo` (p. ej. 'facturacion-2026'). */
router.get('/grupo/datos', auth, (req, res) => {
  const grupoId = grupoDe(req.db, req.clinicaId);
  if (!grupoId) return res.json({ ok: true, datos: [] });
  const prefijo = String(req.query.prefijo || '');
  if (!PREFIJO_DATOS.test(prefijo)) return res.status(400).json({ ok: false, error: 'Prefijo desconocido' });
  const datos = req.db.prepare(`SELECT d.clinicaId, d.tipo, d.cifrado, d.actualizadaEn FROM grupo_datos d
                                 JOIN grupo_miembros m ON m.clinicaId = d.clinicaId AND m.grupoId = ?
                                WHERE d.clinicaId != ? AND d.grupoId = ? AND substr(d.tipo, 1, ?) = ?`)
    .all(grupoId, req.clinicaId, grupoId, prefijo.length, prefijo);
  res.json({ ok: true, datos });
});

/** Dejar de compartir: borra todo lo que esta consulta tenga subido. */
router.delete('/grupo/datos', auth, (req, res) => {
  const r = req.db.prepare('DELETE FROM grupo_datos WHERE clinicaId = ?').run(req.clinicaId);
  res.json({ ok: true, borrados: r.changes });
});

/* ── Paso 4: llevar la ficha a la otra consulta (13-12-2026) ─────
 * La consulta donde llega el paciente PIDE su ficha (nombre, teléfono, DNI, cifrados); la otra
 * la busca en su PC y, si la encuentra sin dudas y tiene activado enviar fichas, la manda cifrada.
 * El relay solo hace de buzón: no lee ni la petición ni la ficha, y la ficha se borra de aquí en
 * cuanto la recoge quien la pidió (o a los 7 días si nadie la recoge). */

const MAX_FICHA = 1_900_000;
const DIAS_ENVIO = 7;

function purgarEnvios(db) {
  const limite = new Date(Date.now() - DIAS_ENVIO * 86400000).toISOString();
  const limiteCfg = new Date(Date.now() - 30 * 86400000).toISOString();
  db.prepare("DELETE FROM grupo_envios WHERE creadaEn < ? AND ordenId NOT LIKE 'cfg_%'").run(limite);
  db.prepare("DELETE FROM grupo_envios WHERE creadaEn < ? AND ordenId LIKE 'cfg_%'").run(limiteCfg);
}

router.post('/grupo/pedir-ficha', auth, (req, res) => {
  const { para, cifrado } = req.body || {};
  if (!para || typeof cifrado !== 'string' || cifrado.length < 40 || cifrado.length > 4000) {
    return res.status(400).json({ ok: false, error: 'Faltan la consulta o los datos del paciente' });
  }
  if (para === req.clinicaId) return res.status(400).json({ ok: false, error: 'La ficha ya está en esta consulta' });
  if (!mismoGrupo(req.db, req.clinicaId, para)) return res.status(403).json({ ok: false, error: 'Esa consulta no está en tu grupo' });
  const grupoId = grupoDe(req.db, req.clinicaId);
  const id = 'ord_' + genId(10);
  req.db.prepare(`INSERT INTO grupo_ordenes (id, grupoId, clinicaId, desdeClinicaId, tipo, citaId, cifrado) VALUES (?,?,?,?,?,?,?)`)
    .run(id, grupoId, para, req.clinicaId, 'ficha', id, cifrado);
  console.log(`🏥 [grupo] ${req.clinicaId} pide una ficha a ${para} (${id})`);
  res.status(201).json({ ok: true, ordenId: id });
});

/** Cómo va una petición de ficha: pendiente, o lo que contestó la otra consulta. */
router.get('/grupo/pedir-ficha/:id', auth, (req, res) => {
  const o = req.db.prepare("SELECT id, clinicaId, hechaEn, resultado, creadaEn FROM grupo_ordenes WHERE id = ? AND desdeClinicaId = ? AND tipo = 'ficha'")
    .get(req.params.id, req.clinicaId);
  if (!o) return res.status(404).json({ ok: false, error: 'Esa petición no existe' });
  res.json({ ok: true, ordenId: o.id, para: o.clinicaId, hechaEn: o.hechaEn, resultado: o.resultado, creadaEn: o.creadaEn });
});

router.post('/grupo/envio', auth, (req, res) => {
  const { ordenId, cifrado } = req.body || {};
  if (typeof ordenId !== 'string' || typeof cifrado !== 'string' || cifrado.length < 40 || cifrado.length > MAX_FICHA) {
    return res.status(400).json({ ok: false, error: 'La ficha tiene que ir cifrada (y no pasar de 1,9 MB)' });
  }
  // Solo se contesta a una petición hecha a ESTA consulta, y una vez.
  const o = req.db.prepare("SELECT id, grupoId, desdeClinicaId FROM grupo_ordenes WHERE id = ? AND clinicaId = ? AND tipo = 'ficha'").get(ordenId, req.clinicaId);
  if (!o) return res.status(404).json({ ok: false, error: 'Nadie ha pedido esa ficha a esta consulta' });
  if (!mismoGrupo(req.db, req.clinicaId, o.desdeClinicaId)) return res.status(403).json({ ok: false, error: 'Esa consulta ya no está en tu grupo' });
  if (req.db.prepare('SELECT 1 FROM grupo_envios WHERE ordenId = ?').get(ordenId)) return res.status(409).json({ ok: false, error: 'Esa ficha ya se envió' });
  purgarEnvios(req.db);
  const id = 'env_' + genId(10);
  req.db.prepare('INSERT INTO grupo_envios (id, grupoId, para, desde, ordenId, cifrado) VALUES (?,?,?,?,?,?)')
    .run(id, o.grupoId, o.desdeClinicaId, req.clinicaId, ordenId, cifrado);
  console.log(`🏥 [grupo] ${req.clinicaId} envía una ficha a ${o.desdeClinicaId} (${id})`);
  res.status(201).json({ ok: true, envioId: id });
});

router.get('/grupo/envios', auth, (req, res) => {
  purgarEnvios(req.db);
  const envios = req.db.prepare(`SELECT id, desde, ordenId, cifrado, creadaEn FROM grupo_envios
                                  WHERE para = ? AND recogidaEn IS NULL ORDER BY creadaEn`).all(req.clinicaId);
  res.json({ ok: true, envios });
});

/** Recogida: la ficha se borra del relay en el acto. */
router.post('/grupo/envios/:id/recogido', auth, (req, res) => {
  const r = req.db.prepare("UPDATE grupo_envios SET recogidaEn = ?, cifrado = '' WHERE id = ? AND para = ? AND recogidaEn IS NULL")
    .run(new Date().toISOString(), req.params.id, req.clinicaId);
  res.json({ ok: true, cambiada: r.changes > 0 });
});

/* ── Fase 2: dar de alta una consulta nueva YA unida al grupo (13-12-2026) ─────
 * Decidido con Francisco: en un PC recién instalado, en la pantalla de la licencia o de la prueba
 * gratuita, se pega el código de enlace de la otra consulta y se arranca con su configuración y su
 * equipo (mismas contraseñas). Ese PC aún no tiene clínica en el relay ni clave: el código ES la
 * credencial —lo generó una consulta autenticada, caduca a la media hora, se usa una vez y tiene
 * cinco intentos—. Por eso estas dos rutas no llevan X-Api-Key, y sí un límite por IP.
 *
 *   POST /api/grupo/alta/ver  { invitacionId, prueba }          → la configuración cifrada, para enseñarla
 *   POST /api/grupo/alta      { invitacionId, prueba, nombre }  → crea la clínica, la une y da su apiKey
 *
 * El relay no puede leer la configuración: va cifrada con la clave del grupo, y esa solo la abre
 * quien tiene el código entero (el secreto no pasa nunca por aquí). */

const enTestGrupos = process.env.NODE_ENV === 'test';
const limiteAlta = enTestGrupos ? (_q, _r, next) => next() : rateLimit({
  windowMs: 15 * 60 * 1000, max: 20, standardHeaders: true, legacyHeaders: false,
  message: { ok: false, error: 'Demasiados intentos. Espera un cuarto de hora.' },
});

/** La invitación si el código es bueno; si no, null (y cuenta el intento fallido). */
function invitacionValida(db, invitacionId, prueba, { aunqueUsada = false } = {}) {
  if (typeof invitacionId !== 'string' || typeof prueba !== 'string' || !/^[0-9a-f]{64}$/.test(prueba)) return null;
  const idLeido = invitacionId.trim().toUpperCase().replace(/O/g, '0').replace(/[IL]/g, '1');
  const inv = db.prepare('SELECT * FROM grupo_invitaciones WHERE id = ?').get(idLeido);
  if (!inv || inv.intentos >= MAX_INTENTOS_INVITACION) return null;
  if (!igualesHex(sha256(prueba), inv.pruebaHash)) {
    db.prepare('UPDATE grupo_invitaciones SET intentos = intentos + 1 WHERE id = ?').run(inv.id);
    return null;
  }
  if (!aunqueUsada && (inv.usadaEn || new Date(inv.expiraEn) < new Date())) return null;
  return inv;
}

const CODIGO_NO_VALE = { ok: false, error: 'El código no es válido o ha caducado. Pide uno nuevo en la otra consulta.' };

router.post('/grupo/alta/ver', limiteAlta, (req, res) => {
  const inv = invitacionValida(req.db, req.body?.invitacionId, req.body?.prueba);
  if (!inv) return res.status(404).json(CODIGO_NO_VALE);
  const origen = req.db.prepare('SELECT nombre FROM clinicas WHERE id = ?').get(inv.clinicaId);
  res.json({ ok: true, claveEnvuelta: inv.claveEnvuelta, paquete: inv.paquete || null,
             desdeNombre: origen?.nombre || '', expiraEn: inv.expiraEn });
});

router.post('/grupo/alta', limiteAlta, (req, res) => {
  const nombre = String(req.body?.nombre || '').trim().slice(0, 160);
  if (!nombre) return res.status(400).json({ ok: false, error: 'Falta el nombre de la consulta' });
  const inv = invitacionValida(req.db, req.body?.invitacionId, req.body?.prueba, { aunqueUsada: true });
  if (!inv) return res.status(404).json(CODIGO_NO_VALE);

  // Repetir el alta (se cortó internet justo después) devuelve la MISMA consulta, no otra: solo si
  // la usó un alta de grupo y en las dos últimas horas.
  if (inv.usadaEn) {
    const cl = inv.usadaPor && req.db.prepare("SELECT id, apiKey, fuente FROM clinicas WHERE id = ?").get(inv.usadaPor);
    const reciente = Date.now() - new Date(inv.usadaEn).getTime() < 2 * 3600 * 1000;
    if (cl && cl.fuente === 'grupo' && reciente) {
      return res.json({ ok: true, repetida: true, clinicaId: cl.id, apiKey: cl.apiKey, grupoId: inv.grupoId, claveEnvuelta: inv.claveEnvuelta });
    }
    return res.status(404).json(CODIGO_NO_VALE);
  }
  if (new Date(inv.expiraEn) < new Date()) return res.status(404).json(CODIGO_NO_VALE);
  if (!req.db.prepare('SELECT 1 FROM grupos WHERE id = ?').get(inv.grupoId)) return res.status(404).json(CODIGO_NO_VALE);

  // Código de una sede ya creada (opción A): su ordenador se queda con ESA clínica, con su web y sus citas.
  if (inv.paraClinicaId) {
    const sede = req.db.prepare('SELECT id, apiKey, fuente FROM clinicas WHERE id = ?').get(inv.paraClinicaId);
    if (!sede || sede.fuente !== 'sede') return res.status(404).json(CODIGO_NO_VALE);
    const ahoraS = new Date().toISOString();
    req.db.transaction(() => {
      req.db.prepare("UPDATE clinicas SET fuente = 'grupo', nombre = ? WHERE id = ?").run(nombre, sede.id);
      req.db.prepare('UPDATE grupo_invitaciones SET usadaEn = ?, usadaPor = ?, paquete = NULL WHERE id = ?').run(ahoraS, sede.id, inv.id);
    })();
    console.log(`🏥 [grupo] la sede ${sede.id} («${nombre}») instala su ordenador`);
    return res.status(201).json({ ok: true, clinicaId: sede.id, apiKey: sede.apiKey, grupoId: inv.grupoId, claveEnvuelta: inv.claveEnvuelta, sede: true });
  }

  const clinicaId = genId(10);
  const apiKey = genApiKey();
  const ahora = new Date().toISOString();
  req.db.transaction(() => {
    req.db.prepare("INSERT INTO clinicas (id, nombre, apiKey, fuente) VALUES (?, ?, ?, 'grupo')").run(clinicaId, nombre, apiKey);
    req.db.prepare('INSERT INTO grupo_miembros (clinicaId, grupoId) VALUES (?, ?)').run(clinicaId, inv.grupoId);
    req.db.prepare('UPDATE grupo_invitaciones SET usadaEn = ?, usadaPor = ?, paquete = NULL WHERE id = ?').run(ahora, clinicaId, inv.id);
  })();
  console.log(`🏥 [grupo] alta de la consulta ${clinicaId} («${nombre}») en el grupo ${inv.grupoId}, invitada por ${inv.clinicaId}`);
  res.status(201).json({ ok: true, clinicaId, apiKey, grupoId: inv.grupoId, claveEnvuelta: inv.claveEnvuelta });
});

/* ── Añadir una sede desde la consulta que ya existe (opción A, Francisco 13-12-2026) ──────
 * La sede nueva se configura entera desde aquí y EXISTE en el relay desde ese momento: su web de
 * citas funciona (desde la fecha de puesta en marcha) y las otras consultas le pueden dar citas,
 * que esperan como reservas hasta que se instala su ordenador y las recoge. Su código de enlace
 * vale 7 días y se puede volver a pedir mientras su PC no esté instalado (fuente = 'sede'). */

const DIAS_CODIGO_SEDE = 7;
const MAX_DIAS_HASTA_ABRIR = 366;
const CAMPOS_DATOS_SEDE = ['direccion', 'ciudad', 'provincia', 'telefono', 'whatsapp'];

function diasHastaAbrir(abreEl, hoy) {
  if (!esFecha(abreEl) || abreEl <= hoy) return [];
  const out = [];
  const d = new Date(hoy + 'T12:00:00Z');
  while (out.length < MAX_DIAS_HASTA_ABRIR) {
    const f = d.toISOString().slice(0, 10);
    if (f >= abreEl) break;
    out.push(f);
    d.setUTCDate(d.getUTCDate() + 1);
  }
  return out;
}

function validarCodigoNuevo(body) {
  const { claveEnvuelta, pruebaHash, paquete } = body || {};
  if (typeof claveEnvuelta !== 'string' || claveEnvuelta.length < 40 || claveEnvuelta.length > 400
      || typeof pruebaHash !== 'string' || !/^[0-9a-f]{64}$/.test(pruebaHash)) return null;
  if (typeof paquete !== 'string' || paquete.length < 40 || paquete.length > MAX_PAQUETE) return null;
  return { claveEnvuelta, pruebaHash, paquete };
}

function nuevaInvitacionSede(db, { grupoId, desde, sede, codigo }) {
  const ALF = '0123456789ABCDEFGHJKMNPQRSTVWXYZ';
  const id = [...crypto.randomBytes(8)].map(b => ALF[b % 32]).join('');
  const expiraEn = new Date(Date.now() + DIAS_CODIGO_SEDE * 86400000).toISOString();
  db.prepare('DELETE FROM grupo_invitaciones WHERE paraClinicaId = ? AND usadaEn IS NULL').run(sede);
  db.prepare(`INSERT INTO grupo_invitaciones (id, grupoId, clinicaId, claveEnvuelta, pruebaHash, expiraEn, paquete, paraClinicaId)
              VALUES (?,?,?,?,?,?,?,?)`).run(id, grupoId, desde, codigo.claveEnvuelta, codigo.pruebaHash, expiraEn, codigo.paquete, sede);
  return { invitacionId: id, expiraEn };
}

router.post('/grupo/sede', auth, (req, res) => {
  const b = req.body || {};
  const nombre = String(b.nombre || '').trim().slice(0, 160);
  if (!nombre) return res.status(400).json({ ok: false, error: 'Falta el nombre de la sede' });
  const codigo = validarCodigoNuevo(b);
  if (!codigo) return res.status(400).json({ ok: false, error: 'El código de la sede está mal formado (y su configuración tiene que ir cifrada)' });
  if (!b.config || typeof b.config !== 'object' || !b.config.horario || typeof b.config.horario !== 'object') {
    return res.status(400).json({ ok: false, error: 'Falta el horario de la sede' });
  }
  if (b.abreEl != null && b.abreEl !== '' && !esFecha(b.abreEl)) return res.status(400).json({ ok: false, error: 'La fecha de puesta en marcha no es válida' });

  const { normalizarMotivos } = require('../lib/motivos');
  const config = { ...b.config };
  delete config.ventana;
  const motivos = normalizarMotivos(config.motivos);
  if (motivos) config.motivos = motivos; else delete config.motivos;
  if (b.abreEl) config.abreEl = b.abreEl;

  const pods = Array.isArray(b.podologos) ? b.podologos.slice(0, 50) : [];
  const clinicaId = genId(10);
  const apiKey = genApiKey();
  const { fecha: hoy } = ahoraEnEspana();
  let grupoId = grupoDe(req.db, req.clinicaId);
  let inv;
  req.db.transaction(() => {
    if (!grupoId) {
      grupoId = 'g_' + genId(12);
      req.db.prepare('INSERT INTO grupos (id) VALUES (?)').run(grupoId);
      req.db.prepare('INSERT INTO grupo_miembros (clinicaId, grupoId) VALUES (?, ?)').run(req.clinicaId, grupoId);
    }
    req.db.prepare("INSERT INTO clinicas (id, nombre, apiKey, fuente) VALUES (?, ?, ?, 'sede')").run(clinicaId, nombre, apiKey);
    const datos = b.datos && typeof b.datos === 'object' ? b.datos : {};
    for (const k of CAMPOS_DATOS_SEDE) {
      const v = typeof datos[k] === 'string' ? datos[k].trim().slice(0, 160) : '';
      if (v) req.db.prepare(`UPDATE clinicas SET ${k} = ? WHERE id = ?`).run(v, clinicaId);
    }
    req.db.prepare('INSERT INTO grupo_miembros (clinicaId, grupoId) VALUES (?, ?)').run(clinicaId, grupoId);
    req.db.prepare(`INSERT INTO agenda_config (clinicaId, config, updatedAt) VALUES (?, ?, strftime('%Y-%m-%dT%H:%M:%fZ','now'))`)
      .run(clinicaId, JSON.stringify(config));
    const insB = req.db.prepare('INSERT OR IGNORE INTO bloqueos (clinicaId, fecha) VALUES (?, ?)');
    for (const f of diasHastaAbrir(b.abreEl, hoy)) insB.run(clinicaId, f);
    const insP = req.db.prepare(`INSERT INTO podologos_publicos (clinicaId, id, nombre, apellido, color, orden, descripcionPublica, horarioPublico, motivosPublicos, visibleEnWeb, activo)
                                 VALUES (?,?,?,?,?,?,?,?,?,?,1)`);
    for (const p of pods) {
      if (!p || !p.id || !p.nombre) continue;
      const json = (v) => v == null ? null : (typeof v === 'string' ? v : JSON.stringify(v));
      insP.run(clinicaId, String(p.id).slice(0, 64), String(p.nombre).slice(0, 80), p.apellido ? String(p.apellido).slice(0, 80) : null,
               /^#[0-9a-fA-F]{6}$/.test(p.color || '') ? p.color : '#1E3A5F', Number(p.orden) || 0,
               p.descripcionPublica ? String(p.descripcionPublica).slice(0, 2000) : null, json(p.horarioPublico), json(p.motivosPublicos),
               p.visibleEnWeb === 0 || p.visibleEnWeb === false ? 0 : 1);
    }
    inv = nuevaInvitacionSede(req.db, { grupoId, desde: req.clinicaId, sede: clinicaId, codigo });
  })();
  console.log(`🏥 [grupo] ${req.clinicaId} crea la sede ${clinicaId} («${nombre}»)${b.abreEl ? ', abre el ' + b.abreEl : ''}`);
  res.status(201).json({ ok: true, clinicaId, grupoId, ...inv });
});

/** Otro código para una sede cuyo ordenador aún no está instalado (el anterior caducó o se perdió). */
router.post('/grupo/sede/:id/codigo', auth, (req, res) => {
  const sede = String(req.params.id || '');
  const cl = req.db.prepare('SELECT id, fuente FROM clinicas WHERE id = ?').get(sede);
  if (!cl || !mismoGrupo(req.db, req.clinicaId, sede)) return res.status(404).json({ ok: false, error: 'Esa sede no está en tu grupo' });
  if (cl.fuente !== 'sede') return res.status(409).json({ ok: false, error: 'Esa sede ya tiene su ordenador instalado' });
  const codigo = validarCodigoNuevo(req.body);
  if (!codigo) return res.status(400).json({ ok: false, error: 'El código de la sede está mal formado' });
  let inv;
  req.db.transaction(() => { inv = nuevaInvitacionSede(req.db, { grupoId: grupoDe(req.db, req.clinicaId), desde: req.clinicaId, sede, codigo }); })();
  res.status(201).json({ ok: true, clinicaId: sede, ...inv });
});

/** Quitar una sede que aún no se ha instalado (se creó por error, o no se abre). */
router.delete('/grupo/sede/:id', auth, (req, res) => {
  const sede = String(req.params.id || '');
  const cl = req.db.prepare('SELECT id, fuente FROM clinicas WHERE id = ?').get(sede);
  if (!cl || !mismoGrupo(req.db, req.clinicaId, sede)) return res.status(404).json({ ok: false, error: 'Esa sede no está en tu grupo' });
  if (cl.fuente !== 'sede') return res.status(409).json({ ok: false, error: 'Esa sede ya funciona con su ordenador: se quita desde allí (salir del grupo)' });
  const pendientes = req.db.prepare("SELECT COUNT(*) n FROM reservas WHERE clinicaId = ? AND estado = 'pendiente_pc'").get(sede).n;
  if (pendientes && req.query.forzar !== '1') {
    return res.status(409).json({ ok: false, pendientes, error: `Esa sede ya tiene ${pendientes} citas dadas. Si la quitas, se pierden.` });
  }
  const grupoId = grupoDe(req.db, sede);
  req.db.transaction(() => {
    for (const t of ['grupo_miembros', 'agenda_config', 'bloqueos', 'podologos_publicos', 'grupo_agendas', 'grupo_datos', 'grupo_personas_perfiles']) {
      req.db.prepare(`DELETE FROM ${t} WHERE clinicaId = ?`).run(sede);
    }
    req.db.prepare('DELETE FROM grupo_invitaciones WHERE paraClinicaId = ?').run(sede);
    req.db.prepare("UPDATE reservas SET estado = 'cancelada' WHERE clinicaId = ? AND estado = 'pendiente_pc'").run(sede);
    req.db.prepare("UPDATE clinicas SET activa = 0, fuente = 'sede-retirada' WHERE id = ?").run(sede);
    if (grupoId) limpiarPersonasHuerfanas(req.db, grupoId);
  })();
  console.log(`🏥 [grupo] ${req.clinicaId} retira la sede sin instalar ${sede}`);
  res.json({ ok: true });
});

/* ── «¿Aplicarlo también en las otras sedes?» (Francisco: preguntar cuando haya cambios) ──
 * Un cambio común (titular, tratamientos y precios, consentimientos…) que el administrador
 * decide pasar a las otras sedes. Va cifrado con la clave del grupo a cada una por el mismo
 * buzón que las fichas; lo recoge su PC y lo aplica. Se guarda 30 días. */

router.post('/grupo/difundir', auth, (req, res) => {
  const grupoId = grupoDe(req.db, req.clinicaId);
  if (!grupoId) return res.status(409).json({ ok: false, error: 'Esta consulta no está en ningún grupo' });
  const { cifrado } = req.body || {};
  if (typeof cifrado !== 'string' || cifrado.length < 40 || cifrado.length > MAX_FICHA) {
    return res.status(400).json({ ok: false, error: 'El cambio tiene que ir cifrado (y no pasar de 1,9 MB)' });
  }
  // Las sedes sin ordenador todavía no tienen quien lo recoja: su configuración la renueva quien
  // las creó al darles un código nuevo.
  const otras = req.db.prepare(`SELECT m.clinicaId FROM grupo_miembros m JOIN clinicas c ON c.id = m.clinicaId
                                 WHERE m.grupoId = ? AND m.clinicaId != ? AND COALESCE(c.fuente, '') != 'sede'`).all(grupoId, req.clinicaId);
  const ins = req.db.prepare('INSERT INTO grupo_envios (id, grupoId, para, desde, ordenId, cifrado) VALUES (?,?,?,?,?,?)');
  const ids = [];
  req.db.transaction(() => {
    for (const o of otras) {
      const id = 'env_' + genId(10);
      ins.run(id, grupoId, o.clinicaId, req.clinicaId, 'cfg_' + genId(8), cifrado);
      ids.push(id);
    }
  })();
  res.status(201).json({ ok: true, enviados: ids.length });
});

module.exports = router;
module.exports.__test__ = { calcularHuecos, ahoraEnEspana, validarReparto };
