/**
 * test_recordatorios_anuladas.js — Fuera de la clínica, una cita anulada no da recordatorio (03-12-2026).
 *
 * El móvil en modo «Fuera de la clínica» lee los recordatorios de GET /api/recordatorios-snapshot,
 * que los calcula aquí a partir de la copia de la agenda que manda el PC. Esa copia lleva las
 * citas anuladas (con `cancelada`) para pintarlas en la agenda del móvil, y `calcularRecordatorios`
 * no las saltaba: el móvil ofrecía mandar «te esperamos mañana» a quien ya se le había anulado.
 *
 * Uso:  node scripts/test_recordatorios_anuladas.js
 */
'use strict';

const { calcularRecordatorios } = require('../src/lib/recordatorios');

let pasados = 0, fallados = 0;
const ok = (cond, nombre, extra) => {
  if (cond) { pasados++; console.log('  ✅ ' + nombre); }
  else { fallados++; console.log('  ❌ ' + nombre + (extra ? '\n       → ' + extra : '')); }
};

const hoy = new Date(2026, 11, 3, 10, 0, 0);   // jueves 03-12-2026
const manana = '2026-12-04';
const citas = [
  { id: 'enPie',   fecha: manana, hora: '10:00', nombre: 'A', telefono: '600000001' },
  { id: 'anulada', fecha: manana, hora: '11:00', nombre: 'B', telefono: '600000002', cancelada: true, canceladaEn: '2026-12-03T09:00:00Z' },
  { id: 'bloque',  fecha: manana, hora: '12:00', nombre: 'C', telefono: '600000003', cancelada: true },
  { id: 'sinTel',  fecha: manana, hora: '13:00', nombre: 'D', telefono: '' },
];
const ids = calcularRecordatorios(citas, { diasAntelacion: 1, recordarMismoDia: true, reglaViernes: true }, hoy).map(c => c.id);

console.log('\n── Recordatorios fuera de la clínica ──');
ok(ids.includes('enPie'), 'la cita en pie de mañana, sí', JSON.stringify(ids));
ok(!ids.includes('anulada'), 'la anulada con la ✕, no', JSON.stringify(ids));
ok(!ids.includes('bloque'), 'la de un día cancelado («Cancelar bloque»), tampoco', JSON.stringify(ids));
ok(!ids.includes('sinTel'), 'sin teléfono, no (como siempre)');

console.log(`\n${fallados ? '❌' : '✅'} ${pasados} en verde, ${fallados} en rojo\n`);
process.exit(fallados ? 1 : 0);
