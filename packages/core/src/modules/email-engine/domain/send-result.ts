import type { MailSendFailure } from '../../mailboxes/domain/index.js';

// Provider result mapping (07 §4.3, ADR-0023, ADR-0060). Pure. The one rule that matters most:
// when the message may have left (no reply after DATA started, a timeout after an HTTP submit,
// anything unexpected), the outcome is UNCERTAIN: never retried, the stuck-send reconciler
// decides, and it never resends when delivery is uncertain.

export type SendFailureClass =
  'TRANSIENT' | 'AUTH' | 'THROTTLE' | 'HARD_BOUNCE' | 'PERMANENT' | 'UNCERTAIN';

export interface ClassifiedFailure {
  class: SendFailureClass;
  /** Stable code for `messages.error_code`: no addresses and no server text. */
  code: string;
}

const THROTTLE_TEXT =
  /quota|rate ?limit|ratelimitexceeded|limit exceeded|submissionquota|sending limit|too many messages/i;

export function classifySendFailure(failure: MailSendFailure): ClassifiedFailure {
  switch (failure.transport) {
    case 'UNKNOWN':
      return { class: 'UNCERTAIN', code: 'UNKNOWN_ERROR' };
    case 'MAILBOX':
      return failure.code === 'AUTH_FAILED' ||
        failure.code === 'APP_PASSWORD_REQUIRED' ||
        failure.code === 'CREDENTIALS_MISSING'
        ? { class: 'AUTH', code: `MAILBOX_${failure.code}` }
        : { class: 'TRANSIENT', code: `MAILBOX_${failure.code}` };
    case 'HTTP':
      return classifyHttp(failure);
    case 'SMTP':
      return classifySmtp(failure);
  }
}

function classifyHttp(f: Extract<MailSendFailure, { transport: 'HTTP' }>): ClassifiedFailure {
  const code = `HTTP_${f.httpStatus ?? f.kind}`;
  if (f.kind === 'TIMEOUT') return { class: 'UNCERTAIN', code: 'HTTP_TIMEOUT' };
  // A network failure without an answer: the request may have reached the provider.
  if (f.kind === 'UNAVAILABLE' && f.httpStatus === null) {
    return { class: 'UNCERTAIN', code: 'HTTP_NO_RESPONSE' };
  }
  // A 2xx the adapter could not read: the provider took it.
  if (f.kind === 'INVALID_RESPONSE') return { class: 'UNCERTAIN', code: 'HTTP_INVALID_RESPONSE' };
  if (f.kind === 'QUOTA_EXHAUSTED' || f.kind === 'PLAN_LIMITED') return { class: 'THROTTLE', code };
  if (f.providerMessage && THROTTLE_TEXT.test(f.providerMessage) && f.kind !== 'AUTH') {
    return { class: 'THROTTLE', code };
  }
  if (f.kind === 'AUTH') return { class: 'AUTH', code };
  if (f.kind === 'RATE_LIMITED' || f.kind === 'UNAVAILABLE' || f.kind === 'CIRCUIT_OPEN') {
    return { class: 'TRANSIENT', code };
  }
  if (f.kind === 'NOT_CONNECTED') return { class: 'AUTH', code };
  return { class: 'PERMANENT', code };
}

function classifySmtp(f: Extract<MailSendFailure, { transport: 'SMTP' }>): ClassifiedFailure {
  const reply = f.responseCode;
  const status = f.enhancedStatus;
  if (f.stage === 'AUTH' || reply === 535 || f.code === 'EAUTH') {
    return { class: 'AUTH', code: `SMTP_AUTH${reply ? `_${reply}` : ''}` };
  }
  if (reply === null) {
    // No answer from the server. Before DATA nothing can have been accepted; from DATA on (or
    // when we can't tell where it stopped) the message may have been delivered.
    if (f.stage === 'CONNECT' || f.stage === 'ENVELOPE') {
      return { class: 'TRANSIENT', code: `SMTP_${f.stage}_${f.code ?? 'NO_REPLY'}` };
    }
    return { class: 'UNCERTAIN', code: `SMTP_${f.stage}_NO_REPLY` };
  }
  const code = `SMTP_${reply}${status ? `_${status}` : ''}`;
  if (reply >= 200 && reply < 300) return { class: 'UNCERTAIN', code };
  if (reply >= 400 && reply < 500) return { class: 'TRANSIENT', code };
  // 5xx: a definite refusal.
  if (status?.startsWith('5.1.') || (f.stage === 'ENVELOPE' && reply === 550 && !status)) {
    return { class: 'HARD_BOUNCE', code };
  }
  if (status?.startsWith('5.7.')) return { class: 'THROTTLE', code };
  return { class: 'PERMANENT', code };
}
