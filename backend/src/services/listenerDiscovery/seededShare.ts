import { getSeededRandom } from "../artistSlotAllocation";

/**
 * A stable number above 0 and up to 1 for a seed. The mixing steps (the
 * finalizer of MurmurHash3) spread seeds that differ in the date only.
 */
export function seededShare(seed: string): number {
    let bits = getSeededRandom(seed);
    bits = Math.imul(bits ^ (bits >>> 16), 0x85ebca6b);
    bits = Math.imul(bits ^ (bits >>> 13), 0xc2b2ae35);
    bits ^= bits >>> 16;
    return ((bits >>> 0) + 1) / 2 ** 32;
}
