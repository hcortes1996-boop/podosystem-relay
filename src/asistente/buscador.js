/**
 * buscador.js — Elige los temas de la base de conocimiento que tocan a una pregunta (29-11-2026).
 *
 * Mandar la base entera (≈54.000 tokens) en cada pregunta multiplica el coste por diez, y con
 * pocas preguntas al día la caché del modelo casi nunca está caliente. Aquí se puntúa cada tema
 * por las palabras de la pregunta —en el título pesan más, luego en las «preguntas que lo
 * disparan», luego en el texto— con un peso inverso a lo común que es cada palabra, y se mandan
 * solo los mejores hasta un tope de caracteres. JavaScript sencillo, sin servicios aparte.
 *
 * Lógica pura: no toca red ni base de datos, para poder probarla.
 */
'use strict';

const VACIAS = new Set((
  'de la el en y a los las del que se un una con por para es al lo no me mi mis tu tus su sus ' +
  'como cómo qué que cuál cual donde dónde cuando cuándo hay hago puedo quiero tengo sale salen ' +
  'pero más mas muy ya o u e le les nos este esta estos estas ese esa eso esto ha he han hemos ' +
  'si sí sin sobre entre desde hasta porque así asi todo toda todos todas otro otra otros otras ' +
  'ser estar hacer poner puede pueden algo alguien cada cuanto cuánto ver dice dicen podosystem'
).split(/\s+/));

/** Minúsculas, sin tildes y sin signos. */
function normalizar(s) {
  return String(s || '').toLowerCase().normalize('NFD').replace(/[̀-ͯ]/g, '')
    .replace(/[^a-z0-9ñ\s]/g, ' ');
}

/** Raíces de las palabras con contenido: las 5 primeras letras alcanzan a plurales y verbos. */
function raices(s) {
  const out = new Set();
  for (const p of normalizar(s).split(/\s+/)) {
    if (p.length < 3 || VACIAS.has(p)) continue;
    out.add(p.length > 5 ? p.slice(0, 5) : p);
  }
  return out;
}

/** Prepara el índice una vez, al cargar el relay. */
function indexar(temas) {
  const docs = temas.map(t => ({
    tema: t,
    titulo: raices(t.titulo),
    disparadores: raices((t.disparadores || []).join(' ')),
    texto: raices(t.texto),
  }));
  const df = new Map();
  for (const d of docs) {
    const todas = new Set([...d.titulo, ...d.disparadores, ...d.texto]);
    for (const r of todas) df.set(r, (df.get(r) || 0) + 1);
  }
  const n = docs.length || 1;
  const idf = (r) => Math.log(1 + n / (df.get(r) || n));
  return { docs, idf };
}

/**
 * Los temas para una pregunta, de más a menos relevante, sin pasar de `maxCaracteres` ni de
 * `maxTemas`. El historial de la conversación aporta palabras con menos peso, para que «¿y en
 * el móvil?» siga hablando de lo mismo.
 */
function elegirTemas(indice, pregunta, { historial = [], maxTemas = 6, maxCaracteres = 22000 } = {}) {
  const principal = raices(pregunta);
  const contexto = raices(historial.slice(-4).map(h => h.texto || '').join(' '));
  for (const r of principal) contexto.delete(r);
  if (!principal.size && !contexto.size) return [];

  const puntuados = indice.docs.map(d => {
    let p = 0;
    for (const [conjunto, peso] of [[principal, 1], [contexto, 0.35]]) {
      for (const r of conjunto) {
        const w = indice.idf(r) * peso;
        if (d.titulo.has(r)) p += 4 * w;
        if (d.disparadores.has(r)) p += 3 * w;
        if (d.texto.has(r)) p += w;
      }
    }
    return { d, p };
  }).filter(x => x.p > 0).sort((a, b) => b.p - a.p);

  if (!puntuados.length) return [];
  const umbral = puntuados[0].p * 0.25;   // los que quedan muy por debajo del mejor no ayudan
  const elegidos = [];
  let total = 0;
  for (const { d, p } of puntuados) {
    if (elegidos.length >= maxTemas || p < umbral) break;
    const largo = d.tema.texto.length + d.tema.titulo.length;
    if (elegidos.length && total + largo > maxCaracteres) continue;
    elegidos.push(d.tema);
    total += largo;
  }
  return elegidos;
}

module.exports = { normalizar, raices, indexar, elegirTemas };
