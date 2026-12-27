// The shape of a failed outreach send, as the mailbox adapters see it (ADR-0060). Pure: the
// email-engine classifies it (07 §4.3); nothing here holds an address, a body or a server reply.

/** Where an SMTP submission was when it failed. */
export type SmtpStage = 'CONNECT' | 'AUTH' | 'ENVELOPE' | 'DATA' | 'UNKNOWN';

export type MailSendFailure =
  | {
      transport: 'SMTP';
      stage: SmtpStage;
      /** The server's reply code, when it answered (550, 451, 535, …). */
      responseCode: number | null;
      /** RFC 3463 enhanced status from the reply (`5.1.1`), when present. */
      enhancedStatus: string | null;
      /** Node or nodemailer error code (ETIMEDOUT, ECONNECTION, EAUTH, …). */
      code: string | null;
      /** The socket timed out or dropped without a reply. */
      noReply: boolean;
    }
  | {
      transport: 'HTTP';
      /** Provider failure kind from the wrapper (AUTH, RATE_LIMITED, TIMEOUT, UNAVAILABLE, …). */
      kind: string;
      httpStatus: number | null;
      /** The provider's sanitised error text: used only to spot quota and throttle answers. */
      providerMessage: string | null;
    }
  | {
      /** The mailbox can't be used at all (credentials missing, token refused, not connected). */
      transport: 'MAILBOX';
      code: string;
    }
  | {
      /** Anything unexpected after the message may have left: treated as "maybe sent". */
      transport: 'UNKNOWN';
    };

/** Maps nodemailer's `command` of a failed submission to its stage. */
export function smtpStage(command: string | null | undefined): SmtpStage {
  if (!command) return 'UNKNOWN';
  const c = command.toUpperCase();
  if (c === 'CONN' || c === 'EHLO' || c === 'HELO' || c === 'LHLO' || c === 'STARTTLS') {
    return 'CONNECT';
  }
  if (c.startsWith('AUTH')) return 'AUTH';
  if (c.startsWith('MAIL FROM') || c.startsWith('RCPT TO')) return 'ENVELOPE';
  if (c === 'DATA' || c === 'MESSAGE' || c === 'STREAM') return 'DATA';
  return 'UNKNOWN';
}

/** The RFC 3463 enhanced status code at the start of an SMTP reply text, if any. */
export function enhancedStatusOf(response: string | null | undefined): string | null {
  if (!response) return null;
  const match = /\b([245]\.\d{1,3}\.\d{1,3})\b/.exec(response);
  return match ? match[1]! : null;
}
