/**
 * db.js — Capa de base de datos SQLite para el relay de citas online
 * Patrón idéntico al db.js de PodoSystem: better-sqlite3, WAL mode.
 */

const Database = require('better-sqlite3');
const path     = require('path');
const crypto   = require('crypto');

const DB_PATH = process.env.DB_PATH || './relay.db';

function initDB() {
  const db = new Database(path.resolve(DB_PATH), { timeout: 8000 });

  // Limpiar WAL residual de reinicios anteriores antes de activar WAL mode
  try { db.pragma('wal_checkpoint(TRUNCATE)'); } catch (_) {}
  db.pragma('journal_mode = WAL');
  db.pragma('synchronous = NORMAL');
  db.pragma('foreign_keys = ON');

  db.exec(`
    CREATE TABLE IF NOT EXISTS clinicas (
      id          TEXT PRIMARY KEY,
      nombre      TEXT NOT NULL,
      apiKey      TEXT UNIQUE NOT NULL,
      webUrl      TEXT,
      netlifyId   TEXT,
      createdAt   TEXT DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
      activa      INTEGER NOT NULL DEFAULT 1
    );

    CREATE TABLE IF NOT EXISTS solicitudes (
      id            TEXT PRIMARY KEY,
      clinicaId     TEXT NOT NULL REFERENCES clinicas(id),
      nombre        TEXT NOT NULL,
      telefono      TEXT NOT NULL,
      email         TEXT,
      motivo        TEXT NOT NULL,
      fechaDeseada  TEXT,
      horaDeseada   TEXT,
      observaciones TEXT,
      estado        TEXT NOT NULL DEFAULT 'pendiente',
      citaId        TEXT,
      gestionadaEn  TEXT,
      creadaEn      TEXT DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
      ip            TEXT
    );

    CREATE INDEX IF NOT EXISTS idx_sol_clinica_estado
      ON solicitudes(clinicaId, estado, creadaEn DESC);

    -- Fechas bloqueadas para citas web (solo telefónicas esos días)
    CREATE TABLE IF NOT EXISTS bloqueos (
      clinicaId TEXT NOT NULL REFERENCES clinicas(id),
      fecha     TEXT NOT NULL,   -- YYYY-MM-DD
      PRIMARY KEY (clinicaId, fecha)
    );

    -- Configuración de agenda publicada (horario, slots, días)
    CREATE TABLE IF NOT EXISTS agenda_config (
      clinicaId   TEXT PRIMARY KEY REFERENCES clinicas(id),
      config      TEXT NOT NULL DEFAULT '{}',
      updatedAt   TEXT DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now'))
    );

    -- Citas ya ocupadas (sincronizadas desde PodoSystem + reservas web)
    CREATE TABLE IF NOT EXISTS citas_ocupadas (
      clinicaId TEXT NOT NULL REFERENCES clinicas(id),
      fecha     TEXT NOT NULL,   -- YYYY-MM-DD
      hora      TEXT NOT NULL,   -- HH:MM
      duracion  INTEGER NOT NULL DEFAULT 30,
      PRIMARY KEY (clinicaId, fecha, hora)
    );

    -- Reservas directas desde la web (confirmadas al instante)
    CREATE TABLE IF NOT EXISTS reservas (
      id            TEXT PRIMARY KEY,
      clinicaId     TEXT NOT NULL REFERENCES clinicas(id),
      fecha         TEXT NOT NULL,
      hora          TEXT NOT NULL,
      duracion      INTEGER NOT NULL DEFAULT 30,
      nombre        TEXT NOT NULL,
      telefono      TEXT NOT NULL,
      email         TEXT,
      motivo        TEXT,
      observaciones TEXT,
      estado        TEXT NOT NULL DEFAULT 'pendiente_pc',
      creadaEn      TEXT DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now'))
    );

    CREATE INDEX IF NOT EXISTS idx_reservas_clinica_estado
      ON reservas(clinicaId, estado, creadaEn DESC);

    -- Licencias PodoSystem (gestionadas desde el admin panel)
    CREATE TABLE IF NOT EXISTS licencias (
      id               TEXT PRIMARY KEY,
      licenseKey       TEXT UNIQUE NOT NULL,
      clienteNombre    TEXT NOT NULL,
      clienteEmail     TEXT NOT NULL,
      clinicaId        TEXT,
      hardwareId       TEXT,
      instanceId       TEXT,
      estado           TEXT NOT NULL DEFAULT 'trial',
      activadaEn       TEXT,
      ultimaValidacion TEXT,
      proximaRenovacion TEXT,
      notas            TEXT,
      createdAt        TEXT DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now'))
    );

    CREATE INDEX IF NOT EXISTS idx_licencias_estado
      ON licencias(estado, createdAt DESC);

    -- Snapshot de agenda completa para la APK en modo remoto
    CREATE TABLE IF NOT EXISTS agenda_snapshot (
      clinicaId      TEXT PRIMARY KEY REFERENCES clinicas(id),
      citas          TEXT NOT NULL DEFAULT '[]',
      horarioClinica TEXT,   -- { inicio, fin, duracion } del horario real del PC
      updatedAt      TEXT DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now'))
    );

    -- Operaciones de agenda creadas desde el móvil en modo remoto
    CREATE TABLE IF NOT EXISTS citas_remote_ops (
      id        TEXT PRIMARY KEY,
      clinicaId TEXT NOT NULL REFERENCES clinicas(id),
      op        TEXT NOT NULL,   -- 'add' | 'edit' | 'delete'
      citaId    TEXT NOT NULL,
      citaData  TEXT NOT NULL DEFAULT '{}',
      createdAt TEXT DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
      syncedAt  TEXT            -- NULL = pendiente de sincronizar con el PC
    );
    CREATE INDEX IF NOT EXISTS idx_citas_remote_ops_pendientes
      ON citas_remote_ops(clinicaId, syncedAt, createdAt);

    -- Quién se descarga la prueba (27-08-2026).
    --
    -- Hasta ahora el botón de demo.html apuntaba directo al EXE: no se sabía quién lo
    -- descargaba, ni cuánta gente estaba probando, ni qué porcentaje acababa comprando.
    --
    -- acepta_privacidad y acepta_privacidad_en no son adorno: son la prueba de que hubo
    -- consentimiento, y sin ellas guardar un teléfono y un correo de un profesional
    -- identificable no se sostiene. Se guardan la IP y el agente por el mismo motivo.
    CREATE TABLE IF NOT EXISTS trials (
      id                    TEXT PRIMARY KEY,
      nombre                TEXT NOT NULL,
      email                 TEXT NOT NULL,
      telefono              TEXT NOT NULL,
      clinica               TEXT,
      provincia             TEXT,
      acepta_privacidad     INTEGER NOT NULL DEFAULT 0,
      acepta_privacidad_en  TEXT,
      version_descargada    TEXT,
      ip                    TEXT,
      user_agent            TEXT,
      creadaEn              TEXT DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
      descargas             INTEGER NOT NULL DEFAULT 1,
      ultima_descarga       TEXT,
      notas_admin           TEXT
    );
    CREATE INDEX IF NOT EXISTS idx_trials_creada ON trials(creadaEn DESC);
    CREATE INDEX IF NOT EXISTS idx_trials_email  ON trials(email);

    -- ── T2: el trial deja de contarlo el PC ─────────────────────────────────
    --
    -- Hasta ahora la cuenta vivía en %APPDATA%\podosystem\trial.dat. Borrarlo daba otros
    -- 60 días, sin descifrar nada ni entender ningún formato. El riesgo real no era el
    -- pirata —ese encuentra la forma igual— sino la clínica que empieza de buena fe,
    -- descubre el truco y sigue trabajando gratis con todos sus pacientes dentro.
    --
    -- Aquí la fecha de fin se fija UNA vez, la primera que se ve esa huella, y no se
    -- vuelve a mover. La columna "dias" se guarda con la fila a propósito: si mañana el
    -- trial pasa a 90 días, los que ya empezaron conservan el suyo y no se alargan solos.
    -- ── Reasignar una licencia a otro equipo, sin llamar a nadie ──────────────
    --
    -- Cuando a un cliente se le muere el ordenador, su licencia sigue atada al hardwareId
    -- del PC muerto y /licencias/verificar responde 403 hardware_mismatch. Hasta el
    -- 04-09-2026 la unica salida era que alguien entrara al panel y lo reescribiera a mano.
    --
    -- Aqui viven los codigos de un solo uso que permiten hacerlo solo, con el correo
    -- registrado de la licencia (clienteEmail) como segundo factor.
    --
    -- El codigo se guarda HASHEADO, no en claro: quien consiga leer esta base no debe poder
    -- usar un codigo que esta en vuelo. Con acceso de ESCRITURA daria igual —podria cambiar
    -- el hardwareId directamente— pero contra una fuga de solo lectura si protege.
    CREATE TABLE IF NOT EXISTS reasignaciones (
      id            TEXT PRIMARY KEY,
      licenciaId    TEXT NOT NULL,
      codigoHash    TEXT NOT NULL,
      creadoEn      TEXT NOT NULL,
      expiraEn      TEXT NOT NULL,
      intentos      INTEGER NOT NULL DEFAULT 0,
      usadoEn       TEXT,
      hardwareAntes TEXT,
      hardwareNuevo TEXT,
      ip            TEXT
    );

    CREATE INDEX IF NOT EXISTS idx_reasignaciones_lic
      ON reasignaciones(licenciaId, creadoEn DESC);

    -- Verificación del correo de un trial al activar su web de citas (bloque 2 del
    -- estudio, decisión ③). Misma forma que la tabla reasignaciones a propósito: es la
    -- misma mecánica de código de seis dígitos, y las dos comparten el módulo
    -- src/lib/codigo-verificacion.js.
    --
    -- ⚠️ SIN ACENTOS GRAVES EN ESTE COMENTARIO. Todo el esquema vive dentro de un
    -- db.exec(...) con plantilla de texto, así que un acento grave aquí la cierra y el
    -- fichero deja de compilar: "SyntaxError: missing ) after argument list". Pasó al
    -- escribir este mismo bloque el 20-09-2026.
    --
    -- ⚠️ La verificación NO va al empezar el trial. Si al abrir el programa por primera vez
    -- hubiera que ir al correo a por un código, se perdería gente en el paso cero. Va al
    -- activar Citas Web, que es la función que se quiere enseñar: quien la pide está
    -- interesado de verdad, y ahí teclear seis dígitos no echa a nadie.
    CREATE TABLE IF NOT EXISTS trial_verificaciones (
      id            TEXT PRIMARY KEY,
      trialId       TEXT NOT NULL,
      hardwareId    TEXT NOT NULL,
      codigoHash    TEXT NOT NULL,
      creadoEn      TEXT NOT NULL,
      expiraEn      TEXT NOT NULL,
      intentos      INTEGER NOT NULL DEFAULT 0,
      usadoEn       TEXT,
      ip            TEXT
    );

    CREATE INDEX IF NOT EXISTS idx_trial_verif
      ON trial_verificaciones(trialId, creadoEn DESC);

    CREATE TABLE IF NOT EXISTS trial_instalaciones (
      hardwareId    TEXT PRIMARY KEY,
      inicio        TEXT NOT NULL,
      fin           TEXT NOT NULL,
      dias          INTEGER NOT NULL,
      trialId       TEXT,              -- → trials.id, si se pudo enlazar con la descarga
      version       TEXT,              -- última versión que se vio en ese equipo
      vistas        INTEGER NOT NULL DEFAULT 1,
      primeraVista  TEXT DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
      ultimaVista   TEXT,
      ip            TEXT,
      notas_admin   TEXT
    );
    CREATE INDEX IF NOT EXISTS idx_trial_inst_fin ON trial_instalaciones(fin DESC);

    -- Solicitudes de alta desde alta-relay.html
    CREATE TABLE IF NOT EXISTS solicitudes_alta (
      id                TEXT PRIMARY KEY,
      nombre_clinica    TEXT NOT NULL,
      profesional       TEXT NOT NULL,
      nif               TEXT,
      ciudad            TEXT,
      provincia         TEXT,
      telefono          TEXT NOT NULL,
      email             TEXT NOT NULL,
      web_citas         TEXT,
      mensaje           TEXT,
      podosystem_version TEXT,
      estado            TEXT NOT NULL DEFAULT 'pendiente',
      creadaEn          TEXT DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
      gestionadaEn      TEXT,
      notas_admin       TEXT
    );
    CREATE INDEX IF NOT EXISTS idx_solicitudes_alta_estado
      ON solicitudes_alta(estado, creadaEn DESC);

    -- v2.2+ — Multi-podólogo (Plan Red web)
    -- Lista pública de podólogos por clínica. id viene de PodoSystem (UUID),
    -- único dentro de cada clínica → PK compuesta (clinicaId, id).
    CREATE TABLE IF NOT EXISTS podologos_publicos (
      clinicaId          TEXT NOT NULL REFERENCES clinicas(id),
      id                 TEXT NOT NULL,
      nombre             TEXT NOT NULL,
      apellido           TEXT,
      color              TEXT NOT NULL DEFAULT '#1E3A5F',
      orden              INTEGER NOT NULL DEFAULT 0,
      descripcionPublica TEXT,
      horarioPublico     TEXT,         -- JSON o NULL (fallback a agenda_config.horario)
      -- Los servicios que ofrece ESTE podólogo. JSON o NULL para heredar los de la
      -- clínica, igual que el horario: un especialista puede no hacer lo mismo que sus
      -- compañeros. Nace en NULL, así que nadie nota nada hasta que se personalice.
      motivosPublicos    TEXT,
      visibleEnWeb       INTEGER NOT NULL DEFAULT 1,
      activo             INTEGER NOT NULL DEFAULT 1,
      updatedAt          TEXT DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
      PRIMARY KEY (clinicaId, id)
    );
    CREATE INDEX IF NOT EXISTS idx_podologos_publicos_visibles
      ON podologos_publicos(clinicaId, visibleEnWeb, activo, orden);

    -- v2.2+ — Citas ocupadas POR podólogo (permite varios podólogos en el mismo slot)
    -- Convive con citas_ocupadas (agregada, sin podologoId) para backwards-compat.
    -- INTEGER PK + UNIQUE compuesto → permite múltiples filas por (fecha, hora) con
    -- podologoId distinto, lo que es la semántica multi-podólogo.
    CREATE TABLE IF NOT EXISTS citas_podologo (
      id          INTEGER PRIMARY KEY AUTOINCREMENT,
      clinicaId   TEXT NOT NULL REFERENCES clinicas(id),
      fecha       TEXT NOT NULL,
      hora        TEXT NOT NULL,
      duracion    INTEGER NOT NULL DEFAULT 30,
      podologoId  TEXT NOT NULL,
      UNIQUE (clinicaId, fecha, hora, podologoId)
    );
    CREATE INDEX IF NOT EXISTS idx_citas_podologo_clinica_fecha
      ON citas_podologo(clinicaId, podologoId, fecha);
  `);

  // Migraciones incrementales (idempotentes: el catch ignora "column already exists")
  try { db.exec('ALTER TABLE agenda_snapshot ADD COLUMN horarioClinica TEXT'); } catch (_) {}
  // Los servicios que ofrece cada podólogo. NULL = hereda los de la clínica, igual que
  // `horarioPublico`. Sin esta línea, la columna solo existiría en bases nuevas y la de
  // producción se quedaría sin ella — que es como se rompe una migración en silencio.
  try { db.exec('ALTER TABLE podologos_publicos ADD COLUMN motivosPublicos TEXT'); } catch (_) {}
  try { db.exec('ALTER TABLE clinicas ADD COLUMN webUrl TEXT'); } catch (_) {}
  try { db.exec('ALTER TABLE clinicas ADD COLUMN netlifyId TEXT'); } catch (_) {}
  try { db.exec('ALTER TABLE clinicas ADD COLUMN logo BLOB'); } catch (_) {}
  // v1.5+ — LemonSqueezy y Plan Red
  try { db.exec("ALTER TABLE licencias ADD COLUMN fuente TEXT NOT NULL DEFAULT 'manual'"); } catch (_) {}
  try { db.exec('ALTER TABLE licencias ADD COLUMN suscripcionId TEXT'); } catch (_) {}
  try { db.exec('ALTER TABLE licencias ADD COLUMN max_podologos INTEGER NOT NULL DEFAULT 1'); } catch (_) {}
  try { db.exec('ALTER TABLE licencias ADD COLUMN plan_extra INTEGER NOT NULL DEFAULT 0'); } catch (_) {}
  // Pieza 5.0 — Plan determina las features del cliente (basico|clinica|red).
  // Default 'clinica' por ser la mayoría de licencias actuales en BD.
  try { db.exec("ALTER TABLE licencias ADD COLUMN plan TEXT NOT NULL DEFAULT 'clinica'"); } catch (_) {}

  // 27-08-2026 — Vista de flota. Hasta ahora el relay no sabía qué versión corría cada
  // instalación: el PC mandaba licenseKey, hardwareId e instanceId, y nada más. Eso hizo que
  // la clínica estuviera un día entera sin instalar la 3.5.0 y la única forma de enterarse
  // fuera que Francisco lo notara.
  //
  // Con estas dos columnas, un cliente atascado en una versión vieja se ve ANTES de que
  // llame. Es el antídoto contra el fallo silencioso, aplicado al conjunto.
  try { db.exec('ALTER TABLE licencias ADD COLUMN version_instalada TEXT'); } catch (_) {}
  try { db.exec('ALTER TABLE licencias ADD COLUMN version_vista_en TEXT'); } catch (_) {}
  // v1.9.1+ — Código de activación de un solo uso para citas web
  try { db.exec('ALTER TABLE clinicas ADD COLUMN activation_code TEXT'); } catch (_) {}
  try { db.exec('ALTER TABLE clinicas ADD COLUMN activation_code_used INTEGER DEFAULT 0'); } catch (_) {}
  // v2.0+ — Referencia a la clínica creada al aprobar solicitud de alta
  try { db.exec('ALTER TABLE solicitudes_alta ADD COLUMN clinicaId TEXT'); } catch (_) {}
  // Sub-pieza 8.20 — El paciente anula su cita desde el enlace del WhatsApp.
  // El token NO es el id de la reserva: `res_xxxxxxxxxx` no es secreto ni está
  // pensado para serlo, y con un id adivinable cualquiera podría anular citas
  // ajenas probando combinaciones. Se guarda SOLO el hash: si alguien se llevara
  // esta base, no podría anular nada. El token en claro vive en el PC de la clínica,
  // que es quien tiene que poder reconstruir el enlace para reenviarlo.
  try { db.exec('ALTER TABLE reservas ADD COLUMN tokenHash TEXT'); } catch (_) {}
  // El token en claro SÍ se guarda, pero solo hasta que el PC lo recoge: el enlace
  // lo construye el PC (el WhatsApp lo envía una persona, quizá horas después), y
  // de un hash no se puede reconstruir. En cuanto el PC marca la reserva como
  // sincronizada se borra esta columna y queda solo el hash. Si el PC lo pierde,
  // se regenera desde `/reservas/:id/regenerar-token` (autenticado).
  try { db.exec('ALTER TABLE reservas ADD COLUMN tokenPlano TEXT'); } catch (_) {}
  try { db.exec('ALTER TABLE reservas ADD COLUMN tokenUsadoEn TEXT'); } catch (_) {}
  try { db.exec('ALTER TABLE reservas ADD COLUMN canceladaEn TEXT'); } catch (_) {}
  try { db.exec('ALTER TABLE reservas ADD COLUMN canceladaPor TEXT'); } catch (_) {}
  try { db.exec('ALTER TABLE reservas ADD COLUMN motivoCancelacion TEXT'); } catch (_) {}
  // Intento de anular fuera de plazo. No anula nada, pero se guarda: aunque el
  // paciente no llegue a llamar, la clínica sabe que probablemente no viene. Es
  // información que hoy no existe en ninguna parte.
  try { db.exec('ALTER TABLE reservas ADD COLUMN intentoAnularEn TEXT'); } catch (_) {}
  try { db.exec('ALTER TABLE reservas ADD COLUMN intentoAnularNota TEXT'); } catch (_) {}
  try { db.exec('CREATE INDEX IF NOT EXISTS idx_reservas_token ON reservas(tokenHash)'); } catch (_) {}

  // Lista de espera, Fase 2 (25-10-2026) — ver src/lib/oferta_hueco.js.
  // La franja que eligió quien se apuntó a la lista al reservar por la web ('manana'|'tarde'|'dia').
  try { db.exec('ALTER TABLE reservas ADD COLUMN listaEsperaFranja TEXT'); } catch (_) {}
  // Las ofertas «La quiero». Los dos índices únicos parciales son la garantía de fondo: aunque
  // el código fallara, la base no admite dos ofertas abiertas ni dos aceptadas para el mismo hueco.
  db.exec(`
    CREATE TABLE IF NOT EXISTS ofertas_hueco (
      id              TEXT PRIMARY KEY,
      clinicaId       TEXT NOT NULL,
      huecoCitaId     TEXT NOT NULL,
      fecha           TEXT NOT NULL,
      hora            TEXT NOT NULL,
      duracion        INTEGER NOT NULL DEFAULT 30,
      podologoId      TEXT,
      candidatoCitaId TEXT NOT NULL,
      nombrePila      TEXT NOT NULL,
      citaActualFecha TEXT NOT NULL,
      citaActualHora  TEXT NOT NULL,
      tokenHash       TEXT NOT NULL,
      venceEn         TEXT NOT NULL,
      estado          TEXT NOT NULL DEFAULT 'abierta',
      respondidaEn    TEXT,
      aplicadaEn      TEXT,
      creadaEn        TEXT DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now'))
    );
    CREATE UNIQUE INDEX IF NOT EXISTS uq_oferta_abierta  ON ofertas_hueco(clinicaId, huecoCitaId) WHERE estado = 'abierta';
    CREATE UNIQUE INDEX IF NOT EXISTS uq_oferta_aceptada ON ofertas_hueco(clinicaId, huecoCitaId) WHERE estado = 'aceptada';
    CREATE INDEX IF NOT EXISTS idx_oferta_token ON ofertas_hueco(tokenHash);
  `);

  // v2.1+ — Datos de contacto de la clínica (necesarios para deploy Netlify diferido)
  try { db.exec('ALTER TABLE clinicas ADD COLUMN telefono TEXT'); } catch (_) {}
  try { db.exec('ALTER TABLE clinicas ADD COLUMN ciudad TEXT'); } catch (_) {}
  try { db.exec('ALTER TABLE clinicas ADD COLUMN provincia TEXT'); } catch (_) {}
  try { db.exec('ALTER TABLE clinicas ADD COLUMN direccion TEXT'); } catch (_) {}
  try { db.exec('ALTER TABLE clinicas ADD COLUMN email TEXT'); } catch (_) {}
  try { db.exec('ALTER TABLE clinicas ADD COLUMN profesional TEXT'); } catch (_) {}

  // ── Bloque 2 del trial: correo verificado y clínica creada sola ─────────────
  //
  // `trials.clinicaId` es además el CERROJO DE IDEMPOTENCIA: si ya tiene valor, verificar otra
  // vez devuelve la clínica que hay en lugar de crear una segunda. Lo pide el plan de pruebas
  // del estudio con estas palabras: «que dos verificaciones del mismo correo no creen dos
  // clínicas».
  try { db.exec('ALTER TABLE trials ADD COLUMN email_verificado_en TEXT'); } catch (_) {}
  try { db.exec('ALTER TABLE trials ADD COLUMN clinicaId TEXT'); } catch (_) {}
  // Seguimiento comercial de quien prueba (16-10-2026): sin contactar / contactado / interesado /
  // no le interesa, cuándo se tocó por última vez. Las notas van en `notas_admin`, que ya existía.
  try { db.exec('ALTER TABLE trials ADD COLUMN seguimiento TEXT'); } catch (_) {}
  try { db.exec('ALTER TABLE trials ADD COLUMN seguimiento_en TEXT'); } catch (_) {}

  // De dónde salió cada clínica. La decisión ③ pedía que el alta automática fuera «visible en
  // el panel como nueva, para llevar control y poder borrar clientes falsos»: sin esta columna
  // una clínica creada por un trial sería indistinguible de una de pago, y no habría forma de
  // limpiar las inventadas. Por defecto 'manual' para no reescribir las que ya existen.
  try { db.exec("ALTER TABLE clinicas ADD COLUMN fuente TEXT DEFAULT 'manual'"); } catch (_) {}
  // La clínica tiene web propia y su página de citas, servida por el relay a través de su Netlify,
  // lleva SU menú y SUS estilos (04-10-2026). Ver routes/citas-web.js.
  try { db.exec('ALTER TABLE clinicas ADD COLUMN menuWeb INTEGER DEFAULT 0'); } catch (_) {}
  // Móvil para los botones de WhatsApp de la página de citas: el teléfono de la clínica suele
  // ser un fijo, y con él el botón no llevaba a ningún WhatsApp (04-10-2026).
  try { db.exec('ALTER TABLE clinicas ADD COLUMN whatsapp TEXT'); } catch (_) {}

  // v2.2+ — Multi-podólogo (Plan Red web)
  try { db.exec('ALTER TABLE reservas ADD COLUMN podologoId TEXT'); } catch (_) {}

  // 8.20 bloque D — Vetos de reserva online.
  //
  // Solo huellas: sha256(telefono|nombre) recortado. El relay NUNCA ve el nombre ni
  // el teléfono del paciente vetado — las 5.458 fichas viven solo en el PC y subirlas
  // aquí para poder vetarlas empeoraría la privacidad a cambio de muy poco.
  //
  // La huella lleva teléfono Y nombre a propósito: 364 teléfonos de la base real los
  // comparten varias fichas (hasta seis en un fijo familiar), y vetar el número a
  // secas dejaría sin reservar a media familia por lo que hizo una. Ver veto_web.js.
  db.exec(`
    CREATE TABLE IF NOT EXISTS vetos_web (
      clinicaId  TEXT NOT NULL REFERENCES clinicas(id) ON DELETE CASCADE,
      huella     TEXT NOT NULL,
      creadoEn   TEXT DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
      PRIMARY KEY (clinicaId, huella)
    );
  `);

  // Pieza 6.0 — Recordatorios cloud (push notifications a APK fuera de red local PC).
  // Tres tablas: tokens registrados por la APK, configuracion sincronizada del PC,
  // log de envios para idempotencia diaria.
  db.exec(`
    CREATE TABLE IF NOT EXISTS expo_push_tokens (
      id             TEXT PRIMARY KEY,
      clinicaId      TEXT NOT NULL REFERENCES clinicas(id) ON DELETE CASCADE,
      expoPushToken  TEXT NOT NULL,
      platform       TEXT,
      deviceInfo     TEXT,
      registeredAt   TEXT DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
      lastUsedAt     TEXT
    );
    CREATE UNIQUE INDEX IF NOT EXISTS idx_expo_push_tokens_unique
      ON expo_push_tokens(clinicaId, expoPushToken);

    CREATE TABLE IF NOT EXISTS recordatorios_config (
      clinicaId        TEXT PRIMARY KEY REFERENCES clinicas(id) ON DELETE CASCADE,
      diasAntelacion   INTEGER NOT NULL DEFAULT 1,
      recordarMismoDia INTEGER NOT NULL DEFAULT 1,
      reglaViernes     INTEGER NOT NULL DEFAULT 1,
      horaEnvio        INTEGER NOT NULL DEFAULT 20,
      zonaHoraria      TEXT NOT NULL DEFAULT 'Europe/Madrid',
      updatedAt        TEXT DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now'))
    );

    CREATE TABLE IF NOT EXISTS recordatorios_sent_log (
      id              TEXT PRIMARY KEY,
      clinicaId       TEXT NOT NULL REFERENCES clinicas(id) ON DELETE CASCADE,
      fechaObjetivo   TEXT NOT NULL,
      count           INTEGER NOT NULL,
      citasIds        TEXT,
      sentAt          TEXT DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now'))
    );
    CREATE INDEX IF NOT EXISTS idx_recordatorios_sent_log_idem
      ON recordatorios_sent_log(clinicaId, fechaObjetivo);

    CREATE TABLE IF NOT EXISTS recordatorios_sent_marks (
      clinicaId TEXT NOT NULL,
      citaId    TEXT NOT NULL,
      markedAt  TEXT DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
      PRIMARY KEY (clinicaId, citaId)
    );

    -- Pieza 8.2 — Idempotencia de webhooks Stripe.
    -- Stripe reintenta hasta 3 dias si el endpoint no responde 2xx.
    -- Cada evento tiene event.id unico — usamos esa propiedad para skip.
    -- Cada acceso al panel de administracion (30-09-2026): cuando, que ruta, desde que IP y si se
    -- acepto. Nunca el token. Se purga a los 90 dias (lib/limpieza-clinicas.js).
    CREATE TABLE IF NOT EXISTS admin_accesos (
      id        INTEGER PRIMARY KEY AUTOINCREMENT,
      fecha     TEXT NOT NULL,
      metodo    TEXT,
      ruta      TEXT,
      ip        TEXT,
      aceptado  INTEGER NOT NULL
    );

    -- Doble autenticacion del panel (16-10-2026, lib/admin-2fa.js). Una sola fila: el secreto de
    -- Google Authenticator, el pendiente mientras se escanea el QR, y el ultimo codigo usado para
    -- que el mismo no valga dos veces.
    CREATE TABLE IF NOT EXISTS admin_2fa (
      id               INTEGER PRIMARY KEY CHECK (id = 1),
      secreto          TEXT,
      pendiente        TEXT,
      activado_en      TEXT,
      ultimo_contador  INTEGER NOT NULL DEFAULT 0
    );
    -- Sesiones de 12 h tras contraseña + codigo. Solo la huella SHA-256 del token, nunca el token.
    CREATE TABLE IF NOT EXISTS admin_sesiones (
      huella  TEXT PRIMARY KEY,
      creada  TEXT NOT NULL,
      expira  TEXT NOT NULL,
      ip      TEXT
    );

    CREATE TABLE IF NOT EXISTS webhooks_stripe_log (
      eventId     TEXT PRIMARY KEY,
      type        TEXT NOT NULL,
      processedAt TEXT NOT NULL,
      payload     TEXT
    );
  `);

  // Varias consultas (11-12-2026) — consultas del mismo podólogo en sitios distintos.
  //
  // Cada consulta sigue siendo una clínica con su PC y SUS pacientes; el grupo solo las
  // junta para verse los huecos y darse citas. Lo que una consulta manda a otra (nombre y
  // teléfono de la cita) va cifrado con una clave que solo tienen los PC del grupo: aquí
  // se guarda el texto cifrado y nada más. Ver routes/grupos.js y docs/idea_varias_sedes.md.
  //
  // Las tres tablas tienen columna `clinicaId` a propósito: limpieza-clinicas.js borra
  // de toda tabla que la tenga, así que una clínica dada de baja sale sola de su grupo.
  db.exec(`
    CREATE TABLE IF NOT EXISTS grupos (
      id        TEXT PRIMARY KEY,
      creadoEn  TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now'))
    );
    CREATE TABLE IF NOT EXISTS grupo_miembros (
      clinicaId TEXT PRIMARY KEY,          -- una consulta, como mucho en un grupo
      grupoId   TEXT NOT NULL,
      unidaEn   TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now'))
    );
    CREATE INDEX IF NOT EXISTS idx_grupo_miembros_grupo ON grupo_miembros(grupoId);
    CREATE TABLE IF NOT EXISTS grupo_invitaciones (
      id            TEXT PRIMARY KEY,      -- la parte del código que SÍ viaja al relay
      grupoId       TEXT NOT NULL,
      clinicaId     TEXT NOT NULL,         -- quién invitó
      claveEnvuelta TEXT NOT NULL,         -- la clave del grupo cifrada con el secreto del código
      pruebaHash    TEXT NOT NULL,         -- sha256 de la prueba que demuestra tener el secreto
      expiraEn      TEXT NOT NULL,
      usadaEn       TEXT,
      usadaPor      TEXT,
      intentos      INTEGER NOT NULL DEFAULT 0
    );
  `);
  // Agenda única por persona (13-12-2026, decidido con Francisco): «la agenda es de la persona,
  // no del local». Un podólogo que trabaja en dos consultas tiene un perfil en cada PC (ids
  // distintos); aquí se dice que son la misma persona y cómo se reparte la semana entre las
  // consultas, por días y por mañana o tarde. Lo que una consulta ve de las citas de la otra
  // (nombre, teléfono, hora) llega CIFRADO con la clave del grupo: aquí solo texto ilegible.
  db.exec(`
    CREATE TABLE IF NOT EXISTS grupo_personas (
      id        TEXT PRIMARY KEY,
      grupoId   TEXT NOT NULL,
      reparto   TEXT,                      -- {"1":{"m":clinicaId,"t":clinicaId},…}; NULL = sin reparto
      creadaEn  TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now'))
    );
    CREATE TABLE IF NOT EXISTS grupo_personas_perfiles (
      clinicaId   TEXT NOT NULL,
      podologoId  TEXT NOT NULL DEFAULT '', -- '' = la consulta sin Plan Red (su único profesional)
      personaId   TEXT NOT NULL,
      grupoId     TEXT NOT NULL,
      PRIMARY KEY (clinicaId, podologoId)
    );
    CREATE TABLE IF NOT EXISTS grupo_agendas (
      clinicaId     TEXT PRIMARY KEY,
      grupoId       TEXT NOT NULL,
      cifrado       TEXT NOT NULL,
      actualizadaEn TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS grupo_ordenes (
      id             TEXT PRIMARY KEY,
      grupoId        TEXT NOT NULL,
      clinicaId      TEXT NOT NULL,        -- la consulta que tiene la cita y la tiene que anular
      desdeClinicaId TEXT NOT NULL,
      tipo           TEXT NOT NULL,        -- 'anular'
      citaId         TEXT NOT NULL,
      cifrado        TEXT,                 -- motivo y quién, cifrados
      creadaEn       TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
      hechaEn        TEXT,
      resultado      TEXT
    );
    CREATE INDEX IF NOT EXISTS idx_grupo_ordenes_destino ON grupo_ordenes(clinicaId, hechaEn);
    -- Paso 3 (13-12-2026): datos cifrados por consulta y tipo (la facturación de cada trimestre).
    CREATE TABLE IF NOT EXISTS grupo_datos (
      clinicaId     TEXT NOT NULL,
      tipo          TEXT NOT NULL,         -- 'facturacion-2026-T4'
      grupoId       TEXT NOT NULL,
      cifrado       TEXT NOT NULL,
      actualizadaEn TEXT NOT NULL,
      PRIMARY KEY (clinicaId, tipo)
    );
    -- Paso 4 (13-12-2026): la ficha que una consulta manda a otra que se la ha pedido. Una vez.
    CREATE TABLE IF NOT EXISTS grupo_envios (
      id          TEXT PRIMARY KEY,
      grupoId     TEXT NOT NULL,
      para        TEXT NOT NULL,           -- la consulta que la pidió
      desde       TEXT NOT NULL,
      ordenId     TEXT NOT NULL,
      cifrado     TEXT NOT NULL,           -- '' una vez recogida
      creadaEn    TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
      recogidaEn  TEXT
    );
    CREATE INDEX IF NOT EXISTS idx_grupo_envios_para ON grupo_envios(para, recogidaEn);
  `);
  try { db.exec("ALTER TABLE reservas ADD COLUMN origen TEXT"); } catch (_) {}
  // Fase 2 de varias consultas (13-12-2026): la configuración de la consulta que invita, cifrada con
  // la clave del grupo, para que la consulta nueva arranque con ella. Se borra al usarse o al caducar.
  try { db.exec('ALTER TABLE grupo_invitaciones ADD COLUMN paquete TEXT'); } catch (_) {}
  // Código de una SEDE creada desde otra consulta (opción A, 13-12-2026): el alta usa esa clínica.
  try { db.exec('ALTER TABLE grupo_invitaciones ADD COLUMN paraClinicaId TEXT'); } catch (_) {}
  try { db.exec('ALTER TABLE reservas ADD COLUMN desdeClinicaId TEXT'); } catch (_) {}
  try { db.exec('ALTER TABLE reservas ADD COLUMN cifrado TEXT'); } catch (_) {}

  // Pieza 5.0 (datafix automatico) — extraer plan del campo notas para
  // licencias legacy (LemonSqueezy) que tenian "<plan> | Colegiado: NNNN".
  // Idempotente: solo actualiza filas donde plan != primer token de notas.
  // Licencias con notas vacias o irregulares quedan en default 'clinica'.
  migrateLicenciasPlan(db, { silencioso: true });

  return db;
}

/**
 * Pieza 5.0 — Datafix licencias existentes: extraer plan del campo notas.
 *
 * Idempotente: re-ejecucion no toca filas ya correctas. Seguro de invocar
 * en cada arranque del servidor (lo hace applyMigrations).
 *
 * Tambien expuesto en scripts/migrate-licencias-plan.js para ejecucion CLI.
 *
 * @param {Database} db        — instancia better-sqlite3 abierta
 * @param {object}   opts
 * @param {boolean}  opts.silencioso — true en arranque server (sin logs)
 * @returns {{actualizadas:number, saltadas:number, yaCorrectas:number}}
 */
function migrateLicenciasPlan(db, opts = {}) {
  const PLANES_VALIDOS = ['basico', 'clinica', 'red'];
  const log = opts.silencioso ? () => {} : (msg) => console.log(msg);

  // Verificar columna plan existe (defensivo, deberia tras ALTER previo)
  const cols = db.prepare("PRAGMA table_info(licencias)").all();
  if (!cols.some(c => c.name === 'plan')) return { actualizadas: 0, saltadas: 0, yaCorrectas: 0 };

  const updateStmt = db.prepare('UPDATE licencias SET plan = ? WHERE id = ?');
  const licencias  = db.prepare('SELECT id, licenseKey, clienteNombre, notas, plan FROM licencias').all();

  let actualizadas = 0, saltadas = 0, yaCorrectas = 0;
  const tx = db.transaction(() => {
    for (const lic of licencias) {
      const primeraToken = String(lic.notas || '').split('|')[0].trim().toLowerCase();
      if (!PLANES_VALIDOS.includes(primeraToken)) { saltadas++; continue; }
      if (lic.plan === primeraToken)               { yaCorrectas++; continue; }
      updateStmt.run(primeraToken, lic.id);
      actualizadas++;
      log(`[migrate-licencias-plan]  ✓ ${lic.licenseKey} (${lic.clienteNombre}): plan="${lic.plan}" → "${primeraToken}"`);
    }
  });
  tx();

  if (!opts.silencioso) {
    log(`[migrate-licencias-plan] Hecho. Actualizadas: ${actualizadas} | Ya correctas: ${yaCorrectas} | Saltadas: ${saltadas}`);
  } else if (actualizadas > 0) {
    // En modo silencioso, solo logear si hubo cambios (no spamear arranque normal)
    console.log(`[migrate-licencias-plan] Datafix automatico: ${actualizadas} licencias actualizadas desde notas.`);
  }

  return { actualizadas, saltadas, yaCorrectas };
}

/** Genera un ID corto tipo nanoid sin dependencias ESM */
function genId(len = 12) {
  return crypto.randomBytes(len).toString('base64url').slice(0, len);
}

/** Genera un apiKey de 64 hex chars (256 bits) */
function genApiKey() {
  return crypto.randomBytes(32).toString('hex');
}

/** Genera código de activación: 4 letras del nombre + guion + 4 dígitos. Ej: MERI-4829 */
function genActivationCode(nombre) {
  const prefix = (nombre || 'PODE').replace(/[^a-zA-Z]/g, '').toUpperCase().slice(0, 4).padEnd(4, 'X');
  const num = String(Math.floor(1000 + Math.random() * 9000));
  return `${prefix}-${num}`;
}

module.exports = { initDB, genId, genApiKey, genActivationCode, migrateLicenciasPlan };
