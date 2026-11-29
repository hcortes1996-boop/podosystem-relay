#!/usr/bin/env node
/**
 * probar-asistente.js — Pasa las preguntas de prueba por el asistente DE VERDAD (29-11-2026).
 *
 * ⚠️ Llama a la API de Anthropic y cuesta dinero (con Haiku 5.5, unos céntimos las 61
 * preguntas). Pedir permiso antes de lanzarlo. NO está en `npm test`.
 *
 *   source C:/ClinicApp_Proyecto/setup-tokens.sh && node scripts/probar-asistente.js [N]
 *
 * Usa el mismo buscador y la misma llamada que el relay, sin servidor ni límites. Deja un
 * informe con la pregunta, la respuesta esperada, la que dio el modelo y los temas que se le
 * mandaron, para revisarlo a mano: una respuesta «parecida» no vale si se inventa un botón.
 * Con N, solo las N primeras.
 */
'use strict';

const fs = require('fs');
const path = require('path');
const { indexar, elegirTemas } = require('../src/asistente/buscador');
const modelo = require('../src/asistente/modelo');

async function main() {
  if (!process.env.ANTHROPIC_API_KEY) {
    console.error('Falta ANTHROPIC_API_KEY (cargar setup-tokens.sh con source en la misma orden).');
    process.exit(1);
  }
  const conocimiento = require('../src/asistente/conocimiento.json');
  const pruebas = require('../src/asistente/preguntas_prueba.json');
  const n = Number(process.argv[2]) || pruebas.length;
  const ix = indexar(conocimiento.temas);

  const filas = [];
  let micro = 0;
  for (const [i, p] of pruebas.slice(0, n).entries()) {
    const temas = elegirTemas(ix, p.pregunta);
    const t0 = Date.now();
    const r = await modelo.preguntar({ pregunta: p.pregunta, temas, version: conocimiento.version });
    micro += r.micro || 0;
    filas.push({ ...p, temas: temas.map(t => t.titulo), ms: Date.now() - t0, ...r });
    process.stdout.write(`${i + 1}/${n} ${r.ok ? '✓' : '✗ ' + r.codigo}\n`);
  }

  const fecha = new Date().toISOString().slice(0, 16).replace(/[:T]/g, '-');
  const salida = path.join(__dirname, '..', '..', `informe_asistente_${fecha}.md`);
  const md = [
    `# Prueba del asistente — ${new Date().toLocaleString('es-ES')}`,
    '',
    `Modelo ${modelo.MODELO} · base de la ${conocimiento.version} · ${filas.length} preguntas · gasto ${(micro / 1e6).toFixed(4)} $ ` +
    `(${(micro / 1e6 / Math.max(1, filas.length)).toFixed(5)} $ por pregunta) · media ${Math.round(filas.reduce((s, f) => s + f.ms, 0) / Math.max(1, filas.length))} ms`,
    '',
    ...filas.flatMap((f, i) => [
      `## ${i + 1}. ${f.pregunta}`,
      `*${f.area}* · temas: ${f.temas.join(' · ') || '(ninguno)'}`,
      '',
      `**Esperada:** ${f.esperada}`,
      '',
      `**Respuesta:** ${f.ok ? f.respuesta : '✗ ' + f.codigo}`,
      '',
    ]),
  ].join('\n');
  fs.writeFileSync(salida, md);
  console.log(`\nGasto: ${(micro / 1e6).toFixed(4)} $ · informe en ${salida}`);
}

main().catch(e => { console.error(e.message); process.exit(1); });
