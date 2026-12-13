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

  console.log(`\n${pasados} pasados, ${fallados} fallados`);
  try { db.close(); fs.unlinkSync(TMP); } catch {}
  setTimeout(() => process.exit(fallados ? 1 : 0), 300);
}, 2500);
