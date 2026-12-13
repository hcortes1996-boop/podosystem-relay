#!/usr/bin/env node
'use strict';
/**
 * Fase 2 de varias consultas (13-12-2026) — dar de alta una consulta nueva con el código de enlace.
 *
 * Lo que se fija:
 *   · La invitación puede llevar la configuración de la consulta que invita, CIFRADA.
 *   · Con el código bueno se ve esa configuración (sin gastar el código) y se da el alta: el relay
 *     crea la clínica, la mete en el grupo y le da su apiKey, que ya sirve para todo lo demás.
 *   · Sin la prueba buena, caducado o ya usado, nada; cinco fallos queman el código.
 *   · Repetir el alta (se cortó internet) devuelve la MISMA consulta, no otra.
 *   · La configuración no se queda en el relay: se borra al usarse.
 *
 * Uso:  node scripts/test_grupos_alta.js
 */
const path = require('path');
const os = require('os');
const fs = require('fs');
const crypto = require('crypto');

const TMP = path.join(os.tmpdir(), `relay_grupos_alta_${process.pid}.db`);
const PORT = 3102;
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
const PAQUETE = crypto.randomBytes(3000).toString('base64');
const CLAVE = crypto.randomBytes(60).toString('base64');

setTimeout(async () => {
  const db = require('better-sqlite3')(TMP);
  db.prepare('INSERT OR REPLACE INTO clinicas (id, nombre, apiKey, activa) VALUES (?,?,?,1)').run('merino', 'Merino', 'k_M');

  const PRUEBA = crypto.randomBytes(32).toString('hex');
  const enClaro = await llamar('POST', '/grupo/invitacion', 'k_M', { claveEnvuelta: CLAVE, pruebaHash: sha(PRUEBA), paquete: 'Francisco' });
  ok(enClaro.status === 400, 'una configuración que no parece cifrada se rechaza');
  const inv = await llamar('POST', '/grupo/invitacion', 'k_M', { claveEnvuelta: CLAVE, pruebaHash: sha(PRUEBA), paquete: PAQUETE });
  ok(inv.status === 201 && inv.body.invitacionId, 'Merino crea un código con su configuración cifrada');
  const ID = inv.body.invitacionId;

  // ── Ver ──
  const malo = await llamar('POST', '/grupo/alta/ver', null, { invitacionId: ID, prueba: crypto.randomBytes(32).toString('hex') });
  ok(malo.status === 404 && !malo.body.paquete, 'sin la prueba buena no se ve nada');
  const ver = await llamar('POST', '/grupo/alta/ver', null, { invitacionId: ID.toLowerCase(), prueba: PRUEBA });
  ok(ver.status === 200 && ver.body.paquete === PAQUETE && ver.body.claveEnvuelta === CLAVE && ver.body.desdeNombre === 'Merino',
     'con el código bueno (en minúsculas también) se ve la configuración, tal cual, y de quién es');
  const ver2 = await llamar('POST', '/grupo/alta/ver', null, { invitacionId: ID, prueba: PRUEBA });
  ok(ver2.status === 200, 'mirarla no gasta el código');

  // ── Alta ──
  const sinNombre = await llamar('POST', '/grupo/alta', null, { invitacionId: ID, prueba: PRUEBA, nombre: ' ' });
  ok(sinNombre.status === 400, 'hace falta el nombre de la consulta nueva');
  const alta = await llamar('POST', '/grupo/alta', null, { invitacionId: ID, prueba: PRUEBA, nombre: 'Consulta Sevilla' });
  ok(alta.status === 201 && alta.body.clinicaId && alta.body.apiKey && alta.body.claveEnvuelta === CLAVE, 'alta: clínica nueva, con su apiKey y la clave envuelta');
  const nueva = db.prepare('SELECT nombre, fuente FROM clinicas WHERE id = ?').get(alta.body.clinicaId);
  ok(nueva && nueva.nombre === 'Consulta Sevilla' && nueva.fuente === 'grupo', 'la clínica queda creada y marcada como alta de grupo');
  const grupo = await llamar('GET', '/grupo', alta.body.apiKey);
  ok(grupo.status === 200 && grupo.body.consultas.length === 2 && grupo.body.consultas.some(c => c.clinicaId === 'merino'),
     'con su apiKey ya ve el grupo, con Merino dentro');
  const quedaPaquete = db.prepare('SELECT paquete FROM grupo_invitaciones WHERE id = ?').get(ID).paquete;
  ok(quedaPaquete === null, 'la configuración se borra del relay al usarse');
  const verTras = await llamar('POST', '/grupo/alta/ver', null, { invitacionId: ID, prueba: PRUEBA });
  ok(verTras.status === 404, 'y el código ya no enseña nada');

  const repe = await llamar('POST', '/grupo/alta', null, { invitacionId: ID, prueba: PRUEBA, nombre: 'Consulta Sevilla' });
  ok(repe.status === 200 && repe.body.repetida && repe.body.clinicaId === alta.body.clinicaId && repe.body.apiKey === alta.body.apiKey,
     'repetir el alta devuelve la misma consulta, no otra');
  const total = db.prepare("SELECT COUNT(*) n FROM clinicas WHERE fuente = 'grupo'").get().n;
  ok(total === 1, 'solo hay una clínica creada');
  const repeMal = await llamar('POST', '/grupo/alta', null, { invitacionId: ID, prueba: crypto.randomBytes(32).toString('hex'), nombre: 'X' });
  ok(repeMal.status === 404 && !repeMal.body.apiKey, 'sin la prueba, ni la apiKey de la ya creada');

  // Un código ya usado por /grupo/unirse (una consulta que ya existía) no da altas.
  db.prepare('INSERT OR REPLACE INTO clinicas (id, nombre, apiKey, activa) VALUES (?,?,?,1)').run('vieja', 'Vieja', 'k_V');
  const P2 = crypto.randomBytes(32).toString('hex');
  const inv2 = await llamar('POST', '/grupo/invitacion', 'k_M', { claveEnvuelta: CLAVE, pruebaHash: sha(P2) });
  await llamar('POST', '/grupo/unirse', 'k_V', { invitacionId: inv2.body.invitacionId, prueba: P2 });
  const altaUsado = await llamar('POST', '/grupo/alta', null, { invitacionId: inv2.body.invitacionId, prueba: P2, nombre: 'Otra' });
  ok(altaUsado.status === 404, 'un código que ya usó otra consulta no da un alta');

  // Caducado
  const P3 = crypto.randomBytes(32).toString('hex');
  const inv3 = await llamar('POST', '/grupo/invitacion', 'k_M', { claveEnvuelta: CLAVE, pruebaHash: sha(P3), paquete: PAQUETE });
  db.prepare("UPDATE grupo_invitaciones SET expiraEn = '2020-01-01T00:00:00.000Z' WHERE id = ?").run(inv3.body.invitacionId);
  const verCad = await llamar('POST', '/grupo/alta/ver', null, { invitacionId: inv3.body.invitacionId, prueba: P3 });
  const altaCad = await llamar('POST', '/grupo/alta', null, { invitacionId: inv3.body.invitacionId, prueba: P3, nombre: 'Tarde' });
  ok(verCad.status === 404 && altaCad.status === 404, 'caducado, ni se ve ni da alta');
  // El siguiente código de Merino limpia las configuraciones de los caducados.
  const P4 = crypto.randomBytes(32).toString('hex');
  const inv4 = await llamar('POST', '/grupo/invitacion', 'k_M', { claveEnvuelta: CLAVE, pruebaHash: sha(P4), paquete: PAQUETE });
  ok(db.prepare('SELECT COUNT(*) n FROM grupo_invitaciones WHERE paquete IS NOT NULL').get().n <= 1, 'las configuraciones caducadas o usadas no se quedan en el relay');

  // Cinco fallos queman el código
  for (let i = 0; i < 5; i++) await llamar('POST', '/grupo/alta/ver', null, { invitacionId: inv4.body.invitacionId, prueba: crypto.randomBytes(32).toString('hex') });
  const tras5 = await llamar('POST', '/grupo/alta/ver', null, { invitacionId: inv4.body.invitacionId, prueba: P4 });
  ok(tras5.status === 404, 'cinco intentos fallidos queman el código, aunque luego llegue el bueno');

  console.log(`\n${pasados} pasados, ${fallados} fallados`);
  try { db.close(); fs.unlinkSync(TMP); } catch {}
  setTimeout(() => process.exit(fallados ? 1 : 0), 300);
}, 2500);
