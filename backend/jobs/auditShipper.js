// ============================================================================
// INVIO DEI LOG A ORACLE (coda audit_outbox -> Oracle Autonomous Database)
// ----------------------------------------------------------------------------
// Ogni minuto prende dalla coda locale (Supporto/CreaDB/audit_log.sql) blocchi di
// righe, le inserisce su Oracle (Supporto/CreaDB/oracle_audit.sql) e solo dopo la
// conferma le cancella dalla coda. Se Oracle non risponde le righe restano in coda
// e si riprova al giro dopo: non si perde nulla. Se un invio viene ripetuto, il
// indice UNIQUE (id_coda, quando) su Oracle scarta i doppioni.
//
// Almeno una connessione al giorno anche a coda vuota: dopo 7 giorni senza connessioni
// Oracle mette in pausa i database Always Free (e dopo 3 mesi di pausa li elimina).
// Se l'invio non riesce per oltre un'ora: notifica in campanella all'admin PROJEXA
// (il proprietario della schedulazione aggiornamenti_vm), e un'altra quando riprende.
//
// Si attiva SOLO con AUDIT_ORACLE_ENABLED=true e le variabili ORACLE_AUDIT_* nel
// .env (da impostare solo sulla VM, come JOB_SCHEDULER_ENABLED).
// Driver: node-oracledb in modalità "thin" (JavaScript puro, niente Instant Client).
// Connessione TLS senza wallet: l'accesso al database è limitato all'IP della VM.
// ============================================================================
import oracledb from 'oracledb';
import db from '../config/database.js';
import { decryptDeep } from '../config/crypto.js';
import { notificheDaVariazioni, notificaSistema } from './notifiche.js';

const TICK_MS = 60 * 1000;
const LOTTO = 500;          // righe per invio
const LOTTI_PER_GIRO = 40;  // dopo un'interruzione recupera fino a 20.000 righe al minuto
const CONTATTO_MS = 20 * 3600 * 1000;       // connessione di mantenimento a coda vuota
const BLOCCO_MS = 60 * 60 * 1000;           // invio fermo da oltre: si avvisa
const RIPETI_AVVISO_MS = 24 * 3600 * 1000;  // blocco che continua: un avviso al giorno
const SCHEMA = (process.env.ORACLE_AUDIT_SCHEMA || 'AUDIT_OWNER').toUpperCase();

let poolOracle = null;
let giroInCorso = false;
let ultimoErrore = '';
let ultimoInvio = null;   // ultimo giro riuscito (anche senza righe)
let righeInviate = 0;     // righe inviate dall'avvio del backend
let ultimoContatto = 0;   // ms: ultima connessione riuscita a Oracle
let ultimoOk = Date.now(); // ms: ultimo giro riuscito (all'avvio: adesso)
let ultimoAvviso = 0;     // ms: ultima notifica di blocco (0 = nessun blocco segnalato)

export function auditOracleAttivo() {
  return String(process.env.AUDIT_ORACLE_ENABLED || '').toLowerCase() === 'true';
}

function configurazioneMancante() {
  return ['ORACLE_AUDIT_USER', 'ORACLE_AUDIT_PASSWORD', 'ORACLE_AUDIT_CONNECT']
    .filter((k) => !String(process.env[k] || '').trim());
}

// Usato anche dalla scheda Log della pagina Monitor (routes/audit-log.js) per leggere le tabelle.
export async function getPoolOracle() {
  const mancanti = configurazioneMancante();
  if (mancanti.length) {
    throw Object.assign(new Error(`Log Oracle non configurato su questo server (mancano ${mancanti.join(', ')})`), { status: 503 });
  }
  // Si conserva la promessa: due richieste contemporanee non creano due pool.
  if (!poolOracle) {
    poolOracle = oracledb.createPool({
      user: process.env.ORACLE_AUDIT_USER,
      password: process.env.ORACLE_AUDIT_PASSWORD,
      connectString: process.env.ORACLE_AUDIT_CONNECT,
      poolMin: 0,
      poolMax: 3,     // invio + pagina Log
      poolTimeout: 300 // chiude le connessioni ferme da 5 minuti
    }).catch((e) => { poolOracle = null; throw e; });
  }
  return poolOracle;
}

// Troncamento in BYTE UTF-8: le colonne VARCHAR2 di Oracle contano byte, e un testo con
// accenti o emoji tagliato a caratteri poteva superare il limite (ORA-12899). 2026-10-17
const testo = (v, max) => {
  if (v === null || v === undefined || v === '') return null;
  let t = String(v).slice(0, max);
  while (Buffer.byteLength(t, 'utf8') > max) t = t.slice(0, Math.max(0, t.length - Math.ceil((Buffer.byteLength(t, 'utf8') - max) / 4) - 1));
  if (/[�-�]$/.test(t)) t = t.slice(0, -1);
  return t;
};
const json = (v) => (v === null || v === undefined ? null : JSON.stringify(v));

const SQL_ACCESSI = `INSERT INTO ${SCHEMA}.log_accessi
  (id_coda, quando, evento, esito, user_id, email, tenant_id, ip, user_agent, dettaglio)
  VALUES (:id_coda, :quando, :evento, :esito, :user_id, :email, :tenant_id, :ip, :user_agent, :dettaglio)`;

const DEF_ACCESSI = {
  id_coda: { type: oracledb.NUMBER },
  quando: { type: oracledb.DB_TYPE_TIMESTAMP_TZ },
  evento: { type: oracledb.STRING, maxSize: 40 },
  esito: { type: oracledb.STRING, maxSize: 10 },
  user_id: { type: oracledb.STRING, maxSize: 64 },
  email: { type: oracledb.STRING, maxSize: 320 },
  tenant_id: { type: oracledb.STRING, maxSize: 64 },
  ip: { type: oracledb.STRING, maxSize: 64 },
  user_agent: { type: oracledb.STRING, maxSize: 500 },
  dettaglio: { type: oracledb.STRING, maxSize: 1000 }
};

const SQL_VARIAZIONI = `INSERT INTO ${SCHEMA}.log_variazioni
  (id_coda, quando, tenant_id, user_id, origine, tabella, operazione, chiave, campi, prima, dopo)
  VALUES (:id_coda, :quando, :tenant_id, :user_id, :origine, :tabella, :operazione, :chiave, :campi, :prima, :dopo)`;

const DEF_VARIAZIONI = {
  id_coda: { type: oracledb.NUMBER },
  quando: { type: oracledb.DB_TYPE_TIMESTAMP_TZ },
  tenant_id: { type: oracledb.STRING, maxSize: 64 },
  user_id: { type: oracledb.STRING, maxSize: 64 },
  origine: { type: oracledb.STRING, maxSize: 400 },
  tabella: { type: oracledb.STRING, maxSize: 128 },
  operazione: { type: oracledb.STRING, maxSize: 10 },
  chiave: { type: oracledb.STRING, maxSize: 400 },
  campi: { type: oracledb.STRING, maxSize: 4000 },
  prima: { type: oracledb.DB_TYPE_CLOB },
  dopo: { type: oracledb.DB_TYPE_CLOB }
};

const SQL_EMAIL = `INSERT INTO ${SCHEMA}.log_email
  (id_coda, quando, tipo, modalita, esito, destinatari, cc, mittente, oggetto, riferimento, servizio, errore, user_id, tenant_id, ip)
  VALUES (:id_coda, :quando, :tipo, :modalita, :esito, :destinatari, :cc, :mittente, :oggetto, :riferimento, :servizio, :errore, :user_id, :tenant_id, :ip)`;

const DEF_EMAIL = {
  id_coda: { type: oracledb.NUMBER },
  quando: { type: oracledb.DB_TYPE_TIMESTAMP_TZ },
  tipo: { type: oracledb.STRING, maxSize: 40 },
  modalita: { type: oracledb.STRING, maxSize: 10 },
  esito: { type: oracledb.STRING, maxSize: 10 },
  destinatari: { type: oracledb.STRING, maxSize: 2000 },
  cc: { type: oracledb.STRING, maxSize: 2000 },
  mittente: { type: oracledb.STRING, maxSize: 320 },
  oggetto: { type: oracledb.STRING, maxSize: 500 },
  riferimento: { type: oracledb.STRING, maxSize: 200 },
  servizio: { type: oracledb.STRING, maxSize: 40 },
  errore: { type: oracledb.STRING, maxSize: 1000 },
  user_id: { type: oracledb.STRING, maxSize: 64 },
  tenant_id: { type: oracledb.STRING, maxSize: 64 },
  ip: { type: oracledb.STRING, maxSize: 64 }
};

function rigaEmail(r) {
  const d = r.dati || {};
  return {
    id_coda: Number(r.id),
    quando: r.creato_il,
    tipo: testo(d.tipo, 40) || 'sconosciuto',
    modalita: testo(d.modalita, 10) || 'server',
    esito: testo(d.esito, 10) || 'ok',
    destinatari: testo(d.destinatari, 2000),
    cc: testo(d.cc, 2000),
    mittente: testo(d.mittente, 320),
    oggetto: testo(d.oggetto, 500),
    riferimento: testo(d.riferimento, 200),
    servizio: testo(d.servizio, 40),
    errore: testo(d.errore, 1000),
    user_id: testo(d.user_id, 64),
    tenant_id: testo(d.tenant_id, 64),
    ip: testo(d.ip, 64)
  };
}

let tabellaEmailMancante = false;

function rigaAccesso(r) {
  const d = r.dati || {};
  return {
    id_coda: Number(r.id),
    quando: r.creato_il,
    evento: testo(d.evento, 40) || 'sconosciuto',
    esito: testo(d.esito, 10) || 'ok',
    user_id: testo(d.user_id, 64),
    email: testo(d.email, 320),
    tenant_id: testo(d.tenant_id, 64),
    ip: testo(d.ip, 64),
    user_agent: testo(d.user_agent, 500),
    dettaglio: testo(d.dettaglio, 1000)
  };
}

// Un UPDATE che riscrive gli stessi valori cifrati produce testi cifrati diversi (IV
// casuale): il trigger lo vede come una modifica. Qui, dove c'è la chiave, si confrontano
// i valori decifrati e si tengono solo i campi cambiati davvero (ancora cifrati, come
// arrivano). null = nessun cambiamento reale: la riga non viene inviata a Oracle.
function soloCambiReali(d) {
  if (d.operazione !== 'UPDATE' || !d.prima || !d.dopo) return d;
  let primaChiaro;
  let dopoChiaro;
  try {
    primaChiaro = decryptDeep(d.prima);
    dopoChiaro = decryptDeep(d.dopo);
  } catch {
    return d; // chiave assente o valore illeggibile: si invia tutto com'è
  }
  const campi = (Array.isArray(d.campi) ? d.campi : Object.keys(d.dopo))
    .filter((k) => JSON.stringify(primaChiaro[k] ?? null) !== JSON.stringify(dopoChiaro[k] ?? null));
  if (!campi.length) return null;
  const prima = {};
  const dopo = {};
  for (const k of campi) { prima[k] = d.prima[k] ?? null; dopo[k] = d.dopo[k] ?? null; }
  return { ...d, campi, prima, dopo };
}

function rigaVariazione(r) {
  const d = soloCambiReali(r.dati || {});
  if (!d) return null;
  return {
    id_coda: Number(r.id),
    quando: r.creato_il,
    tenant_id: testo(d.tenant_id, 64),
    user_id: testo(d.user_id, 64),
    origine: testo(d.origine, 400),
    tabella: testo(d.tabella, 128) || '?',
    operazione: testo(d.operazione, 10) || '?',
    chiave: testo(d.chiave, 400),
    campi: Array.isArray(d.campi) ? testo(d.campi.join(','), 4000) : null,
    prima: json(d.prima),
    dopo: json(d.dopo)
  };
}

// Inserisce le righe; i doppioni (ORA-00001 sul vincolo UNIQUE) vengono ignorati. Un errore
// su singole righe (valore troppo lungo, dato non valido) non blocca più l'intero lotto,
// che prima veniva ritentato identico ogni minuto fermando tutti i log: la riga viene
// segnalata nel log del server e tolta dalla coda. Gli errori di connessione/tabella
// (executeMany che fallisce) annullano ancora tutto l'invio.
async function inserisci(conn, sql, righe, bindDefs) {
  if (!righe.length) return;
  const r = await conn.executeMany(sql, righe, { bindDefs, batchErrors: true, autoCommit: false });
  const veri = (r.batchErrors || []).filter((e) => e.errorNum !== 1);
  for (const e of veri) {
    const riga = righe[e.offset] || {};
    console.error(`[AUDIT] Riga ${riga.id_coda ?? '?'} scartata da Oracle: ${e.message}`);
  }
}

// Un blocco: restituisce il numero di righe inviate (0 = coda vuota).
async function inviaLotto() {
  // Connessione "grezza": niente decifratura (i valori cifrati restano cifrati nei log)
  // e niente contesto audit.
  const client = await db.rawConnect();
  const q = (client.rawQuery || client.query).bind(client);
  try {
    await q('BEGIN');
    const { rows } = await q(
      'SELECT id, tipo, creato_il, dati FROM audit_outbox ORDER BY id LIMIT $1 FOR UPDATE SKIP LOCKED',
      [LOTTO]
    );
    if (!rows.length) {
      await q('COMMIT');
      return 0;
    }

    const conn = await (await getPoolOracle()).getConnection();
    let inviate = rows;
    try {
      await inserisci(conn, SQL_ACCESSI, rows.filter((r) => r.tipo === 'accesso').map(rigaAccesso), DEF_ACCESSI);
      await inserisci(conn, SQL_VARIAZIONI,
        rows.filter((r) => r.tipo === 'variazione').map(rigaVariazione).filter(Boolean), DEF_VARIAZIONI);
      try {
        await inserisci(conn, SQL_EMAIL, rows.filter((r) => r.tipo === 'email').map(rigaEmail), DEF_EMAIL);
        tabellaEmailMancante = false;
      } catch (e) {
        // Tabella LOG_EMAIL non ancora creata su Oracle: le email restano in coda (non si
        // perdono) e accessi e modifiche continuano a essere inviati.
        if (!/ORA-00942/.test(e.message)) throw e;
        if (!tabellaEmailMancante) console.warn('[AUDIT] Tabella LOG_EMAIL assente su Oracle: le email restano in coda (eseguire la sezione 2b di Supporto/CreaDB/oracle_audit.sql)');
        tabellaEmailMancante = true;
        inviate = rows.filter((r) => r.tipo !== 'email');
      }
      await conn.commit();
      ultimoContatto = Date.now();
    } catch (e) {
      await conn.rollback().catch(() => {});
      throw e;
    } finally {
      await conn.close().catch(() => {});
    }

    // Oracle ha confermato: ora si possono togliere dalla coda.
    await q('DELETE FROM audit_outbox WHERE id = ANY($1::bigint[])', [inviate.map((r) => r.id)]);
    await q('COMMIT');
    // Campanella: le modifiche di Jira e Qlik appena confermate diventano notifiche. Ogni
    // riga passa di qui una volta sola (è appena uscita dalla coda); un errore non ferma l'invio.
    await notificheDaVariazioni(inviate);
    // Se restano solo email in attesa (tabella mancante) il giro si ferma qui.
    return inviate.length === rows.length ? rows.length : 0;
  } catch (e) {
    await q('ROLLBACK').catch(() => {});
    throw e;
  } finally {
    client.release();
  }
}

// Connessione di mantenimento: solo se non ce n'è stata una nelle ultime 20 ore.
async function mantieniAttivo() {
  if (Date.now() - ultimoContatto < CONTATTO_MS) return;
  const conn = await (await getPoolOracle()).getConnection();
  try {
    await conn.execute('SELECT 1 FROM dual');
    ultimoContatto = Date.now();
  } finally {
    await conn.close().catch(() => {});
  }
}

async function avvisaAdmin(titolo, messaggio) {
  const { rows } = await db.query(
    `SELECT tenant_id, utente_config FROM job_schedules
      WHERE job IN ('aggiornamenti_vm', 'pulizia_vm', 'backup_db') AND utente_config IS NOT NULL
      ORDER BY (job = 'aggiornamenti_vm') DESC LIMIT 1`
  );
  if (!rows[0]) return;
  await notificaSistema({ tenantId: rows[0].tenant_id, userId: rows[0].utente_config, titolo, messaggio });
}

// Separato dal giro: si accorge anche di un giro rimasto appeso senza dare errore.
async function controllaBlocco() {
  const ora = Date.now();
  try {
    if (ora - ultimoOk < BLOCCO_MS) {
      if (!ultimoAvviso) return;
      ultimoAvviso = 0;
      await avvisaAdmin('Log su Oracle: invio ripreso', 'L\'invio del registro (accessi, modifiche, email) a Oracle funziona di nuovo.');
      return;
    }
    if (ora - ultimoAvviso < RIPETI_AVVISO_MS) return;
    ultimoAvviso = ora;
    const dal = new Date(ultimoOk).toLocaleString('it-IT', { timeZone: 'Europe/Rome', dateStyle: 'short', timeStyle: 'short' });
    await avvisaAdmin('Log su Oracle: invio fermo',
      `Il registro (accessi, modifiche, email) non arriva a Oracle dal ${dal}. Le righe restano in coda sulla VM e non si perdono. ` +
      `Controlla nella console Oracle che il database sia attivo (se è in pausa: Start). Errore: ${ultimoErrore || 'nessuna risposta'}`);
  } catch (e) {
    console.error('[AUDIT] Avviso sullo stato dell\'invio non riuscito:', e.message);
  }
}

async function giro() {
  if (giroInCorso) return;
  giroInCorso = true;
  let inviate = 0;
  try {
    for (let i = 0; i < LOTTI_PER_GIRO; i++) {
      const n = await inviaLotto();
      inviate += n;
      if (n < LOTTO) break;
    }
    await mantieniAttivo();
    if (ultimoErrore) console.log(`[AUDIT] Invio a Oracle ripreso (${inviate} righe inviate)`);
    ultimoErrore = '';
    ultimoInvio = new Date();
    ultimoOk = Date.now();
    righeInviate += inviate;
  } catch (e) {
    const msg = e.code === '42P01'
      ? 'tabella audit_outbox assente: eseguire Supporto/CreaDB/audit_log.sql'
      : e.message;
    // Lo stesso errore si scrive una volta sola, non a ogni minuto.
    if (msg !== ultimoErrore) console.error(`[AUDIT] Invio a Oracle non riuscito (le righe restano in coda): ${msg}`);
    ultimoErrore = msg;
  } finally {
    giroInCorso = false;
  }
}

// Stato dell'invio per la pagina Log.
export function statoInvioAudit() {
  return {
    attivo: auditOracleAttivo() && configurazioneMancante().length === 0,
    ultimoInvio,
    righeInviate,
    ultimoErrore: ultimoErrore || null
  };
}

export const SCHEMA_AUDIT = SCHEMA;

export function avviaInvioAudit() {
  if (!auditOracleAttivo()) {
    console.log('[AUDIT] Invio a Oracle disattivato (AUDIT_ORACLE_ENABLED non è true)');
    return;
  }
  const mancanti = configurazioneMancante();
  if (mancanti.length) {
    console.warn(`[AUDIT] Invio a Oracle non avviato: mancano ${mancanti.join(', ')} nel .env`);
    return;
  }
  console.log('[AUDIT] Invio dei log a Oracle attivo: ogni minuto');
  setTimeout(giro, 20 * 1000);
  setInterval(giro, TICK_MS);
  setInterval(controllaBlocco, TICK_MS);
}
