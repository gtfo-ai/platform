/**
 * The forms an SMTP credential takes on the wire, so the channel's redactor knows every one of them
 * (TD-039 decision 7, BACKLOG 1682).
 *
 * A server's answer is the text an `smtp` error carries, and a server may quote what it was sent:
 * a `535` that echoes the AUTH argument is the failure this exists for. The password in plain text
 * is not the only spelling to look for:
 *
 *  - **AUTH PLAIN** sends one base64 argument, `authzid \0 user \0 password` with an empty authzid
 *    (RFC 4616 § 2) — which is what nodemailer builds;
 *  - **AUTH LOGIN** sends the user name and the password as two separate base64 lines.
 *
 * So the channel's exact-match redactor carries the password, the PLAIN argument, and the LOGIN
 * password and user name — the user name because in its base64 form it is a credential-bearing
 * line of the login exchange, not configuration anybody chose to show (`username` itself is
 * configuration and is shown back to the administrator in plain text). Each is a named entry, so a
 * redacted error reads which form was found.
 */
import { bindingSecretRedactor, type SecretRedactor } from '@platform/application';
import { SMTP_PROVIDER_ID } from './config.js';

const base64 = (text: string): string => Buffer.from(text, 'utf8').toString('base64');

/** The base64 argument of `AUTH PLAIN` with an empty authorisation identity (RFC 4616). */
export const authPlainArgument = (username: string, password: string): string =>
  base64(`\0${username}\0${password}`);

/** The two base64 lines of `AUTH LOGIN`: the user name, then the password. */
export const authLoginLines = (
  username: string,
  password: string,
): { readonly username: string; readonly password: string } => ({
  username: base64(username),
  password: base64(password),
});

/**
 * The channel's own credential redactor: the password and its three wire forms. Composed by the
 * adapter over the caller's redactor, so a caller that passes `noSecretsRedactor()` cannot disarm
 * it.
 */
export const smtpCredentialRedactor = (username: string, password: string): SecretRedactor => {
  const login = authLoginLines(username, password);
  return bindingSecretRedactor([
    { name: `${SMTP_PROVIDER_ID}:password`, value: password },
    { name: `${SMTP_PROVIDER_ID}:auth_plain`, value: authPlainArgument(username, password) },
    { name: `${SMTP_PROVIDER_ID}:auth_login_password`, value: login.password },
    { name: `${SMTP_PROVIDER_ID}:auth_login_username`, value: login.username },
  ]);
};
