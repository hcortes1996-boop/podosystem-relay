#!/usr/bin/env node
'use strict';
/**
 * El nombre que se ENSEÑA de una consulta de un grupo (punto 127, 21-12-2026).
 *
 * Probando la 3.16.6 en Merino, una web decía «Clínica del Pie Merino — Sede Sevilla» y la otra solo
 * «Clínica del Pie Merino». Francisco eligió arreglarlo en el relay: si dos consultas del grupo se
 * llaman igual, «nombre + localidad», como `conNombresVisibles` del PC; y el «— Sede X» antiguo fuera.
 *
 * Lo que se fija:
 *   · La regla, caso a caso (lib/nombre-sede.js).
 *   · La web de citas (/cita/:id) la aplica; GET /grupo la da aparte, en `nombreVisible`.
 *   · `clinicas.nombre` NO se toca: solo cambia lo que se enseña.
 *   · Una clínica sin grupo se queda con su nombre tal cual.
 *
 * Uso:  node scripts/test_nombre_sede.js
 */
const path = require('path');
const os = require('os');
const crypto = require('crypto');

const TMP = path.join(os.tmpdir(), `relay_nombre_sede_${process.pid}.db`);
const PORT = 3117;
process.env.DB_PATH = TMP;
process.env.PORT = String(PORT);
process.env.NODE_ENV = 'test';

let pasados = 0, fallados = 0;
const ok = (cond, nombre, extra) => {
  if (cond) { pasados++; console.log('  ✅ ' + nombre); }
  else { fallados++; console.log('  ❌ ' + nombre + (extra ? '\n       ' + extra : '')); }
};

// ── 1. La regla ──
const { nombresVisibles, partes } = require('../src/lib/nombre-sede');
const ver = (lista) => Object.fromEntries(nombresVisibles(lista));

console.log('\n1. La regla');
ok(partes('Clínica del Pie Merino — Sede Sevilla', '').comun === 'Clínica del Pie Merino'
   && partes('Clínica del Pie Merino — Sede Sevilla', '').localidad === 'Sevilla', 'el «— Sede X» antiguo da el nombre común y la localidad');
ok(partes('Clínica Merino Sevilla', 'Sevilla').comun === 'Clínica Merino', 'el formato nuevo («nombre localidad») da el nombre común');

let r = ver([
  { id: 'dh', nombre: 'Clínica del Pie Merino', ciudad: 'Dos Hermanas' },
  { id: 'sv', nombre: 'Clínica del Pie Merino — Sede Sevilla', ciudad: 'Sevilla' },
]);
ok(r.dh === 'Clínica del Pie Merino Dos Hermanas' && r.sv === 'Clínica del Pie Merino Sevilla',
   'el caso de Merino: las dos con su localidad', JSON.stringify(r));

r = ver([
  { id: 'a', nombre: 'Clínica Merino', ciudad: 'Dos Hermanas' },
  { id: 'b', nombre: 'Clínica Merino Sevilla', ciudad: 'Sevilla' },
]);
ok(r.a === 'Clínica Merino Dos Hermanas' && r.b === 'Clínica Merino Sevilla', 'una ya con localidad y otra sin ella', JSON.stringify(r));

r = ver([
  { id: 'a', nombre: 'Clínica Mérino', ciudad: 'Sevilla' },
  { id: 'b', nombre: 'clinica  merino', ciudad: 'Cádiz' },
]);
ok(r.a === 'Clínica Mérino Sevilla' && r.b === 'clinica merino Cádiz', 'tildes, mayúsculas y espacios no las hacen distintas', JSON.stringify(r));

r = ver([
  { id: 'a', nombre: 'Podología Pérez', ciudad: 'Málaga' },
  { id: 'b', nombre: 'Centro Ruiz', ciudad: 'Granada' },
]);
ok(r.a === 'Podología Pérez' && r.b === 'Centro Ruiz', 'con nombres distintos, tal cual');

r = ver([
  { id: 'a', nombre: 'Clínica Merino', ciudad: '' },
  { id: 'b', nombre: 'Clínica Merino', ciudad: 'Sevilla' },
]);
ok(r.a === 'Clínica Merino' && r.b === 'Clínica Merino Sevilla', 'sin localidad no se inventa nada', JSON.stringify(r));

r = ver([{ id: 'a', nombre: 'Merino — Sede Sevilla', ciudad: '' }, { id: 'b', nombre: 'Otra', ciudad: 'Cádiz' }]);
ok(r.a === 'Merino Sevilla', 'el «— Sede X» antiguo se quita aunque no se repita', JSON.stringify(r));

r = ver([{ id: 'a', nombre: 'Podología Sevilla', ciudad: 'Sevilla' }]);
ok(r.a === 'Podología Sevilla', 'una sola consulta cuyo nombre acaba en su ciudad: intacta');

// ── 2. En el servidor ──
require('../src/index.js');
const URL_ = `http://127.0.0.1:${PORT}`;
const llamar = async (metodo, ruta, apiKey, cuerpo) => {
  const r = await fetch(URL_ + '/api' + ruta, {
    method: metodo,
    headers: { 'Content-Type': 'application/json', ...(apiKey ? { 'X-Api-Key': apiKey } : {}) },
    body: cuerpo ? JSON.stringify(cuerpo) : undefined,
  });
  return { status: r.status, body: await r.json().catch(() => ({})) };
};
const sha = (s) => crypto.createHash('sha256').update(s).digest('hex');
const CIF = () => crypto.randomBytes(200).toString('base64');
const TODOS = { 0: [], 1: [{ inicio: '09:00', fin: '14:00' }], 2: [], 3: [], 4: [], 5: [], 6: [] };

setTimeout(async () => {
  try {
    console.log('\n2. Web de citas y GET /grupo');
    const db = require('better-sqlite3')(TMP);
    db.prepare('INSERT OR REPLACE INTO clinicas (id, nombre, apiKey, activa, ciudad) VALUES (?,?,?,1,?)')
      .run('merino', 'Clínica del Pie Merino', 'k_M', 'Dos Hermanas');
    db.prepare('INSERT OR REPLACE INTO clinicas (id, nombre, apiKey, activa, ciudad) VALUES (?,?,?,1,?)')
      .run('suelta', 'Clínica del Pie Merino', 'k_S', 'Écija');

    const prueba = crypto.randomBytes(32).toString('hex');
    const sede = await llamar('POST', '/grupo/sede', 'k_M', {
      nombre: 'Clínica del Pie Merino — Sede Sevilla', claveEnvuelta: CIF(), pruebaHash: sha(prueba), paquete: CIF(),
      config: { horario: TODOS, duracionSlot: 30, diasMin: 0, diasMax: 30 },
      datos: { ciudad: 'Sevilla' },
    });
    ok(sede.status === 201, 'Merino crea la sede Sevilla (con el nombre del formato antiguo)', JSON.stringify(sede.body));
    const S = sede.body.clinicaId;

    const g = await llamar('GET', '/grupo', 'k_M');
    const porId = Object.fromEntries((g.body.consultas || []).map(c => [c.clinicaId, c]));
    ok(porId.merino?.nombreVisible === 'Clínica del Pie Merino Dos Hermanas' && porId[S]?.nombreVisible === 'Clínica del Pie Merino Sevilla',
       'GET /grupo da «nombre + localidad» a las dos en nombreVisible', JSON.stringify(g.body.consultas?.map(c => c.nombreVisible)));
    // El PC 3.16.7 saca de `nombre` + `ciudad` la etiqueta corta «📍 Sevilla»: si `nombre` llegara
    // ya con la localidad, dejarían de repetirse y la etiqueta sería el nombre entero.
    ok(porId.merino?.nombre === 'Clínica del Pie Merino' && porId[S]?.nombre === 'Clínica del Pie Merino — Sede Sevilla',
       '`nombre` sigue siendo el guardado (no rompe la etiqueta 📍 del PC)');

    const pagina = async (id) => (await fetch(`${URL_}/cita/${id}`)).text();
    const hM = await pagina('merino');
    const hS = await pagina(S);
    ok(hM.includes('Clínica del Pie Merino Dos Hermanas'), 'la web de Dos Hermanas lleva su localidad');
    ok(hS.includes('Clínica del Pie Merino Sevilla') && !hS.includes('— Sede'), 'la de Sevilla también, sin el «— Sede»');

    const hX = await pagina('suelta');
    ok(hX.includes('Clínica del Pie Merino') && !hX.includes('Clínica del Pie Merino Écija'),
       'una clínica SIN grupo con el mismo nombre no cambia (no es de este grupo)');

    const guardados = db.prepare('SELECT id, nombre FROM clinicas WHERE id IN (?, ?)').all('merino', S);
    ok(guardados.find(f => f.id === 'merino').nombre === 'Clínica del Pie Merino'
       && guardados.find(f => f.id === S).nombre === 'Clínica del Pie Merino — Sede Sevilla',
       'clinicas.nombre queda como estaba');

    // ── 3. La web de citas del grupo: enlace a las otras consultas ──
    console.log('\n3. «También puede pedir cita en»');
    const cuenta = (h) => (h.match(/class="sedes-grupo"/g) || []).length;
    ok(cuenta(hM) === 1 && hM.includes(`/cita/${S}"`) && hM.includes('>Clínica del Pie Merino Sevilla</a>')
       && !hM.includes('/cita/merino"'),
       'Dos Hermanas enlaza a Sevilla (con su nombre visible) y no a sí misma');
    ok(cuenta(hS) === 1 && hS.includes('/cita/merino"') && hS.includes('>Clínica del Pie Merino Dos Hermanas</a>'),
       'Sevilla enlaza a Dos Hermanas');
    ok(hM.indexOf('</header>') < hM.indexOf('class="sedes-grupo"') && hM.indexOf('class="sedes-grupo"') < hM.indexOf('id="hero"'),
       'la franja va justo bajo la cabecera');
    ok(cuenta(hX) === 0, 'una clínica sin grupo no lleva franja');
    // En el móvil la cabecera esconde el nombre: si se llaman igual, la franja dice dónde está (22-12-2026).
    ok(hM.includes('📍 Está en: <strong>Dos Hermanas</strong>') && hS.includes('📍 Está en: <strong>Sevilla</strong>'),
       'con el mismo nombre, la franja dice en qué sede está (Dos Hermanas / Sevilla)');
    db.prepare('UPDATE clinicas SET nombre = ? WHERE id = ?').run('Podología del Sur', S);
    const hDist = await pagina('merino');
    ok(cuenta(hDist) === 1 && !hDist.includes('Está en:'), 'con nombres distintos, la franja no dice «Está en»');
    db.prepare('UPDATE clinicas SET nombre = ? WHERE id = ?').run('Clínica del Pie Merino — Sede Sevilla', S);

    db.prepare('UPDATE clinicas SET activa = 0 WHERE id = ?').run(S);
    ok(cuenta(await pagina('merino')) === 0, 'una sede dada de baja deja de enlazarse (y sola, sin franja)');
    db.prepare('UPDATE clinicas SET activa = 1, nombre = ? WHERE id = ?').run('Merino <b>"x"</b>', S);
    const hE = await pagina('merino');
    ok(!hE.includes('<b>"x"</b>') && hE.includes('&lt;b&gt;&quot;x&quot;&lt;/b&gt;'), 'el nombre de la otra sede va escapado');
    db.close();
  } catch (e) {
    fallados++; console.log('  ❌ excepción: ' + e.stack);
  }
  console.log(`\n${pasados} bien, ${fallados} mal`);
  try { require('fs').unlinkSync(TMP); } catch (_) {}
  // Salir en seguida, con conexiones de fetch aún cerrándose, revienta libuv en Windows
  // («UV_HANDLE_CLOSING») y el proceso acaba con código ≠ 0 aunque todo esté en verde.
  setTimeout(() => process.exit(fallados ? 1 : 0), 300);
}, 2500);
