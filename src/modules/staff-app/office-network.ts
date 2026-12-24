import { BlockList, isIPv4, isIPv6 } from 'net';

/** Addresses that only exist inside a building's own network. */
const OFFICE = new BlockList();
OFFICE.addSubnet('127.0.0.0', 8, 'ipv4');
OFFICE.addSubnet('10.0.0.0', 8, 'ipv4');
OFFICE.addSubnet('172.16.0.0', 12, 'ipv4');
OFFICE.addSubnet('192.168.0.0', 16, 'ipv4');
OFFICE.addSubnet('169.254.0.0', 16, 'ipv4');
OFFICE.addAddress('::1', 'ipv6');
OFFICE.addSubnet('fc00::', 7, 'ipv6');
OFFICE.addSubnet('fe80::', 10, 'ipv6');

/** Added by tunnels and proxies. A phone on the office Wi-Fi talks to the server directly and sends none of them. */
const PASSED_ON = [
  'forwarded', 'x-forwarded-for', 'x-forwarded-host', 'x-forwarded-proto', 'x-real-ip', 'true-client-ip',
  'cf-connecting-ip', 'cf-ray', 'cdn-loop', 'via',
];

/**
 * ES-1252: did this request come straight from the office network? The socket's own address decides. The internet tunnel runs on
 * the server PC and so has an office address too: it is known by the headers it adds, whatever they say.
 */
export function isFromOffice(req: { socket?: { remoteAddress?: string }; headers: Record<string, unknown> }): boolean {
  if (PASSED_ON.some((h) => req.headers[h] !== undefined)) return false;
  const address = String(req.socket?.remoteAddress ?? '').replace(/^::ffff:(?=\d+\.)/i, '').replace(/%.*$/, '');
  return isIPv4(address) ? OFFICE.check(address, 'ipv4') : isIPv6(address) && OFFICE.check(address, 'ipv6');
}
