/**
 * index.js — Servidor relay PodoSystem Citas Online
 *
 * Arquitectura: Express + SQLite (better-sqlite3)
 * Conecta formularios web de clínicas con PodoSystem (app de escritorio).
 *
 * Desplegable en Railway o Render (free tier).
 * Ver .env.example para configuración.
 */

require('dotenv').config();

const express = require('express');
const cors    = require('cors');
const { initDB } = require('./db');

const app = express();

// Trust proxy (Railway / Render) — necesario para rate-limit y logs de IP correctos
app.set('trust proxy', 1);

// CORS abierto — necesario para el widget embebido en cualquier dominio
app.use(cors());

// Inicializar base de datos y adjuntarla a cada request.
// IMPORTANTE: va ANTES de montar los webhooks — sus handlers usan req.db.
// Si no está disponible, req.db es undefined -> db.prepare() casca fuera del
// try/catch en un handler async -> el proceso no responde -> Railway 502 en Stripe.
const db = initDB();
app.use((req, _res, next) => {
  req.db = db;
  next();
});

// Webhooks (LemonSqueezy + Stripe) — montados ANTES de express.json() para preservar el raw body.
// express.raw() deja req.body como Buffer, necesario para verificar HMAC-SHA256 (LS) y Stripe.constructEvent.
// Pieza 8.2: webhooks-stripe paralelo a LemonSqueezy (que queda como fallback historico).
app.use('/api/webhooks', express.raw({ type: 'application/json' }));
// LemonSqueezy NO se monta (24-10-2026): nunca hubo tienda, y sin LEMONSQUEEZY_WEBHOOK_SECRET su
// handler daba la firma por buena y creaba licencias activas a quien lo llamara. El fichero
// routes/webhooks.js queda solo como referencia.
app.use('/api/webhooks', require('./routes/webhooks-stripe'));  // /api/webhooks/stripe

// Límite del cuerpo: 2 MB. El de serie de Express es 100 KB, y el PC manda en cada sincronización
// los huecos ocupados de toda la ventana y TODAS las citas futuras (para la APK). Medido el
// 06-10-2026: una clínica con un podólogo a pleno ocupa ~23 KB; una de 4-5 podólogos con la
// agenda llena a un mes vista pasaba de 100 KB. Pasado el límite, Express responde 413, el relay
// se queda con la ocupación vieja y la web ofrece horas que ya tienen paciente — en silencio.
app.use(express.json({ limit: '2mb' }));

// Ruta raíz informativa
app.get('/', (_req, res) => {
  res.json({
    service: 'PodoSystem Relay — Citas Online',
    version: '1.0.0',
    endpoints: {
      ping:             'GET  /api/ping',
      solicitudCita:    'POST /api/solicitud-cita',
      registroClinica:  'POST /api/registro-clinica',
      solicitudes:      'GET  /api/solicitudes  (X-Api-Key requerida)',
      gestionar:        'PUT  /api/solicitudes/:id/gestionar  (X-Api-Key requerida)',
      bloqueoWeb:       'PUT  /api/bloqueo-web  (X-Api-Key requerida)',
      disponibilidad:   'GET  /api/disponibilidad/:clinicaId  (público)',
      widget:           'GET  /widget/podosystem-widget.js',
      admin:            'GET  /admin  (ADMIN_TOKEN requerido)'
    }
  });
});

// API pública
app.use('/api', require('./routes/public'));
app.use('/api', require('./routes/registro'));
app.use('/api', require('./routes/clinica'));
app.use('/api', require('./routes/bloqueos'));
app.use('/api', require('./routes/agenda'));
app.use('/api', require('./routes/grupos'));    // varias consultas del mismo podólogo (11-12-2026)
app.use('/api', require('./routes/ofertas'));   // lista de espera, Fase 2: «La quiero»
app.use('/api', require('./routes/alta'));
// Entrega del código de recuperación de contraseña. El PC lo genera y lo verifica;
// aquí solo se entrega el correo, para que la clínica no tenga que configurar un SMTP.
app.use('/api', require('./routes/recuperacion'));
// La clave de Backblaze de cada clínica, limitada a su carpeta (01-10-2026).
app.use('/api', require('./routes/copias'));
// Registro de quien se descarga la prueba, y resolucion de la ultima version publica.
app.use('/api', require('./routes/trials'));
// Asistente de dudas de uso (Claude Haiku 5.5), para licencias y pruebas vivas (29-11-2026)
app.use('/api', require('./routes/asistente'));
// Las condiciones vigentes que la web pinta antes de pagar o descargar (07-10-2026)
app.get('/api/legal/vigentes', (req, res) => {
  const para = req.query.para === 'prueba' ? 'prueba' : 'compra';
  res.json({ ok: true, para, documentos: require('./lib/legal').vigentes(para) });
});
// Pieza 6.0 — WhatsApp Cloud (recordatorios push notification a APK)
app.use('/api', require('./routes/recordatorios'));
// Pieza 8.3 — Stripe Checkout Sessions (POST /api/checkout/create-session)
app.use('/api/checkout', require('./routes/checkout'));

// Panel de administración — montado en /admin para claridad de rutas
app.use('/admin', require('./routes/admin'));

// Widget embebible como archivo estático
app.use('/widget', express.static('widget'));

// La web de citas servida por el propio relay: GET /cita/:clinicaId (+ /cita-assets/…).
// Decisión ② del 13-09-2026: el relay sirve la web de los trials; Netlify, solo la de quien
// paga. Va DESPUÉS de las rutas de /api y ANTES del 404, y no monta nada bajo /api, así que no
// puede interferir con las agendas ni con las reservas.
app.use('/', require('./routes/citas-web'));

// 404
app.use((_req, res) => {
  res.status(404).json({ ok: false, error: 'Ruta no encontrada' });
});

// Error handler
app.use((err, _req, res, _next) => {
  console.error('[relay-error]', err);
  res.status(500).json({ ok: false, error: 'Error interno del servidor' });
});

const PORT = process.env.PORT || 3010;
app.listen(PORT, () => {
  console.log(`[podosystem-relay] Escuchando en puerto ${PORT}`);
  console.log(`[podosystem-relay] Base de datos: ${process.env.DB_PATH || './relay.db'}`);
  console.log(`[podosystem-relay] ADMIN_TOKEN cargado: ${process.env.ADMIN_TOKEN ? 'SI' : 'NO — el panel de administración queda CERRADO'}`);
  // Si está, no CUÁL (28-09-2026): antes se imprimía el valor entero en los logs de Railway.
  console.log(`[podosystem-relay] REGISTRO_SECRET cargado: ${process.env.REGISTRO_SECRET ? 'SI' : 'NO'}`);
  // Doble autenticación del panel: la salida si se pierde el móvil (ver lib/admin-2fa.js).
  try {
    const dosPasos = require('./lib/admin-2fa');
    if (['si', 'sí', '1', 'true'].includes(String(process.env.ADMIN_2FA_REINICIAR || '').trim().toLowerCase())) {
      dosPasos.reiniciar(db);
      console.warn('[admin] ⚠️ ADMIN_2FA_REINICIAR: doble autenticación BORRADA; el panel pedirá un QR nuevo. QUITA la variable.');
    }
    console.log(`[podosystem-relay] Doble autenticación del panel: ${dosPasos.activado(db) ? 'ACTIVADA' : 'sin activar'}`);
  } catch (e) { console.error('[admin] doble autenticación:', e.message); }
  // Pieza 6.0 — cron recordatorios cloud (push notifications)
  try {
    const { iniciarCronRecordatorios } = require('./lib/cron-recordatorios');
    iniciarCronRecordatorios(db);
  } catch (e) {
    console.error('[cron-recordatorios] no se pudo arrancar:', e.message);
  }
  // Fin del servicio: cerrar las páginas de prueba caducadas y, pasado el mes de cortesía,
  // borrar los datos de la clínica. El borrado va en ENSAYO salvo LIMPIEZA_MODO=aplicar.
  try {
    require('./lib/limpieza-clinicas').iniciarLimpieza(db);
    console.log(`[limpieza] programada — modo ${process.env.LIMPIEZA_MODO === 'aplicar' ? 'APLICAR' : 'ensayo'}`);
  } catch (e) {
    console.error('[limpieza] no se pudo arrancar:', e.message);
  }
  // Copia diaria cifrada de la base del relay a Backblaze (30-09-2026). Sin sus variables, no
  // copia y lo dice en el log y en /admin/api/copia-relay.
  try {
    require('./lib/copia-relay').iniciarCopiaRelay(db);
  } catch (e) {
    console.error('[copia-relay] no se pudo arrancar:', e.message);
  }
  // Claves de copia de las clínicas cifradas con la RELAY_COPIA_CLAVE anterior (rotada el 26-10-2026)
  const rc = require('./lib/claves-copia').recifrarTodas(db);
  if (rc.total) console.log(`[copias] claves de clínica: ${rc.actuales}/${rc.total} con la clave actual (${rc.recifradas} re-cifradas, ${rc.ilegibles} ilegibles)`);
});
