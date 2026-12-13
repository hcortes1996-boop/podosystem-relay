#!/usr/bin/env node
'use strict';
/**
 * Agenda única por persona (13-12-2026) — routes/grupos.js por HTTP real.
 *
 * Lo que se fija:
 *   · Solo se vinculan perfiles de consultas del grupo, uno por consulta, y desde una de ellas.
 *   · El reparto (días × mañana/tarde) solo admite consultas del grupo.
 *   · La agenda compartida es texto cifrado: se sube la propia y se bajan SOLO las de las otras.
 *   · Anular en otra consulta es una orden: la recoge solo la consulta dueña, una vez.
 *   · Al salir del grupo se van sus perfiles, su agenda y sus órdenes; una persona con un solo
 *     perfil deja de existir.
 *
 * Uso:  node scripts/test_grupos_personas.js
 */
const path = require('path');
const os = require('os');
const fs = require('fs');
const crypto = require('crypto');

const TMP = path.join(os.tmpdir(), `relay_grupos_personas_${process.pid}.db`);
const PORT = 3101;
process.env.DB_PATH = TMP;
process.env.PORT = String(PORT);
process.env.NODE_ENV = 'test';

let pasados = 0, fallados = 0;
const ok = (cond, nombre, extra) => {
  if (cond) { pasados++; console.log('  ✅ ' + nombre); }
  else { fallados++; console.log('  ❌ ' + nombre + (extra ? '\n       ' + extra : '')); }
};

require('../src/index.js');

const URL_ = `http://127.0.0.1:${PORT}/api`;
const llamar = async (metodo, ruta, apiKey, cuerpo) => {
  const r = await fetch(URL_ + ruta, {
    method: metodo,
    headers: { 'Content-Type': 'application/json', ...(apiKey ? { 'X-Api-Key': apiKey } : {}) },
    body: cuerpo ? JSON.stringify(cuerpo) : undefined,
  });
  return { status: r.status, body: await r.json().catch(() => ({})) };
};
const sha = (s) => crypto.createHash('sha256').update(s).digest('hex');
const CIFRADO = crypto.randomBytes(120).toString('base64');

setTimeout(async () => {
  const db = require('better-sqlite3')(TMP);
  const alta = (id, key, nombre) => db.prepare('INSERT OR REPLACE INTO clinicas (id, nombre, apiKey, activa) VALUES (?,?,?,1)').run(id, nombre, key);
  alta('merino', 'k_M', 'Merino');
  alta('cons2', 'k_2', 'Consulta 2');
  alta('ajena', 'k_X', 'Ajena');

  // Grupo Merino + Consulta 2
  const PRUEBA = crypto.randomBytes(32).toString('hex');
  const inv = await llamar('POST', '/grupo/invitacion', 'k_M', { claveEnvuelta: crypto.randomBytes(60).toString('base64'), pruebaHash: sha(PRUEBA) });
  const union = await llamar('POST', '/grupo/unirse', 'k_2', { invitacionId: inv.body.invitacionId, prueba: PRUEBA });
  ok(union.status === 200, 'Merino y Consulta 2 en el mismo grupo');

  // ── Vincular ──
  const REPARTO = { '1': { m: 'merino', t: 'cons2' }, '2': { m: 'cons2', t: '' } };
  const v = await llamar('PUT', '/grupo/personas', 'k_M', {
    perfiles: [{ clinicaId: 'merino', podologoId: 'p_ana' }, { clinicaId: 'cons2', podologoId: '' }], reparto: REPARTO,
  });
  ok(v.status === 200 && /^per_/.test(v.body.id || ''), 'Merino vincula a Ana con el profesional de Consulta 2', JSON.stringify(v.body));
  const PER = v.body.id;
  const desde2 = await llamar('GET', '/grupo/personas', 'k_2');
  ok(desde2.body.personas?.length === 1 && desde2.body.personas[0].reparto['1'].t === 'cons2'
     && desde2.body.personas[0].perfiles.length === 2, 'Consulta 2 ve el mismo vínculo y el reparto');

  const conAjena = await llamar('PUT', '/grupo/personas', 'k_M', { perfiles: [{ clinicaId: 'merino', podologoId: 'p_b' }, { clinicaId: 'ajena', podologoId: 'x' }] });
  ok(conAjena.status === 403, 'no se vincula un perfil de una consulta de fuera del grupo');
  const dosEnUna = await llamar('PUT', '/grupo/personas', 'k_M', { perfiles: [{ clinicaId: 'merino', podologoId: 'a' }, { clinicaId: 'merino', podologoId: 'b' }] });
  ok(dosEnUna.status === 400, 'ni dos perfiles de la misma consulta');
  const repartoAjeno = await llamar('PUT', '/grupo/personas', 'k_M', { perfiles: [{ clinicaId: 'merino', podologoId: 'q' }, { clinicaId: 'cons2', podologoId: 'q2' }], reparto: { '1': { m: 'ajena' } } });
  ok(repartoAjeno.status === 400, 'ni un reparto que manda un bloque a una consulta de fuera');
  const desdeFuera = await llamar('PUT', '/grupo/personas', 'k_X', { perfiles: [{ clinicaId: 'merino', podologoId: 'p_ana' }, { clinicaId: 'cons2', podologoId: '' }] });
  ok(desdeFuera.status === 409, 'una consulta sin grupo no vincula nada');

  const cambio = await llamar('PUT', '/grupo/personas', 'k_2', {
    id: PER, perfiles: [{ clinicaId: 'merino', podologoId: 'p_ana' }, { clinicaId: 'cons2', podologoId: '' }], reparto: { '1': { m: 'cons2', t: 'merino' } },
  });
  ok(cambio.status === 200 && cambio.body.personas[0].reparto['1'].m === 'cons2', 'Consulta 2 cambia el reparto de la misma persona');

  // ── Agenda compartida ──
  const subeM = await llamar('PUT', '/grupo/agenda', 'k_M', { cifrado: CIFRADO });
  ok(subeM.status === 200, 'Merino sube su agenda cifrada');
  const enClaro = await llamar('PUT', '/grupo/agenda', 'k_M', { cifrado: 'Ana 666' });
  ok(enClaro.status === 400, 'algo que no parece cifrado se rechaza');
  const ag2 = await llamar('GET', '/grupo/agendas', 'k_2');
  ok(ag2.body.agendas?.length === 1 && ag2.body.agendas[0].clinicaId === 'merino' && ag2.body.agendas[0].cifrado === CIFRADO,
     'Consulta 2 baja la de Merino, tal cual');
  const agM = await llamar('GET', '/grupo/agendas', 'k_M');
  ok(agM.body.agendas?.length === 0, 'Merino no se baja la suya');
  const agX = await llamar('GET', '/grupo/agendas', 'k_X');
  ok(agX.body.agendas?.length === 0, 'una consulta de fuera no ve ninguna');

  // ── Anular en otra consulta ──
  const an = await llamar('POST', '/grupo/anular', 'k_2', { para: 'merino', citaId: 'cita_77', cifrado: CIFRADO });
  ok(an.status === 201, 'Consulta 2 pide a Merino anular su cita');
  const rep = await llamar('POST', '/grupo/anular', 'k_2', { para: 'merino', citaId: 'cita_77' });
  ok(rep.body.repetida === true && rep.body.ordenId === an.body.ordenId, 'pedirlo dos veces no crea dos órdenes');
  const deFuera = await llamar('POST', '/grupo/anular', 'k_X', { para: 'merino', citaId: 'cita_77' });
  ok(deFuera.status === 403, 'una consulta de fuera no puede pedirlo');
  const o2 = await llamar('GET', '/grupo/ordenes', 'k_2');
  ok(o2.body.ordenes?.length === 0, 'la orden no la ve quien la pidió');
  const oM = await llamar('GET', '/grupo/ordenes', 'k_M');
  ok(oM.body.ordenes?.length === 1 && oM.body.ordenes[0].citaId === 'cita_77' && oM.body.ordenes[0].desdeClinicaId === 'cons2',
     'la ve Merino, con la cita y quién la pide');
  const ajenaHecha = await llamar('POST', `/grupo/ordenes/${an.body.ordenId}/hecha`, 'k_2', {});
  ok(ajenaHecha.body.cambiada === false, 'solo la consulta dueña la puede dar por hecha');
  const hecha = await llamar('POST', `/grupo/ordenes/${an.body.ordenId}/hecha`, 'k_M', { resultado: 'anulada' });
  const oM2 = await llamar('GET', '/grupo/ordenes', 'k_M');
  ok(hecha.body.cambiada === true && oM2.body.ordenes.length === 0, 'hecha, deja de salir');

  // ── Paso 3: facturación del grupo ──
  const fM = await llamar('PUT', '/grupo/datos/facturacion-2026-T4', 'k_M', { cifrado: CIFRADO });
  ok(fM.status === 200, 'Merino sube su facturación del 4.º trimestre, cifrada');
  const fMal = await llamar('PUT', '/grupo/datos/pacientes', 'k_M', { cifrado: CIFRADO });
  ok(fMal.status === 400, 'un tipo de datos desconocido se rechaza');
  const fClaro = await llamar('PUT', '/grupo/datos/facturacion-2026-T4', 'k_M', { cifrado: 'Ana 40 €' });
  ok(fClaro.status === 400, 'y algo que no parece cifrado también');
  const fX = await llamar('PUT', '/grupo/datos/facturacion-2026-T4', 'k_X', { cifrado: CIFRADO });
  ok(fX.status === 409, 'una consulta sin grupo no sube nada');
  const f2 = await llamar('GET', '/grupo/datos?prefijo=facturacion-2026', 'k_2');
  ok(f2.body.datos?.length === 1 && f2.body.datos[0].tipo === 'facturacion-2026-T4' && f2.body.datos[0].cifrado === CIFRADO,
     'Consulta 2 baja la de Merino por año');
  const fMm = await llamar('GET', '/grupo/datos?prefijo=facturacion', 'k_M');
  ok(fMm.body.datos?.length === 0, 'Merino no se baja la suya');
  const fOtro = await llamar('GET', '/grupo/datos?prefijo=facturacion-2025', 'k_2');
  ok(fOtro.body.datos?.length === 0, 'el prefijo filtra por año');
  const fRaro = await llamar('GET', "/grupo/datos?prefijo=x' OR 1=1", 'k_2');
  ok(fRaro.status === 400, 'un prefijo raro se rechaza');
  const fXg = await llamar('GET', '/grupo/datos?prefijo=facturacion', 'k_X');
  ok(fXg.body.datos?.length === 0, 'una consulta de fuera no ve nada');
  const fBorra = await llamar('DELETE', '/grupo/datos', 'k_M');
  const f2b = await llamar('GET', '/grupo/datos?prefijo=facturacion', 'k_2');
  ok(fBorra.body.borrados === 1 && f2b.body.datos.length === 0, 'dejar de compartir la borra del relay');
  await llamar('PUT', '/grupo/datos/facturacion-2026-T3', 'k_2', { cifrado: CIFRADO });

  // ── Paso 4: pedir y enviar una ficha ──
  const pide = await llamar('POST', '/grupo/pedir-ficha', 'k_2', { para: 'merino', cifrado: CIFRADO });
  ok(pide.status === 201 && pide.body.ordenId, 'Consulta 2 pide a Merino una ficha');
  const pideFuera = await llamar('POST', '/grupo/pedir-ficha', 'k_X', { para: 'merino', cifrado: CIFRADO });
  ok(pideFuera.status === 403, 'una consulta de fuera no puede pedirla');
  const pideClaro = await llamar('POST', '/grupo/pedir-ficha', 'k_2', { para: 'merino', cifrado: 'Ana' });
  ok(pideClaro.status === 400, 'la petición va cifrada');
  const oF = await llamar('GET', '/grupo/ordenes', 'k_M');
  ok(oF.body.ordenes?.some(o => o.tipo === 'ficha' && o.id === pide.body.ordenId && o.desdeClinicaId === 'cons2'), 'Merino ve la petición');
  const estado1 = await llamar('GET', '/grupo/pedir-ficha/' + pide.body.ordenId, 'k_2');
  ok(estado1.body.hechaEn === null, 'mientras, la petición sale pendiente');
  const estadoAjeno = await llamar('GET', '/grupo/pedir-ficha/' + pide.body.ordenId, 'k_M');
  ok(estadoAjeno.status === 404, 'y solo la consulta que la pidió ve cómo va');
  const envia2 = await llamar('POST', '/grupo/envio', 'k_2', { ordenId: pide.body.ordenId, cifrado: CIFRADO });
  ok(envia2.status === 404, 'quien la pidió no puede contestarse a sí misma');
  const envia = await llamar('POST', '/grupo/envio', 'k_M', { ordenId: pide.body.ordenId, cifrado: CIFRADO });
  ok(envia.status === 201, 'Merino la envía, cifrada');
  const enviaOtra = await llamar('POST', '/grupo/envio', 'k_M', { ordenId: pide.body.ordenId, cifrado: CIFRADO });
  ok(enviaOtra.status === 409, 'una sola vez');
  await llamar('POST', `/grupo/ordenes/${pide.body.ordenId}/hecha`, 'k_M', { resultado: 'enviada' });
  const estado2 = await llamar('GET', '/grupo/pedir-ficha/' + pide.body.ordenId, 'k_2');
  ok(estado2.body.resultado === 'enviada' && !!estado2.body.hechaEn, 'Consulta 2 ve que se ha enviado');
  const bM = await llamar('GET', '/grupo/envios', 'k_M');
  ok(bM.body.envios?.length === 0, 'Merino no la tiene en su buzón');
  const b2 = await llamar('GET', '/grupo/envios', 'k_2');
  ok(b2.body.envios?.length === 1 && b2.body.envios[0].cifrado === CIFRADO && b2.body.envios[0].desde === 'merino', 'Consulta 2 la tiene, tal cual');
  const recAjena = await llamar('POST', `/grupo/envios/${b2.body.envios[0].id}/recogido`, 'k_M', {});
  ok(recAjena.body.cambiada === false, 'solo la recoge quien la pidió');
  const rec = await llamar('POST', `/grupo/envios/${b2.body.envios[0].id}/recogido`, 'k_2', {});
  const b2b = await llamar('GET', '/grupo/envios', 'k_2');
  const restos = db.prepare('SELECT cifrado FROM grupo_envios WHERE id = ?').get(b2.body.envios[0].id);
  ok(rec.body.cambiada === true && b2b.body.envios.length === 0 && restos.cifrado === '', 'recogida, la ficha se borra del relay');
  db.prepare("UPDATE grupo_envios SET creadaEn = '2020-01-01T00:00:00.000Z'").run();
  await llamar('GET', '/grupo/envios', 'k_2');
  ok(db.prepare('SELECT COUNT(*) n FROM grupo_envios').get().n === 0, 'a los 7 días no queda ni el rastro');
  const pide2 = await llamar('POST', '/grupo/pedir-ficha', 'k_2', { para: 'merino', cifrado: CIFRADO });
  await llamar('POST', '/grupo/envio', 'k_M', { ordenId: pide2.body.ordenId, cifrado: CIFRADO });

  // ── Salir ──
  await llamar('POST', '/grupo/anular', 'k_M', { para: 'cons2', citaId: 'c9' });
  const salir = await llamar('DELETE', '/grupo', 'k_2');
  ok(salir.body.salida === true, 'Consulta 2 sale del grupo');
  const pers = await llamar('GET', '/grupo/personas', 'k_M');
  ok(pers.body.personas?.length === 0, 'Ana deja de estar vinculada (le queda un solo perfil)');
  const agTras = await llamar('GET', '/grupo/agendas', 'k_M');
  ok(agTras.body.agendas?.length === 0, 'y la agenda de Consulta 2 ya no se reparte');
  const quedan = db.prepare("SELECT COUNT(*) n FROM grupo_ordenes WHERE hechaEn IS NULL").get().n;
  ok(quedan === 0, 'ni quedan órdenes pendientes de ella o para ella');
  ok(db.prepare("SELECT COUNT(*) n FROM grupo_datos WHERE clinicaId = 'cons2'").get().n === 0, 'ni su facturación');
  ok(db.prepare("SELECT COUNT(*) n FROM grupo_envios WHERE para = 'cons2' OR desde = 'cons2'").get().n === 0, 'ni fichas para ella sin recoger');

  console.log(`\n${pasados} pasados, ${fallados} fallados`);
  try { db.close(); fs.unlinkSync(TMP); } catch {}
  setTimeout(() => process.exit(fallados ? 1 : 0), 300);
}, 2500);
