import type { Rm } from './engine-t2t3.js';
import { generateEmailHtml } from './engine-t2t3.js';

const API_BASE_URL = import.meta.env.VITE_API_BASE_URL || 'https://square-incentive.onrender.com';

function isPromo(rm: Rm): boolean {
  return Array.isArray(rm.blocks) && rm.blocks.length > 0;
}

function buildPromoAttachment(rm: Rm): { html: string; fileName: string } {
  const { emailHtml } = generateEmailHtml(rm);
  const ddShort = rm.calc?.ddShort || 'DD';
  return { html: emailHtml, fileName: `${rm.empCode}_${ddShort}DD.html` };
}

export function buildEmailSubject(rm: Rm): string {
  const ddMonth = rm.calc?.ddLabel?.replace(/\s*\d{4}$/, '') || 'Dollar';
  return `${ddMonth} Dollar Day - Incentive Statement - ${rm.empCode}`;
}

export function buildEmailBody(rm: Rm): string {
  const ddMonth = rm.calc?.ddLabel?.replace(/\s*\d{4}$/, '') || 'Dollar';
  return (
    `Hi ${rm.name},\n\n` +
    `Please find attached the detailed Incentive Statement for the ${ddMonth} Dollar Day.\n\n` +
    `Regards,\nIncentive Team\nSquare Yards`
  );
}

export type SendVia = 'sendgrid' | 'smtp';

export interface SendResult {
  empCode: string;
  success: boolean;
  error?: string;
  status?: number;
  via?: SendVia;
}

export function attachmentFileName(rm: Rm): string {
  const ddShort = rm.calc?.ddShort || 'DD';
  const ext = isPromo(rm) ? 'html' : 'pdf';
  return `${rm.empCode}_${ddShort}DD.${ext}`;
}

export async function sendEmail(
  rm: Rm,
  ccEmails: string[],
  smtpUser?: string,
  smtpPass?: string,
  fromEmail?: string,
  fromName?: string
): Promise<SendResult> {
  try {
    const payload: Record<string, unknown> = {
      Rm: rm,
      Tier: 't2t3',
      RecipientEmail: rm.email,
      RecipientName: rm.name,
      Subject: buildEmailSubject(rm),
      Body: buildEmailBody(rm),
      CcEmails: ccEmails,
      DdShort: rm.calc?.ddShort,
    };
    if (isPromo(rm)) {
      const att = buildPromoAttachment(rm);
      payload.PreRenderedHtml = att.html;
      payload.AttachmentFileName = att.fileName;
    }
    if (smtpUser && smtpPass) {
      payload.SmtpUser = smtpUser;
      payload.SmtpPass = smtpPass;
    }
    if (fromEmail) payload.FromEmail = fromEmail;
    if (fromName) payload.FromName = fromName;
    const res = await fetch(`${API_BASE_URL}/api/email/send`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(payload),
    });

    if (!res.ok) {
      const data = (await res.json().catch(() => ({}))) as { error?: string };
      return { empCode: rm.empCode, success: false, error: data.error || `HTTP ${res.status}`, status: res.status };
    }
    const data = (await res.json().catch(() => ({}))) as { via?: SendVia };
    return { empCode: rm.empCode, success: true, status: res.status, via: data.via };
  } catch (e) {
    return { empCode: rm.empCode, success: false, error: e instanceof Error ? e.message : String(e) };
  }
}

export async function sendTestEmail(
  rm: Rm,
  testEmail: string,
  smtpUser?: string,
  smtpPass?: string,
  fromEmail?: string,
  fromName?: string,
  ccEmails?: string[]
): Promise<{ success: boolean; error?: string; via?: string }> {
  try {
    const payload: Record<string, unknown> = {
      Rm: rm,
      Tier: 't2t3',
      TestEmail: testEmail,
      Subject: buildEmailSubject(rm),
      Body: buildEmailBody(rm),
    };
    if (isPromo(rm)) {
      const att = buildPromoAttachment(rm);
      payload.PreRenderedHtml = att.html;
      payload.AttachmentFileName = att.fileName;
    }
    if (smtpUser && smtpPass) {
      payload.SmtpUser = smtpUser;
      payload.SmtpPass = smtpPass;
    }
    if (fromEmail) payload.FromEmail = fromEmail;
    if (fromName) payload.FromName = fromName;
    if (ccEmails && ccEmails.length > 0) payload.CcEmails = ccEmails;
    const res = await fetch(`${API_BASE_URL}/api/email/test-send`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(payload),
    });
    const data = (await res.json()) as { success?: boolean; error?: string; via?: string };
    return { success: !!data.success, error: data.error, via: data.via };
  } catch (e) {
    return { success: false, error: e instanceof Error ? e.message : String(e) };
  }
}

export async function testSmtp(smtpUser: string, smtpPass: string): Promise<{ success: boolean; error?: string }> {
  try {
    const res = await fetch(`${API_BASE_URL}/api/email/test`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ SmtpUser: smtpUser, SmtpPass: smtpPass }),
    });
    const data = (await res.json()) as { success?: boolean; error?: string };
    return { success: !!data.success, error: data.error };
  } catch (e) {
    return { success: false, error: e instanceof Error ? e.message : String(e) };
  }
}
