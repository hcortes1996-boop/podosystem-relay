/**
 * datos_personales.js — ¿Lleva la pregunta un DNI, NIE, teléfono o correo? (29-11-2026)
 *
 * El asistente es solo para dudas de uso del programa. Francisco pidió un aviso a los usuarios
 * de no escribir datos de pacientes; esto es la red por debajo del aviso: si se cuela lo que
 * tiene forma de dato personal, la pregunta NO sale hacia la API ni se guarda. No detecta un
 * nombre ni un dato de salud —eso no se puede sin entender el texto—, solo el despiste más
 * habitual: pegar el teléfono o el DNI del paciente. El PC lleva la misma comprobación antes
 * de enviar, para avisar sin gastar una llamada.
 */
'use strict';

function detectar(texto) {
  const s = String(texto || '');
  // Los dígitos separados por espacios, puntos o guiones se juntan: «600 11 22 33» → 600112233
  const junto = s.replace(/(\d)[\s.\-](?=\d)/g, '$1');
  const hallados = [];
  if (/\b\d{8}\s?-?\s?[A-Za-z]\b/.test(junto)) hallados.push('DNI');
  if (/\b[XYZxyz]\s?-?\d{7}\s?-?[A-Za-z]\b/.test(junto)) hallados.push('NIE');
  if (/(?:^|\D)(?:\+?34)?[6789]\d{8}(?!\d)/.test(junto)) hallados.push('teléfono');
  if (/[^\s@]+@[^\s@]+\.[a-z]{2,}/i.test(s)) hallados.push('correo');
  return hallados;
}

module.exports = { detectar };
