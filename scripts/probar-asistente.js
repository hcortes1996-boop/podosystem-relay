#!/usr/bin/env node
/**
 * probar-asistente.js — Pasa las preguntas de prueba por el asistente DE VERDAD (29-11-2026).
 *
 * ⚠️ Llama a la API de Anthropic y cuesta dinero (las 61 preguntas: unos céntimos con Haiku 5.5,
 * ~1,5 $ con Sonnet 5.5). Pedir permiso antes de lanzarlo. NO está en `npm test`.
 *
 *   source C:/ClinicApp_Proyecto/setup-tokens.sh && node scripts/probar-asistente.js [N] [modelos]
 *
 * `modelos`, separados por comas, para comparar las respuestas una debajo de otra:
 *   node scripts/probar-asistente.js 61 claude-haiku-5-5,claude-sonnet-5-5
 * Sin ellos, el modelo de ASISTENTE_MODELO (o el de por defecto).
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
  const modelos = (process.argv[3] || modelo.MODELO).split(',').map(m => m.trim()).filter(Boolean);
  for (const m of modelos) {
    if (!modelo.PRECIOS[m]) { console.error(`Modelo sin precio conocido: ${m}`); process.exit(1); }
  }
  const ix = indexar(conocimiento.temas);

  const filas = [];
  const gasto = Object.fromEntries(modelos.map(m => [m, { micro: 0, ms: 0, fallos: 0 }]));
  for (const [i, p] of pruebas.slice(0, n).entries()) {
    const temas = elegirTemas(ix, p.pregunta);
    const respuestas = {};
    for (const m of modelos) {
      const t0 = Date.now();
      const r = await modelo.preguntar({ pregunta: p.pregunta, temas, version: conocimiento.version, modelo: m });
      const ms = Date.now() - t0;
      gasto[m].micro += r.micro || 0; gasto[m].ms += ms; if (!r.ok) gasto[m].fallos++;
      respuestas[m] = { ...r, ms };
    }
    filas.push({ ...p, temas: temas.map(t => t.titulo), respuestas });
    process.stdout.write(`${i + 1}/${n} ` + modelos.map(m => respuestas[m].ok ? '✓' : '✗ ' + respuestas[m].codigo).join(' ') + '\n');
  }
  const total = Object.values(gasto).reduce((s, g) => s + g.micro, 0);

  const fecha = new Date().toISOString().slice(0, 16).replace(/[:T]/g, '-');
  const salida = path.join(__dirname, '..', '..', `informe_asistente_${fecha}.md`);
  const md = [
    `# Prueba del asistente — ${new Date().toLocaleString('es-ES')}`,
    '',
    `Base de la ${conocimiento.version} · ${filas.length} preguntas · gasto total ${(total / 1e6).toFixed(4)} $`,
    '',
    '| Modelo | Gasto | Por pregunta | Tiempo medio | Fallos |',
    '|---|---|---|---|---|',
    ...modelos.map(m => {
      const g = gasto[m], k = Math.max(1, filas.length);
      return `| ${m} | ${(g.micro / 1e6).toFixed(4)} $ | ${(g.micro / 1e6 / k).toFixed(5)} $ | ${Math.round(g.ms / k)} ms | ${g.fallos} |`;
    }),
    '',
    ...filas.flatMap((f, i) => [
      `## ${i + 1}. ${f.pregunta}`,
      `*${f.area}* · temas: ${f.temas.join(' · ') || '(ninguno)'}`,
      '',
      `**Esperada:** ${f.esperada}`,
      '',
      ...modelos.flatMap(m => {
        const r = f.respuestas[m];
        return [`**${m}:** ${r.ok ? r.respuesta : '✗ ' + r.codigo}`, ''];
      }),
    ]),
  ].join('\n');
  fs.writeFileSync(salida, md);
  console.log(`\nGasto: ${(total / 1e6).toFixed(4)} $ · informe en ${salida}`);
}

main().catch(e => { console.error(e.message); process.exit(1); });
