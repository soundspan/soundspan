/** Words for station tuning values. */

/** Describe a slider position between two named ends. */
function describePosition(
    value: number,
    low: string,
    high: string,
    middle: string,
): string {
    if (value === 50) return middle;
    const end = value < 50 ? low : high;
    const distance = Math.abs(value - 50);
    if (distance === 50) return `Only ${end}`;
    return distance >= 30 ? `Mostly ${end}` : `More ${end}`;
}

/** Describe the discovery slider: 0 is familiar and 100 is discovery. */
export const describeDiscovery = (discovery: number): string =>
    describePosition(discovery, "familiar", "discovery", "Balanced");

/** Describe the energy setting. Null means any energy. */
export function describeEnergy(energy: number | null): string {
    if (energy === null) return "Any";
    if (energy === 50) return "Medium";
    if (energy < 50) return energy <= 20 ? "Calm" : "Fairly calm";
    return energy >= 80 ? "Energetic" : "Fairly energetic";
}
