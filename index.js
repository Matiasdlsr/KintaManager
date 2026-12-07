const {
  default: makeWASocket,
  useMultiFileAuthState,
  DisconnectReason,
  fetchLatestBaileysVersion,
} = require('@whiskeysockets/baileys');
const { google } = require('googleapis');
const qrcode = require('qrcode-terminal');
const pino = require('pino');
const fs = require('fs');
const path = require('path');

const VISITAS_PATH = path.join(__dirname, 'visitas.json');
let activeSock = null;

// ============================================================================
// CONFIGURACIÓN PRINCIPAL (Completar con tus datos)
// ============================================================================
const CONFIG = {
  // ID del Google Sheet "Calendario" (el que tiene las pestañas Septiembre..Marzo)
  CALENDARIO_SPREADSHEET_ID: '1Ka_pm5_PiridHTczNQ9wEZNWfLU-8T7JIuFuJLT4DXI',

  // ID del Google Sheet "Hoja de detalles"
  DETALLES_SPREADSHEET_ID: '1ZCj-_RfQG-IFv55mftnGRVBQBctHHFDvZ9ydNd4NQrw',

  // Nombre exacto de la pestaña dentro del archivo "Hoja de detalles"
  SHEET_DETALLES: '2026/2027',

  // ID del grupo de WhatsApp (ej: '120363012345678901@g.us')
  TARGET_GROUP_JID: '120363432949217266@g.us',

  // Ruta al archivo de credenciales de Google Service Account
  CREDENTIALS_PATH: './credentials.json',

  // Colores pastel exactos de tu planilla (RGB normalizado de 0 a 1)
  COLOR_VERDE: { red: 0.714, green: 0.843, blue: 0.659 }, // #B6D7A8 (Disponible)
  COLOR_ROJO: { red: 0.918, green: 0.600, blue: 0.600 },  // #EA9999 (Ocupado)
};

const MESES_PESTANA = [
  'Enero', 'Febrero', 'Marzo', 'Abril', 'Mayo', 'Junio',
  'Julio', 'Agosto', 'Septiembre', 'Octubre', 'Noviembre', 'Diciembre',
];

// ============================================================================
// UTILIDADES DE FECHAS, TEXTO Y MONEDA
// ============================================================================

function normalizeText(str) {
  return String(str || '')
    .toLowerCase()
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .trim();
}

function parseDateInput(raw) {
  if (!raw) return null;
  const match = raw.trim().match(/^(\d{1,2})[\/\-](\d{1,2})[\/\-](\d{2,4})$/);
  if (!match) return null;

  const day = parseInt(match[1], 10);
  const month = parseInt(match[2], 10);
  let year = parseInt(match[3], 10);
  if (year < 100) year += 2000;

  if (month < 1 || month > 12 || day < 1 || day > 31) return null;

  const testDate = new Date(year, month - 1, day);
  if (
    testDate.getFullYear() !== year ||
    testDate.getMonth() !== month - 1 ||
    testDate.getDate() !== day
  ) {
    return null;
  }

  const dd = String(day).padStart(2, '0');
  const mm = String(month).padStart(2, '0');
  return {
    day,
    month,
    year,
    normalized: `${dd}/${mm}/${year}`,
  };
}

function normalizeSheetDate(cellValue) {
  if (!cellValue) return '';
  const str = String(cellValue).trim();

  const dmy = parseDateInput(str);
  if (dmy) return dmy.normalized;

  const iso = str.match(/^(\d{4})-(\d{1,2})-(\d{1,2})/);
  if (iso) {
    return `${iso[3].padStart(2, '0')}/${iso[2].padStart(2, '0')}/${iso[1]}`;
  }

  return str;
}

function parseMoney(raw) {
  if (raw === undefined || raw === null) return NaN;
  let cleaned = String(raw).replace(/[$\s]/g, '');
  if (!cleaned) return NaN;

  if (cleaned.includes(',')) {
    cleaned = cleaned.replace(/\./g, '').replace(',', '.');
  } else {
    const parts = cleaned.split('.');
    if (parts.length > 1 && parts[parts.length - 1].length === 3) {
      cleaned = cleaned.replace(/\./g, '');
    }
  }

  const num = Number(cleaned);
  return Number.isFinite(num) && num >= 0 ? num : NaN;
}

function formatMoney(amount) {
  return '$' + Number(amount || 0).toLocaleString('es-AR');
}
function parseTimeInput(raw) {
  if (!raw) return null;
  const cleaned = raw.trim().replace(/hs?$/i, '').trim();
  const match = cleaned.match(/^(\d{1,2})[:\.](\d{2})$/);
  if (!match) return null;

  const hour = parseInt(match[1], 10);
  const minute = parseInt(match[2], 10);
  if (hour < 0 || hour > 23 || minute < 0 || minute > 59) return null;

  return {
    hour,
    minute,
    normalized: `${String(hour).padStart(2, '0')}:${String(minute).padStart(2, '0')}`,
  };
}

function loadVisitas() {
  try {
    if (!fs.existsSync(VISITAS_PATH)) return [];
    const data = fs.readFileSync(VISITAS_PATH, 'utf8').trim();
    if (!data) return [];
    return JSON.parse(data);
  } catch (err) {
    console.error('❌ Error leyendo visitas.json:', err);
    return [];
  }
}

function saveVisitas(visitas) {
  fs.writeFileSync(VISITAS_PATH, JSON.stringify(visitas, null, 2), 'utf8');
}

async function checkAndSendReminders() {
  if (!activeSock || !CONFIG.TARGET_GROUP_JID) return;

  const visitas = loadVisitas();
  if (visitas.length === 0) return;

  const now = Date.now();
  let updated = false;

  // Limpia visitas que ya pasaron hace más de 24 horas
  const vigentes = visitas.filter((v) => now - v.visitTimestamp < 24 * 60 * 60 * 1000);
  if (vigentes.length !== visitas.length) updated = true;

  for (const visita of vigentes) {
    if (!visita.notified && now >= visita.reminderTimestamp) {
      let msg =
        `⏰ *RECORDATORIO DE VISITA (Mañana)*\n` +
        `📅 Fecha: *${visita.fecha}*\n` +
        `🕒 Horario: *${visita.hora} hs*`;

      if (visita.detalle) {
        msg += `\n👤 Detalle: *${visita.detalle}*`;
      }

      try {
        await activeSock.sendMessage(CONFIG.TARGET_GROUP_JID, { text: msg });
        visita.notified = true;
        updated = true;
      } catch (err) {
        console.error('❌ Error enviando recordatorio de visita:', err);
      }
    }
  }

  if (updated) {
    saveVisitas(vigentes);
  }
}
// ============================================================================
// INTEGRACIÓN CON GOOGLE SHEETS API
// ============================================================================

async function getSheetsClient() {
  const auth = new google.auth.GoogleAuth({
    keyFile: CONFIG.CREDENTIALS_PATH,
    scopes: ['https://www.googleapis.com/auth/spreadsheets'],
  });
  return google.sheets({ version: 'v4', auth });
}

/**
 * Busca la fila de la fecha en el archivo "Hoja de detalles".
 * Columnas: A=Fecha | B=Nombre | C=Comentario | D=Precio total | E=Seña | F=Resto
 */
async function findDetalleRow(sheets, dateObj) {
  const res = await sheets.spreadsheets.values.get({
    spreadsheetId: CONFIG.DETALLES_SPREADSHEET_ID,
    range: `'${CONFIG.SHEET_DETALLES}'!A:F`,
  });

  const rows = res.data.values || [];
  for (let i = 0; i < rows.length; i++) {
    const rowDate = normalizeSheetDate(rows[i][0]);
    if (rowDate === dateObj.normalized) {
      return {
        rowNumber: i + 1,
        fecha: rows[i][0] || dateObj.normalized,
        nombre: (rows[i][1] || '').trim(),
        comentario: (rows[i][2] || '').trim(),
        precioTotal: rows[i][3] || '',
        sena: rows[i][4] || '',
        resto: rows[i][5] || '',
      };
    }
  }
  return null;
}

/**
 * Entra a la pestaña del mes (ej: "Septiembre", "Enero") y busca el día
 * dentro de la grilla C4:I9 (columnas DOMINGO a SABADO).
 */
async function findCalendarCell(sheets, dateObj) {
  const targetMonthNorm = normalizeText(MESES_PESTANA[dateObj.month - 1]);

  // 1. Obtener lista de pestañas para encontrar el nombre exacto (sin importar mayúsculas)
  const meta = await sheets.spreadsheets.get({
    spreadsheetId: CONFIG.CALENDARIO_SPREADSHEET_ID,
    includeGridData: false,
  });

  const matchingSheet = (meta.data.sheets || []).find(
    (s) => normalizeText(s.properties?.title) === targetMonthNorm
  );

  if (!matchingSheet) {
    return null;
  }

  const sheetTitle = matchingSheet.properties.title;
  const sheetId = matchingSheet.properties.sheetId;

  // 2. Leer únicamente el rango de la grilla del calendario (C4:I9) con sus formatos/colores
  const gridRes = await sheets.spreadsheets.get({
    spreadsheetId: CONFIG.CALENDARIO_SPREADSHEET_ID,
    ranges: [`'${sheetTitle}'!C4:I9`],
    includeGridData: true,
  });

  const gridData = gridRes.data.sheets?.[0]?.data?.[0];
  const rowData = gridData?.rowData || [];
  const startRow = gridData?.startRow ?? 3; // Fila 4 (índice 3)
  const startCol = gridData?.startColumn ?? 2; // Columna C (índice 2)

  for (let r = 0; r < rowData.length; r++) {
    const cells = rowData[r].values || [];
    for (let c = 0; c < cells.length; c++) {
      const val = String(cells[c].formattedValue || '').trim();
      if (/^\d{1,2}$/.test(val) && parseInt(val, 10) === dateObj.day) {
        const bg =
          cells[c].effectiveFormat?.backgroundColor ||
          cells[c].userEnteredFormat?.backgroundColor ||
          {};
        const red = bg.red ?? 1;
        const green = bg.green ?? 1;

        // Detecta tonos rojos/salmón (R domina sobre G) y verdes (G domina sobre R)
        const isRed = red > green + 0.12;
        const isGreen = green > red + 0.12;

        return {
          sheetId,
          sheetTitle,
          rowIndex: startRow + r,
          colIndex: startCol + c,
          isRed,
          isGreen,
        };
      }
    }
  }

  return null;
}

/**
 * Cambia el color de relleno de la celda del día en el archivo "Calendario".
 */
async function paintCalendarCell(sheets, sheetId, rowIndex, colIndex, colorRgb) {
  await sheets.spreadsheets.batchUpdate({
    spreadsheetId: CONFIG.CALENDARIO_SPREADSHEET_ID,
    requestBody: {
      requests: [
        {
          repeatCell: {
            range: {
              sheetId,
              startRowIndex: rowIndex,
              endRowIndex: rowIndex + 1,
              startColumnIndex: colIndex,
              endColumnIndex: colIndex + 1,
            },
            cell: {
              userEnteredFormat: {
                backgroundColor: colorRgb,
              },
            },
            fields: 'userEnteredFormat.backgroundColor',
          },
        },
      ],
    },
  });
}

// ============================================================================
// LÓGICA DE COMANDOS (reservar / cancelar / consulta)
// ============================================================================

const FORMATOS = {
  reservar:
    'reservar\n' +
    'Nombre\n' +
    'DD/MM/AAAA\n' +
    'Monto total\n' +
    'Seña\n' +
    'Comentario _(opcional)_\n\n' +
    '_Ejemplo:_\n' +
    'reservar\n' +
    'Juan Pérez\n' +
    '15/01/2027\n' +
    '250000\n' +
    '80000\n' +
    'Cumpleaños',
  cancelar:
    'cancelar DD/MM/AAAA\n' +
    '_Ejemplo:_ `cancelar 15/01/2027`',
  consulta:
    'consulta DD/MM/AAAA\n' +
    '_Ejemplo:_ `consulta 15/01/2027`',
  comandos:
    'comandos',
  visita:
    'visita DD/MM/AAAA HH:MM Detalle _(opcional)_\n' +
    '_Ejemplo:_ `visita 15/01/2027 16:30 Juan Pérez`',
};

function formatError(comando, motivo = '') {
  const detalle = motivo ? ` (${motivo})` : '';
  return `⚠️ Error${detalle}.\nEl formato de *"${comando}"* es:\n\n${FORMATOS[comando]}`;
}

async function handleReservar(lines) {
  if (lines.length < 5) {
    return formatError('reservar', 'faltan datos o no están separados por renglón');
  }

  const nombre = lines[1].trim();
  const dateObj = parseDateInput(lines[2]);
  const montoTotal = parseMoney(lines[3]);
  const sena = parseMoney(lines[4]);
  const comentario = lines.slice(5).join(' ').trim();

  if (!nombre) return formatError('reservar', 'falta el nombre');
  if (!dateObj) return formatError('reservar', 'fecha inválida');
  if (Number.isNaN(montoTotal)) return formatError('reservar', 'monto total inválido');
  if (Number.isNaN(sena)) return formatError('reservar', 'seña inválida');
  if (sena > montoTotal) return '⚠️ La *Seña* no puede ser mayor al *Monto total*.';

  const sheets = await getSheetsClient();
  const [detalle, calCell] = await Promise.all([
    findDetalleRow(sheets, dateObj),
    findCalendarCell(sheets, dateObj),
  ]);

  if (!detalle) {
    return `⚠️ La fecha *${dateObj.normalized}* no figura en "${CONFIG.SHEET_DETALLES}".`;
  }
  if (!calCell) {
    const mesNombre = MESES_PESTANA[dateObj.month - 1];
    return `⚠️ No se encontró el día *${dateObj.day}* en la pestaña *${mesNombre}* del calendario.`;
  }

  if (calCell.isRed || detalle.nombre) {
    const quien = detalle.nombre ? ` a nombre de *${detalle.nombre}*` : '';
    return `🔴 El día *${dateObj.normalized}* ya figura *Ocupado*${quien}. Cancelá esa reserva primero si querés reemplazarla.`;
  }

  const resto = montoTotal - sena;

  await sheets.spreadsheets.values.update({
    spreadsheetId: CONFIG.DETALLES_SPREADSHEET_ID,
    range: `'${CONFIG.SHEET_DETALLES}'!B${detalle.rowNumber}:F${detalle.rowNumber}`,
    valueInputOption: 'USER_ENTERED',
    requestBody: {
      values: [[nombre, comentario, montoTotal, sena, resto]],
    },
  });

  await paintCalendarCell(
    sheets,
    calCell.sheetId,
    calCell.rowIndex,
    calCell.colIndex,
    CONFIG.COLOR_ROJO
  );

  let respuesta =
    `✅ *Reserva registrada*\n` +
    `📅 Fecha: *${dateObj.normalized}*\n` +
    `👤 Nombre: *${nombre}*\n` +
    `💰 Total: *${formatMoney(montoTotal)}* | Seña: *${formatMoney(sena)}* | Resto: *${formatMoney(resto)}*`;

  if (comentario) {
    respuesta += `\n📝 Comentario: ${comentario}`;
  }

  return respuesta;
}

async function handleCancelar(rawText) {
  const datePart = rawText.replace(/^cancelar\b/i, '').trim();
  const dateObj = parseDateInput(datePart);

  if (!dateObj) {
    return formatError('cancelar', 'fecha inválida o faltante');
  }

  const sheets = await getSheetsClient();
  const [detalle, calCell] = await Promise.all([
    findDetalleRow(sheets, dateObj),
    findCalendarCell(sheets, dateObj),
  ]);

  if (!detalle) {
    return `⚠️ La fecha *${dateObj.normalized}* no figura en "${CONFIG.SHEET_DETALLES}".`;
  }
  if (!calCell) {
    const mesNombre = MESES_PESTANA[dateObj.month - 1];
    return `⚠️ No se encontró el día *${dateObj.day}* en la pestaña *${mesNombre}* del calendario.`;
  }

  if (!calCell.isRed && !detalle.nombre) {
    return `🟢 El día *${dateObj.normalized}* ya estaba *Disponible* (no tenía reserva activa).`;
  }

  const nombreAnterior = detalle.nombre || 'Sin nombre';

  await sheets.spreadsheets.values.update({
    spreadsheetId: CONFIG.DETALLES_SPREADSHEET_ID,
    range: `'${CONFIG.SHEET_DETALLES}'!B${detalle.rowNumber}:F${detalle.rowNumber}`,
    valueInputOption: 'USER_ENTERED',
    requestBody: {
      values: [['', '', '', '', '']],
    },
  });

  await paintCalendarCell(
    sheets,
    calCell.sheetId,
    calCell.rowIndex,
    calCell.colIndex,
    CONFIG.COLOR_VERDE
  );

  return `🗑️ *Reserva cancelada* (${nombreAnterior} - ${dateObj.normalized}).\n🟢 El día vuelve a estar *Disponible*.`;
}

async function handleConsulta(rawText) {
  const datePart = rawText.replace(/^consulta\b/i, '').trim();
  const dateObj = parseDateInput(datePart);

  if (!dateObj) {
    return formatError('consulta', 'fecha inválida o faltante');
  }

  const sheets = await getSheetsClient();
  const [detalle, calCell] = await Promise.all([
    findDetalleRow(sheets, dateObj),
    findCalendarCell(sheets, dateObj),
  ]);

  if (!detalle && !calCell) {
    return `⚠️ La fecha *${dateObj.normalized}* no se encuentra cargada en la temporada.`;
  }

  const ocupado = Boolean((calCell && calCell.isRed) || (detalle && detalle.nombre));
  return ocupado ? '🔴 Ocupado' : '🟢 Disponible';
}

function handleVisita(rawText) {
  const rest = rawText.replace(/^visita\b/i, '').trim();
  const tokens = rest.split(/\s+/).filter(Boolean);

  if (tokens.length < 2) {
    return formatError('visita', 'faltan día u horario');
  }

  const dateObj = parseDateInput(tokens[0]);
  const timeObj = parseTimeInput(tokens[1]);
  const detalle = tokens.slice(2).join(' ').trim();

  if (!dateObj) return formatError('visita', 'fecha inválida');
  if (!timeObj) return formatError('visita', 'horario inválido, usá HH:MM (ej: 16:30)');

  // Construye la fecha exacta en horario de Argentina (UTC-3)
  const mm = String(dateObj.month).padStart(2, '0');
  const dd = String(dateObj.day).padStart(2, '0');
  const isoArgentina = `${dateObj.year}-${mm}-${dd}T${timeObj.normalized}:00-03:00`;

  const visitTimestamp = Date.parse(isoArgentina);
  const now = Date.now();

  if (visitTimestamp <= now) {
    return '⚠️ La fecha y horario de la visita deben ser posteriores al momento actual.';
  }

  const reminderTimestamp = visitTimestamp - 24 * 60 * 60 * 1000;
  const faltanMenosDe24Hs = reminderTimestamp <= now;

  const visitas = loadVisitas();
  visitas.push({
    id: String(now),
    fecha: dateObj.normalized,
    hora: timeObj.normalized,
    detalle,
    visitTimestamp,
    reminderTimestamp,
    notified: faltanMenosDe24Hs,
  });
  saveVisitas(visitas);

  let respuesta =
    `✅ *Visita agendada*\n` +
    `📅 Fecha: *${dateObj.normalized}*\n` +
    `🕒 Horario: *${timeObj.normalized} hs*`;

  if (detalle) {
    respuesta += `\n👤 Nombre: *${detalle}*`;
  }

  respuesta += faltanMenosDe24Hs
    ? '\nℹ️ _Como faltan menos de 24 hs, no se enviará recordatorio previo._'
    : '\n⏰ _Te voy a recordar por acá 24 hs antes._';

  return respuesta;
}

function handleComandos() {
  return (
    '📋 *COMANDOS DISPONIBLES*\n\n' +
    `1️⃣ *Consultar disponibilidad:*\n${FORMATOS.consulta}\n\n` +
    `2️⃣ *Registrar una reserva:*\n${FORMATOS.reservar}\n\n` +
    `3️⃣ *Cancelar una reserva:*\n${FORMATOS.cancelar}\n\n`+
    `4️⃣ *Agendar una visita (avisa 24 hs antes):*\n${FORMATOS.visita}`
  );
}

/**
 * Detecta si la primera palabra es un comando mal escrito (ej: "reserva", "consultar", "canselar").
 */
function detectarComandoParecido(palabra) {
  const clean = normalizeText(palabra);
  if (clean.length < 6 || clean.length > 10) return null;

  const validos = Object.keys(FORMATOS);
  for (const cmd of validos) {
    // Distancia de edición (Levenshtein) máxima de 2 letras
    const dp = Array.from({ length: clean.length + 1 }, (_, i) => [i]);
    for (let j = 1; j <= cmd.length; j++) dp[0][j] = j;

    for (let i = 1; i <= clean.length; i++) {
      for (let j = 1; j <= cmd.length; j++) {
        const cost = clean[i - 1] === cmd[j - 1] ? 0 : 1;
        dp[i][j] = Math.min(
          dp[i - 1][j] + 1,
          dp[i][j - 1] + 1,
          dp[i - 1][j - 1] + cost
        );
      }
    }

    if (dp[clean.length][cmd.length] <= 2) {
      return cmd;
    }
  }
  return null;
}


// ============================================================================
// CONEXIÓN WHATSAPP (BAILEYS MULTI-DEVICE)
// ============================================================================
let announcedStartup = false;
async function startBot() {
  const { state, saveCreds } = await useMultiFileAuthState('./auth_info_baileys');
  const { version } = await fetchLatestBaileysVersion();

  const sock = makeWASocket({
    version,
    auth: state,
    logger: pino({ level: 'silent' }),
    browser: ['Bot Quinta', 'Chrome', '1.0.0'],
  });

  sock.ev.on('creds.update', saveCreds);

  sock.ev.on('connection.update',async (update) => {
    const { connection, lastDisconnect, qr } = update;

    if (qr) {
      console.log('\n📱 Escaneá este código QR con tu WhatsApp Business (Dispositivos vinculados):\n');
      qrcode.generate(qr, { small: true });
    }

    if (connection === 'close') {
      activeSock = null;
      const statusCode = lastDisconnect?.error?.output?.statusCode;
      const shouldReconnect = statusCode !== DisconnectReason.loggedOut;
      console.log(`⚠️ Conexión cerrada (código ${statusCode}). Reconectando: ${shouldReconnect}`);
      if (shouldReconnect) {
        setTimeout(startBot, 3000);
      } else {
        console.log('❌ Sesión cerrada desde el teléfono. Borrá la carpeta "auth_info_baileys" y volvé a escanear el QR.');
      }
    } else if (connection === 'open') {
      activeSock = sock;
      console.log('✅ Bot conectado a WhatsApp y listo para recibir comandos.');
      if (!announcedStartup && CONFIG.TARGET_GROUP_JID) {
        announcedStartup = true;
        await sock.sendMessage(CONFIG.TARGET_GROUP_JID, {
          text: '🟢 *Bot en línea* y listo para recibir comandos.',
        });
      }
    }
  });

  sock.ev.on('messages.upsert', async ({ messages, type }) => {
    if (type !== 'notify') return;

    for (const msg of messages) {
      if (!msg.message) continue;

      const remoteJid = msg.key.remoteJid;
      if (!remoteJid || !remoteJid.endsWith('@g.us')) continue;

      if (!CONFIG.TARGET_GROUP_JID) {
        console.log(`ℹ️ Mensaje detectado en grupo. JID del grupo: ${remoteJid}`);
        continue;
      }

      if (remoteJid !== CONFIG.TARGET_GROUP_JID) continue;

      const text = (
        msg.message.conversation ||
        msg.message.extendedTextMessage?.text ||
        ''
      ).trim();

      if (!text) continue;

      const lines = text
        .split(/\r?\n/)
        .map((l) => l.trim())
        .filter((l) => l.length > 0);

      const firstWord = lines[0].split(/\s+/)[0].toLowerCase();

      try {
        let reply = null;

        if (firstWord === 'reservar') {
          reply = await handleReservar(lines);
        } else if (firstWord === 'cancelar') {
          reply = await handleCancelar(text);
        } else if (firstWord === 'consulta') {
          reply = await handleConsulta(text);
        } else if (firstWord === 'visita') {
          reply = handleVisita(text);
        } else if (firstWord === 'comandos') {
          reply = handleComandos();
        } else {
          const sugerido = detectarComandoParecido(firstWord);
          if (sugerido) {
            reply = `⚠️ Comando no reconocido.\nEl formato de *"${sugerido}"* es:\n\n${FORMATOS[sugerido]}`;
          }
        }

        if (reply) {
          await sock.sendMessage(remoteJid, { text: reply }, { quoted: msg });
        }
      } catch (err) {
        console.error('❌ Error procesando comando:', err);
        await sock.sendMessage(
          remoteJid,
          { text: '❌ Ocurrió un error al comunicarse con Google Sheets. Revisá la consola del servidor.' },
          { quoted: msg }
        );
      }
    }
  });
}
let isShuttingDown = false;

async function gracefulShutdown(signal) {
  if (isShuttingDown) return;
  isShuttingDown = true;
  console.log(`\n🛑 Señal ${signal} recibida. Cerrando bot...`);

  if (activeSock && CONFIG.TARGET_GROUP_JID) {
    try {
      await activeSock.sendMessage(CONFIG.TARGET_GROUP_JID, {
        text: '🔴 *Bot apagado* (en mantenimiento o fuera de línea). Los comandos no se responderán hasta que vuelva a conectarse.',
      });
      await new Promise((resolve) => setTimeout(resolve, 1500));
    } catch (err) {
      console.error('No se pudo enviar el mensaje de apagado:', err.message);
    }
  }

  process.exit(0);
}

process.on('SIGINT', () => gracefulShutdown('SIGINT'));
process.on('SIGTERM', () => gracefulShutdown('SIGTERM'));

startBot();
setInterval(checkAndSendReminders, 30 * 1000);