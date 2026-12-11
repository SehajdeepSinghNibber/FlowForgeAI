import { lookup as dnsLookup } from 'node:dns';
import { BlockList, isIP, type LookupFunction } from 'node:net';

const blockedV4 = new BlockList();
for (const [network, prefix] of [
  ['0.0.0.0', 8],
  ['10.0.0.0', 8],
  ['100.64.0.0', 10], // carrier-grade NAT
  ['127.0.0.0', 8],
  ['169.254.0.0', 16], // link-local, including cloud metadata
  ['172.16.0.0', 12],
  ['192.0.0.0', 24],
  ['192.0.2.0', 24],
  ['192.88.99.0', 24],
  ['192.168.0.0', 16],
  ['198.18.0.0', 15],
  ['198.51.100.0', 24],
  ['203.0.113.0', 24],
  ['224.0.0.0', 3], // multicast, reserved, broadcast
] as const) {
  blockedV4.addSubnet(network, prefix, 'ipv4');
}

/** Only global unicast is public; everything else (loopback, ULA, mapped IPv4, NAT64) is refused. */
const globalV6 = new BlockList();
globalV6.addSubnet('2000::', 3, 'ipv6');
const blockedV6 = new BlockList();
for (const [network, prefix] of [
  ['2001::', 23], // IETF assignments, including Teredo, which embeds IPv4 addresses
  ['2001:db8::', 32],
  ['2002::', 16], // 6to4, embeds IPv4 addresses
  ['3fff::', 20],
] as const) {
  blockedV6.addSubnet(network, prefix, 'ipv6');
}

export function isPublicAddress(address: string): boolean {
  const family = isIP(address);
  if (family === 4) return !blockedV4.check(address, 'ipv4');
  if (family === 6) return globalV6.check(address, 'ipv6') && !blockedV6.check(address, 'ipv6');
  return false;
}

export class BlockedAddressError extends Error {
  constructor() {
    super('address is not public');
    this.name = 'BlockedAddressError';
  }
}

export interface NetworkPolicy {
  lookup: LookupFunction;
  isAllowed: (address: string) => boolean;
}

/**
 * DNS resolution that refuses non-public answers. Used as the socket's own `lookup`, so the checked
 * address is the one connected to and a second DNS answer cannot slip in (DNS rebinding).
 */
export function guardedLookup({ lookup, isAllowed }: NetworkPolicy): LookupFunction {
  return (hostname, options, callback) => {
    lookup(hostname, options, (err, address, family) => {
      if (err) return callback(err, address, family);
      const addresses = Array.isArray(address) ? address.map((a) => a.address) : [address];
      if (addresses.length === 0 || !addresses.every(isAllowed)) {
        return callback(new BlockedAddressError(), [], 0);
      }
      callback(null, address, family);
    });
  };
}

export const PUBLIC_INTERNET: NetworkPolicy = {
  lookup: dnsLookup as LookupFunction,
  isAllowed: isPublicAddress,
};
