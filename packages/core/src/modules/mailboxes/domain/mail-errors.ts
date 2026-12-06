import {
  MAILBOX_ERROR_MESSAGES,
  type MailboxErrorCode,
  type MailboxTestFailure,
} from '@lga/contracts';

// Maps SMTP (nodemailer) and IMAP (imapflow) failures to the specific errors of PRD MBX-02 AC2.
// Pure: takes the error's shape, never the error object, so tests need no sockets.

export interface MailErrorShape {
  /** Node or library error code: ECONNREFUSED, EAUTH, ETIMEDOUT, CERT_HAS_EXPIRED, … */
  code?: string | undefined;
  /** SMTP reply code (535, 534, …). */
  responseCode?: number | undefined;
  /** Server reply text (SMTP response, IMAP response text). */
  response?: string | undefined;
  message?: string | undefined;
  /** imapflow sets this when LOGIN or AUTHENTICATE is rejected. */
  authenticationFailed?: boolean | undefined;
  /** imapflow's IMAP response code, e.g. AUTHENTICATIONFAILED. */
  serverResponseCode?: string | undefined;
}

const APP_PASSWORD =
  /application-specific password|app password|\b534[- ]5\.7\.9\b|InvalidSecondFactor|WebLoginRequired/i;
const AUTH =
  /AUTHENTICATIONFAILED|authentication (failed|unsuccessful)|invalid credentials|LOGIN failed|username and password not accepted|\b535\b|bad credentials/i;
const TLS_CODES =
  /^(CERT_|DEPTH_ZERO_SELF_SIGNED_CERT|SELF_SIGNED_CERT_IN_CHAIN|UNABLE_TO_VERIFY_LEAF_SIGNATURE|UNABLE_TO_GET_ISSUER_CERT|ERR_TLS_|ERR_SSL_|EPROTO$|ETLS$)/;
const TLS_TEXT =
  /certificate|self[- ]signed|wrong version number|ssl routines|tls|starttls|handshake/i;
const TIMEOUT_CODES = /^(ETIMEDOUT|ETIMEOUT|ESOCKETTIMEDOUT|CONNECT_TIMEOUT|GREETING_TIMEOUT)$/;
const UNREACHABLE_CODES =
  /^(ECONNREFUSED|ENOTFOUND|EHOSTUNREACH|ENETUNREACH|ECONNRESET|EAI_AGAIN|ECONNECTION|EPIPE|NoConnection|EDNS)$/;

export function mailErrorCode(e: MailErrorShape): MailboxErrorCode {
  const text = [e.response, e.message].filter(Boolean).join(' ');
  if (e.code === 'HOST_NOT_ALLOWED') return 'HOST_NOT_ALLOWED';
  if (e.code === 'HOST_UNREACHABLE') return 'HOST_UNREACHABLE';
  if (e.code === 'TIMEOUT') return 'TIMEOUT';
  if (APP_PASSWORD.test(text)) return 'APP_PASSWORD_REQUIRED';
  if (
    e.authenticationFailed === true ||
    e.serverResponseCode === 'AUTHENTICATIONFAILED' ||
    e.code === 'EAUTH' ||
    e.responseCode === 535 ||
    AUTH.test(text)
  ) {
    return 'AUTH_FAILED';
  }
  if (e.code && TLS_CODES.test(e.code)) return 'TLS_ERROR';
  if (e.code && TIMEOUT_CODES.test(e.code)) return 'TIMEOUT';
  if (/timed? ?out|greeting never received/i.test(text)) return 'TIMEOUT';
  if (e.code && UNREACHABLE_CODES.test(e.code)) return 'HOST_UNREACHABLE';
  // nodemailer wraps socket errors as ESOCKET with the Node code in the message.
  if (/\b(ECONNREFUSED|ENOTFOUND|EHOSTUNREACH|ENETUNREACH|ECONNRESET|EAI_AGAIN)\b/.test(text)) {
    return 'HOST_UNREACHABLE';
  }
  if (TLS_TEXT.test(text)) return 'TLS_ERROR';
  return 'UNKNOWN';
}

/** The failure the UI shows, on the field the user should fix. */
export function mailFailure(server: 'smtp' | 'imap', code: MailboxErrorCode): MailboxTestFailure {
  const field: MailboxTestFailure['field'] =
    code === 'AUTH_FAILED' || code === 'APP_PASSWORD_REQUIRED'
      ? 'password'
      : code === 'TLS_ERROR'
        ? `${server}.port`
        : `${server}.host`;
  return { code, server, field, message: MAILBOX_ERROR_MESSAGES[code] };
}

/** Errors that mean the saved credentials are no longer accepted (→ DISCONNECTED). */
export function isAuthError(code: MailboxErrorCode): boolean {
  return code === 'AUTH_FAILED' || code === 'APP_PASSWORD_REQUIRED';
}
