import { ethers } from 'ethers'
import { getChainName } from '@/utils/networks'

export interface TrustedLiquidator {
  label: string
  address: string
  source: 'live' | 'static'
}

/**
 * Centralized settings for default liquidation whitelist entries.
 * Keep labels/addresses here so future edits do not require UI logic changes.
 */
export const STATIC_TRUSTED_LIQUIDATORS: TrustedLiquidator[] = [
  {
    label: 'Trusted Liquidation Address 1',
    address: '0x1fF60e85852Ac73cd05B69A8B6641fc24A3FC011',
    source: 'static'
  },
  {
    label: 'Trusted Liquidation Address 2',
    address: '0xC04f84A02cC65f14f4e8C982a7a467EE88c5311e',
    source: 'static'
  }
]

/** Previous hardcoded bot kept only so cached wizard lists can be migrated. */
export const LEGACY_HARDCODED_LIQUIDATION_BOT_ADDRESS =
  '0xd3EC1026c9F911e201De4d52A667dC10bc3754d7'

export const LIQUIDATION_BOT_LABEL = 'Liquidation Bot Wallet'
export const LIQUIDATION_BOT_MAINNET_FALLBACK_LABEL =
  'Liquidation Bot Wallet (no address for this network, fallback to mainnet)'

const LIVE_DEPLOYMENTS_BASE_URL =
  'https://raw.githubusercontent.com/silo-finance/silo-contracts-v3/master/silo-core/deployments'

const LIVE_ADDRESSES_BASE_URL =
  'https://raw.githubusercontent.com/silo-finance/silo-contracts-v3/master/common/addresses'

const MAINNET_CHAIN_NAME = 'mainnet'

const MANUAL_LIQUIDATION_FILE = 'ManualLiquidationHelper.sol.json'
const LIQUIDATION_HELPER_CANDIDATE_FILES = [
  'LiquidationHelper.sol.json',
  'LiquidationHelper_ENSO.json',
  'LiquidationHelper_ODOS.json',
  'LiquidationHelper_1INCH.json',
  'LiquidationHelper_LI_FI.json'
]

async function fetchDeploymentAddress(url: string): Promise<string | null> {
  const response = await fetch(url, { cache: 'no-store' })
  if (!response.ok) return null
  const data = await response.json()
  const address = typeof data?.address === 'string' ? data.address : ''
  if (!ethers.isAddress(address)) return null
  return ethers.getAddress(address)
}

async function fetchChainAddresses(chainName: string): Promise<Record<string, unknown> | null> {
  const response = await fetch(`${LIVE_ADDRESSES_BASE_URL}/${chainName}.json`, { cache: 'no-store' })
  if (!response.ok) return null
  const data = await response.json()
  if (!data || typeof data !== 'object') return null
  return data as Record<string, unknown>
}

function readLiquidationBotAddress(data: Record<string, unknown> | null): string | null {
  const raw = data?.LIQUIDATION_BOT
  if (typeof raw !== 'string' || !ethers.isAddress(raw)) return null
  const normalized = ethers.getAddress(raw)
  if (normalized === ethers.ZeroAddress) return null
  return normalized
}

/**
 * Resolve the liquidation bot for a chain from silo-contracts-v3 common/addresses.
 * Falls back to mainnet only when the current chain has no valid LIQUIDATION_BOT.
 */
export async function fetchLiveLiquidationBot(chainId: string): Promise<TrustedLiquidator | null> {
  const chainName = getChainName(chainId)
  const chainBot = readLiquidationBotAddress(await fetchChainAddresses(chainName))
  if (chainBot) {
    return {
      label: LIQUIDATION_BOT_LABEL,
      address: chainBot,
      source: 'live'
    }
  }

  if (chainName === MAINNET_CHAIN_NAME) return null

  const mainnetBot = readLiquidationBotAddress(await fetchChainAddresses(MAINNET_CHAIN_NAME))
  if (!mainnetBot) return null

  return {
    label: LIQUIDATION_BOT_MAINNET_FALLBACK_LABEL,
    address: mainnetBot,
    source: 'live'
  }
}

/**
 * Always fetches live defaults from silo-contracts-v3 deployment files.
 * This intentionally does not cache results across calls.
 */
export async function fetchLiveTrustedLiquidators(chainId: string): Promise<TrustedLiquidator[]> {
  const chainName = getChainName(chainId)
  const baseUrl = `${LIVE_DEPLOYMENTS_BASE_URL}/${chainName}`

  const results: TrustedLiquidator[] = []

  const manualAddress = await fetchDeploymentAddress(`${baseUrl}/${MANUAL_LIQUIDATION_FILE}`)
  if (manualAddress) {
    results.push({
      label: 'Manual Liquidation',
      address: manualAddress,
      source: 'live'
    })
  }

  for (const filename of LIQUIDATION_HELPER_CANDIDATE_FILES) {
    const helperAddress = await fetchDeploymentAddress(`${baseUrl}/${filename}`)
    if (!helperAddress) continue
    results.push({
      label: 'Liquidation Helper',
      address: helperAddress,
      source: 'live'
    })
    break
  }

  try {
    const liquidationBot = await fetchLiveLiquidationBot(chainId)
    if (liquidationBot) results.push(liquidationBot)
  } catch {
    // Keep helper defaults if the bot address lookup fails.
  }

  return results
}

export function getStaticTrustedLiquidators(): TrustedLiquidator[] {
  return STATIC_TRUSTED_LIQUIDATORS.map(item => ({
    ...item,
    address: ethers.getAddress(item.address)
  }))
}

/**
 * Replace the previously hardcoded bot in a cached whitelist with the live bot.
 * Other addresses stay unchanged.
 */
export function replaceStaleLiquidationBot(
  addresses: string[],
  nextBotAddress: string | null
): string[] {
  if (!nextBotAddress || !ethers.isAddress(nextBotAddress)) return addresses

  const legacy = ethers.getAddress(LEGACY_HARDCODED_LIQUIDATION_BOT_ADDRESS).toLowerCase()
  const nextBot = ethers.getAddress(nextBotAddress)
  if (legacy === nextBot.toLowerCase()) return addresses

  const seen = new Set<string>()
  const replaced: string[] = []
  let didReplace = false

  for (const candidate of addresses) {
    if (!ethers.isAddress(candidate)) continue
    const normalized = ethers.getAddress(candidate)
    const value = normalized.toLowerCase() === legacy ? nextBot : normalized
    if (normalized.toLowerCase() === legacy) didReplace = true
    const key = value.toLowerCase()
    if (seen.has(key)) continue
    seen.add(key)
    replaced.push(value)
  }

  return didReplace ? replaced : addresses
}
