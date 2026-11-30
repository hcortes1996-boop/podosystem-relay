/**
 * enlazar-clinica.js — Que la licencia apunte a la clínica de Citas Web que el cliente YA usa
 * (30-11-2026).
 *
 * ── El fallo ─────────────────────────────────────────────────────────────────
 *
 * Quien prueba PodoSystem activa su web de citas: `trials.js` le crea una clínica
 * (`fuente = 'trial'`) y el PC se queda conectado a ella. Al pagar, el webhook de Stripe creaba
 * OTRA clínica nueva y enlazaba la licencia a esa. Resultado:
 *
 *   · el PC seguía sincronizando con la de la prueba;
 *   · la de la prueba, sin licencia, la cerraba `limpieza-clinicas.js` al acabar la prueba y la
 *     borraba a los 30 días — la web de un cliente que acababa de pagar;
 *   · la nueva no la usaba nadie.
 *
 * Y quien compraba sin probar no tenía forma de conectar su web: el PC pedía un «código de
 * activación» (ABCD-1234) que solo genera el alta manual del panel.
 *
 * ── El arreglo ───────────────────────────────────────────────────────────────
 *
 *   1. Al pagar, si el correo tiene una clínica de prueba sin licencia, se usa ESA
 *      (`clinicaDePruebaPorEmail`). No se crea otra.
 *   2. El PC con licencia y una clínica de prueba la presenta con su apiKey
 *      (`POST /api/recuperacion/enlazar-clinica`) y la licencia pasa a apuntar a ella. Cubre
 *      pagar con otro correo.
 *   3. El PC con licencia y sin clínica la pide con la licencia (`/api/recuperacion/api-key`).
 *
 * En los dos primeros casos, si la limpieza ya la había cerrado por fin de prueba, se reabre.
 */
'use strict';

const crypto = require('crypto');

/** La clínica de prueba más reciente de ese correo que todavía no es de ninguna licencia. */
function clinicaDePruebaPorEmail(db, email) {
  const e = String(email || '').trim().toLowerCase();
  if (!e) return null;
  try {
    const r = db.prepare(`
      SELECT c.id AS id
        FROM trials t JOIN clinicas c ON c.id = t.clinicaId
       WHERE lower(trim(t.email)) = ? AND c.fuente = 'trial'
         AND NOT EXISTS (SELECT 1 FROM licencias l WHERE l.clinicaId = c.id)
       ORDER BY COALESCE(t.email_verificado_en, t.creadaEn) DESC
       LIMIT 1`).get(e);
    return r ? r.id : null;
  } catch (_) { return null; }   // sin tabla de trials (base vieja): se crea una nueva, como antes
}

/** Si la cerró la limpieza por fin de la prueba, se reabre. Lo demás (desactivada a mano) no se toca. */
function reabrirSiCerradaPorPrueba(db, clinicaId) {
  try {
    const r = db.prepare(
      "UPDATE clinicas SET activa = 1, desactivadaPor = NULL WHERE id = ? AND activa = 0 AND desactivadaPor = 'fin_prueba'"
    ).run(clinicaId);
    return r.changes > 0;
  } catch (_) { return false; }   // sin columna desactivadaPor: nada que reabrir
}

function mismaClave(a, b) {
  const x = Buffer.from(String(a || '')), y = Buffer.from(String(b || ''));
  return x.length > 0 && x.length === y.length && crypto.timingSafeEqual(x, y);
}

/**
 * La licencia `lic` pasa a apuntar a `clinicaId`, si quien lo pide demuestra que es suya (su
 * apiKey) y no es de otra licencia. Devuelve { estado, cuerpo } para la ruta.
 */
function enlazarLicencia(db, lic, { clinicaId, apiKey }) {
  if (!clinicaId || !apiKey) return { estado: 400, cuerpo: { ok: false, error: 'clinicaId y apiKey requeridos' } };
  const c = db.prepare('SELECT id, apiKey, activa, desactivadaPor FROM clinicas WHERE id = ?').get(clinicaId);
  if (!c || !mismaClave(c.apiKey, apiKey)) {
    return { estado: 403, cuerpo: { ok: false, error: 'Esa clínica no es de este equipo' } };
  }
  if (lic.clinicaId === clinicaId) {
    const reabierta = reabrirSiCerradaPorPrueba(db, clinicaId);
    return { estado: 200, cuerpo: { ok: true, clinicaId, cambiada: false, reabierta } };
  }
  const otra = db.prepare('SELECT id FROM licencias WHERE clinicaId = ? AND id != ?').get(clinicaId, lic.id);
  if (otra) return { estado: 409, cuerpo: { ok: false, error: 'Esa clínica ya es de otra licencia' } };
  if (!c.activa && c.desactivadaPor !== 'fin_prueba') {
    return { estado: 403, cuerpo: { ok: false, error: 'Clínica desactivada' } };
  }

  const anterior = lic.clinicaId || null;
  let reabierta = false;
  db.transaction(() => {
    db.prepare('UPDATE licencias SET clinicaId = ? WHERE id = ?').run(clinicaId, lic.id);
    reabierta = reabrirSiCerradaPorPrueba(db, clinicaId);
  })();
  // La anterior (la que creaba el pago) se queda sin licencia y sin nadie que la use. No se
  // borra aquí: si tuviera algo, se perdería sin rastro. Se anota para verla en el panel.
  console.log(`[enlazar] licencia ${lic.id}: clínica ${anterior || '—'} → ${clinicaId}${reabierta ? ' (reabierta)' : ''}`);
  return { estado: 200, cuerpo: { ok: true, clinicaId, cambiada: true, anterior, reabierta } };
}

module.exports = { clinicaDePruebaPorEmail, reabrirSiCerradaPorPrueba, enlazarLicencia };
