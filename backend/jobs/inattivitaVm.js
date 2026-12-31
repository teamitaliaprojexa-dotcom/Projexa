// ============================================================================
// AVVISO DI INATTIVITÀ DELLA VM (2026-12-31)
// ----------------------------------------------------------------------------
// Oracle può riprendersi una VM Always Free inattiva: per 7 giorni CPU (95° percentile), rete e
// memoria TUTTE sotto il 20%. Qui si guardano gli ultimi 3 giorni con soglia 25%, così l'avviso
// (campanella ed email all'admin PROJEXA) arriva prima di quello di Oracle. La rete non si
// valuta: si considera sempre bassa, quindi al più si avvisa una volta in più.
//
// Campione ogni minuto (dal campionatore di routes/vm-monitor.js), riassunto per ora in FILE,
// che sopravvive a deploy e riavvii. Parte solo dove gira lo schedulatore, cioè sulla VM.
// ============================================================================
import fs from 'fs';
import db from '../config/database.js';
import authDb from '../config/authDatabase.js';
import { sendMail } from '../config/mailer.js';
import { vmCarico } from '../routes/vm-monitor.js';
import { notificaSistema } from './notifiche.js';

const FILE = '/var/tmp/projexa-inattivita-vm.json';
const ORA_MS = 3600 * 1000;
const FINESTRA_ORE = 72;
const ORE_MINIME = 60;      // ore misurate necessarie per giudicare
const LIMITE_ORACLE = 20;
const SOGLIA = 25;
const RIPETI_MS = 3 * 24 * ORA_MS; // se continua: un avviso ogni 3 giorni

let stato = { ore: [], ultimoAvviso: 0 }; // ore: { h, n, mem (somma %), cpu: { '%': conteggio } }

function carica() {
  try {
    const s = JSON.parse(fs.readFileSync(FILE, 'utf8'));
    if (Array.isArray(s.ore)) stato = { ore: s.ore, ultimoAvviso: Number(s.ultimoAvviso) || 0 };
  } catch { /* primo avvio o file illeggibile: si riparte da zero */ }
}

function salva() {
  try { fs.writeFileSync(FILE, JSON.stringify(stato)); } catch (e) { console.error('[INATTIVITA VM] Stato non salvato:', e.message); }
}

function campiona() {
  const c = vmCarico();
  if (!c || c.cpu == null || !c.memTotal) return;
  const h = Math.floor(Date.now() / ORA_MS);
  let o = stato.ore[stato.ore.length - 1];
  if (!o || o.h !== h) {
    o = { h, n: 0, mem: 0, cpu: {} };
    stato.ore.push(o);
    stato.ore = stato.ore.filter((x) => x.h > h - FINESTRA_ORE && x.h <= h);
  }
  const p = Math.min(100, Math.ceil(c.cpu));
  o.n += 1;
  o.mem += 100 * c.memUsed / c.memTotal;
  o.cpu[p] = (o.cpu[p] || 0) + 1;
}

// { cpu: 95° percentile, mem: media } in %, o null se non ci sono abbastanza misure.
function misura() {
  if (stato.ore.filter((o) => o.n >= 30).length < ORE_MINIME) return null;
  const conteggi = new Array(101).fill(0);
  let n = 0;
  let mem = 0;
  for (const o of stato.ore) {
    n += o.n;
    mem += o.mem;
    for (const [p, q] of Object.entries(o.cpu)) conteggi[p] += q;
  }
  let cpu = 0;
  for (let visti = 0; cpu <= 100; cpu++) { visti += conteggi[cpu]; if (visti >= 0.95 * n) break; }
  return { cpu, mem: mem / n };
}

async function avvisa({ cpu, mem }) {
  const { rows } = await db.query(
    `SELECT tenant_id, utente_config FROM job_schedules
      WHERE job IN ('aggiornamenti_vm', 'pulizia_vm', 'backup_db') AND utente_config IS NOT NULL
      ORDER BY (job = 'aggiornamenti_vm') DESC LIMIT 1`
  );
  if (!rows[0]) throw new Error('nessun destinatario: manca utente_config nella schedulazione aggiornamenti_vm');
  const { tenant_id: tenantId, utente_config: userId } = rows[0];
  const sotto = cpu < LIMITE_ORACLE && mem < LIMITE_ORACLE;
  const titolo = sotto ? 'VM Oracle: sotto la soglia di inattività' : 'VM Oracle: vicina alla soglia di inattività';
  const testo = `Negli ultimi 3 giorni la VM di Projexa ha usato poco le risorse: CPU ${cpu}% (95° percentile), memoria ${mem.toFixed(0)}% in media. ` +
    `Oracle può fermare una VM gratuita se CPU, memoria e rete restano tutte sotto il ${LIMITE_ORACLE}% per 7 giorni. ` +
    'Controlla in Monitor › Monitor VM che tutti i servizi siano attivi: spesso la memoria scende perché un servizio di trascrizione è fermo.';
  await notificaSistema({ tenantId, userId, titolo, messaggio: testo });
  // L'email è in più: se non parte, la notifica in campanella c'è già.
  try {
    const email = (await authDb.query('SELECT email FROM users WHERE id = $1', [userId])).rows[0]?.email;
    if (!email) throw new Error('email dell\'utente non trovata');
    await sendMail({
      to: email, subject: `Projexa - ${titolo}`, text: testo,
      html: `<div style="font-family:Arial,Helvetica,sans-serif; max-width:520px; color:#111827;"><p style="font-size:16px; font-weight:700;">${titolo}</p><p>${testo}</p></div>`,
      log: { tipo: 'avviso_vm', userId, tenantId }
    });
  } catch (e) {
    console.error('[INATTIVITA VM] Email non inviata:', e.message);
  }
}

async function controlla() {
  try {
    const m = misura();
    if (m) {
      const vicina = m.cpu < SOGLIA && m.mem < SOGLIA;
      if (!vicina) {
        if (m.cpu >= SOGLIA + 2 || m.mem >= SOGLIA + 2) stato.ultimoAvviso = 0; // rientrata
      } else if (Date.now() - stato.ultimoAvviso >= RIPETI_MS) {
        await avvisa(m);
        stato.ultimoAvviso = Date.now();
        console.log(`[INATTIVITA VM] Avviso inviato: CPU ${m.cpu}%, memoria ${m.mem.toFixed(0)}%`);
      }
    }
  } catch (e) {
    console.error('[INATTIVITA VM] Controllo non riuscito:', e.message);
  }
  salva();
}

export function avviaControlloInattivita() {
  if (process.platform !== 'linux') return;
  carica();
  setInterval(campiona, 60 * 1000);
  setInterval(controlla, 10 * 60 * 1000);
}
