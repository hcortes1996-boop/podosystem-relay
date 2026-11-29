/**
 * modelo.js — La llamada a Claude del asistente de dudas, y lo que cuesta (29-11-2026).
 *
 * Decidido por Francisco el 23-11 y el 29-11-2026: Claude Haiku 5.5, solo dudas de USO de
 * PodoSystem —nada de pacientes, diagnósticos ni tratamientos—, tope de 10 € al mes.
 *
 * La clave vive SOLO en Railway (`ANTHROPIC_API_KEY`), en un workspace propio de la consola de
 * Anthropic con límite de gasto. Nunca en el EXE: lo que viaja en el instalador lo puede sacar
 * cualquiera (la lección del GH_UPDATER_TOKEN y de la clave de Backblaze).
 */
'use strict';

const sdk = require('@anthropic-ai/sdk');
const Anthropic = sdk.default || sdk;

const MODELO = 'claude-haiku-5-5';

// $ por millón de tokens (Claude Haiku 5.5, prompts de menos de 100K). Escribir en la caché
// cuesta 1,25 veces la entrada y leer de ella una décima parte.
const PRECIO = { entrada: 0.10, salida: 0.50, cacheEscritura: 0.125, cacheLectura: 0.01 };

const INSTRUCCIONES = `Eres el asistente de ayuda de PodoSystem, un programa de gestión para clínicas de podología. Contestas dudas de USO del programa a podólogos y recepcionistas.

Reglas:
- Contesta solo con lo que dice la documentación que te llega en <documentacion>. Si la respuesta no está ahí, di que no lo encuentras en la ayuda y que escriban a soporte (soporte@podosystem.es). Nunca inventes un botón, un menú, una pantalla ni una función.
- Escribe en español de España, tuteando, en frases cortas. Si hay que hacer algo, da pasos numerados con los nombres de los botones y menús tal como salen en pantalla (con sus emojis si los llevan).
- Sé breve: lo que haga falta para resolver la duda, sin repetir la pregunta ni añadir despedidas.
- Si algo depende del rol del usuario (Administrador, Podólogo, Administrativo, Auxiliar) o del plan (Básico, Clínica, Red), dilo.
- Si la documentación dice que algo es desde una versión concreta, y el usuario tiene una anterior, dile que actualice.
- No das consejo clínico, fiscal ni legal: para eso, su gestoría, su abogado o soporte. Tampoco hablas de pacientes concretos: si te escriben datos de un paciente, recuérdales que no lo hagan y contesta solo la parte de uso del programa.
- No hables de cómo está hecho el programa por dentro (código, servidores, ficheros internos) salvo que la documentación lo cuente para el usuario.
- Si la pregunta no tiene que ver con PodoSystem, di amablemente que solo ayudas con el programa.`;

let cliente = null;
function getCliente() {
  if (!process.env.ANTHROPIC_API_KEY) return null;
  if (!cliente) cliente = new Anthropic({ timeout: 45000, maxRetries: 1 });
  return cliente;
}

/** Coste de una respuesta en microdólares (millonésimas de dólar), a partir de su `usage`. */
function costeMicro(usage = {}) {
  const u = (k) => Number(usage[k]) || 0;
  const dolares =
    (u('input_tokens') * PRECIO.entrada +
     u('cache_creation_input_tokens') * PRECIO.cacheEscritura +
     u('cache_read_input_tokens') * PRECIO.cacheLectura +
     u('output_tokens') * PRECIO.salida) / 1e6;
  return Math.ceil(dolares * 1e6);
}

function documentacion(temas) {
  return temas.map(t => {
    const meta = [t.roles && `Quién: ${t.roles}`, t.desde && `Desde la versión ${t.desde}`].filter(Boolean).join(' · ');
    return `<tema titulo="${t.titulo.replace(/"/g, "'")}">\n${meta ? meta + '\n' : ''}${t.texto}\n</tema>`;
  }).join('\n\n');
}

/**
 * Pregunta al modelo. `historial` son los turnos anteriores de esta conversación
 * ([{ rol: 'usuario'|'asistente', texto }]); solo se mandan los últimos.
 *
 * @returns {Promise<{ok:true, respuesta:string, micro:number} | {ok:false, codigo:string, micro?:number}>}
 */
async function preguntar({ pregunta, temas, historial = [], version, plan }) {
  const c = getCliente();
  if (!c) return { ok: false, codigo: 'no_disponible' };

  const mensajes = [];
  for (const h of historial.slice(-6)) {
    const role = h.rol === 'asistente' ? 'assistant' : 'user';
    const texto = String(h.texto || '').slice(0, 2000);
    if (!texto) continue;
    // La API pide que alternen y que empiece el usuario; se descarta lo que no encaje.
    if (!mensajes.length && role !== 'user') continue;
    if (mensajes.length && mensajes[mensajes.length - 1].role === role) continue;
    mensajes.push({ role, content: texto });
  }
  if (mensajes.length && mensajes[mensajes.length - 1].role === 'user') mensajes.pop();

  const contexto = [
    version && `El usuario tiene PodoSystem ${version}.`,
    plan && `Su plan: ${plan}.`,
  ].filter(Boolean).join(' ');

  mensajes.push({
    role: 'user',
    content:
      `<documentacion>\n${temas.length ? documentacion(temas) : '(No se ha encontrado nada en la ayuda sobre esto.)'}\n</documentacion>\n\n` +
      (contexto ? `${contexto}\n\n` : '') +
      `Pregunta: ${pregunta}`,
  });

  try {
    const r = await c.messages.create({
      model: MODELO,
      max_tokens: 2000,
      output_config: { effort: 'low' },
      system: INSTRUCCIONES,
      messages: mensajes,
    });
    const micro = costeMicro(r.usage);
    if (r.stop_reason === 'refusal') return { ok: false, codigo: 'rechazada', micro };
    const respuesta = r.content.filter(b => b.type === 'text').map(b => b.text).join('\n').trim();
    if (!respuesta) return { ok: false, codigo: 'sin_respuesta', micro };
    return { ok: true, respuesta, micro, cortada: r.stop_reason === 'max_tokens' };
  } catch (e) {
    if (e instanceof Anthropic.RateLimitError) return { ok: false, codigo: 'ocupado' };
    if (e instanceof Anthropic.AuthenticationError || e instanceof Anthropic.PermissionDeniedError) {
      console.error('[asistente] la clave de Anthropic no vale:', e.status);
      return { ok: false, codigo: 'no_disponible' };
    }
    if (e instanceof Anthropic.APIError) {
      console.error('[asistente] error de la API:', e.status, e.message);
      return { ok: false, codigo: 'error_api' };
    }
    console.error('[asistente] error:', e.message);
    return { ok: false, codigo: 'error_api' };
  }
}

module.exports = { MODELO, PRECIO, INSTRUCCIONES, costeMicro, preguntar, documentacion };
