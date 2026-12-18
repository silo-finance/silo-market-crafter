import { ethers } from 'ethers'
import versionedArtifact from '@/abis/silo/IVersioned.json'
import { getAbi } from '@/utils/abiArtifact'
import { getCachedVersion, setCachedVersion } from '@/utils/versionCache'
import { buildReadMulticallCall, executeReadMulticall } from '@/utils/readMulticall'

const versionedAbi = getAbi(versionedArtifact)

/** Silo Lens substitutes these when VERSION() is missing or the address has no code. */
const UNUSABLE_VERSIONS = new Set(['', 'legacy', 'not a contract', '—'])

export function isUsableContractVersion(version: string | null | undefined): boolean {
  if (version == null) return false
  return !UNUSABLE_VERSIONS.has(version.trim().toLowerCase())
}

/** Keep a real lens string. Otherwise use VERSION()/version() read from the contract. */
export function preferContractVersion(lensVersion: string, directVersion: string): string {
  if (isUsableContractVersion(lensVersion)) return lensVersion
  if (isUsableContractVersion(directVersion)) return directVersion
  return ''
}

/**
 * Fetch contract versions from Silo Lens using bulk getVersions(address[]),
 * with fallback to per-address getVersion only if bulk call fails.
 */
export async function fetchSiloLensVersionsWithCache({
  provider,
  lensAddress,
  chainId,
  addresses
}: {
  provider: ethers.Provider
  lensAddress: string
  chainId: string
  addresses: string[]
}): Promise<Map<string, string>> {
  const result = new Map<string, string>()
  const toFetch: string[] = []

  for (const rawAddress of addresses) {
    if (!rawAddress || !ethers.isAddress(rawAddress) || rawAddress === ethers.ZeroAddress) continue
    const normalized = ethers.getAddress(rawAddress).toLowerCase()
    if (result.has(normalized)) continue

    const cached = getCachedVersion(chainId, normalized)
    if (cached != null) {
      result.set(normalized, cached)
      continue
    }

    toFetch.push(ethers.getAddress(rawAddress))
  }

  if (toFetch.length === 0) return result

  const lensContract = new ethers.Contract(
    lensAddress,
    [
      {
        type: 'function',
        name: 'getVersion',
        stateMutability: 'view',
        inputs: [{ name: '_contract', type: 'address' }],
        outputs: [{ name: 'version', type: 'string' }]
      },
      {
        type: 'function',
        name: 'getVersions',
        stateMutability: 'view',
        inputs: [{ name: '_contract', type: 'address[]' }],
        outputs: [{ name: 'versions', type: 'string[]' }]
      }
    ] as const,
    provider
  )

  try {
    const versions = await lensContract.getVersions(toFetch)
    const emptyVersionAddresses: string[] = []

    for (let i = 0; i < toFetch.length; i++) {
      const address = toFetch[i].toLowerCase()
      const version = String(versions[i] ?? '')
      if (version === '') {
        emptyVersionAddresses.push(toFetch[i])
        continue
      }
      result.set(address, version)
    }

    if (emptyVersionAddresses.length > 0) {
      const fallbackVersions = await fetchVersionsIndividually({
        provider,
        lensAddress,
        addresses: emptyVersionAddresses
      })
      emptyVersionAddresses.forEach((address, idx) => {
        const normalized = address.toLowerCase()
        const version = fallbackVersions[idx] ?? ''
        result.set(normalized, version)
      })
    }
  } catch {
    // Some deployments may not support getVersions yet - fallback to per-address.
    const individualVersions = await fetchVersionsIndividually({
      provider,
      lensAddress,
      addresses: toFetch
    })
    toFetch.forEach((address, idx) => {
      const version = individualVersions[idx]
      if (version == null) return
      result.set(address.toLowerCase(), version)
    })
  }

  await fillMissingVersionsFromContract(provider, result, toFetch)
  for (const address of toFetch) {
    const normalized = address.toLowerCase()
    const version = result.get(normalized) ?? ''
    if (!isUsableContractVersion(version)) {
      result.set(normalized, '')
      continue
    }
    setCachedVersion(chainId, normalized, version)
  }

  return result
}

/**
 * Silo Lens calls VERSION() and replaces a revert with "legacy".
 * Read VERSION() and version() from the contract when that happens.
 */
async function fillMissingVersionsFromContract(
  provider: ethers.Provider,
  result: Map<string, string>,
  addresses: string[]
): Promise<void> {
  const missing = addresses.filter((address) => !isUsableContractVersion(result.get(address.toLowerCase())))
  if (missing.length === 0) return

  const calls = missing.flatMap((address) =>
    (['VERSION', 'version'] as const).map((functionName) =>
      buildReadMulticallCall<string>({
        target: address,
        abi: versionedAbi,
        functionName,
        allowFailure: true,
        decodeResult: (value) => String(value ?? '')
      })
    )
  )

  let decoded: (string | null)[]
  try {
    decoded = await executeReadMulticall<string>(provider, calls, {
      debugLabel: 'contractVersion'
    })
  } catch (err) {
    console.warn('Failed to read contract version:', err)
    return
  }

  missing.forEach((address, index) => {
    const lensVersion = result.get(address.toLowerCase()) ?? ''
    const directVersion = preferContractVersion(
      decoded[index * 2] ?? '',
      decoded[index * 2 + 1] ?? ''
    )
    const version = preferContractVersion(lensVersion, directVersion)
    if (version) result.set(address.toLowerCase(), version)
  })
}

const getVersionAbi = [
  {
    type: 'function' as const,
    name: 'getVersion',
    stateMutability: 'view' as const,
    inputs: [{ name: '_contract', type: 'address' as const }],
    outputs: [{ name: 'version', type: 'string' as const }]
  }
] as const

async function fetchVersionsIndividually({
  provider,
  lensAddress,
  addresses
}: {
  provider: ethers.Provider
  lensAddress: string
  addresses: string[]
}): Promise<(string | null)[]> {
  if (addresses.length === 0) return []
  const calls = addresses.map((addr) =>
    buildReadMulticallCall<string>({
      target: lensAddress as `0x${string}`,
      abi: getVersionAbi,
      functionName: 'getVersion',
      args: [addr],
      allowFailure: true,
      decodeResult: (v) => String(v)
    })
  )
  try {
    const results = await executeReadMulticall<string>(provider, calls, {
      debugLabel: 'siloLensGetVersion'
    })
    return results
  } catch {
    return addresses.map(() => null)
  }
}
