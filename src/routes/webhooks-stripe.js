/**
 * webhooks-stripe.js — Handler de eventos Stripe (Pieza 8.2)
 *
 * Sucesor de webhooks.js (LemonSqueezy denegado). Stripe NO es Merchant of
 * Record: Francisco Roman Garcia es vendedor legal directo, Stripe procesa
 * pagos. Implicaciones:
 *   - Francisco emite facturas (no Stripe).
 *   - IVA 21% Espana liquidado por Francisco (modelo 303 trimestral).
 *   - Refund 14 dias sin preguntas (politica directa, no LS refund policy).
 *
 * Montado en /api/webhooks/stripe desde index.js con express.raw() para
 * preservar el cuerpo crudo necesario para verificar la firma Stripe.
 *
 * Eventos manejados:
 *   checkout.session.completed     -> alta completa: licencia + clinica + Netlify
 *   invoice.payment_succeeded      -> renovar ultimaValidacion
 *   customer.subscription.deleted  -> marcar expirada
 *   invoice.payment_failed         -> marcar expirada (tras 4 reintentos Stripe)
 *
 * Verificacion firma: stripe.webhooks.constructEvent valida HMAC-SHA256 + ts.
 * Idempotencia: tabla webhooks_stripe_log indexada por event.id (Stripe garantiza
 * unicidad por evento). Stripe reintenta hasta 3 dias si no recibe 2xx.
 */
'use strict';
const router = require('express').Router();
const Stripe = require('stripe');
const { genId, genApiKey } = require('../db');
const { deployClientSite } = require('../netlify-deploy');

let stripeClient = new Stripe(process.env.STRIPE_SECRET_KEY || 'sk_test_placeholder', {
  apiVersion: '2024-12-18.acacia',
});

const PLANES_VALIDOS = ['basico', 'clinica', 'red'];

// Estados de suscripcion Stripe que justifican expirar la licencia.
// active/trialing/incomplete NO expiran; past_due tampoco (grace, Stripe reintenta).
const EXPIRE_STATUSES = new Set(['unpaid', 'canceled', 'incomplete_expired']);

// ── Helpers ──────────────────────────────────────────────────────────────────

function genLicenseKey() {
  const crypto = require('crypto');
  const bytes = crypto.randomBytes(10).toString('hex').toUpperCase();
  return [0, 4, 8, 12, 16].map((s, i, a) => bytes.slice(s, a[i + 1] || bytes.length)).join('-');
}

// ⚠️ `clinicaId`, `clienteEmail` y `clienteNombre` entran aquí el 18-09-2026, y ninguno es
// decorativo. Sin `clinicaId`, `ajustarWebPublica()` haría `WHERE id = undefined` y no apagaría
// nada, dejando la web abierta mientras el log decía que todo fue bien. Sin los otros dos, el
// aviso al titular se enviaría a `undefined`: tampoco daría error, simplemente no llegaría.
// Dos veces el mismo fallo en el mismo sitio — lo que hay que mirar al añadir un campo no es si
// el código compila, es de dónde sale el dato.
function findLicenciaByStripe(db, suscripcionId, email) {
  const CAMPOS = 'id, estado, clinicaId, clienteEmail, clienteNombre';
  if (suscripcionId) {
    const l = db.prepare(`SELECT ${CAMPOS} FROM licencias WHERE suscripcionId = ?`).get(String(suscripcionId));
    if (l) return l;
  }
  if (email) {
    return db.prepare(
      `SELECT ${CAMPOS} FROM licencias WHERE clienteEmail = ? AND fuente = 'stripe' ORDER BY createdAt DESC LIMIT 1`
    ).get(email);
  }
  return null;
}

/**
 * ─── La web pública de reservas se apaga y se enciende con la suscripción ────
 *
 * Hasta el 18-09-2026 **nadie ponía `clinicas.activa` a 0 jamás**. La licencia pasaba a
 * `expired` y la web del cliente seguía ofreciendo huecos indefinidamente: pacientes reservando
 * citas que ya nadie iba a atender, porque el PC está en muro y no las recoge.
 *
 * El interruptor ya existía —las rutas públicas comprueban `activa = 1` en once sitios—, solo
 * faltaba el cable. Y es reversible a propósito: al volver a cobrar, se abre otra vez sola.
 *
 * Está en UN sitio y no repartido por los tres handlers: tres UPDATE iguales son tres sitios
 * que el día de mañana divergen, que es exactamente cómo `licenciaExpiradaMode` acabó cubriendo
 * unos handlers sí y otros no en el PC.
 *
 * ⚠️ **Se comprueba `changes === 0`.** El 27-08-2026, **4 de 5 licencias de producción apuntaban
 * a clínicas inexistentes** (`clinicaId` relleno a mano y mal). Sin esta comprobación el UPDATE
 * no afectaría a ninguna fila, no daría error, y nos quedaríamos creyendo que la web está
 * cerrada mientras sigue abierta.
 */
function ajustarWebPublica(db, lic, activa, etiqueta) {
  const accion = activa ? 'abrir' : 'cerrar';
  if (!lic || !lic.clinicaId) {
    console.warn(`[webhook-stripe/${etiqueta}] Licencia ${lic?.id} sin clinicaId — no hay web que ${accion}`);
    return;
  }
  // ⚠️ Se LEE antes de escribir, y no se usa `changes`. En SQLite, `changes` cuenta las filas que
  // cumplieron el WHERE, no las que cambiaron de valor: poner un 1 donde ya había un 1 cuenta
  // igual. Y como `invoice.payment_succeeded` llega **cada mes** al cobrar la cuota, avisar sin
  // comparar significaría mandar a cada cliente un correo mensual diciéndole que su web está
  // abierta. Spam nuestro, y del tonto.
  const antes = db.prepare('SELECT activa FROM clinicas WHERE id = ?').get(lic.clinicaId);
  if (!antes) {
    // El 27-08-2026, 4 de 5 licencias de producción apuntaban a clínicas inexistentes.
    console.warn(`[webhook-stripe/${etiqueta}] clinicaId=${lic.clinicaId} no existe — NO se ha podido ${accion} ninguna web`);
    return;
  }
  const destino = activa ? 1 : 0;
  if (antes.activa === destino) {
    console.log(`[webhook-stripe/${etiqueta}] Web pública de ${lic.clinicaId} ya estaba ${activa ? 'abierta' : 'cerrada'} — sin cambios`);
    return;
  }
  db.prepare('UPDATE clinicas SET activa = ? WHERE id = ?').run(destino, lic.clinicaId);
  console.log(`[webhook-stripe/${etiqueta}] Web pública de ${lic.clinicaId} -> ${activa ? 'ABIERTA' : 'CERRADA'}`);
  avisarCambioWebPublica(lic, activa, etiqueta);
}

/**
 * ─── Y se le dice al titular ─────────────────────────────────────────────────
 *
 * Decidido con Francisco el 18-09-2026: *«debemos de informar»*.
 *
 * Su primer razonamiento era que el cliente ya lo sabe porque se le ha avisado. Al medirlo,
 * **no era cierto por ninguna vía**: ni salía un solo correo nuestro al cancelar o al fallar el
 * cobro —`sendMail` aparecía una vez en todo el fichero, en el alta—, ni el contrato mencionaba
 * las citas online al cancelar. Las dos cosas se arreglan a la vez.
 *
 * ⚠️ **A quien de verdad protege esto es al de la tarjeta caducada.** Ese no ha cancelado nada,
 * no ha decidido nada y no ha avisado a nadie: se le corta sin enterarse, y lo descubre cuando
 * deje de venir gente. El que se va a propósito ya lo tenía calculado.
 *
 * ⚠️ **Fire-and-forget con `catch`, nunca `await`.** Igual que el correo de bienvenida: la web ya
 * está cerrada y eso es lo que importaba. Si esto lanzara, el webhook devolvería 500, Stripe
 * reintentaría, y volveríamos a procesar el evento entero por no haber podido mandar un correo.
 */
function avisarCambioWebPublica(lic, activa, etiqueta) {
  if (!lic.clienteEmail) {
    console.warn(`[webhook-stripe/${etiqueta}] Licencia ${lic.id} sin clienteEmail — no se puede avisar del cambio`);
    return;
  }
  const { sendMail } = require('../email');
  sendMail({
    to:      lic.clienteEmail,
    subject: activa
      ? 'Tus reservas online vuelven a estar activas'
      : 'Se han detenido las reservas online de tu clínica',
    html:    buildEmailWebPublica({ nombre: lic.clienteNombre, activa }),
  }).then(() => console.log(`[webhook-stripe/${etiqueta}] Aviso de web ${activa ? 'abierta' : 'cerrada'} enviado a ${lic.clienteEmail}`))
    .catch(err => console.error(`[webhook-stripe/${etiqueta}] Aviso FALLO (la web ya está ${activa ? 'abierta' : 'cerrada'}): ${err.message}`));
}

function buildEmailWebPublica({ nombre, activa }) {
  const cuerpo = activa ? `
    <p style="margin:0 0 20px;color:#1a2a3a;line-height:1.6">Tu suscripción vuelve a estar al corriente, así que <strong>tu página de reservas online ya admite citas otra vez</strong>. No tienes que hacer nada: se ha reactivado sola.</p>
    <div style="margin:0 0 24px;padding:18px;background:#ecfdf5;border:1px solid #a7f3d0;border-radius:8px">
      <p style="margin:0;font-size:.92rem;color:#065f46;line-height:1.6">Tus pacientes pueden volver a reservar desde tu web con normalidad.</p>
    </div>` : `
    <p style="margin:0 0 20px;color:#1a2a3a;line-height:1.6">Tu suscripción a PodoSystem ha dejado de estar activa y, con ella, <strong>se han detenido las reservas online de tu clínica</strong>: tu página pública ya no admite citas nuevas.</p>
    <div style="margin:0 0 20px;padding:18px;background:#fef3c7;border:1px solid #fde68a;border-radius:8px">
      <p style="margin:0 0 10px;font-size:13px;font-weight:700;color:#92400e">Qué sigue funcionando</p>
      <ul style="margin:0;padding-left:20px;font-size:.9rem;color:#78350f;line-height:1.8">
        <li>Las citas <strong>ya reservadas se conservan</strong>: no se ha borrado ninguna.</li>
        <li>Los pacientes que recibieron su enlace <strong>pueden seguir anulando</strong> su cita.</li>
        <li>Tus datos siguen en tu ordenador, y puedes exportarlos cuando quieras.</li>
      </ul>
    </div>
    <div style="margin:0 0 24px;padding:18px;background:#eff6ff;border:1px solid #bfdbfe;border-radius:8px">
      <p style="margin:0 0 10px;font-size:13px;font-weight:700;color:#1e40af">Si ha sido un problema con el cobro</p>
      <p style="margin:0;font-size:.92rem;color:#1e3a8a;line-height:1.6">Suele ser una tarjeta caducada. Actualízala y <strong>las reservas se reactivan solas</strong>, sin que tengas que pedirnos nada.</p>
    </div>
    <p style="margin:0 0 20px;font-size:.92rem;color:#5a7080;line-height:1.6">Si tenías pacientes acostumbrados a pedir cita por internet, conviene que se lo hagas saber por el canal que uses habitualmente.</p>`;

  return `
<div style="font-family:Inter,Arial,sans-serif;max-width:600px;margin:0 auto;background:#fff">
  <div style="background:#0f2137;padding:28px 40px">
    <p style="margin:0;font-size:20px;font-weight:800;color:#fff">Podo<span style="color:#2ecc9a">System</span></p>
    <p style="margin:6px 0 0;font-size:13px;color:rgba(255,255,255,.5)">${activa ? 'Reservas online reactivadas' : 'Reservas online detenidas'}</p>
  </div>
  <div style="padding:32px 40px">
    <p style="margin:0 0 16px;color:#1a2a3a">Hola${nombre ? ' <strong>' + esc(nombre) + '</strong>' : ''},</p>
    ${cuerpo}
    <p style="margin:24px 0 0;font-size:.85rem;color:#aaa">¿Dudas? Escríbenos a <a href="mailto:soporte@podosystem.es" style="color:#2ecc9a">soporte@podosystem.es</a></p>
    <p style="margin:16px 0 0;font-size:.85rem;color:#5a7080">Un saludo,<br>Francisco Román García · PodoSystem</p>
  </div>
</div>`;
}

// El id de suscripcion en un invoice cambio de sitio en la API 2026-06-24.dahlia:
// antes invoice.subscription; ahora invoice.parent.subscription_details.subscription.
// Fallback para compatibilidad con ambas versiones.
function subIdFromInvoice(invoice) {
  const s = invoice.parent?.subscription_details?.subscription || invoice.subscription || null;
  return s ? String(s) : null;
}

// Nombres legibles de plan para el email de bienvenida.
const PLAN_NOMBRES = { basico: 'Básico', clinica: 'Clínica', red: 'Red' };

function esc(s) {
  return String(s || '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
}

// Email HTML de bienvenida con la clave de licencia (Pieza 8.6).
function buildEmailLicencia({ nombre, plan, licenseKey, confirmacion = '' }) {
  const planNombre = PLAN_NOMBRES[plan] || 'Clínica';
  return `
<div style="font-family:Inter,Arial,sans-serif;max-width:600px;margin:0 auto;background:#fff">
  <div style="background:#0f2137;padding:28px 40px">
    <p style="margin:0;font-size:20px;font-weight:800;color:#fff">Podo<span style="color:#2ecc9a">System</span></p>
    <p style="margin:6px 0 0;font-size:13px;color:rgba(255,255,255,.5)">Tu licencia está activa</p>
  </div>
  <div style="padding:32px 40px">
    <p style="margin:0 0 16px;color:#1a2a3a">Hola <strong>${esc(nombre)}</strong>,</p>
    <p style="margin:0 0 20px;color:#1a2a3a;line-height:1.6">¡Gracias por confiar en PodoSystem! Tu suscripción al <strong>Plan ${esc(planNombre)}</strong> está activa. Aquí tienes tu clave de licencia:</p>
    <div style="background:#f0f6ff;border:2px solid #2ecc9a;border-radius:12px;padding:24px;text-align:center;margin:0 0 24px">
      <p style="margin:0 0 8px;font-size:12px;font-weight:700;color:#1E3A5F;text-transform:uppercase;letter-spacing:.1em">Clave de licencia</p>
      <p style="margin:0;font-family:monospace;font-size:24px;font-weight:800;letter-spacing:.12em;color:#0f2137">${esc(licenseKey)}</p>
    </div>
    <p style="margin:0 0 20px;font-size:.9rem;color:#5a7080"><strong>Guarda este email</strong> — necesitarás la clave para activar el software.</p>
    ${confirmacion}
    <div style="margin:0 0 24px;padding:18px;background:#eff6ff;border:1px solid #bfdbfe;border-radius:8px">
      <p style="margin:0 0 10px;font-size:13px;font-weight:700;color:#1e40af">Próximos pasos</p>
      <ol style="margin:0;padding-left:20px;font-size:.9rem;color:#1e3a8a;line-height:1.8">
        <li>Descarga PodoSystem en <a href="https://podosystem.es/demo" style="color:#2ecc9a">podosystem.es/demo</a></li>
        <li>Instálalo en tu PC Windows</li>
        <li>Al abrirlo verás la pantalla <strong>«Activar PodoSystem»</strong></li>
        <li>Pega tu clave y pulsa <strong>«Activar licencia»</strong></li>
        <li>¡Listo! Ya puedes empezar</li>
      </ol>
      <p style="margin:12px 0 0;font-size:.9rem;color:#1e3a8a">📱 <strong>App móvil (Android):</strong> descárgala en <a href="https://podosystem.es/app" style="color:#2ecc9a">podosystem.es/app</a>, con los pasos para instalarla. Android avisará de que es una app desconocida: es normal, porque no viene de Google Play.</p>
    </div>
    <p style="margin:24px 0 0;font-size:.85rem;color:#aaa">¿Dudas? Escríbenos a <a href="mailto:soporte@podosystem.es" style="color:#2ecc9a">soporte@podosystem.es</a></p>
    <p style="margin:16px 0 0;font-size:.85rem;color:#5a7080">Un saludo,<br>Francisco Román García · PodoSystem</p>
  </div>
</div>`;
}

// ── Ruta principal ───────────────────────────────────────────────────────────

router.post('/stripe', async (req, res) => {
  const rawBody  = req.body;          // Buffer (gracias a express.raw())
  const signature = req.headers['stripe-signature'];

  if (!signature) {
    console.warn('[webhook-stripe] Falta stripe-signature header');
    return res.status(400).json({ ok: false, error: 'Missing stripe-signature' });
  }

  const webhookSecret = process.env.STRIPE_WEBHOOK_SECRET;
  if (!webhookSecret) {
    console.error('[webhook-stripe] STRIPE_WEBHOOK_SECRET no configurado — webhook rechazado');
    return res.status(503).json({ ok: false, error: 'Webhook secret not configured' });
  }

  let event;
  try {
    event = stripeClient.webhooks.constructEvent(rawBody, signature, webhookSecret);
  } catch (err) {
    console.warn('[webhook-stripe] Firma invalida:', err.message);
    return res.status(400).json({ ok: false, error: `Webhook signature error: ${err.message}` });
  }

  const db = req.db;

  // Idempotencia: si ya procesamos este event.id, responder 200 sin re-ejecutar
  const seen = db.prepare('SELECT eventId FROM webhooks_stripe_log WHERE eventId = ?').get(event.id);
  if (seen) {
    console.log(`[webhook-stripe] ${event.type} | event.id=${event.id} ya procesado — skip`);
    return res.json({ ok: true, idempotent: true });
  }

  console.log(`[webhook-stripe] ${event.type} | event.id=${event.id}`);

  try {
    switch (event.type) {
      case 'checkout.session.completed':
        await handleCheckoutCompleted(db, event.data.object);
        break;
      case 'invoice.payment_succeeded':
        handleInvoicePaid(db, event.data.object);
        break;
      case 'customer.subscription.deleted':
        handleSubscriptionDeleted(db, event.data.object);
        break;
      case 'invoice.payment_failed':
        await handleInvoiceFailed(db, event.data.object);
        break;
      default:
        console.log(`[webhook-stripe] Evento no manejado: ${event.type}`);
    }
  } catch (err) {
    console.error(`[webhook-stripe] Error en ${event.type}:`, err.message);
    // No registramos en log si falla — Stripe reintentara
    return res.status(500).json({ ok: false, error: 'Error interno' });
  }

  // Registrar evento procesado (idempotencia futura)
  db.prepare(
    "INSERT OR IGNORE INTO webhooks_stripe_log (eventId, type, processedAt, payload) VALUES (?, ?, strftime('%Y-%m-%dT%H:%M:%fZ','now'), ?)"
  ).run(event.id, event.type, JSON.stringify(event.data.object).slice(0, 8000));

  res.json({ ok: true, event: event.type });
});

// ── Manejadores de eventos ───────────────────────────────────────────────────

async function handleCheckoutCompleted(db, session) {
  const clienteEmail   = session.customer_details?.email || session.customer_email || '';
  const clienteNombre  = session.customer_details?.name || 'Cliente';
  const plan           = session.metadata?.plan || 'clinica';
  const colegiado      = session.metadata?.numeroColegiado || null;
  const suscripcionId  = session.subscription ? String(session.subscription) : null;
  const stripeCustomer = session.customer ? String(session.customer) : null;

  if (!clienteEmail) {
    console.error('[webhook-stripe/checkout] Email ausente en session');
    return;
  }

  // Idempotencia adicional por suscripcionId (por si llega antes de marcar event)
  if (suscripcionId) {
    const existing = db.prepare('SELECT id FROM licencias WHERE suscripcionId = ?').get(suscripcionId);
    if (existing) {
      console.log(`[webhook-stripe/checkout] Licencia ya existe para sub=${suscripcionId} — skip`);
      return;
    }
  }

  // 1. Licencia
  const licId        = genId(12);
  const licenseKey   = genLicenseKey();
  const planFinal    = PLANES_VALIDOS.includes(plan) ? plan : 'clinica';
  const notas        = [planFinal, colegiado ? `Colegiado: ${colegiado}` : '', stripeCustomer ? `Stripe: ${stripeCustomer}` : '']
                         .filter(Boolean).join(' | ');

  db.prepare(`
    INSERT INTO licencias (id, licenseKey, clienteNombre, clienteEmail, estado, fuente, suscripcionId, notas, plan)
    VALUES (?, ?, ?, ?, 'active', 'stripe', ?, ?, ?)
  `).run(licId, licenseKey, clienteNombre, clienteEmail, suscripcionId, notas, planFinal);

  // 2. Clinica relay — la de su PRUEBA si ya tenía una (30-11-2026, ver lib/enlazar-clinica.js).
  //    Antes se creaba siempre otra: el PC seguía con la de la prueba, que la limpieza cerraba y
  //    borraba por no tener licencia, y la nueva no la usaba nadie.
  const { clinicaDePruebaPorEmail, reabrirSiCerradaPorPrueba } = require('../lib/enlazar-clinica');
  const dePrueba = clinicaDePruebaPorEmail(db, clienteEmail);
  let clinicaId;
  if (dePrueba) {
    clinicaId = dePrueba;
    const reabierta = reabrirSiCerradaPorPrueba(db, clinicaId);
    console.log(`[webhook-stripe/checkout]    usa la clínica de su prueba ${clinicaId}${reabierta ? ' (reabierta)' : ''}`);
  } else {
    clinicaId = genId(10);
    db.prepare('INSERT INTO clinicas (id, nombre, apiKey) VALUES (?, ?, ?)').run(clinicaId, clienteNombre, genApiKey());
  }
  db.prepare('UPDATE licencias SET clinicaId = ? WHERE id = ?').run(clinicaId, licId);

  console.log(`[webhook-stripe/checkout] OK licencia=${licenseKey} | plan=${planFinal} | email=${clienteEmail}`);
  console.log(`[webhook-stripe/checkout]    clinicaId=${clinicaId} | sub=${suscripcionId}`);

  // 3. Netlify async (no bloquea respuesta). Solo si la clínica no tiene ya su sitio.
  const yaTieneSitio = !!(db.prepare('SELECT netlifyId FROM clinicas WHERE id = ?').get(clinicaId) || {}).netlifyId;
  if (process.env.NETLIFY_TOKEN && !yaTieneSitio) {
    deployClientSite({ clinicaId, nombre: clienteNombre, ciudad: '', direccion: '', telefono: '' })
      .then(result => {
        db.prepare('UPDATE clinicas SET webUrl=?, netlifyId=? WHERE id=?')
          .run(result.webUrl, result.netlifyId, clinicaId);
        console.log(`[webhook-stripe/checkout] Netlify OK: ${result.webUrl}`);
      })
      .catch(err => console.error('[webhook-stripe/checkout] Netlify fallido:', err.message));
  }

  // 3b. Las condiciones que aceptó al pagar (07-10-2026): se unen a la licencia, y el correo
  //     las confirma con enlace a su copia fija (LSSI art. 28).
  const legal = require('../lib/legal');
  legal.enlazarLicencia(db, { stripeSessionId: session.id, licenciaId: licId, email: clienteEmail });
  const docsAceptados = legal.documentosDe(db, { stripeSessionId: session.id });
  const confirmacion = legal.htmlConfirmacion(docsAceptados);

  // 4. Email de bienvenida con la clave (fire-and-forget; la licencia ya esta creada,
  //    si el email falla se loguea y el admin puede reenviar — no bloquea el webhook).
  const { sendMail } = require('../email');
  sendMail({
    to:      clienteEmail,
    subject: 'Bienvenido a PodoSystem — Tu clave de licencia',
    html:    buildEmailLicencia({ nombre: clienteNombre, plan: planFinal, licenseKey, confirmacion }),
    // Copia de las condiciones vigentes al contratar, en PDF (LSSI): las mismas versiones que aceptó.
    attachments: legal.adjuntosDe(docsAceptados),
  }).then(() => console.log(`[webhook-stripe/checkout] Email bienvenida enviado a ${clienteEmail}`))
    .catch(err => console.error(`[webhook-stripe/checkout] Email bienvenida FALLO (licencia ya creada): ${err.message}`));
}

function handleInvoicePaid(db, invoice) {
  const suscripcionId = subIdFromInvoice(invoice);
  const email         = invoice.customer_email || '';
  const lic = findLicenciaByStripe(db, suscripcionId, email);
  if (!lic) {
    console.warn(`[webhook-stripe/invoice_paid] Licencia no encontrada — sub=${suscripcionId} email=${email}`);
    return;
  }
  db.prepare('UPDATE licencias SET ultimaValidacion=?, estado=? WHERE id=?')
    .run(new Date().toISOString(), 'active', lic.id);
  // Vuelve a pagar -> vuelve a haber reservas online. Es la mitad reversible de la puerta: sin
  // esto, un cliente que reactiva se quedaría con la web muerta y sin saber por qué.
  ajustarWebPublica(db, lic, true, 'invoice_paid');
  console.log(`[webhook-stripe/invoice_paid] Licencia ${lic.id} renovada`);
}

function handleSubscriptionDeleted(db, subscription) {
  const suscripcionId = subscription.id ? String(subscription.id) : null;
  const lic = findLicenciaByStripe(db, suscripcionId, null);
  if (!lic) {
    console.warn(`[webhook-stripe/sub_deleted] Licencia no encontrada — sub=${suscripcionId}`);
    return;
  }
  db.prepare('UPDATE licencias SET estado=? WHERE id=?').run('expired', lic.id);
  // Y se cierra la web de reservas: si no, los pacientes siguen cogiendo hueco en una agenda
  // que el PC ya no sincroniza — y se presentan a una cita que la clínica nunca llegó a ver.
  ajustarWebPublica(db, lic, false, 'sub_deleted');
  console.log(`[webhook-stripe/sub_deleted] Licencia ${lic.id} -> expired`);
}

async function handleInvoiceFailed(db, invoice) {
  const suscripcionId = subIdFromInvoice(invoice);
  const email         = invoice.customer_email || '';
  const lic = findLicenciaByStripe(db, suscripcionId, email);
  if (!lic) {
    console.warn(`[webhook-stripe/invoice_failed] Licencia no encontrada — sub=${suscripcionId} email=${email}`);
    return;
  }
  // NO expirar a ciegas: un payment_failed puede ser un evento stale (backlog),
  // un fallo SCA del alta o un fallo transitorio que Stripe recupera. Consultamos
  // el estado REAL de la suscripcion como autoridad.
  if (!suscripcionId) {
    console.warn('[webhook-stripe/invoice_failed] Sin suscripcionId — no se expira por seguridad');
    return;
  }
  let sub;
  try {
    sub = await stripeClient.subscriptions.retrieve(suscripcionId);
  } catch (err) {
    console.error(`[webhook-stripe/invoice_failed] No se pudo verificar sub ${suscripcionId}: ${err.message}`);
    throw err; // -> 500 -> Stripe reintenta el webhook y re-evalua el estado
  }
  if (!EXPIRE_STATUSES.has(sub.status)) {
    console.log(`[webhook-stripe/invoice_failed] Sub ${suscripcionId} status=${sub.status} — NO se expira (lic ${lic.id})`);
    return;
  }
  db.prepare('UPDATE licencias SET estado=? WHERE id=?').run('expired', lic.id);
  // Mismo criterio que en sub_deleted. Este camino llega DESPUÉS de comprobar contra Stripe el
  // estado real de la suscripción, así que no cierra por un fallo transitorio de cobro.
  ajustarWebPublica(db, lic, false, 'invoice_failed');
  console.log(`[webhook-stripe/invoice_failed] Licencia ${lic.id} -> expired (sub status=${sub.status})`);
}

module.exports = router;

// Hook solo para tests: inyectar un stripeClient mock (subscriptions.retrieve).
// En produccion nunca se invoca -> el cliente real queda intacto.
module.exports._setStripeClient = (client) => { stripeClient = client; };

// Export para reutilizar la plantilla desde admin.js (endpoint de test/reenvio).
module.exports.buildEmailLicencia = buildEmailLicencia;
