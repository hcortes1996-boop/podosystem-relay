/**
 * citas-web.js — El relay sirve la web de citas de una clínica: `GET /cita/:clinicaId`
 *
 * ── Por qué existe ───────────────────────────────────────────────────────────
 *
 * Decisión ② del 13-09-2026 (`docs/estudio_citas_web_en_el_trial.md`): **el relay sirve la web
 * de los trials, y Netlify queda solo para quien paga.**
 *
 * Crear un sitio de Netlify por cada persona que prueba el programa significa ancho de banda,
 * sitios que limpiar a los 60 días y acordarse de hacerlo. Y no hace falta: un trial **no manda
 * ese enlace a ningún paciente**, se lo manda a sí mismo para verlo funcionar desde el móvil.
 * Aquí la página está disponible al instante y borrarla es borrar una fila.
 *
 * Lo que NO cambia: los clientes de pago siguen teniendo su sitio de Netlify con su dominio.
 * Este camino es nuevo y no toca el que ya funciona.
 *
 * ── Tres decisiones de implementación, y por qué ─────────────────────────────
 *
 * 1. **Los assets se sirven en una ruta FIJA** (`/cita-assets/...`), no bajo `/cita/:id/`.
 *    `cita.html` referencia `css/styles.css` y `js/main.js` **en relativo**, así que servir el
 *    HTML en `/cita/:id` haría que el navegador pidiera `/css/styles.css` y la página saldría
 *    sin estilos. Se reescriben esas dos referencias al vuelo. Ventaja de la ruta fija: el
 *    navegador cachea los 38 KB de CSS+JS **una sola vez para todas las clínicas**, y no hay
 *    trampa de barra final (`/cita/x` vs `/cita/x/`), que es de los fallos más difíciles de ver.
 *
 *    ⚠️ La reescritura se hace AQUÍ, nunca tocando `web-template/cita.html`: ese fichero es el
 *    que se despliega en Netlify para los clientes de pago, y `test_plantilla_web.js` vigila
 *    expresamente que no se toque.
 *
 * 2. **La plantilla se lee UNA VEZ al arrancar.** El plan de pruebas del estudio lo pide con
 *    todas las letras: *«que servir páginas no ralentice la sincronización de agendas»*. Son
 *    90 KB; leerlos del disco en cada visita competiría con el trabajo real del relay. Mismo
 *    criterio que el panel de administración, que ya carga su HTML al arrancar.
 *
 *    No se cachea el resultado sustituido: `applyPlaceholders` sobre 90 KB es despreciable, y
 *    una caché por clínica traería el problema de invalidarla cuando cambie el nombre o el
 *    logo. Se prefiere siempre fresco a rápido-pero-viejo.
 *
 * 3. **`applyPlaceholders` y `construirVars` se REUTILIZAN de `netlify-deploy.js`.** Ese fichero
 *    lleva escrito el aviso de por qué: `construirVars` estuvo duplicada palabra por palabra y
 *    las dos copias se separaron sin que nadie lo viera. Si esta página y la de Netlify
 *    derivaran los colores o el teléfono de forma distinta, el trial vería una web y el cliente
 *    de pago otra.
 */
'use strict';

const router  = require('express').Router();
const express = require('express');
const fs      = require('fs');
const path    = require('path');
const QRCode  = require('qrcode');

const { construirVars, conMenuDeWeb, __test__ } = require('../netlify-deploy');
const { nombreVisible, otrasSedes, localidadSiSeRepite } = require('../lib/nombre-sede');

/** ¿Tiene la clínica alguna licencia que no esté muerta? Mismo criterio que la limpieza. */
const LICENCIA_MUERTA = new Set(['expired', 'revoked', 'revocada', 'cancelada', 'cancelled', 'blocked', 'trial']);
/** El horario que la clínica configura en PodoSystem (llega con cada sincronización). */
function horarioDe(db, clinicaId) {
  try {
    const r = db.prepare('SELECT config FROM agenda_config WHERE clinicaId = ?').get(clinicaId);
    return r ? (JSON.parse(r.config || '{}').horario || null) : null;
  } catch (_) { return null; }   // sin horario: la franja dice «Consulte los huecos libres»
}

function conLicenciaViva(db, clinicaId) {
  try {
    return db.prepare('SELECT estado FROM licencias WHERE clinicaId = ?').all(clinicaId)
      .some(l => !LICENCIA_MUERTA.has(String(l.estado || '').toLowerCase()));
  } catch (_) { return false; }   // ante la duda, el cartel: decir «prueba» a un trial es lo seguro
}
const applyPlaceholders = __test__.applyPlaceholders;

const TEMPLATE_DIR = path.join(__dirname, '..', '..', 'web-template');

/* ── La plantilla, leída una sola vez ──────────────────────────────────────── */
let PLANTILLA = null;
let ERROR_CARGA = null;
try {
  PLANTILLA = fs.readFileSync(path.join(TEMPLATE_DIR, 'cita.html'), 'utf-8');
  console.log(`[citas-web] plantilla cargada: ${PLANTILLA.length} bytes`);
} catch (e) {
  // No se tira el relay por esto: el resto (agendas, reservas, licencias) tiene que seguir
  // funcionando aunque falte la plantilla. Pero se dice, y la ruta responderá 500 honesto.
  ERROR_CARGA = e.message;
  console.error('[citas-web] NO se pudo cargar web-template/cita.html:', e.message);
}

/**
 * Las referencias relativas, a la ruta fija compartida.
 *
 * Solo hay dos (`css/styles.css` y `js/main.js`), comprobado sobre la plantilla. Se anclan a
 * comilla para no tocar por accidente una aparición dentro del JavaScript de la página.
 */
function rutasAbsolutas(html) {
  return html
    .replace(/(href|src)="css\//g,  '$1="/cita-assets/css/')
    .replace(/(href|src)="js\//g,   '$1="/cita-assets/js/')
    .replace(/(href|src)="images\//g, '$1="/cita-assets/images/');
}

/**
 * El aviso de que esto es la web de una prueba.
 *
 * Va aquí y no en la plantilla porque la plantilla es la de los clientes de pago: a ellos no
 * les corresponde ningún aviso. Y lleva `noindex` por lo mismo que `gestionar.html`: esta
 * dirección no es una web pública que deba salir en Google, es un enlace para verlo funcionar.
 */
function marcarComoPrueba(html, clinicaId) {
  const noindex = '<meta name="robots" content="noindex, nofollow">';
  const aviso = `
<div style="position:fixed;left:0;right:0;bottom:0;z-index:99999;background:#1E3A5F;color:#fff;
            font:500 13px/1.45 system-ui,sans-serif;padding:10px 16px;text-align:center">
  Esta es tu web de citas en el período de prueba, servida por PodoSystem.
  <strong>Con tu suscripción tendrás tu propio dominio.</strong>
</div>`;
  return html
    .replace(/<head([^>]*)>/i, `<head$1>${noindex}`)
    .replace(/<\/body>/i, `${aviso}</body>`)
    .replace(/<\/body>/i, `<!-- podosystem: cita de prueba servida por el relay · ${clinicaId} -->\n</body>`);
}

/**
 * «Otras consultas del grupo» (21-12-2026): la web de citas del grupo.
 *
 * Cada sede tiene su web y el paciente no podía elegir: si entraba en la de Dos Hermanas y le
 * venía mejor Sevilla, no había forma de saltar. Ahora, si la clínica está en un grupo con otras
 * consultas activas, bajo la cabecera sale una franja con un enlace a la web de cada una.
 *
 * Los enlaces van SIEMPRE a la dirección del relay (`<relay>/cita/<id>`), no al dominio propio:
 * `webUrl` unas veces es la portada y otras la página de citas, y el relay sirve las dos igual de
 * bien. Sin grupo, o sola en él, la página no cambia ni un byte.
 */
const escHtml = s => String(s ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));

function conSelectorDeSedes(html, otras, base, estaEn) {
  if (!Array.isArray(otras) || !otras.length) return html;
  const enlaces = otras.map(s =>
    `<a href="${escHtml(base)}/cita/${encodeURIComponent(s.id)}" style="color:#fff;font-weight:600;text-decoration:underline;margin:0 .5rem;white-space:nowrap">${escHtml(s.nombre)}</a>`
  ).join(' · ');
  // Si las sedes se llaman igual, primero dónde está: en el móvil la cabecera esconde el nombre
  // (`.header-name { display:none }`) y no había forma de saberlo (Francisco, 22-12-2026).
  const aqui = estaEn
    ? `<span class="sedes-grupo__aqui" style="white-space:nowrap">📍 Está en: <strong>${escHtml(estaEn)}</strong></span><br>`
    : '';
  const franja = `
<nav class="sedes-grupo" aria-label="Otras consultas" style="background:#1E3A5F;color:#fff;font:500 14px/1.5 system-ui,sans-serif;padding:8px 16px;text-align:center">
  ${aqui}${estaEn ? '' : '📍 '}También puede pedir cita en: ${enlaces}
</nav>`;
  // Tras la cabecera; si una plantilla no la tuviera, al principio del cuerpo.
  if (/<\/header>/i.test(html)) return html.replace(/<\/header>/i, m => `${m}${franja}`);
  return html.replace(/<body([^>]*)>/i, (m) => `${m}${franja}`);
}

/** Un 404 que puede leer una persona, no el JSON del 404 global. */
function paginaNoEncontrada(res, titulo, detalle) {
  res.status(404).type('html').send(`<!doctype html>
<html lang="es"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<meta name="robots" content="noindex, nofollow">
<title>${titulo}</title></head>
<body style="margin:0;display:grid;place-items:center;min-height:100vh;
             font:400 16px/1.5 system-ui,sans-serif;background:#f6f7f9;color:#1E3A5F">
  <div style="max-width:30rem;padding:2rem;text-align:center">
    <h1 style="font-size:1.25rem;margin:0 0 .75rem">${titulo}</h1>
    <p style="margin:0;color:#5b6472">${detalle}</p>
  </div>
</body></html>`);
}

/* ── Los assets, en ruta fija y compartida ─────────────────────────────────── */
//
// ⚠️ Se bloquea cualquier `.html` ANTES del estático: bajo `web-template` están `cita.html` y
// `gestionar.html` **sin sustituir**, y servirlos crudos enseñaría `{{CLINICA_NOMBRE}}` y demás
// a cualquiera que adivinara la ruta. Los assets (CSS, JS, imágenes) no llevan marcadores
// —comprobado— así que esos sí van tal cual.
router.use('/cita-assets', (req, res, next) => {
  if (/\.html?$/i.test(req.path)) return res.status(404).json({ ok: false, error: 'No disponible' });
  next();
});
router.use('/cita-assets', express.static(TEMPLATE_DIR, {
  index: false,
  maxAge: '1h',
  fallthrough: true,
}));

/* ── El QR de la página de una clínica ─────────────────────────────────────── */
//
// Bloque 4 del estudio: «nadie va a teclear una URL larga en el móvil, y la demostración solo
// impresiona si la reserva se hace desde el móvil mientras se mira el PC».
//
// ── Dos decisiones, y sus porqués ───────────────────────────────────────────
//
// 1. **Lo genera el RELAY, no el programa.** Así el EXE no gana una dependencia nueva: se pinta
//    con un `<img src="…">` y ya está. Comprobado antes de decidirlo: la ventana no declara
//    ninguna política de contenido y sus `webPreferences` no restringen imágenes, así que una
//    remota carga. Y `qrcode` es JavaScript puro —`pngjs`, `yargs`, `dijkstrajs`—, sin
//    compilación nativa que complique la construcción en Railway; la auditoría confirma que no
//    añade ninguna vulnerabilidad al árbol.
//
// 2. **Va atado a un `clinicaId`, NO es un generador de QR abierto.** Un `/api/qr?texto=…`
//    habría sido más corto y habría dejado un servicio alojado en nuestro dominio capaz de
//    fabricar códigos que apuntan a donde quiera cualquiera. Aquí solo se puede codificar la
//    dirección de una clínica que existe y está activa: no hay nada que inyectar.
/**
 * ¿Qué dirección codifica el QR de esta clínica?
 *
 * ⚠️ NO es siempre la página del relay, y confundirlo tiene una consecuencia fea. Esta ruta
 * nació para el trial, donde la web ES la del relay. Pero el QR se enseña también en el panel,
 * y un cliente de pago tiene su sitio de Netlify con su dominio: apuntarle al relay mandaría a
 * SUS pacientes a una página que lleva pegado el cartel de `marcarComoPrueba()` —«Esta es tu web
 * de citas en el período de prueba»— y un `noindex`. Es decir, le diría a sus pacientes que su
 * clínica está de prueba.
 *
 * Por eso manda `clinicas.webUrl` cuando lo hay. Un trial no lo tiene: `trials.js` da de alta la
 * clínica con `(id, nombre, apiKey, fuente)` y calcula la dirección al vuelo sin guardarla, así
 * que el respaldo es el camino normal de todas las pruebas, no un caso raro.
 *
 * Y se deja vacío a propósito cuando está en blanco: el panel de administración permite borrar
 * la URL dejando el campo vacío (`editarWebUrl`), y eso tiene que volver al respaldo, no producir
 * un QR que apunte a la cadena vacía.
 *
 * Sigue sin ser un generador abierto: la dirección sale de una fila de la base, nunca de la
 * petición. Ver la decisión 2 del bloque de arriba.
 */
function urlDeLaClinica(clinica, base) {
  const propia = String(clinica?.webUrl || '').trim();
  return propia || `${base}/cita/${clinica.id}`;
}

router.get('/cita-qr/:clinicaId', async (req, res) => {
  const clinica = req.db
    .prepare('SELECT id, webUrl FROM clinicas WHERE id = ? AND activa = 1')
    .get(req.params.clinicaId);

  if (!clinica) return res.status(404).json({ ok: false, error: 'Clínica no encontrada' });

  const base = require('../lib/relay-url').relayUrl();
  try {
    const svg = await QRCode.toString(urlDeLaClinica(clinica, base), {
      type: 'svg', margin: 1, width: 320, errorCorrectionLevel: 'M',
    });
    // Cacheable: para una misma clínica el QR no cambia nunca.
    res.setHeader('Content-Type', 'image/svg+xml');
    res.setHeader('Cache-Control', 'public, max-age=86400');
    return res.send(svg);
  } catch (e) {
    console.error('[citas-web] no se pudo generar el QR:', e.message);
    return res.status(500).json({ ok: false, error: 'No se pudo generar el QR' });
  }
});

/* ── La página de una clínica ──────────────────────────────────────────────── */
router.get('/cita/:clinicaId', (req, res) => {
  if (!PLANTILLA) {
    console.error('[citas-web] petición sin plantilla cargada:', ERROR_CARGA);
    return res.status(500).type('html').send('<!doctype html><meta charset="utf-8">'
      + '<p style="font:16px system-ui;padding:2rem">La web de citas no está disponible ahora mismo.</p>');
  }

  const { clinicaId } = req.params;

  // `activa = 1` no es decorativo: es la misma puerta que cierra la web pública cuando se
  // cancela una suscripción (punto 26). Una clínica dada de baja no puede seguir ofreciendo
  // huecos.
  const clinica = req.db
    // `*` y no la lista de columnas: `menuWeb` llegó el 04-10-2026, y una base sin ella (una
    // prueba que crea la tabla a mano, una restauración vieja) no puede tumbar la página.
    .prepare('SELECT * FROM clinicas WHERE id = ? AND activa = 1')
    .get(clinicaId);

  if (!clinica) {
    return paginaNoEncontrada(res,
      'Esta web de citas no está disponible',
      'El enlace no corresponde a ninguna clínica activa. Si es tuyo, vuelve a activarlo desde PodoSystem.');
  }

  const vars = construirVars({
    clinicaId: clinica.id,
    // En un grupo, «nombre + localidad» si dos consultas se llaman igual (punto 127).
    nombre:    nombreVisible(req.db, clinica),
    ciudad:    clinica.ciudad    || '',
    direccion: clinica.direccion || '',
    telefono:  clinica.telefono  || '',
    whatsapp:  clinica.whatsapp  || '',
    // El horario REAL, el mismo con el que se calculan los huecos (04-10-2026).
    horario:   horarioDe(req.db, clinica.id),
  });

  let html = applyPlaceholders(PLANTILLA, vars);

  // ── Las clínicas de PAGO también (04-10-2026) ──────────────────────────────
  //
  // Hasta aquí esto era solo la web de los trials. Ahora la sirve también a las clínicas de pago,
  // a través de SU Netlify: un `_redirects` con `/cita  <relay>/cita/<id>  200!` hace que Netlify
  // pida la página aquí y la entregue con su dominio. Así cualquier cambio en la plantilla llega a
  // todas las webs al desplegar el relay, sin subir carpetas ni gastar créditos de Netlify.
  //
  //   · Con licencia viva NO lleva el cartel de prueba ni el `noindex`: les diría a sus pacientes
  //     que la clínica está de prueba (el fallo del QR del 20-09).
  //   · Con `menuWeb` la clínica tiene web propia: el menú lleva a sus páginas y los estilos e
  //     imágenes son los SUYOS (rutas relativas, que resuelven contra su dominio). Se ve igual que
  //     la que tenía subida a mano.
  const dePago = conLicenciaViva(req.db, clinica.id);
  if (clinica.menuWeb) {
    html = conMenuDeWeb(html).html;
  } else {
    html = rutasAbsolutas(html);
  }
  if (!dePago) html = marcarComoPrueba(html, clinica.id);
  html = conSelectorDeSedes(html, otrasSedes(req.db, clinica), require('../lib/relay-url').relayUrl(),
    localidadSiSeRepite(req.db, clinica));

  // Sin caché: el horario y los datos de la clínica cambian, y la página se pide pocas veces.
  // Los assets, que son el peso de verdad, sí van cacheados arriba.
  res.setHeader('Cache-Control', 'no-cache');
  res.type('html').send(html);
});

/* ── El enlace «La quiero» de la lista de espera (Fase 2, 25-10-2026) ───────────────────────── */
//
// Vive en `src/paginas`, NO en `web-template`: esa carpeta viaja a los Netlify de las clínicas y
// esta página solo tiene sentido servida aquí, junto a `/api/oferta/:token`, que es lo que llama.
// Decisión de Francisco: el enlace va en la dirección del relay, no en la web de cada clínica.
let PLANTILLA_OFERTA = null;
try { PLANTILLA_OFERTA = fs.readFileSync(path.join(__dirname, '..', 'paginas', 'oferta.html'), 'utf-8'); }
catch (e) { console.error('[citas-web] NO se pudo cargar paginas/oferta.html:', e.message); }

router.get('/oferta/:token', (req, res) => {
  const { hashToken } = require('../lib/anulacion');
  const token = String(req.params.token || '');
  const oferta = token.length >= 16
    ? req.db.prepare('SELECT clinicaId FROM ofertas_hueco WHERE tokenHash = ?').get(hashToken(token))
    : null;
  const clinica = oferta ? req.db.prepare('SELECT * FROM clinicas WHERE id = ? AND activa = 1').get(oferta.clinicaId) : null;
  // Mismo mensaje para un token inventado que para uno de una clínica dada de baja.
  if (!clinica || !PLANTILLA_OFERTA) {
    return paginaNoEncontrada(res, 'Este enlace ya no está disponible',
      'Si esperaba una cita, llame a su clínica y se lo resolvemos.');
  }
  const vars = construirVars({
    clinicaId: clinica.id, nombre: nombreVisible(req.db, clinica), ciudad: clinica.ciudad || '',
    direccion: clinica.direccion || '', telefono: clinica.telefono || '', whatsapp: clinica.whatsapp || '',
    horario: horarioDe(req.db, clinica.id),
  });
  res.setHeader('Cache-Control', 'no-store');
  res.type('html').send(applyPlaceholders(PLANTILLA_OFERTA, vars));
});

module.exports = router;
// La elección de URL se exporta aparte porque es lo único de este fichero que puede afirmarse
// sin descodificar un QR — y es justo donde estaba el fallo. Ver `test_citas_relay.js`.
module.exports.__test__ = { urlDeLaClinica, conSelectorDeSedes };
