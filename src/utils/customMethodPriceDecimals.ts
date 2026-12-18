/** Lowest price-decimals value the Custom Method slider accepts. */
export const CUSTOM_METHOD_PRICE_DECIMALS_MIN = 1

/** Selected when the user has not chosen another value. */
export const CUSTOM_METHOD_PRICE_DECIMALS_DEFAULT = 18

/** Cap for implementations older than 4.31.0, and for a missing or unreadable version. */
export const CUSTOM_METHOD_PRICE_DECIMALS_LEGACY_MAX = 18

/** Cap once the Custom Method oracle implementation is 4.31.0 or newer. */
export const CUSTOM_METHOD_PRICE_DECIMALS_EXTENDED_MAX = 36

const EXTENDED_DECIMALS_VERSION: readonly [number, number, number] = [4, 31, 0]

/**
 * First major.minor.patch in the version string.
 * Silo Lens may prefix the contract name, and a leading "v" is ignored.
 * Returns null when the string has no numeric version (legacy, empty, placeholder).
 */
export function parseContractVersion(version: string | null | undefined): [number, number, number] | null {
  if (version == null) return null
  const match = version.trim().match(/(\d+)\.(\d+)(?:\.(\d+))?/)
  if (!match) return null
  return [Number(match[1]), Number(match[2]), match[3] == null ? 0 : Number(match[3])]
}

function isAtLeast(version: [number, number, number], minimum: readonly [number, number, number]): boolean {
  for (let i = 0; i < 3; i += 1) {
    if (version[i] > minimum[i]) return true
    if (version[i] < minimum[i]) return false
  }
  return true
}

/** 36 when the oracle implementation is 4.31.0 or newer. Otherwise 18. */
export function maxPriceDecimalsForCustomMethodVersion(version: string | null | undefined): number {
  const parsed = parseContractVersion(version)
  if (parsed && isAtLeast(parsed, EXTENDED_DECIMALS_VERSION)) {
    return CUSTOM_METHOD_PRICE_DECIMALS_EXTENDED_MAX
  }
  return CUSTOM_METHOD_PRICE_DECIMALS_LEGACY_MAX
}
