import { apiFetch } from '../http';
import type { SendResult } from '../useSendCycle';

export interface MailerStatus {
  configured: boolean;
  defaultFromEmail: string;
  defaultFromName: string;
  sandbox?: boolean;
}

export async function getMailerStatus(): Promise<MailerStatus | null> {
  try {
    const res = await apiFetch('/api/mailer/status');
    if (!res.ok) return null;
    return (await res.json()) as MailerStatus;
  } catch {
    return null;
  }
}

export interface MailPayload {
  To: string;
  ToName?: string;
  Cc?: string[];
  Subject: string;
  Html: string;
  FromEmail?: string;
  FromName?: string;
  ReplyTo?: string;
  Categories?: string[];
  CampaignKey?: string;
  RecipientKey?: string;
}

async function post(path: string, payload: MailPayload, key: string): Promise<SendResult & { messageId?: string }> {
  try {
    const res = await apiFetch(path, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(payload),
    });
    const data = (await res.json().catch(() => ({}))) as { error?: string; messageId?: string };
    if (!res.ok) return { empCode: key, success: false, error: data.error || `HTTP ${res.status}`, status: res.status };
    return { empCode: key, success: true, status: res.status, via: 'sendgrid', messageId: data.messageId };
  } catch (e) {
    return { empCode: key, success: false, error: e instanceof Error ? e.message : String(e) };
  }
}

export function sendMail(payload: MailPayload, key: string) {
  return post('/api/mailer/send', payload, key);
}

export function sendTestMail(payload: MailPayload) {
  return post('/api/mailer/test-send', payload, payload.To);
}
