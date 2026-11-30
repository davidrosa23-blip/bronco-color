// BRONCO-COLOR · Cambio D — Recordatorio a los 2 días laborables de alertas rojas sin atender
// v1 (2026-11-29). Reglas acordadas con el investigador:
//   · Se cuentan DÍAS LABORABLES (lunes a viernes, sin festivos), no horas naturales.
//   · Recordatorio único cuando han pasado 2 días laborables completos desde el día de la alerta;
//     nada después de 4 días laborables (EF v1.0 §1.7).
//   · Se envía solo a las 9:00 hora de Madrid de un día laborable.
//   Ejemplo: alerta el viernes → cuentan lunes y martes → recordatorio el miércoles a las 9:00.
//
// Cloudflare Worker con tarea programada (Cron Trigger, todos los días a las 7:00 y 8:00 UTC;
// el código solo actúa en la que corresponde a las 9:00 de Madrid, en horario de invierno o de verano).
// Lee Firestore con una cuenta de servicio y envía el correo por la API REST de EmailJS.
//
// Secretos (se guardan en Cloudflare, NUNCA en el repositorio, que es público):
//   GCP_SA_EMAIL        → email de la cuenta de servicio de Google Cloud
//   GCP_SA_PRIVATE_KEY  → clave privada (PEM) de esa cuenta de servicio
//   EMAILJS_PRIVATE_KEY → clave privada de EmailJS (Account → API keys)
//   ALERT_EMAIL_TO      → correo del investigador (el mismo que la alerta original)
// Variables normales (no secretas):
//   FIREBASE_PROJECT_ID = "bronco-color"
//   EMAILJS_SERVICE_ID  = "service_9sfomfm"
//   EMAILJS_TEMPLATE_ID = "template_g7zgn9u"   // reutiliza la plantilla de la alerta roja
//   HOLIDAYS            = JSON con los festivos "AAAA-MM-DD" (opcional; si falta se usa HOLIDAYS_CAT).
//                         Para otra comunidad u hospital basta con cambiar esta variable en Cloudflare.
//   EMAILJS_PUBLIC_KEY  = "SsfcXVarAoDXU52Fn"

const TZ = 'Europe/Madrid';
const SEND_HOUR = 9;          // hora local de envío
const MIN_WORKDAYS = 2;       // recordatorio a los 2 días laborables
const MAX_WORKDAYS = 4;       // después de 4 días laborables ya no se manda nada

// Festivos de Cataluña (DOGC) + locales de Barcelona. Incluye también los que caen en fin de semana, no molesta.
// Incluye los 2 festivos locales de Barcelona (Hospital de Sant Pau). Revisar cada año.
// 2027 es PROVISIONAL hasta que salga publicado el calendario oficial.
export const HOLIDAYS_CAT = [
  // 2026
  '2026-01-01','2026-01-06','2026-04-03','2026-04-06','2026-05-01','2026-06-24',
  '2026-08-15','2026-09-11','2026-10-12','2026-12-08','2026-12-25','2026-12-26',
  '2026-05-25','2026-09-24', // locales de Barcelona (Hospital de Sant Pau): Segunda Pascua y La Mercè
  // 2027 (provisional)
  '2027-01-01','2027-01-06','2027-03-26','2027-03-29','2027-05-01','2027-06-24',
  '2027-08-15','2027-09-11','2027-10-12','2027-11-01','2027-12-06','2027-12-08',
  '2027-12-25','2027-12-26',
  '2027-05-17','2027-09-24', // locales de Barcelona: Segunda Pascua y La Mercè (provisional)
];

// Fecha local de Madrid "AAAA-MM-DD" y hora local de un instante.
export function madridParts(ms) {
  const f = new Intl.DateTimeFormat('en-CA', { timeZone: TZ, year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', hourCycle: 'h23' });
  const p = Object.fromEntries(f.formatToParts(new Date(ms)).map(x => [x.type, x.value]));
  return { date: `${p.year}-${p.month}-${p.day}`, hour: Number(p.hour) };
}
function addDays(ymd, n) {
  const d = new Date(ymd + 'T12:00:00Z'); d.setUTCDate(d.getUTCDate() + n);
  return d.toISOString().slice(0, 10);
}
export function isWorkday(ymd, holidays) {
  const wd = new Date(ymd + 'T12:00:00Z').getUTCDay(); // 0 domingo, 6 sábado
  return wd !== 0 && wd !== 6 && !holidays.has(ymd);
}
// Días laborables COMPLETOS entre el día de la alerta (excluido) y hoy (excluido).
export function workdaysBetween(alertYmd, todayYmd, holidays) {
  let n = 0;
  for (let d = addDays(alertYmd, 1); d < todayYmd; d = addDays(d, 1)) if (isWorkday(d, holidays)) n++;
  return n;
}
function loadHolidays(env) {
  try { if (env.HOLIDAYS) return new Set(JSON.parse(env.HOLIDAYS)); } catch (e) { console.warn('HOLIDAYS no es JSON válido; se usan los de Cataluña'); }
  return new Set(HOLIDAYS_CAT);
}

export default {
  // Se ejecuta según el cron de wrangler.toml. Solo actúa a las 9:00 de Madrid de un día laborable.
  async scheduled(event, env, ctx) {
    const { date, hour } = madridParts(event.scheduledTime);
    if (hour !== SEND_HOUR || !isWorkday(date, loadHolidays(env))) return;
    ctx.waitUntil(runReminders(env));
  },
  // Prueba manual SIN enviar nada: abrir la URL del Worker con ?dry=1 devuelve qué haría.
  // (Nunca envía correos desde aquí, para que nadie pueda provocar envíos visitando la URL.)
  async fetch(req, env) {
    const url = new URL(req.url);
    if (url.searchParams.get('dry') !== '1') return new Response('ok');
    return Response.json(await runReminders(env, { dryRun: true }));
  },
};

async function runReminders(env, { dryRun = false } = {}) {
  const token = await getGoogleAccessToken(env);
  const docs = await queryUnackedRed(env, token);
  const now = Date.now();
  const holidays = loadHolidays(env);
  const today = madridParts(now).date;
  const sent = [], skipped = [];

  for (const doc of docs) {
    const r = decodeFields(doc.fields || {});
    const id = doc.name.split('/').pop();
    // Se usa `timestamp` (hora exacta de guardado). `fecha` solo guarda el día.
    const savedAt = r.timestamp ? Date.parse(r.timestamp) : NaN;
    if (Number.isNaN(savedAt)) { skipped.push({ id, why: 'sin timestamp' }); continue; }
    if (r.reminderSentAt) { skipped.push({ id, why: 'recordatorio ya enviado' }); continue; }
    const dias = workdaysBetween(madridParts(savedAt).date, today, holidays);
    if (dias < MIN_WORKDAYS) { skipped.push({ id, why: `${dias} día(s) laborable(s), aún no toca` }); continue; }
    if (dias > MAX_WORKDAYS) { skipped.push({ id, why: 'más de 4 días laborables (EF §1.7)' }); continue; }

    if (!dryRun) {
      await sendReminderEmail(env, r, dias);
      // Se marca después de enviar para no repetirlo otro día.
      await markReminderSent(env, token, id);
    }
    sent.push({ id, patientId: r.patientId, diasLaborables: dias });
  }
  return { dryRun, revisados: docs.length, enviados: sent, omitidos: skipped };
}

// ── Firestore (API REST) ─────────────────────────────────────────────
async function queryUnackedRed(env, token) {
  const url = `https://firestore.googleapis.com/v1/projects/${env.FIREBASE_PROJECT_ID}/databases/(default)/documents:runQuery`;
  const body = {
    structuredQuery: {
      from: [{ collectionId: 'registros' }],
      where: { compositeFilter: { op: 'AND', filters: [
        { fieldFilter: { field: { fieldPath: 'alertLevel' }, op: 'EQUAL', value: { stringValue: 'rojo' } } },
        { fieldFilter: { field: { fieldPath: 'alertAcknowledged' }, op: 'EQUAL', value: { booleanValue: false } } },
      ] } },
    },
  };
  const res = await fetch(url, { method: 'POST', headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
  if (!res.ok) throw new Error(`Firestore runQuery ${res.status}: ${await res.text()}`);
  return (await res.json()).filter(x => x.document).map(x => x.document);
}

async function markReminderSent(env, token, id) {
  const url = `https://firestore.googleapis.com/v1/projects/${env.FIREBASE_PROJECT_ID}/databases/(default)/documents/registros/${id}?updateMask.fieldPaths=reminderSentAt`;
  const res = await fetch(url, {
    method: 'PATCH',
    headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({ fields: { reminderSentAt: { stringValue: new Date().toISOString() } } }),
  });
  if (!res.ok) throw new Error(`Firestore PATCH ${res.status}: ${await res.text()}`);
}

function decodeValue(v) {
  if ('stringValue' in v) return v.stringValue;
  if ('booleanValue' in v) return v.booleanValue;
  if ('integerValue' in v) return Number(v.integerValue);
  if ('doubleValue' in v) return v.doubleValue;
  if ('timestampValue' in v) return v.timestampValue;
  if ('nullValue' in v) return null;
  if ('arrayValue' in v) return (v.arrayValue.values || []).map(decodeValue);
  if ('mapValue' in v) return decodeFields(v.mapValue.fields || {});
  return undefined;
}
function decodeFields(f) { return Object.fromEntries(Object.entries(f).map(([k, v]) => [k, decodeValue(v)])); }

// ── Token de Google con la cuenta de servicio (JWT RS256) ────────────
async function getGoogleAccessToken(env) {
  const now = Math.floor(Date.now() / 1000);
  const b64u = s => btoa(s).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
  const header = b64u(JSON.stringify({ alg: 'RS256', typ: 'JWT' }));
  const claim = b64u(JSON.stringify({
    iss: env.GCP_SA_EMAIL, scope: 'https://www.googleapis.com/auth/datastore',
    aud: 'https://oauth2.googleapis.com/token', iat: now, exp: now + 3600,
  }));
  const pem = env.GCP_SA_PRIVATE_KEY.replace(/\\n/g, '\n').replace(/-----[^-]+-----/g, '').replace(/\s+/g, '');
  const key = await crypto.subtle.importKey('pkcs8', Uint8Array.from(atob(pem), c => c.charCodeAt(0)),
    { name: 'RSASSA-PKCS1-v1_5', hash: 'SHA-256' }, false, ['sign']);
  const sig = await crypto.subtle.sign('RSASSA-PKCS1-v1_5', key, new TextEncoder().encode(`${header}.${claim}`));
  const jwt = `${header}.${claim}.${b64u(String.fromCharCode(...new Uint8Array(sig)))}`;
  const res = await fetch('https://oauth2.googleapis.com/token', {
    method: 'POST', headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: `grant_type=urn:ietf:params:oauth:grant-type:jwt-bearer&assertion=${jwt}`,
  });
  if (!res.ok) throw new Error(`Google token ${res.status}: ${await res.text()}`);
  return (await res.json()).access_token;
}

// ── EmailJS (API REST desde servidor) ────────────────────────────────
// Requiere activar en EmailJS: Account → Security → "Allow EmailJS API for non-browser applications".
async function sendReminderEmail(env, r, dias) {
  const params = {
    email: env.ALERT_EMAIL_TO, to_email: env.ALERT_EMAIL_TO,
    nivel: `⏰ RECORDATORIO: alerta roja sin atender (${dias} días laborables)`,
    paciente: r.patientId, fecha: r.fecha,
    tipo_visita: r.tipoVisita === 'urgente' ? 'Por síntomas' :
                 r.tipoVisita === 'seguimiento' ? 'Seguimiento post-exacerbación' : 'Semanal',
    murray: r.murray, cat: r.cat, basal: r.baseline ?? '—',
    cambio_cat: r.catDelta != null ? (r.catDelta > 0 ? '+' : '') + r.catDelta : '—',
    sintomas: r.symptoms?.length ? r.symptoms.join(', ') : 'Ninguno',
    bienestar: 'Motivos de la alerta: ' + ((r.alertReasons || []).join(', ') || '—'),
  };
  const res = await fetch('https://api.emailjs.com/api/v1.0/email/send', {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      service_id: env.EMAILJS_SERVICE_ID, template_id: env.EMAILJS_TEMPLATE_ID,
      user_id: env.EMAILJS_PUBLIC_KEY, accessToken: env.EMAILJS_PRIVATE_KEY,
      template_params: params,
    }),
  });
  if (!res.ok) throw new Error(`EmailJS ${res.status}: ${await res.text()}`);
}
