import { KeyObject, createHash, createPublicKey, sign } from 'crypto';

/** Node can read certificates but cannot make a certificate request (PKCS#10), so the few DER pieces are put together here. */
const der = (tag: number, ...parts: Buffer[]): Buffer => {
  const body = Buffer.concat(parts);
  if (body.length < 0x80) return Buffer.concat([Buffer.from([tag, body.length]), body]);
  const hex = body.length.toString(16);
  const len = Buffer.from(hex.length % 2 ? `0${hex}` : hex, 'hex');
  return Buffer.concat([Buffer.from([tag, 0x80 | len.length]), len, body]);
};
const SEQUENCE = 0x30, SET = 0x31, UTF8 = 0x0c, BITS = 0x03, ATTRIBUTES = 0xa0;
const OID_O = Buffer.from('060355040a', 'hex');
const OID_CN = Buffer.from('0603550403', 'hex');
const ECDSA_SHA256 = Buffer.from('300a06082a8648ce3d040302', 'hex');
const VERSION_0 = Buffer.from('020100', 'hex');

const name = (oid: Buffer, value: string) => der(SET, der(SEQUENCE, oid, der(UTF8, Buffer.from(value, 'utf8'))));

/** Certificate request signed with SHA-256: O = the society, CN = the server ID. */
export function createCertificateRequest(key: KeyObject, society: string, serverId: string): string {
  const info = der(
    SEQUENCE,
    VERSION_0,
    der(SEQUENCE, name(OID_O, society), name(OID_CN, serverId)),
    createPublicKey(key).export({ type: 'spki', format: 'der' }),
    der(ATTRIBUTES),
  );
  const request = der(SEQUENCE, info, ECDSA_SHA256, der(BITS, Buffer.from([0]), sign('sha256', info, key)));
  return `-----BEGIN CERTIFICATE REQUEST-----\n${request.toString('base64').replace(/(.{64})(?=.)/g, '$1\n')}\n-----END CERTIFICATE REQUEST-----\n`;
}

/**
 * Same value as `openssl req -in server.csr -noout -pubkey | openssl pkey -pubin -outform DER | openssl sha256`, which
 * Kova runs before signing. Taken over the DER form: the text form has other line endings on Windows, so another hash.
 */
export function publicKeyFingerprint(key: KeyObject): string {
  return createHash('sha256').update(createPublicKey(key).export({ type: 'spki', format: 'der' })).digest('hex');
}
