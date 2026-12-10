import nodemailer from 'nodemailer';
import type { Logger } from '@flowforge/server-core';

export interface MailMessage {
  to: string;
  subject: string;
  text: string;
}

export interface Mailer {
  send(message: MailMessage): Promise<void>;
}

export interface SmtpOptions {
  host: string;
  port: number;
  secure: boolean;
  user?: string | undefined;
  pass?: string | undefined;
  from: string;
}

/** SMTP mailer (Mailpit locally, any SMTP provider in production). */
export function createSmtpMailer(options: SmtpOptions): Mailer {
  const transport = nodemailer.createTransport({
    host: options.host,
    port: options.port,
    secure: options.secure,
    ...(options.user && { auth: { user: options.user, pass: options.pass } }),
  });
  return {
    async send(message) {
      await transport.sendMail({ from: options.from, ...message });
    },
  };
}

/**
 * Sends without failing the caller: email delivery problems are logged, never surfaced to
 * clients (that would also reveal whether an account exists). Users can request a resend.
 */
export function deliver(mailer: Mailer, logger: Logger, message: MailMessage): Promise<void> {
  return mailer.send(message).catch((err: unknown) => {
    logger.error({ err, subject: message.subject }, 'email delivery failed');
  });
}

export const emails = {
  verifyEmail: (to: string, name: string, link: string): MailMessage => ({
    to,
    subject: 'Verify your FlowForge AI email address',
    text: `Hi ${name},\n\nConfirm your email address by opening this link (valid for 24 hours):\n\n${link}\n\nIf you did not create a FlowForge AI account, you can ignore this email.`,
  }),
  accountExists: (to: string, loginLink: string, resetLink: string): MailMessage => ({
    to,
    subject: 'Someone tried to register with your email',
    text: `Someone tried to create a FlowForge AI account with this email address, but an account already exists.\n\nSign in: ${loginLink}\nForgot your password? ${resetLink}\n\nIf this wasn't you, no action is needed.`,
  }),
  resetPassword: (to: string, link: string): MailMessage => ({
    to,
    subject: 'Reset your FlowForge AI password',
    text: `Open this link to choose a new password (valid for 30 minutes, single use):\n\n${link}\n\nAll your sessions will be signed out. If you did not request this, ignore this email.`,
  }),
  invitation: (to: string, orgName: string, role: string, link: string): MailMessage => ({
    to,
    subject: `You've been invited to ${orgName} on FlowForge AI`,
    text: `You have been invited to join ${orgName} as ${role}.\n\nAccept the invitation (valid for 7 days):\n\n${link}\n\nYou must sign in with this email address to accept.`,
  }),
};
