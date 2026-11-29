/**
 * asistente.js — Asistente de dudas de uso de PodoSystem (29-11-2026).
 *
 *   POST /api/asistente/preguntar   { licenseKey?, hardwareId, version, plan, pregunta, historial }
 *   POST /api/asistente/valorar     { id, util }
 *
 * ── Quién puede preguntar ────────────────────────────────────────────────────
 *
 * Una instalación con licencia (licenseKey + su hardwareId, igual que recuperacion.js) o un
 * equipo en periodo de prueba vivo (`trial_instalaciones`, por su huella). Francisco lo decidió
 * el 29-11: «es clave que lo tengan los que prueban» — quien prueba solo y no pregunta es justo
 * el que se pierde.
 *
 * ── Lo que impide que se dispare la factura ──────────────────────────────────
 *
 *   · por equipo y día: 50 preguntas con licencia, 30 en prueba;
 *   · por equipo y minuto: 3;
 *   · un TOPE DE GASTO AL MES (`ASISTENTE_TOPE_USD`, 28 $ por defecto —el workspace de Anthropic corta a los 30—) contado aquí con el `usage`
 *     de cada respuesta. Al llegar, contesta «este mes no puedo» en vez de gastar más. Por debajo
 *     queda el límite de 10 $ del workspace de Anthropic, por si esta cuenta fallara.
 *
 * ── Lo que se guarda ─────────────────────────────────────────────────────────
 *
 * La pregunta, la versión, si era licencia o prueba, qué temas se usaron, el coste y si le
 * sirvió. **Ni IP, ni licencia, ni huella**, y se borra a los 90 días. Sirve para ver qué
 * falta en la ayuda. Una pregunta con forma de dato personal (DNI, teléfono…) no se manda ni
 * se guarda.
 */
'use strict';

const express   = require('express');
const rateLimit = require('express-rate-limit');
const { genId } = require('../db');
const { indexar, elegirTemas } = require('../asistente/buscador');
const modelo = require('../asistente/modelo');
const { detectar } = require('../asistente/datos_personales');

const router = express.Router();
const enTest = process.env.NODE_ENV === 'test';

const LIMITE_DIA = { licencia: 50, trial: 30 };   // subidos el 29-11-2026 (antes 30 y 15)
const MAX_PREGUNTA = 1000;
const ES_HUELLA = /^[0-9a-f]{32}$/;

const topeMicro = () => Math.round((Number(process.env.ASISTENTE_TOPE_USD) || 28) * 1e6);

// El conocimiento se carga una vez. Se regenera desde el repositorio de PodoSystem con
// `node scripts/generar-conocimiento-asistente.js` en cada versión publicada.
let INDICE = null;
function indice() {
  if (!INDICE) INDICE = indexar(require('../asistente/conocimiento.json').temas);
  return INDICE;
}

const porMinuto = enTest ? (_q, _r, n) => n() : rateLimit({
  windowMs: 60 * 1000,
  max: 3,
  standardHeaders: true,
  legacyHeaders: false,
  keyGenerator: (req) => `asis:${String(req.body?.hardwareId || req.ip)}`,
  message: { ok: false, codigo: 'demasiado_rapido', error: 'Espera un momento antes de la siguiente pregunta.' },
});

const MENSAJES = {
  no_disponible: 'El asistente no está disponible ahora mismo. Escribe a soporte@podosystem.es.',
  tope_mes: 'El asistente ha llegado a su límite de este mes. Escribe a soporte@podosystem.es y te ayudamos.',
  limite_dia: 'Has llegado al máximo de preguntas de hoy. Mañana puedes seguir, o escribe a soporte@podosystem.es.',
  ocupado: 'El asistente está muy ocupado ahora mismo. Prueba dentro de un minuto.',
  error_api: 'No he podido contestar ahora. Prueba de nuevo en un momento o escribe a soporte@podosystem.es.',
  rechazada: 'No puedo contestar a eso. Si es una duda sobre PodoSystem, escribe a soporte@podosystem.es.',
  sin_respuesta: 'No he podido contestar ahora. Prueba a preguntarlo de otra forma o escribe a soporte@podosystem.es.',
};

function asegurarTablas(db) {
  db.exec(`
    CREATE TABLE IF NOT EXISTS asistente_uso (
      equipo  TEXT NOT NULL,
      dia     TEXT NOT NULL,
      n       INTEGER NOT NULL DEFAULT 0,
      PRIMARY KEY (equipo, dia)
    );
    CREATE TABLE IF NOT EXISTS asistente_gasto (
      mes        TEXT PRIMARY KEY,
      micro      INTEGER NOT NULL DEFAULT 0,
      preguntas  INTEGER NOT NULL DEFAULT 0
    );
    CREATE TABLE IF NOT EXISTS asistente_preguntas (
      id         TEXT PRIMARY KEY,
      fecha      TEXT NOT NULL,
      tipo       TEXT NOT NULL,
      version    TEXT,
      pregunta   TEXT NOT NULL,
      temas      TEXT,
      resultado  TEXT NOT NULL,
      micro      INTEGER NOT NULL DEFAULT 0,
      util       INTEGER
    );
  `);
}

/** Quién pregunta: { tipo, equipo } o { error, status }. */
function identificar(db, { licenseKey, hardwareId }) {
  const hw = String(hardwareId || '').trim();
  if (licenseKey) {
    const lic = db.prepare('SELECT id, estado, hardwareId FROM licencias WHERE licenseKey = ?').get(String(licenseKey));
    if (!lic) return { status: 404, error: 'Licencia no encontrada' };
    if (lic.estado === 'blocked') return { status: 403, error: 'Licencia bloqueada' };
    if (lic.hardwareId && lic.hardwareId !== hw) return { status: 403, error: 'hardware_mismatch' };
    return { tipo: 'licencia', equipo: `lic:${lic.id}` };
  }
  const huella = hw.toLowerCase();
  if (!ES_HUELLA.test(huella)) return { status: 400, error: 'Falta la licencia o la huella del equipo' };
  const t = db.prepare('SELECT fin FROM trial_instalaciones WHERE hardwareId = ?').get(huella);
  if (!t || new Date(t.fin) < new Date()) {
    return { status: 403, error: 'El asistente está disponible con licencia o durante el periodo de prueba.' };
  }
  return { tipo: 'trial', equipo: `trial:${huella}` };
}

router.post('/asistente/preguntar', porMinuto, async (req, res) => {
  const db = req.db;
  try { asegurarTablas(db); } catch (e) { console.error('[asistente] tablas:', e.message); }

  const quien = identificar(db, req.body || {});
  if (quien.error) return res.status(quien.status).json({ ok: false, error: quien.error });

  const pregunta = String(req.body?.pregunta || '').trim();
  if (!pregunta) return res.status(400).json({ ok: false, error: 'Escribe tu pregunta.' });
  if (pregunta.length > MAX_PREGUNTA) {
    return res.status(400).json({ ok: false, error: `La pregunta es demasiado larga (máximo ${MAX_PREGUNTA} caracteres).` });
  }

  const historial = Array.isArray(req.body?.historial) ? req.body.historial.slice(-6) : [];
  const datos = detectar([pregunta, ...historial.map(h => h && h.rol !== 'asistente' ? h.texto : '')].join('\n'));
  if (datos.length) {
    return res.status(400).json({
      ok: false, codigo: 'datos_personales',
      error: `Parece que has escrito un ${datos.join(' / ')}. No escribas datos de pacientes: pregunta solo cómo usar el programa.`,
    });
  }

  const ahora = new Date();
  const dia = ahora.toISOString().slice(0, 10);
  const mes = dia.slice(0, 7);

  const usados = db.prepare('SELECT n FROM asistente_uso WHERE equipo = ? AND dia = ?').get(quien.equipo, dia)?.n || 0;
  const limite = LIMITE_DIA[quien.tipo];
  if (usados >= limite) return res.status(429).json({ ok: false, codigo: 'limite_dia', error: MENSAJES.limite_dia });

  const gastado = db.prepare('SELECT micro FROM asistente_gasto WHERE mes = ?').get(mes)?.micro || 0;
  if (gastado >= topeMicro()) {
    console.warn(`[asistente] tope del mes alcanzado (${(gastado / 1e6).toFixed(2)} $)`);
    return res.status(503).json({ ok: false, codigo: 'tope_mes', error: MENSAJES.tope_mes });
  }

  const version = String(req.body?.version || '').slice(0, 24) || null;
  const plan = String(req.body?.plan || '').slice(0, 24) || null;
  const temas = elegirTemas(indice(), pregunta, {
    historial: historial.map(h => ({ texto: String(h?.texto || '').slice(0, 2000) })),
  });

  const r = await modelo.preguntar({ pregunta, temas, historial, version, plan });
  const micro = r.micro || 0;

  const id = genId();
  db.transaction(() => {
    if (r.ok || micro) {
      db.prepare(`INSERT INTO asistente_uso (equipo, dia, n) VALUES (?, ?, 1)
                  ON CONFLICT(equipo, dia) DO UPDATE SET n = n + 1`).run(quien.equipo, dia);
    }
    if (micro || r.ok) {
      db.prepare(`INSERT INTO asistente_gasto (mes, micro, preguntas) VALUES (?, ?, 1)
                  ON CONFLICT(mes) DO UPDATE SET micro = micro + excluded.micro, preguntas = preguntas + 1`).run(mes, micro);
    }
    if (r.codigo !== 'no_disponible') {
      db.prepare(`INSERT INTO asistente_preguntas (id, fecha, tipo, version, pregunta, temas, resultado, micro)
                  VALUES (?, ?, ?, ?, ?, ?, ?, ?)`)
        .run(id, ahora.toISOString(), quien.tipo, version, pregunta,
             JSON.stringify(temas.map(t => t.titulo)), r.ok ? 'respondida' : r.codigo, micro);
    }
    // 90 días y ni uno más
    const hace90 = new Date(ahora.getTime() - 90 * 86400000).toISOString();
    db.prepare('DELETE FROM asistente_preguntas WHERE fecha < ?').run(hace90);
    db.prepare('DELETE FROM asistente_uso WHERE dia < ?').run(hace90.slice(0, 10));
  })();

  if (!r.ok) {
    const status = r.codigo === 'no_disponible' ? 503 : r.codigo === 'ocupado' ? 429 : 502;
    return res.status(status).json({ ok: false, codigo: r.codigo, error: MENSAJES[r.codigo] || MENSAJES.error_api });
  }
  return res.json({
    ok: true,
    id,
    respuesta: r.respuesta,
    temas: temas.map(t => t.titulo),
    restantesHoy: Math.max(0, limite - usados - 1),
  });
});

/** «¿Te ha servido?» — solo marca la pregunta; sin ella no se sabe qué falta en la ayuda. */
router.post('/asistente/valorar', (req, res) => {
  const id = String(req.body?.id || '');
  const util = req.body?.util === true ? 1 : req.body?.util === false ? 0 : null;
  if (!id || util === null) return res.status(400).json({ ok: false });
  try {
    asegurarTablas(req.db);
    const r = req.db.prepare('UPDATE asistente_preguntas SET util = ? WHERE id = ? AND util IS NULL').run(util, id);
    return res.json({ ok: r.changes === 1 });
  } catch (e) {
    return res.status(500).json({ ok: false });
  }
});

module.exports = router;
module.exports._interno = { identificar, asegurarTablas, LIMITE_DIA };
