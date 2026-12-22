#!/usr/bin/env node
'use strict';
/**
 * Añadir una sede desde la consulta que ya existe (opción A, Francisco 13-12-2026).
 *
 * Lo que se fija:
 *   · Crear la sede la da de alta YA en el relay: en el grupo, con su horario, sus podólogos y sus
 *     datos, y con los días anteriores a la puesta en marcha cerrados.
 *   · Antes de instalar su PC: su web no ofrece huecos antes de abrir, y sí después; las otras
 *     consultas le pueden dar cita (queda como reserva pendiente para su PC).
 *   · Su código instala ESA clínica (misma apiKey, mismas reservas), no otra; no sirve para «unirse».
 *   · El código se puede pedir otra vez mientras no esté instalada; después, no.
 *   · Quitar una sede sin instalar avisa si ya tiene citas.
 *   · «Aplicarlo también en las otras sedes»: llega a las que tienen ordenador, cifrado.
 *
 * Uso:  node scripts/test_grupos_sede.js
 */
const path = require('path');
const os = require('os');
const fs = require('fs');
const crypto = require('crypto');

const TMP = path.join(os.tmpdir(), `relay_grupos_sede_${process.pid}.db`);
const PORT = 3103;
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
const CIF = () => crypto.randomBytes(200).toString('base64');
const codigo = () => { const prueba = crypto.randomBytes(32).toString('hex'); return { prueba, cuerpo: { claveEnvuelta: CIF(), pruebaHash: sha(prueba), paquete: CIF() } }; };
const fechaMas = (n) => { const d = new Date(); d.setDate(d.getDate() + n); return d.toISOString().slice(0, 10); };
const TODOS = { 0: [], 1: [{ inicio: '09:00', fin: '14:00' }], 2: [{ inicio: '09:00', fin: '14:00' }], 3: [{ inicio: '09:00', fin: '14:00' }],
                4: [{ inicio: '09:00', fin: '14:00' }], 5: [{ inicio: '09:00', fin: '14:00' }], 6: [{ inicio: '09:00', fin: '14:00' }] };

setTimeout(async () => {
  const db = require('better-sqlite3')(TMP);
  db.prepare('INSERT OR REPLACE INTO clinicas (id, nombre, apiKey, activa) VALUES (?,?,?,1)').run('merino', 'Merino', 'k_M');
  db.prepare('INSERT OR REPLACE INTO clinicas (id, nombre, apiKey, activa) VALUES (?,?,?,1)').run('ajena', 'Ajena', 'k_X');

  // ── Crear la sede ──
  const c1 = codigo();
  const sinHorario = await llamar('POST', '/grupo/sede', 'k_M', { nombre: 'Merino — Sede Sevilla', ...c1.cuerpo, config: {} });
  ok(sinHorario.status === 400, 'sin horario no se crea');
  const enClaro = await llamar('POST', '/grupo/sede', 'k_M', { nombre: 'X', ...c1.cuerpo, paquete: 'Francisco', config: { horario: TODOS } });
  ok(enClaro.status === 400, 'la configuración tiene que ir cifrada');
  const ABRE = fechaMas(10);
  const sede = await llamar('POST', '/grupo/sede', 'k_M', {
    nombre: 'Merino — Sede Sevilla', ...c1.cuerpo, abreEl: ABRE,
    config: { horario: TODOS, duracionSlot: 30, diasMin: 0, diasMax: 30 },
    datos: { direccion: 'Av. Sur 3', ciudad: 'Sevilla', telefono: '954111111' },
    podologos: [{ id: 'p1', nombre: 'Francisco', apellido: 'Román', color: '#123456' }],
  });
  ok(sede.status === 201 && sede.body.clinicaId && sede.body.invitacionId, 'Merino crea la sede Sevilla y su código');
  const S = sede.body.clinicaId;
  const fila = db.prepare('SELECT nombre, fuente, direccion, ciudad, telefono FROM clinicas WHERE id = ?').get(S);
  ok(fila.fuente === 'sede' && fila.nombre === 'Merino — Sede Sevilla' && fila.direccion === 'Av. Sur 3' && fila.telefono === '954111111',
     'la sede existe en el relay, con sus datos, marcada como «sin instalar»');
  const caduca = new Date(db.prepare('SELECT expiraEn FROM grupo_invitaciones WHERE id = ?').get(sede.body.invitacionId).expiraEn);
  ok(caduca - Date.now() > 6 * 86400000, 'su código vale una semana (no media hora)');
  const g = await llamar('GET', '/grupo', 'k_M');
  ok(g.body.consultas?.length === 2 && g.body.consultas.find(c => c.clinicaId === S)?.sinInstalar === true, 'Merino la ve en su grupo, «sin instalar»');
  ok(db.prepare('SELECT COUNT(*) n FROM podologos_publicos WHERE clinicaId = ?').get(S).n === 1, 'con sus podólogos');

  // ── Antes de instalar su PC ──
  const antes = await llamar('GET', `/slots/${S}/${fechaMas(3)}`);
  const libresAntes = (antes.body.slots || []).filter(s => s.libre !== false).length;
  ok(antes.body.bloqueado === true || libresAntes === 0, 'su web no ofrece huecos antes de la puesta en marcha', JSON.stringify(antes.body).slice(0, 200));
  // El primer día CON horario a partir de +12 (los domingos están cerrados en TODOS). Con +12 a secas,
  // el 22-12-2026 caía en domingo y la prueba salía en rojo sin que nada estuviera mal.
  let diaAbierto = 12;
  while (new Date(fechaMas(diaAbierto) + 'T12:00:00Z').getUTCDay() === 0) diaAbierto++;
  const despues = await llamar('GET', `/slots/${S}/${fechaMas(diaAbierto)}`);
  ok((despues.body.slots || []).length > 0, 'y sí después', JSON.stringify(despues.body).slice(0, 200));
  const hu = await llamar('GET', `/grupo/huecos/${S}?desde=${fechaMas(11)}&podologoId=p1`, 'k_M');
  const libre = (hu.body.dias || []).flatMap(d => d.slots.filter(s => s.libre).map(s => ({ fecha: d.fecha, hora: s.hora })))[0];
  ok(!!libre, 'Merino ve sus huecos', JSON.stringify(hu.body).slice(0, 200));
  const cita = await llamar('POST', '/grupo/cita', 'k_M', { para: S, fecha: libre.fecha, hora: libre.hora, duracion: 30, podologoId: 'p1', cifrado: CIF() });
  ok(cita.status === 201, 'y le da una cita antes de que su PC exista', JSON.stringify(cita.body));

  // ── Un código de sede no sirve para unirse ──
  const ajenaUne = await llamar('POST', '/grupo/unirse', 'k_X', { invitacionId: sede.body.invitacionId, prueba: c1.prueba });
  ok(ajenaUne.status === 409, 'un código de sede no sirve para que otra consulta se una');

  // ── Otro código, mientras no se instale ──
  const c2 = codigo();
  const otro = await llamar('POST', `/grupo/sede/${S}/codigo`, 'k_M', c2.cuerpo);
  ok(otro.status === 201 && otro.body.invitacionId !== sede.body.invitacionId, 'se puede pedir otro código');
  const viejo = await llamar('POST', '/grupo/alta/ver', null, { invitacionId: sede.body.invitacionId, prueba: c1.prueba });
  ok(viejo.status === 404, 'y el anterior deja de valer');
  const deFuera = await llamar('POST', `/grupo/sede/${S}/codigo`, 'k_X', codigo().cuerpo);
  ok(deFuera.status === 404, 'una consulta de fuera no puede');
  // Una invitación normal de Merino no se lleva por delante el código de la sede.
  const cn = codigo();
  await llamar('POST', '/grupo/invitacion', 'k_M', { claveEnvuelta: cn.cuerpo.claveEnvuelta, pruebaHash: cn.cuerpo.pruebaHash });
  const sigue = await llamar('POST', '/grupo/alta/ver', null, { invitacionId: otro.body.invitacionId, prueba: c2.prueba });
  ok(sigue.status === 200 && sigue.body.paquete === c2.cuerpo.paquete, 'invitar a otra consulta no borra el código de la sede');

  // ── Instalar su PC ──
  const alta = await llamar('POST', '/grupo/alta', null, { invitacionId: otro.body.invitacionId, prueba: c2.prueba, nombre: 'Merino — Sede Sevilla' });
  ok(alta.status === 201 && alta.body.clinicaId === S && alta.body.sede === true, 'su PC se queda con ESA clínica, no otra');
  ok(db.prepare("SELECT COUNT(*) n FROM clinicas WHERE fuente IN ('grupo','sede')").get().n === 1, 'no se crea ninguna clínica más');
  const nuevas = await llamar('GET', '/reservas-nuevas', alta.body.apiKey);
  ok((nuevas.body.reservas || nuevas.body || []).length >= 1, 'y recoge la cita que le dieron antes', JSON.stringify(nuevas.body).slice(0, 200));
  ok(db.prepare('SELECT fuente FROM clinicas WHERE id = ?').get(S).fuente === 'grupo', 'deja de estar «sin instalar»');
  const otroTras = await llamar('POST', `/grupo/sede/${S}/codigo`, 'k_M', codigo().cuerpo);
  ok(otroTras.status === 409, 'ya instalada, no se le dan más códigos de sede');
  const quitarTras = await llamar('DELETE', `/grupo/sede/${S}`, 'k_M');
  ok(quitarTras.status === 409, 'ni se quita desde la otra consulta');

  // ── Quitar una sede sin instalar ──
  const c3 = codigo();
  const s2 = await llamar('POST', '/grupo/sede', 'k_M', { nombre: 'Merino — Sede Utrera', ...c3.cuerpo, config: { horario: TODOS, diasMin: 0, diasMax: 30 } });
  const hu2 = await llamar('GET', `/grupo/huecos/${s2.body.clinicaId}?desde=${fechaMas(1)}`, 'k_M');
  const l2 = (hu2.body.dias || []).flatMap(d => d.slots.filter(s => s.libre).map(s => ({ fecha: d.fecha, hora: s.hora })))[0];
  await llamar('POST', '/grupo/cita', 'k_M', { para: s2.body.clinicaId, fecha: l2.fecha, hora: l2.hora, duracion: 30, cifrado: CIF() });
  const avisa = await llamar('DELETE', `/grupo/sede/${s2.body.clinicaId}`, 'k_M');
  ok(avisa.status === 409 && avisa.body.pendientes === 1, 'quitar una sede con citas dadas avisa primero');
  const quita = await llamar('DELETE', `/grupo/sede/${s2.body.clinicaId}?forzar=1`, 'k_M');
  const g2 = await llamar('GET', '/grupo', 'k_M');
  ok(quita.status === 200 && !g2.body.consultas.some(c => c.clinicaId === s2.body.clinicaId), 'confirmado, sale del grupo');
  ok(db.prepare('SELECT activa FROM clinicas WHERE id = ?').get(s2.body.clinicaId).activa === 0, 'y su clínica queda desactivada');

  // ── Cambios comunes a las otras sedes ──
  const c4 = codigo();
  const s3 = await llamar('POST', '/grupo/sede', 'k_M', { nombre: 'Merino — Sede Lebrija', ...c4.cuerpo, config: { horario: TODOS } });
  const CAMBIO = CIF();
  const dif = await llamar('POST', '/grupo/difundir', 'k_M', { cifrado: CAMBIO });
  ok(dif.status === 201 && dif.body.enviados === 1, 'el cambio va a la sede con ordenador (Sevilla), no a la que aún no lo tiene');
  const buzon = await llamar('GET', '/grupo/envios', alta.body.apiKey);
  ok(buzon.body.envios?.length === 1 && buzon.body.envios[0].cifrado === CAMBIO && buzon.body.envios[0].ordenId.startsWith('cfg_') && buzon.body.envios[0].desde === 'merino',
     'Sevilla lo tiene en su buzón, tal cual, marcado como cambio común');
  db.prepare("UPDATE grupo_envios SET creadaEn = ? WHERE ordenId LIKE 'cfg_%'").run(new Date(Date.now() - 10 * 86400000).toISOString());
  const buzon2 = await llamar('GET', '/grupo/envios', alta.body.apiKey);
  ok(buzon2.body.envios?.length === 1, 'un cambio común aguanta más que una ficha (30 días)');
  const difX = await llamar('POST', '/grupo/difundir', 'k_X', { cifrado: CAMBIO });
  ok(difX.status === 409, 'una consulta sin grupo no difunde nada');
  void s3;

  console.log(`\n${pasados} pasados, ${fallados} fallados`);
  try { db.close(); fs.unlinkSync(TMP); } catch {}
  setTimeout(() => process.exit(fallados ? 1 : 0), 300);
}, 2500);
