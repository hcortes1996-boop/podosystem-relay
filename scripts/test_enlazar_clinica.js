/**
 * test_enlazar_clinica.js — La licencia apunta a la clínica de Citas Web que el cliente YA usa
 * (30-11-2026). Ver `src/lib/enlazar-clinica.js`.
 *
 *   · quien pagó tras probar conserva la clínica de su prueba (no se crea otra), y si la limpieza
 *     ya la había cerrado, se reabre;
 *   · quien paga sin haber probado recibe una nueva, como antes;
 *   · el PC con licencia puede presentar su clínica de prueba con su apiKey y la licencia pasa a
 *     apuntar a ella — pero no con la apiKey equivocada, ni desde otro equipo, ni una ajena;
 *   · y `/api-key` devuelve después esa clínica.
 *
 * Uso: node scripts/test_enlazar_clinica.js
 */
'use strict';

const path = require('path');
const os = require('os');
const fs = require('fs');

const TMP = path.join(os.tmpdir(), `relay_enlazar_${process.pid}.db`);
const PORT = 3105;
process.env.DB_PATH = TMP;
process.env.PORT = String(PORT);
process.env.NODE_ENV = 'test';
process.env.STRIPE_WEBHOOK_SECRET = 'whsec_test_dummy_secret_for_sandbox';
process.env.STRIPE_SECRET_KEY = 'sk_test_dummy';
process.env.NETLIFY_TOKEN = '';
delete process.env.RESEND_API_KEY;

let pasados = 0, fallados = 0;
const ok = (cond, nombre, extra) => {
  if (cond) { pasados++; console.log('  ✅ ' + nombre); }
  else { fallados++; console.log('  ❌ ' + nombre + (extra ? '\n       → ' + extra : '')); }
};

const Stripe = require('stripe');
const stripeClient = new Stripe('sk_test_dummy', { apiVersion: '2024-12-18.acacia' });
const webhooks = require('../src/routes/webhooks-stripe');
webhooks._setStripeClient({
  webhooks: stripeClient.webhooks,
  subscriptions: { retrieve: async (id) => ({ id, status: 'active' }) },
});

require('../src/index.js');
const BASE = `http://127.0.0.1:${PORT}`;

function pagar(eventId, email) {
  const ev = {
    id: eventId, object: 'event', type: 'checkout.session.completed',
    data: { object: { id: 'cs_' + eventId, object: 'checkout.session', customer: 'cus_' + eventId,
      subscription: 'sub_' + eventId, customer_details: { email, name: 'Clínica de prueba' }, metadata: { plan: 'clinica' } } },
  };
  const payload = JSON.stringify(ev);
  const signature = stripeClient.webhooks.generateTestHeaderString({ payload, secret: process.env.STRIPE_WEBHOOK_SECRET });
  return fetch(`${BASE}/api/webhooks/stripe`, { method: 'POST', headers: { 'Content-Type': 'application/json', 'Stripe-Signature': signature }, body: payload });
}
const post = (ruta, body) => fetch(`${BASE}/api/recuperacion/${ruta}`, {
  method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body),
}).then(async r => ({ status: r.status, body: await r.json().catch(() => ({})) }));
const esperar = (ms) => new Promise(r => setTimeout(r, ms));

(async () => {
  await esperar(900);
  const db = require('better-sqlite3')(TMP);
  // La crea la limpieza al arrancar en producción; aquí no ha corrido todavía.
  try { db.exec('ALTER TABLE clinicas ADD COLUMN desactivadaPor TEXT'); } catch (_) {}
  const trial = (id, email, clinicaId, apiKey) => {
    db.prepare("INSERT INTO clinicas (id, nombre, apiKey, fuente) VALUES (?, 'Prueba', ?, 'trial')").run(clinicaId, apiKey);
    db.prepare("INSERT INTO trials (id, nombre, email, telefono, clinicaId, email_verificado_en) VALUES (?, 'X', ?, '600000000', ?, ?)")
      .run(id, email, clinicaId, new Date().toISOString());
  };

  console.log('\n── Pagar después de probar ──');
  trial('t1', 'Ana@Clinica.test', 'clinPrueba1', 'k'.repeat(40));
  db.prepare("UPDATE clinicas SET activa = 0, desactivadaPor = 'fin_prueba' WHERE id = 'clinPrueba1'").run();
  const antes = db.prepare('SELECT COUNT(*) n FROM clinicas').get().n;
  let r = await pagar('evt_a1', 'ana@clinica.test');
  await esperar(300);
  const licA = db.prepare("SELECT * FROM licencias WHERE clienteEmail = 'ana@clinica.test'").get();
  ok(r.status === 200 && licA, 'el pago crea la licencia', r.status);
  ok(licA && licA.clinicaId === 'clinPrueba1', 'y la enlaza a la clínica de SU PRUEBA (el correo, sin mirar mayúsculas)', licA && licA.clinicaId);
  ok(db.prepare('SELECT COUNT(*) n FROM clinicas').get().n === antes, 'no se crea otra clínica');
  ok(db.prepare("SELECT activa FROM clinicas WHERE id = 'clinPrueba1'").get().activa === 1, 'la que la limpieza había cerrado por fin de prueba, se reabre');

  console.log('\n── Pagar sin haber probado ──');
  r = await pagar('evt_b1', 'nuevo@clinica.test');
  await esperar(300);
  const licB = db.prepare("SELECT * FROM licencias WHERE clienteEmail = 'nuevo@clinica.test'").get();
  ok(licB && licB.clinicaId && licB.clinicaId !== 'clinPrueba1', 'recibe una clínica nueva, como antes', licB && licB.clinicaId);

  console.log('\n── El PC presenta su clínica de prueba (pagó con otro correo) ──');
  trial('t2', 'otro@correo.test', 'clinPrueba2', 'z'.repeat(40));
  db.prepare("UPDATE licencias SET hardwareId = 'hw-b' WHERE id = ?").run(licB.id);
  const base = { licenseKey: licB.licenseKey, hardwareId: 'hw-b', clinicaId: 'clinPrueba2' };
  r = await post('enlazar-clinica', { ...base, apiKey: 'mala'.repeat(10) });
  ok(r.status === 403, 'con la apiKey equivocada: no', JSON.stringify(r.body));
  r = await post('enlazar-clinica', { ...base, hardwareId: 'otro-equipo', apiKey: 'z'.repeat(40) });
  ok(r.status === 403 && r.body.error === 'hardware_mismatch', 'desde otro equipo: no');
  r = await post('enlazar-clinica', { ...base, clinicaId: 'clinPrueba1', apiKey: 'k'.repeat(40) });
  ok(r.status === 409, 'la clínica de otra licencia: no', JSON.stringify(r.body));
  r = await post('enlazar-clinica', { ...base, apiKey: 'z'.repeat(40) });
  ok(r.status === 200 && r.body.cambiada === true && r.body.anterior === licB.clinicaId, 'con su apiKey: la licencia pasa a apuntar a ella', JSON.stringify(r.body));
  ok(db.prepare('SELECT clinicaId FROM licencias WHERE id = ?').get(licB.id).clinicaId === 'clinPrueba2', 'y queda guardado');
  r = await post('enlazar-clinica', { ...base, apiKey: 'z'.repeat(40) });
  ok(r.status === 200 && r.body.cambiada === false, 'repetirlo no cambia nada (se llama en cada arranque)');

  console.log('\n── Y luego /api-key devuelve esa ──');
  r = await post('api-key', { licenseKey: licB.licenseKey, hardwareId: 'hw-b' });
  ok(r.status === 200 && r.body.clinicaId === 'clinPrueba2' && r.body.apiKey === 'z'.repeat(40), 'la clínica y la clave de la prueba', JSON.stringify({ s: r.status, c: r.body.clinicaId }));

  db.close();
  console.log(`\n${fallados ? '❌' : '✅'} ${pasados} en verde, ${fallados} en rojo\n`);
  try { fs.unlinkSync(TMP); } catch (_) {}
  process.exit(fallados ? 1 : 0);
})().catch(e => { console.error(e); process.exit(1); });
