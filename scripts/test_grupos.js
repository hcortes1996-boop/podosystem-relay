#!/usr/bin/env node
'use strict';
/**
 * Varias consultas del mismo podólogo (11-12-2026) — routes/grupos.js por HTTP real.
 *
 * Lo que se fija:
 *   · Unirse exige el código ENTERO: con solo la parte que ve el relay no se entra, y a los
 *     cinco intentos fallidos el código muere.
 *   · Solo las consultas del grupo se ven los huecos y se dan citas.
 *   · Dar cita en otra consulta usa la misma aritmética de solapes que la web: una cita de
 *     11:45 durante 60 min impide las 12:00 (el caso de agosto).
 *   · La cita llega al PC de destino por /reservas-nuevas, sin nombre ni teléfono en claro,
 *     y el cifrado se borra del relay en cuanto el PC la recoge.
 *   · Una cita dada desde otra consulta ocupa el hueco también para la web.
 *
 * Uso:  node scripts/test_grupos.js
 */
const path = require('path');
const os = require('os');
const fs = require('fs');
const crypto = require('crypto');

const TMP = path.join(os.tmpdir(), `relay_grupos_${process.pid}.db`);
const PORT = 3094;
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

const HORARIO = {
  '0': [], '6': [],
  '1': [{ inicio: '09:30', fin: '13:00' }], '2': [{ inicio: '09:30', fin: '13:00' }],
  '3': [{ inicio: '09:30', fin: '13:00' }], '4': [{ inicio: '09:30', fin: '13:00' }],
  '5': [{ inicio: '09:30', fin: '13:00' }],
};
const f = new Date(); f.setDate(f.getDate() + 3);
while (f.getDay() === 0 || f.getDay() === 6) f.setDate(f.getDate() + 1);
const FECHA = f.toISOString().slice(0, 10);

const sha = (s) => crypto.createHash('sha256').update(s).digest('hex');
const PRUEBA = crypto.randomBytes(32).toString('hex');
const ENVUELTA = crypto.randomBytes(60).toString('base64');
const CIFRADO = crypto.randomBytes(90).toString('base64');

setTimeout(async () => {
  const db = require('better-sqlite3')(TMP);
  const alta = (id, key, nombre) => db.prepare('INSERT OR REPLACE INTO clinicas (id, nombre, apiKey, activa, ciudad) VALUES (?,?,?,1,?)')
    .run(id, nombre, key, nombre.split(' ').pop());
  alta('consA', 'k_A', 'Consulta Tudela');
  alta('consB', 'k_B', 'Consulta Cascante');
  alta('consC', 'k_C', 'Clinica Ajena');
  db.prepare('INSERT OR REPLACE INTO agenda_config (clinicaId, config, updatedAt) VALUES (?,?,?)')
    .run('consB', JSON.stringify({ duracionSlot: 30, diasMin: 2, diasMax: 14, horario: HORARIO }), new Date().toISOString());
  db.prepare(`INSERT INTO podologos_publicos (clinicaId, id, nombre, color, visibleEnWeb, activo) VALUES (?,?,?,?,?,1)`)
    .run('consB', 'p_mc', 'Mari Carmen', '#C2185B', 0);   // NO visible en la web: el personal la ve igual
  db.prepare('INSERT INTO citas_ocupadas (clinicaId, fecha, hora, duracion) VALUES (?,?,?,?)').run('consB', FECHA, '11:45', 60);

  console.log(`\nfecha de prueba: ${FECHA}\n`);

  // ── Invitar ──
  const inv = await llamar('POST', '/grupo/invitacion', 'k_A', { claveEnvuelta: ENVUELTA, pruebaHash: sha(PRUEBA) });
  ok(inv.status === 201 && /^[0-9A-HJKMNP-TV-Z]{8}$/.test(inv.body.invitacionId || ''), 'la consulta A crea una invitación', JSON.stringify(inv.body));
  const ID = inv.body.invitacionId;

  const malCuerpo = await llamar('POST', '/grupo/invitacion', 'k_A', { claveEnvuelta: 'corta', pruebaHash: 'x' });
  ok(malCuerpo.status === 400, 'una invitación mal formada se rechaza');

  // ── Unirse sin el secreto ──
  const sinSecreto = await llamar('POST', '/grupo/unirse', 'k_C', { invitacionId: ID, prueba: sha('adivinando') });
  ok(sinSecreto.status === 404, 'con solo la parte que ve el relay NO se entra', JSON.stringify(sinSecreto.body));
  const propia = await llamar('POST', '/grupo/unirse', 'k_A', { invitacionId: ID, prueba: PRUEBA });
  ok(propia.status === 409, 'la propia consulta no puede usar su código');

  // ── Unirse bien ──
  const union = await llamar('POST', '/grupo/unirse', 'k_B', { invitacionId: ID.toLowerCase(), prueba: PRUEBA });
  ok(union.status === 200 && union.body.claveEnvuelta === ENVUELTA, 'B se une con el código entero y recibe la clave envuelta', JSON.stringify(union.body));
  const otraVez = await llamar('POST', '/grupo/unirse', 'k_C', { invitacionId: ID, prueba: PRUEBA });
  ok(otraVez.status === 404, 'un código ya usado no vale para nadie más');

  // ── Cinco intentos y el código muere ──
  const PRUEBA2 = crypto.randomBytes(32).toString('hex');
  const inv2 = await llamar('POST', '/grupo/invitacion', 'k_A', { claveEnvuelta: ENVUELTA, pruebaHash: sha(PRUEBA2) });
  for (let i = 0; i < 5; i++) await llamar('POST', '/grupo/unirse', 'k_C', { invitacionId: inv2.body.invitacionId, prueba: sha('x' + i) });
  const tarde = await llamar('POST', '/grupo/unirse', 'k_C', { invitacionId: inv2.body.invitacionId, prueba: PRUEBA2 });
  ok(tarde.status === 404, 'tras cinco intentos fallidos, ni el secreto bueno entra');

  // ── El grupo ──
  const g = await llamar('GET', '/grupo', 'k_A');
  const b = (g.body.consultas || []).find(c => c.clinicaId === 'consB');
  ok(g.body.consultas?.length === 2 && b?.tieneAgenda && b.podologos?.[0]?.nombre === 'Mari Carmen',
     'A ve las dos consultas, la agenda de B y su podóloga (aunque no salga en la web)', JSON.stringify(g.body).slice(0, 300));
  ok(g.body.consultas.find(c => c.esEsta)?.clinicaId === 'consA', 'cada consulta sabe cuál es ella');
  // El plan del grupo (14-12-2026): el de la licencia activa de sus consultas; una sede sin licencia lo sigue.
  ok(g.body.planGrupo === null, 'sin licencias enlazadas, el grupo no tiene plan (el PC se queda con el suyo)');
  const lic = (id, plan, estado, clinicaId) => db.prepare(`INSERT INTO licencias (id, licenseKey, clienteNombre, clienteEmail, clinicaId, estado, plan)
                                                           VALUES (?,?,?,?,?,?,?)`).run(id, 'K-' + id, 'x', 'x@x.es', clinicaId, estado, plan);
  lic('l1', 'clinica', 'active', 'consA');
  lic('l2', 'red', 'expired', 'consB');
  lic('l3', 'red', 'active', 'consC');   // de otra clínica, fuera del grupo
  ok((await llamar('GET', '/grupo', 'k_B')).body.planGrupo === 'clinica', 'el plan del grupo es el de la licencia activa (no cuenta una caducada ni la de otra clínica)');
  db.prepare("UPDATE licencias SET plan = 'red' WHERE id = 'l1'").run();
  ok((await llamar('GET', '/grupo', 'k_B')).body.planGrupo === 'red', 'si la central cambia de plan, el grupo lo dice en la siguiente consulta');
  db.prepare("DELETE FROM licencias").run();
  const gC = await llamar('GET', '/grupo', 'k_C');
  ok(gC.body.grupoId === null && gC.body.consultas.length === 0, 'una clínica de fuera no tiene grupo');

  // ── Huecos ──
  const ajena = await llamar('GET', '/grupo/huecos/consB', 'k_C');
  ok(ajena.status === 403, 'una clínica de fuera NO ve los huecos de B');
  const hu = await llamar('GET', `/grupo/huecos/consB?desde=${FECHA}`, 'k_A');
  const dia = hu.body.dias?.[0];
  const libre = (h) => dia?.slots.find(s => s.hora === h)?.libre;
  ok(hu.status === 200 && dia?.fecha === FECHA && libre('10:00') === true && libre('12:00') === false,
     'A ve la semana de B: las 10:00 libres y las 12:00 ocupadas por la cita de 11:45', JSON.stringify(dia).slice(0, 300));
  const hoyHu = await llamar('GET', '/grupo/huecos/consB', 'k_A');
  ok(hoyHu.body.dias?.[0]?.fecha <= FECHA, 'sin días mínimos de antelación: la semana empieza hoy, no dentro de dos días hábiles');

  // ── Dar cita ──
  const darCita = (hora, extra = {}) => llamar('POST', '/grupo/cita', 'k_A', { para: 'consB', fecha: FECHA, hora, cifrado: CIFRADO, ...extra });
  const c1200 = await darCita('12:00');
  ok(c1200.status === 409, 'las 12:00 se rechazan (solapan con 11:45 + 60 min)', JSON.stringify(c1200.body));
  const sinCifrar = await llamar('POST', '/grupo/cita', 'k_A', { para: 'consB', fecha: FECHA, hora: '10:00', nombre: 'Paciente', telefono: '600000000' });
  ok(sinCifrar.status === 400, 'una cita con nombre y teléfono en claro se rechaza');
  const c1000 = await darCita('10:00');
  ok(c1000.status === 201 && c1000.body.podologoId === 'p_mc', 'las 10:00 se aceptan, con su podóloga', JSON.stringify(c1000.body));
  const c1000b = await darCita('10:00');
  ok(c1000b.status === 409, 'las 10:00 otra vez se rechazan (la cita aún no la ha recogido B)');
  const ajenaCita = await llamar('POST', '/grupo/cita', 'k_C', { para: 'consB', fecha: FECHA, hora: '10:30', cifrado: CIFRADO });
  ok(ajenaCita.status === 403, 'una clínica de fuera NO puede dar citas a B');
  const lejos = new Date(); lejos.setDate(lejos.getDate() + 60);
  while (lejos.getDay() === 0 || lejos.getDay() === 6) lejos.setDate(lejos.getDate() + 1);
  const cLejos = await darCita('10:00', { fecha: lejos.toISOString().slice(0, 10) });
  ok(cLejos.status === 409, 'a 60 días se rechaza: el relay no conoce la agenda de B tan lejos', JSON.stringify(cLejos.body));

  // ── La web tampoco puede quitarle el hueco ──
  const web = await llamar('POST', '/reservar-slot', null, { clinicaId: 'consB', fecha: FECHA, hora: '10:00', nombre: 'Web', telefono: '611111111' });
  ok(web.status === 409, 'la web de B ya no ofrece las 10:00');

  // ── B la recoge ──
  const nuevas = await llamar('GET', '/reservas-nuevas', 'k_B');
  const r = (nuevas.body.reservas || []).find(x => x.id === c1000.body.reservaId);
  ok(r && r.origen === 'grupo' && r.desdeClinicaId === 'consA' && r.cifrado === CIFRADO,
     'B la recibe por /reservas-nuevas con su origen y el texto cifrado', JSON.stringify(r).slice(0, 300));
  ok(r && r.nombre === '🔒' && r.telefono === '', 'en el relay no hay ni nombre ni teléfono en claro');
  await llamar('PUT', `/reservas/${c1000.body.reservaId}/sincronizar`, 'k_B');
  const fila = db.prepare('SELECT estado, cifrado FROM reservas WHERE id = ?').get(c1000.body.reservaId);
  ok(fila.estado === 'sincronizada' && fila.cifrado === null, 'al recogerla, el relay borra el cifrado');

  // ── Varios podólogos: hay que elegir ──
  db.prepare(`INSERT INTO podologos_publicos (clinicaId, id, nombre, color, visibleEnWeb, activo) VALUES (?,?,?,?,1,1)`).run('consB', 'p_2', 'Segundo', '#333333');
  const sinElegir = await llamar('GET', '/grupo/huecos/consB', 'k_A');
  ok(sinElegir.status === 400, 'con dos podólogos, los huecos piden elegir uno');
  // Las 10:00 se dieron cuando B no publicaba podólogos en su web: se bloquearon para TODOS,
  // que es como las lee su web. Si no, la web habría ofrecido esa hora (ver grupos.js).
  const h2 = await llamar('GET', `/grupo/huecos/consB?podologoId=p_2&desde=${FECHA}`, 'k_A');
  ok(h2.status === 200 && h2.body.dias[0].slots.find(s => s.hora === '10:00')?.libre === false,
     'la cita de las 10:00, dada sin podólogos en la web, bloquea a todos');
  // Ahora B sí publica podólogos: una cita de Mari Carmen no quita el hueco a su compañero.
  const c1030 = await darCita('10:30', { podologoId: 'p_mc' });
  ok(c1030.status === 201, 'cita para Mari Carmen a las 10:30', JSON.stringify(c1030.body));
  const deP2 = await llamar('GET', `/grupo/huecos/consB?podologoId=p_2&desde=${FECHA}`, 'k_A');
  const deMc = await llamar('GET', `/grupo/huecos/consB?podologoId=p_mc&desde=${FECHA}`, 'k_A');
  ok(deP2.body.dias?.[0]?.slots.find(s => s.hora === '10:30')?.libre === true
     && deMc.body.dias?.[0]?.slots.find(s => s.hora === '10:30')?.libre === false,
     'con podólogos en la web, las 10:30 siguen libres para el compañero y no para ella',
     JSON.stringify(deP2.body.dias?.[0]).slice(0, 200));
  const webP2 = await llamar('POST', '/reservar-slot', null, { clinicaId: 'consB', fecha: FECHA, hora: '10:30', podologoId: 'p_2', nombre: 'Web', telefono: '622222222' });
  ok(webP2.status === 201 || webP2.body.ok, 'y la web le puede dar las 10:30 al compañero', JSON.stringify(webP2.body));

  // ── Salir ──
  const salir = await llamar('DELETE', '/grupo', 'k_A');
  ok(salir.body.salida === true, 'A sale del grupo');
  const yaNo = await llamar('GET', '/grupo/huecos/consB', 'k_A');
  ok(yaNo.status === 403, 'fuera del grupo, A ya no ve los huecos de B');
  const gB = await llamar('GET', '/grupo', 'k_B');
  ok(gB.body.consultas?.length === 1, 'B sigue en su grupo, ella sola');

  console.log(`\n${pasados} pasados, ${fallados} fallados`);
  try { db.close(); fs.unlinkSync(TMP); } catch {}
  setTimeout(() => process.exit(fallados ? 1 : 0), 300);
}, 2500);
