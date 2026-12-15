import { BlockList, isIP } from "node:net";

type AddressFamily = "ipv4" | "ipv6";

interface BlockedSubnet {
    address: string;
    prefix: number;
    family: AddressFamily;
}

const LAN_SUBNETS: readonly BlockedSubnet[] = [
    { address: "10.0.0.0", prefix: 8, family: "ipv4" },
    { address: "172.16.0.0", prefix: 12, family: "ipv4" },
    { address: "192.168.0.0", prefix: 16, family: "ipv4" },
    { address: "fc00::", prefix: 7, family: "ipv6" },
];

const BLOCKED_SUBNETS: readonly BlockedSubnet[] = [
    ...LAN_SUBNETS,
    { address: "0.0.0.0", prefix: 8, family: "ipv4" },
    { address: "100.64.0.0", prefix: 10, family: "ipv4" },
    { address: "127.0.0.0", prefix: 8, family: "ipv4" },
    { address: "169.254.0.0", prefix: 16, family: "ipv4" },
    { address: "192.0.0.0", prefix: 24, family: "ipv4" },
    { address: "192.0.2.0", prefix: 24, family: "ipv4" },
    { address: "192.88.99.0", prefix: 24, family: "ipv4" },
    { address: "198.18.0.0", prefix: 15, family: "ipv4" },
    { address: "198.51.100.0", prefix: 24, family: "ipv4" },
    { address: "203.0.113.0", prefix: 24, family: "ipv4" },
    { address: "224.0.0.0", prefix: 4, family: "ipv4" },
    { address: "240.0.0.0", prefix: 4, family: "ipv4" },
    { address: "::", prefix: 128, family: "ipv6" },
    { address: "::1", prefix: 128, family: "ipv6" },
    { address: "64:ff9b:1::", prefix: 48, family: "ipv6" },
    { address: "100::", prefix: 64, family: "ipv6" },
    { address: "100:0:0:1::", prefix: 64, family: "ipv6" },
    { address: "2001::", prefix: 23, family: "ipv6" },
    { address: "2001:db8::", prefix: 32, family: "ipv6" },
    { address: "2002::", prefix: 16, family: "ipv6" },
    { address: "3fff::", prefix: 20, family: "ipv6" },
    { address: "5f00::", prefix: 16, family: "ipv6" },
    { address: "fe80::", prefix: 10, family: "ipv6" },
    { address: "ff00::", prefix: 8, family: "ipv6" },
];

// These more-specific IANA assignments remain globally reachable even though
// their containing protocol-assignment blocks are denied above.
const ALLOWED_SUBNETS: readonly BlockedSubnet[] = [
    { address: "192.0.0.9", prefix: 32, family: "ipv4" },
    { address: "192.0.0.10", prefix: 32, family: "ipv4" },
    { address: "2001:1::1", prefix: 128, family: "ipv6" },
    { address: "2001:1::2", prefix: 128, family: "ipv6" },
    { address: "2001:1::3", prefix: 128, family: "ipv6" },
    { address: "2001:3::", prefix: 32, family: "ipv6" },
    { address: "2001:4:112::", prefix: 48, family: "ipv6" },
    { address: "2001:30::", prefix: 28, family: "ipv6" },
];

function addressList(subnets: readonly BlockedSubnet[]): BlockList {
    const list = new BlockList();
    for (const { address, prefix, family } of subnets) {
        list.addSubnet(address, prefix, family);
    }
    return list;
}

const blockedAddresses = addressList(BLOCKED_SUBNETS);
const allowedAddresses = addressList(ALLOWED_SUBNETS);
const lanAddresses = addressList(LAN_SUBNETS);
const globalIpv6 = addressList([
    { address: "2000::", prefix: 3, family: "ipv6" },
]);
// Azure host services and the AWS and Google IPv6 metadata networks.
const platformAddresses = addressList([
    { address: "168.63.129.16", prefix: 32, family: "ipv4" },
    { address: "fd00:ec2::", prefix: 64, family: "ipv6" },
    { address: "fd20:ce::", prefix: 64, family: "ipv6" },
]);

function stripAddressDecorators(address: string): string {
    const withoutBrackets = address.replace(/^\[|\]$/g, "");
    return withoutBrackets.split("%", 1)[0].toLowerCase();
}

function decodeMappedIpv4Address(address: string): string | null {
    const match = /^::ffff:([0-9a-f]{1,4}):([0-9a-f]{1,4})$/i.exec(address);
    if (!match) return null;
    const high = Number.parseInt(match[1], 16);
    const low = Number.parseInt(match[2], 16);
    return `${high >> 8}.${high & 0xff}.${low >> 8}.${low & 0xff}`;
}

/** Returns whether an IP address is denied by the shared outbound SSRF policy. */
export function isBlockedAddress(address: string): boolean {
    const normalized = stripAddressDecorators(address);
    const mappedIpv4 = decodeMappedIpv4Address(normalized);
    if (mappedIpv4) {
        return (
            !allowedAddresses.check(mappedIpv4, "ipv4") &&
            blockedAddresses.check(mappedIpv4, "ipv4")
        );
    }
    const family = isIP(normalized);
    if (family === 0) return true;
    const addressFamily = family === 4 ? "ipv4" : "ipv6";
    return (
        !allowedAddresses.check(normalized, addressFamily) &&
        blockedAddresses.check(normalized, addressFamily)
    );
}

/** Allow private network answers only for named admin integrations. */
export function isAdminTestAddress(
    address: string,
    allowLan: boolean,
): boolean {
    const family = isIP(address);
    if (!family || address.includes("%")) return false;
    const type = family === 4 ? "ipv4" : "ipv6";
    if (platformAddresses.check(address, type)) return false;
    if (lanAddresses.check(address, type)) return allowLan;
    if (family === 6 && !globalIpv6.check(address, type)) return false;
    return !isBlockedAddress(address);
}
