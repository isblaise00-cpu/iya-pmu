import { logger } from '../lib/logger';
import axios from 'axios';
// eslint-disable-next-line @typescript-eslint/no-require-imports
const smpp = require('smpp');

export interface SmsMessage {
  to: string;
  message: string;
}

export interface SmsResult {
  success: boolean;
  messageId?: string;
  error?: string;
}

export interface SmsAdapter {
  send(msg: SmsMessage): Promise<SmsResult>;
  sendBulk(messages: SmsMessage[]): Promise<SmsResult[]>;
  /** Optionnel — SMPP uniquement. Enregistre un handler pour les SMS entrants (deliver_sm). */
  onInbound?: (handler: (phone: string, body: string) => Promise<any>) => void;
  /** Optionnel — SMPP uniquement. Ferme proprement la connexion (unbind) avant l'arrêt du process. */
  shutdown?: () => Promise<void>;
}

class MockSmsAdapter implements SmsAdapter {
  async send(msg: SmsMessage): Promise<SmsResult> {
    logger.info(`[SMS MOCK] To: ${msg.to} | Message: ${msg.message}`);
    return { success: true, messageId: `mock_${Date.now()}` };
  }

  async sendBulk(messages: SmsMessage[]): Promise<SmsResult[]> {
    return Promise.all(messages.map((m) => this.send(m)));
  }
}

class OrangeSmsAdapter implements SmsAdapter {
  private apiKey = process.env.SMS_API_KEY!;
  private sender = process.env.SMS_SENDER || 'PMU-PRONO';

  async send(msg: SmsMessage): Promise<SmsResult> {
    try {
      const res = await axios.post(
        'https://api.orange.com/smsmessaging/v1/outbound/tel:${this.sender}/requests',
        {
          outboundSMSMessageRequest: {
            address: `tel:${msg.to}`,
            senderAddress: `tel:${this.sender}`,
            outboundSMSTextMessage: { message: msg.message },
          },
        },
        { headers: { Authorization: `Bearer ${this.apiKey}` } }
      );
      return { success: true, messageId: res.data?.resourceReference?.resourceURL };
    } catch (err: any) {
      logger.error(`Orange SMS error: ${err.message}`);
      return { success: false, error: err.message };
    }
  }

  async sendBulk(messages: SmsMessage[]): Promise<SmsResult[]> {
    return Promise.all(messages.map((m) => this.send(m)));
  }
}

class TwilioSmsAdapter implements SmsAdapter {
  private accountSid = process.env.SMS_TWILIO_ACCOUNT_SID!;
  private authToken = process.env.SMS_API_KEY!;
  private from = process.env.SMS_SENDER!;

  async send(msg: SmsMessage): Promise<SmsResult> {
    try {
      const res = await axios.post(
        `https://api.twilio.com/2010-04-01/Accounts/${this.accountSid}/Messages.json`,
        new URLSearchParams({ To: msg.to, From: this.from, Body: msg.message }),
        { auth: { username: this.accountSid, password: this.authToken } }
      );
      return { success: true, messageId: res.data.sid };
    } catch (err: any) {
      logger.error(`Twilio SMS error: ${err.message}`);
      return { success: false, error: err.message };
    }
  }

  async sendBulk(messages: SmsMessage[]): Promise<SmsResult[]> {
    return Promise.all(messages.map((m) => this.send(m)));
  }
}

/** Délai max pour obtenir la réponse au bind_transceiver. */
const SMPP_BIND_TIMEOUT_MS = 15000;

class SmppSmsAdapter implements SmsAdapter {
  private host     = process.env.SMPP_HOST!;
  private port     = Number(process.env.SMPP_PORT || 5019);
  private systemId = process.env.SMPP_LOGIN!;
  private password = process.env.SMPP_PASSWORD!;
  private sender   = process.env.SMS_SENDER || 'IYA';
  private session: any = null;
  /** Connexion en cours : partagée par tous les appels concurrents de getSession(). */
  private connecting: Promise<any> | null = null;
  private inboundHandler: ((phone: string, body: string) => Promise<any>) | null = null;

  /** Enregistre le handler appelé à la réception d'un SMS entrant (deliver_sm).
   *  Déclenche une connexion immédiate pour que le deliver_sm listener soit actif
   *  dès le démarrage, sans attendre le premier SMS sortant. */
  onInbound(handler: (phone: string, body: string) => Promise<any>): void {
    this.inboundHandler = handler;
    logger.info('[SMPP] Handler SMS entrant enregistré — connexion initiale en cours...');
    this.getSession().catch((err: Error) => {
      logger.error(`[SMPP] Echec connexion initiale: ${err.message}`);
      this.scheduleReconnect(); // réessaie si ONatel est indisponible au démarrage
    });
  }

  private reconnectTimer: ReturnType<typeof setTimeout> | null = null;

  private reconnectDelay = 5000; // délai initial 5s

  /** Passe à true à l'arrêt du process : bloque toute nouvelle connexion ou reconnexion. */
  private shuttingDown = false;

  /** Envoie un unbind à ONatel puis ferme le socket. Sans cela, ONatel considère
   *  l'ancienne session encore active après un redémarrage et refuse le nouveau
   *  bind (status 13 / ESME_RBINDFAIL) jusqu'à expiration de son côté.
   *  Le délai doit rester sous le kill_timeout de PM2 (1600 ms par défaut). */
  async shutdown(timeoutMs = 1000): Promise<void> {
    this.shuttingDown = true;
    if (this.reconnectTimer) {
      clearTimeout(this.reconnectTimer);
      this.reconnectTimer = null;
    }
    const session = this.session;
    this.session = null;
    if (!session || session.socket?.destroyed) return;

    logger.info('[SMPP] Arrêt : envoi de unbind à ONatel...');
    await new Promise<void>((resolve) => {
      const timer = setTimeout(() => {
        logger.warn('[SMPP] Pas de réponse à unbind, fermeture forcée.');
        resolve();
      }, timeoutMs);
      try {
        session.unbind(() => {
          clearTimeout(timer);
          logger.info('[SMPP] Session libérée (unbind_resp reçu).');
          resolve();
        });
      } catch {
        clearTimeout(timer);
        resolve();
      }
    });
    try { session.close(); } catch { /* déjà fermé */ }
  }

  private scheduleReconnect() {
    if (this.shuttingDown) return;
    if (this.reconnectTimer) return; // déjà planifié
    this.reconnectTimer = setTimeout(() => {
      this.reconnectTimer = null;
      logger.info('[SMPP] Tentative de reconnexion...');
      this.getSession()
        .then(() => {
          this.reconnectDelay = 5000; // reset délai après succès
        })
        .catch((err: Error) => {
          // Augmente le délai progressivement (5s → 10s → 20s → max 60s)
          this.reconnectDelay = Math.min(this.reconnectDelay * 2, 60000);
          logger.error(`[SMPP] Echec reconnexion, nouvel essai dans ${this.reconnectDelay / 1000}s: ${err.message}`);
          this.scheduleReconnect(); // ← réessaie indéfiniment
        });
    }, this.reconnectDelay);
  }

  private connect(): Promise<any> {
    return new Promise((resolve, reject) => {
      const session = smpp.connect({
        host: this.host,
        port: this.port,
        auto_enquire_link_period: 30000,
      });

      let resolved = false; // bind réussi
      let settled  = false; // promesse résolue ou rejetée

      // Échec avant la fin du bind : on ferme le socket et on rejette UNE fois.
      // Sans cela, une connexion fermée par ONatel sans réponse au bind laissait
      // la promesse en attente pour toujours : plus aucune reconnexion, et tous
      // les envois bloqués derrière getSession().
      const fail = (err: Error) => {
        if (settled) return;
        settled = true;
        clearTimeout(bindTimer);
        try { session.close(); } catch { /* déjà fermé */ }
        reject(err);
      };

      const bindTimer = setTimeout(
        () => fail(new Error(`SMPP bind sans réponse après ${SMPP_BIND_TIMEOUT_MS / 1000}s`)),
        SMPP_BIND_TIMEOUT_MS,
      );

      session.bind_transceiver({
        system_id:         this.systemId,
        password:          this.password,
        interface_version: 0x34,
      }, (pdu: any) => {
        if (settled) return; // délai déjà dépassé : session abandonnée
        if (pdu.command_status === 0) {
          resolved = true;
          settled  = true;
          clearTimeout(bindTimer);
          logger.info('[SMPP] Connexion et authentification réussies.');

          // ── SMS entrants (MO — Mobile Originated) ──────────────────────────
          session.on('deliver_sm', (dpdu: any) => {
            // Accusé de réception immédiat (obligatoire SMPP)
            session.send(dpdu.response());

            // ── Filtrage des delivery reports ───────────────────────────────
            // esm_class bit 2 (0x04) = SMSC Delivery Receipt
            // Sans ce filtre, chaque SMS envoyé génère un deliver_sm de rapport
            // que le handler interprète comme une commande → boucle infinie.
            const esmClass: number = dpdu.esm_class ?? 0;
            if (esmClass & 0x04) {
              logger.debug(`[SMPP] Delivery report reçu (esm_class=0x${esmClass.toString(16)}), ignoré.`);
              return;
            }

            const sourceAddr = String(dpdu.source_addr || '');
            const phone = sourceAddr.startsWith('+') ? sourceAddr : '+' + sourceAddr;
            const raw = dpdu.short_message;
            let body: string;
            if (typeof raw === 'string') {
              body = raw;
            } else if (Buffer.isBuffer(raw)) {
              body = raw.toString('utf8');
            } else if (raw?.message != null) {
              body = Buffer.isBuffer(raw.message) ? raw.message.toString('utf8') : String(raw.message);
            } else {
              body = '';
            }

            // Double sécurité : format texte typique des delivery reports ("id:XXXX sub:001 dlvrd:...")
            if (/^id:[0-9A-Za-z]/i.test(body.trim())) {
              logger.debug(`[SMPP] Delivery report textuel ignoré: ${body.slice(0, 60)}`);
              return;
            }

            logger.info(`[SMPP] SMS entrant de ${phone}: "${body}"`);

            if (body && this.inboundHandler) {
              this.inboundHandler(phone, body).catch((err: Error) => {
                logger.error(`[SMPP] Erreur traitement SMS entrant: ${err.message}`);
              });
            }
          });

          resolve(session);
        } else {
          // fail() ferme aussi le socket : pas de connexion orpheline.
          fail(new Error(`SMPP bind échoué — status: ${pdu.command_status}`));
        }
      });

      session.on('error', (err: Error) => {
        if (this.session === session) this.session = null;
        logger.error(`[SMPP] Erreur de session: ${err.message}`);
        if (!resolved) {
          fail(err);
        } else {
          this.scheduleReconnect();
        }
      });

      session.on('close', () => {
        if (!resolved) {
          // Fermée avant la réponse au bind (ou après un refus déjà traité).
          fail(new Error('Connexion fermée par ONatel avant la réponse au bind'));
          return;
        }
        // Une session plus ancienne qui se ferme ne doit pas effacer la session active.
        if (this.session !== session) {
          logger.debug('[SMPP] Fermeture d\'une session inactive, ignorée.');
          return;
        }
        this.session = null;
        logger.warn(`[SMPP] Session fermée. Reconnexion automatique dans ${this.reconnectDelay / 1000}s...`);
        if (resolved) {
          this.scheduleReconnect();
        }
      });
    });
  }

  private async getSession(): Promise<any> {
    if (this.shuttingDown) throw new Error('Arrêt du serveur en cours, connexion SMPP fermée.');
    if (this.session && !this.session.socket.destroyed) return this.session;
    // Une seule tentative de connexion à la fois : sinon chaque envoi concurrent
    // ouvre sa propre session et ONatel rejette les binds en double.
    if (!this.connecting) {
      this.connecting = this.connect()
        .then((session) => {
          this.session = session;
          return session;
        })
        .finally(() => {
          this.connecting = null;
        });
    }
    return this.connecting;
  }

  async send(msg: SmsMessage): Promise<SmsResult> {
    try {
      const session = await this.getSession();
      return new Promise((resolve) => {
        // ╔══════════════════════════════════════════════════════════════════╗
        // ║  CONFIGURATION SMPP VALIDÉE — NE PAS MODIFIER                  ║
        // ║  Opérateur : ONatel Burkina Faso                                ║
        // ║  Testée et confirmée fonctionnelle le 04/10/2026               ║
        // ║                                                                  ║
        // ║  • source_addr_ton=5 : expéditeur alphanumérique (SMS_SENDER)  ║
        // ║  • source_addr_npi=0 : requis par ONatel avec TON=5            ║
        // ║  • dest_addr_ton=1  : numérotation internationale              ║
        // ║  • dest_addr_npi=1  : plan ISDN/E.164                         ║
        // ║  • destAddr sans "+" : SMPP n'accepte pas le signe +           ║
        // ║  • data_coding=0    : GSM7 (ASCII), =8 : UCS2 (accents/emoji) ║
        // ║  • registered_delivery=1 : accusé de réception activé          ║
        // ╚══════════════════════════════════════════════════════════════════╝
        const needsUcs2 = /[^\x00-\x7F]/.test(msg.message);
        const destAddr  = msg.to.replace(/^\+/, ''); // ex: +22671439050 → 22671439050
        session.submit_sm({
          source_addr:         this.sender,
          source_addr_ton:     5,
          source_addr_npi:     0,
          destination_addr:    destAddr,
          dest_addr_ton:       1,
          dest_addr_npi:       1,
          short_message:       msg.message,
          data_coding:         needsUcs2 ? 8 : 0,
          registered_delivery: 1,
        }, (pdu: any) => {
          if (pdu.command_status === 0) {
            logger.info(`[SMPP] SMS envoyé à ${msg.to} — id: ${pdu.message_id}`);
            resolve({ success: true, messageId: String(pdu.message_id) });
          } else {
            logger.error(`[SMPP] Échec envoi à ${msg.to} — status: ${pdu.command_status}`);
            resolve({ success: false, error: `SMPP status: ${pdu.command_status}` });
          }
        });
      });
    } catch (err: any) {
      logger.error(`[SMPP] Erreur: ${err.message}`);
      return { success: false, error: err.message };
    }
  }

  async sendBulk(messages: SmsMessage[]): Promise<SmsResult[]> {
    // Envoi séquentiel pour ne pas surcharger la session SMPP
    const results: SmsResult[] = [];
    for (const m of messages) {
      results.push(await this.send(m));
    }
    return results;
  }
}

function createSmsAdapter(): SmsAdapter {
  const provider = process.env.SMS_PROVIDER || 'mock';
  switch (provider) {
    case 'orange': return new OrangeSmsAdapter();
    case 'twilio': return new TwilioSmsAdapter();
    case 'smpp':   return new SmppSmsAdapter();
    default:       return new MockSmsAdapter();
  }
}

export const smsAdapter = createSmsAdapter();
