#!/usr/bin/env node
'use strict';
/**
 * Faltas entre sedes (Francisco, 13-12-2026): quien acumula faltas en una sede del grupo tampoco
 * reserva online en las otras — mismo teléfono y nombre. Una clínica de FUERA del grupo no se ve
 * afectada por los vetos de este grupo.
 *
 * Uso:  node scripts/test_grupos_vetos.js
 */
const path = require('path');
const os = require('os');
const fs = require('fs');
const crypto = require('crypto');

const TMP = path.join(os.tmpdir(), `relay_grupos_vetos_${process.pid}.db`);
const PORT = 3104;
process.env.DB_PATH = TMP;
process.env.PORT = String(PORT);
process.env.NODE_ENV = 'test';

let pasados = 0, fallados = 0;
const ok = (cond, nombre, extra) => {
  if (cond) { pasados++; console.log('  ✅ ' + nombre); }
  else { fallados++; console.log('  ❌ ' + nombre + (extra ? '\n       ' + extra : '')); }
};

require('../src/index.js');
const { huellas } = require('../src/lib/veto_web');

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
const fechaMas = (n) => { const d = new Date(); d.setDate(d.getDate() + n); return d.toISOString().slice(0, 10); };
const TODOS = {}; for (let d = 0; d < 7; d++) TODOS[d] = [{ inicio: '09:00', fin: '14:00' }];

setTimeout(async () => {
  const db = require('better-sqlite3')(TMP);
  const alta = (id, key) => {
    db.prepare('INSERT OR REPLACE INTO clinicas (id, nombre, apiKey, activa) VALUES (?,?,?,1)').run(id, id, key);
    db.prepare("INSERT OR REPLACE INTO agenda_config (clinicaId, config) VALUES (?, ?)").run(id, JSON.stringify({ horario: TODOS, duracionSlot: 30, diasMin: 1, diasMax: 30 }));
  };
  alta('dh', 'k_DH'); alta('sev', 'k_SEV'); alta('fuera', 'k_F');
  const P = crypto.randomBytes(32).toString('hex');
  const inv = await llamar('POST', '/grupo/invitacion', 'k_DH', { claveEnvuelta: crypto.randomBytes(60).toString('base64'), pruebaHash: sha(P) });
  await llamar('POST', '/grupo/unirse', 'k_SEV', { invitacionId: inv.body.invitacionId, prueba: P });

  // Juan faltó en Dos Hermanas: su PC lo manda vetado.
  for (const h of huellas('600 111 222', 'Juan Pérez')) db.prepare('INSERT INTO vetos_web (clinicaId, huella) VALUES (?, ?)').run('dh', h);

  const reservar = (clinicaId, nombre, hora) => llamar('POST', '/reservar-slot', null, { clinicaId, fecha: fechaMas(3), hora, nombre, telefono: '600111222' });
  const enDH = await reservar('dh', 'Juan Pérez', '09:00');
  ok(enDH.status === 403 && enDH.body.vetado, 'vetado en Dos Hermanas, donde faltó');
  const enSev = await reservar('sev', 'Juan Pérez', '09:00');
  ok(enSev.status === 403 && enSev.body.vetado, 'y también en Sevilla, la otra sede', JSON.stringify(enSev.body));
  const otro = await reservar('sev', 'Ana Pérez', '09:30');
  ok(otro.status === 201 || otro.status === 200, 'otra persona con el mismo teléfono sí reserva', JSON.stringify(otro.body));
  const fuera = await reservar('fuera', 'Juan Pérez', '10:00');
  ok(fuera.status === 201 || fuera.status === 200, 'una clínica de fuera del grupo no hereda el veto', JSON.stringify(fuera.body));

  console.log(`\n${pasados} pasados, ${fallados} fallados`);
  try { db.close(); fs.unlinkSync(TMP); } catch {}
  setTimeout(() => process.exit(fallados ? 1 : 0), 300);
}, 2500);
