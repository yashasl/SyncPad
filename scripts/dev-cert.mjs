// Creates a local certificate authority and a localhost certificate for HTTPS mode
// (docker-compose.tls.yml). Usage: npm run cert:dev [-- --force]
//
// Writes docker/nginx/certs/{cert.pem,key.pem,ca.pem}. The CA's private key is never saved, so
// trusting ca.pem only ever trusts this one certificate. For a real deployment put your own
// cert.pem (full chain) and key.pem in the same folder instead.
import 'reflect-metadata';
import { existsSync, mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import * as x509 from '@peculiar/x509';

const DIR = join(import.meta.dirname, '..', 'docker', 'nginx', 'certs');
const ALG = { name: 'ECDSA', namedCurve: 'P-256', hash: 'SHA-256' };
const DAY = 86_400_000;

if (existsSync(join(DIR, 'cert.pem')) && !process.argv.includes('--force')) {
  console.log(`${join(DIR, 'cert.pem')} already exists; use --force to replace it.`);
  process.exit(0);
}

const serial = () => Buffer.from(crypto.getRandomValues(new Uint8Array(16))).toString('hex');
const notBefore = new Date(Date.now() - 60_000);

const caKeys = await crypto.subtle.generateKey(ALG, false, ['sign', 'verify']);
const ca = await x509.X509CertificateGenerator.createSelfSigned({
  serialNumber: serial(),
  name: 'CN=SyncPad local development CA',
  notBefore,
  notAfter: new Date(Date.now() + 397 * DAY),
  signingAlgorithm: ALG,
  keys: caKeys,
  extensions: [
    new x509.BasicConstraintsExtension(true, 0, true),
    new x509.KeyUsagesExtension(x509.KeyUsageFlags.keyCertSign | x509.KeyUsageFlags.cRLSign, true),
    await x509.SubjectKeyIdentifierExtension.create(caKeys.publicKey),
  ],
});

const keys = await crypto.subtle.generateKey(ALG, true, ['sign', 'verify']);
const cert = await x509.X509CertificateGenerator.create({
  serialNumber: serial(),
  subject: 'CN=localhost',
  issuer: ca.subject,
  notBefore,
  notAfter: new Date(Date.now() + 397 * DAY),
  signingAlgorithm: ALG,
  publicKey: keys.publicKey,
  signingKey: caKeys.privateKey,
  extensions: [
    new x509.BasicConstraintsExtension(false, undefined, true),
    new x509.KeyUsagesExtension(x509.KeyUsageFlags.digitalSignature, true),
    new x509.ExtendedKeyUsageExtension([x509.ExtendedKeyUsage.serverAuth]),
    new x509.SubjectAlternativeNameExtension([
      { type: 'dns', value: 'localhost' },
      { type: 'ip', value: '127.0.0.1' },
      { type: 'ip', value: '::1' },
    ]),
    await x509.AuthorityKeyIdentifierExtension.create(caKeys.publicKey),
  ],
});

const pkcs8 = await crypto.subtle.exportKey('pkcs8', keys.privateKey);
mkdirSync(DIR, { recursive: true });
// nginx in the container runs as another user (uid 101), so the key must be readable by it.
// This is a throwaway localhost key; never reuse it anywhere else.
writeFileSync(join(DIR, 'key.pem'), x509.PemConverter.encode(pkcs8, 'PRIVATE KEY'));
writeFileSync(join(DIR, 'cert.pem'), cert.toString('pem') + '\n');
writeFileSync(join(DIR, 'ca.pem'), ca.toString('pem') + '\n');
console.log(`Wrote cert.pem, key.pem and ca.pem to ${DIR}`);
console.log('Optional: trust ca.pem in your browser/OS to remove the certificate warning.');
