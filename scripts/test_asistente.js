/**
 * test_asistente.js — El asistente de dudas: quién puede preguntar y qué lo frena (29-11-2026).
 *
 * No llama a Anthropic: `modelo.preguntar` se sustituye por uno de mentira que devuelve un coste
 * fijo. Lo que se fija aquí es lo que protege el bolsillo y los datos:
 *
 *   · sin licencia ni prueba viva, no; con licencia de otro equipo, no; prueba caducada, no;
 *   · un DNI o un teléfono en la pregunta NO llega al modelo ni se guarda;
 *   · el límite por equipo y día, distinto para licencia y prueba;
 *   · el TOPE DEL MES corta antes de llamar;
 *   · lo guardado no lleva licencia ni huella, y el buscador manda solo temas que tocan.
 *
 * Uso:  node scripts/test_asistente.js
 */
'use strict';

const path = require('path');
const os = require('os');
const fs = require('fs');

const TMP = path.join(os.tmpdir(), `relay_asistente_${process.pid}.db`);
const PORT = 3097;
process.env.DB_PATH = TMP;
process.env.PORT = String(PORT);
process.env.NODE_ENV = 'test';
process.env.ASISTENTE_TOPE_USD = '0.01';   // 10.000 microdólares
delete process.env.ANTHROPIC_API_KEY;

let pasados = 0, fallados = 0;
const ok = (cond, nombre, extra) => {
  if (cond) { pasados++; console.log('  ✅ ' + nombre); }
  else { fallados++; console.log('  ❌ ' + nombre + (extra ? '\n       → ' + extra : '')); }
};

// Modelo de mentira: apunta lo que le llega y cobra 1.000 microdólares por pregunta.
const modelo = require('../src/asistente/modelo');
const llamadas = [];
modelo.preguntar = async (args) => { llamadas.push(args); return { ok: true, respuesta: 'Respuesta de prueba', micro: 1000 }; };

require('../src/index.js');
const BASE = `http://127.0.0.1:${PORT}`;
const Database = require('better-sqlite3');

const preguntar = (body) => fetch(`${BASE}/api/asistente/preguntar`, {
  method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body),
}).then(async r => ({ status: r.status, body: await r.json().catch(() => ({})) }));

const HW_LIC = 'equipo-con-licencia-01';
const HUELLA_TRIAL = 'a'.repeat(32);
const HUELLA_CADUCADA = 'b'.repeat(32);

async function main() {
  await new Promise(r => setTimeout(r, 400));
  const db = new Database(TMP);
  db.prepare(`INSERT INTO licencias (id, licenseKey, clienteNombre, clienteEmail, estado, hardwareId) VALUES ('lic_asis', 'PODO-ASIS-0001', 'Clínica de prueba', 'prueba@example.com', 'active', ?)`).run(HW_LIC);
  const fin = new Date(Date.now() + 10 * 86400000).toISOString();
  const pasado = new Date(Date.now() - 86400000).toISOString();
  db.prepare(`INSERT INTO trial_instalaciones (hardwareId, inicio, fin, dias) VALUES (?, ?, ?, 60)`).run(HUELLA_TRIAL, pasado, fin);
  db.prepare(`INSERT INTO trial_instalaciones (hardwareId, inicio, fin, dias) VALUES (?, ?, ?, 60)`).run(HUELLA_CADUCADA, pasado, pasado);

  console.log('\n── Quién puede preguntar ──');
  let r = await preguntar({ pregunta: '¿Cómo hago una factura?' });
  ok(r.status === 400 && llamadas.length === 0, 'sin licencia ni huella: no', JSON.stringify(r));
  r = await preguntar({ licenseKey: 'PODO-ASIS-0001', hardwareId: 'otro-equipo', pregunta: '¿Cómo hago una factura?' });
  ok(r.status === 403 && llamadas.length === 0, 'licencia desde otro equipo: no', JSON.stringify(r));
  r = await preguntar({ hardwareId: HUELLA_CADUCADA, pregunta: '¿Cómo hago una factura?' });
  ok(r.status === 403 && llamadas.length === 0, 'prueba caducada: no', JSON.stringify(r));
  r = await preguntar({ licenseKey: 'PODO-ASIS-0001', hardwareId: HW_LIC, version: '3.14.3', pregunta: '¿Cómo hago una factura rectificativa?' });
  ok(r.status === 200 && r.body.ok && r.body.respuesta === 'Respuesta de prueba', 'con licencia: sí', JSON.stringify(r));
  ok(r.body.restantesHoy === 49, 'quedan 49 de 50 hoy', r.body.restantesHoy);
  ok(llamadas[0].temas.length > 0 && llamadas[0].temas.some(t => /factura/i.test(t.titulo)),
    'al modelo le llegan temas de facturas', llamadas[0].temas.map(t => t.titulo).join(' | '));
  ok(llamadas[0].temas.length <= 6, 'y no más de seis');
  r = await preguntar({ hardwareId: HUELLA_TRIAL, pregunta: '¿Cómo activo las copias de seguridad?' });
  ok(r.status === 200 && r.body.restantesHoy === 29, 'en prueba viva: sí, con 30 al día', JSON.stringify(r.body));

  console.log('\n── Datos personales ──');
  const antes = llamadas.length;
  for (const q of ['El paciente 12345678Z no aparece', 'Llamé al 600 11 22 33 y no contesta',
                   'Su NIE es X1234567L', 'Mándalo a paciente@gmail.com']) {
    r = await preguntar({ hardwareId: HUELLA_TRIAL, pregunta: q });
    ok(r.status === 400 && r.body.codigo === 'datos_personales', `rechaza «${q}»`, JSON.stringify(r.body));
  }
  ok(llamadas.length === antes, 'ninguna llegó al modelo');
  const guardadas = db.prepare('SELECT pregunta FROM asistente_preguntas').all().map(x => x.pregunta);
  ok(!guardadas.some(p => /12345678|600|X1234567|gmail/.test(p)), 'ni se guardó');
  r = await preguntar({ hardwareId: HUELLA_TRIAL, pregunta: '¿Cómo paso la factura 2/2026 al año 2025?' });
  ok(r.status === 200, 'un número de factura o un año no es un dato personal', JSON.stringify(r.body));

  console.log('\n── Lo que se guarda ──');
  const fila = db.prepare('SELECT * FROM asistente_preguntas ORDER BY fecha LIMIT 1').get();
  ok(fila && !JSON.stringify(fila).includes('PODO-ASIS') && !JSON.stringify(fila).includes(HW_LIC),
    'la pregunta guardada no lleva licencia ni equipo', JSON.stringify(fila));
  ok(fila.tipo === 'licencia' && fila.version === '3.14.3' && fila.resultado === 'respondida', 'sí tipo, versión y resultado');
  const v = await fetch(`${BASE}/api/asistente/valorar`, { method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ id: fila.id, util: false }) }).then(x => x.json());
  ok(v.ok && db.prepare('SELECT util FROM asistente_preguntas WHERE id = ?').get(fila.id).util === 0, '«no me ha servido» queda apuntado');

  console.log('\n── Límite por día ──');
  db.prepare(`UPDATE asistente_uso SET n = 30 WHERE equipo = ?`).run('trial:' + HUELLA_TRIAL);
  const antesDia = llamadas.length;
  r = await preguntar({ hardwareId: HUELLA_TRIAL, pregunta: '¿Cómo doy una cita?' });
  ok(r.status === 429 && r.body.codigo === 'limite_dia' && llamadas.length === antesDia, 'la prueba se para en 30 sin llamar', JSON.stringify(r.body));
  r = await preguntar({ licenseKey: 'PODO-ASIS-0001', hardwareId: HW_LIC, pregunta: '¿Cómo doy una cita?' });
  ok(r.status === 200, 'la licencia sigue (su límite es 50)');

  console.log('\n── Tope del mes ──');
  const mes = new Date().toISOString().slice(0, 7);
  db.prepare('UPDATE asistente_gasto SET micro = 10000 WHERE mes = ?').run(mes);
  const antesTope = llamadas.length;
  r = await preguntar({ licenseKey: 'PODO-ASIS-0001', hardwareId: HW_LIC, pregunta: '¿Cómo doy una cita?' });
  ok(r.status === 503 && r.body.codigo === 'tope_mes' && llamadas.length === antesTope, 'al tope del mes no llama al modelo', JSON.stringify(r.body));
  ok(/soporte/i.test(r.body.error || ''), 'y manda a soporte');

  console.log('\n── Sin clave de Anthropic ──');
  db.prepare('UPDATE asistente_gasto SET micro = 0 WHERE mes = ?').run(mes);
  delete require.cache[require.resolve('../src/asistente/modelo')];
  const real = require('../src/asistente/modelo');
  const sinClave = await real.preguntar({ pregunta: 'hola', temas: [] });
  ok(sinClave.ok === false && sinClave.codigo === 'no_disponible', 'sin ANTHROPIC_API_KEY dice «no disponible», no revienta');
  const uso = { input_tokens: 3000, output_tokens: 800 };
  ok(real.costeMicro(uso, 'claude-haiku-5-5') === 700, 'el coste con Haiku: 3.000 de entrada + 800 de salida = 0,0007 $', real.costeMicro(uso, 'claude-haiku-5-5'));
  ok(real.costeMicro(uso, 'claude-sonnet-5-5') === 14000, 'el coste con Sonnet: lo mismo = 0,014 $', real.costeMicro(uso, 'claude-sonnet-5-5'));

  console.log('\n── Modelo, límites y tope (29-11-2026) ──');
  ok(real.MODELO === 'claude-sonnet-5-5' || process.env.ASISTENTE_MODELO, 'sin ASISTENTE_MODELO, Sonnet 5.5', real.MODELO);
  const modeloAntes = process.env.ASISTENTE_MODELO;
  process.env.ASISTENTE_MODELO = 'claude-inventado-9';
  const errorOriginal = console.error; console.error = () => {};
  ok(real.modeloActual() === 'claude-sonnet-5-5', 'un modelo sin precio conocido no se usa: sin precio el tope no contaría bien');
  console.error = errorOriginal;
  process.env.ASISTENTE_MODELO = 'claude-haiku-5-5';
  ok(real.modeloActual() === 'claude-haiku-5-5', 'ASISTENTE_MODELO cambia de modelo sin tocar código');
  if (modeloAntes === undefined) delete process.env.ASISTENTE_MODELO; else process.env.ASISTENTE_MODELO = modeloAntes;
  const { LIMITE_DIA } = require('../src/routes/asistente')._interno;
  ok(LIMITE_DIA.licencia === 50 && LIMITE_DIA.trial === 30, 'por equipo y día: 50 con licencia, 30 en prueba', LIMITE_DIA);

  db.close();
  console.log(`\n${fallados ? '❌' : '✅'} ${pasados} en verde, ${fallados} en rojo\n`);
  try { fs.unlinkSync(TMP); } catch (_) {}
  // Un respiro antes de salir, como en test_recuperacion: sin él, `process.exit()` pilla a las
  // conexiones de `fetch` a medio cerrar y libuv aborta en Windows («UV_HANDLE_CLOSING»): las 29
  // en verde y el runner lo veía en rojo (01-12-2026).
  await new Promise(r => setTimeout(r, 300));
  process.exit(fallados ? 1 : 0);
}

main().catch(e => { console.error(e); process.exit(1); });
