import { ethers } from 'ethers'
import factoryArtifact from '@/abis/silo/ISiloFactory.json'
import { getAbi } from '@/utils/abiArtifact'
import { parseDeployTxReceipt } from '@/utils/parseDeployTxEvents'

const factoryInterface = new ethers.Interface(getAbi(factoryArtifact))
const newSiloEvent = factoryInterface.getEvent('NewSilo')
if (!newSiloEvent) {
  throw new Error('NewSilo event is missing from ISiloFactory ABI')
}
const NEW_SILO_TOPIC = newSiloEvent.topicHash

/**
 * Tightest eth_getLogs window among supported networks (Pacific Mainnet allows 1,000).
 * A known factory deploy block is queried in one shot only inside this span.
 */
const MAX_SINGLE_GET_LOGS_SPAN = 1_000
const GET_LOGS_TIMEOUT_MS = 8_000
const EXPLORER_TIMEOUT_MS = 4_000
/** log2 of any realistic chain height, plus the empty/code confirmation reads. */
const MAX_BIRTH_PROBES = 64

const TX_HASH_PATTERN = /^0x[0-9a-fA-F]{64}$/

export interface NewSiloImplementationMatch {
  implementation: string
  transactionHash: string | null
}

export interface MarketNewSiloFilter {
  siloConfig: string
  silo0?: string
  silo1?: string
}

type DecodableLog = Pick<ethers.Log, 'topics' | 'data'> & {
  transactionHash?: string | null
}

type CodeProbe = 'code' | 'empty' | 'unavailable'

async function getLogsWithTimeout(
  provider: ethers.Provider,
  filter: ethers.Filter
): Promise<ethers.Log[]> {
  let timer: ReturnType<typeof setTimeout> | undefined
  try {
    return await Promise.race([
      provider.getLogs(filter),
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new Error('eth_getLogs timed out')), GET_LOGS_TIMEOUT_MS)
      })
    ])
  } finally {
    if (timer !== undefined) clearTimeout(timer)
  }
}

async function getReceiptWithTimeout(
  provider: ethers.Provider,
  hash: string
): Promise<ethers.TransactionReceipt | null> {
  let timer: ReturnType<typeof setTimeout> | undefined
  try {
    return await Promise.race([
      provider.getTransactionReceipt(hash),
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new Error('eth_getTransactionReceipt timed out')), GET_LOGS_TIMEOUT_MS)
      })
    ])
  } finally {
    if (timer !== undefined) clearTimeout(timer)
  }
}

function isEmptyCode(code: string | null | undefined): boolean {
  return code == null || code === '0x' || code === '0x0'
}

async function probeContractCode(
  provider: ethers.Provider,
  address: string,
  blockNumber: number
): Promise<CodeProbe> {
  try {
    const code = await provider.getCode(address, blockNumber)
    return isEmptyCode(code) ? 'empty' : 'code'
  } catch {
    return 'unavailable'
  }
}

/**
 * Picks the NewSilo log for this market. Same token pair can appear more than once,
 * so siloConfig (then silo0/silo1) is the discriminator.
 */
export function matchNewSiloLogs(
  logs: readonly DecodableLog[],
  filter: MarketNewSiloFilter
): NewSiloImplementationMatch | null {
  const siloConfig = filter.siloConfig.toLowerCase()
  const silo0 = filter.silo0?.toLowerCase()
  const silo1 = filter.silo1?.toLowerCase()

  for (const log of logs) {
    let parsed: ethers.LogDescription | null
    try {
      parsed = factoryInterface.parseLog({ topics: log.topics as string[], data: log.data })
    } catch {
      continue
    }
    if (!parsed || parsed.name !== 'NewSilo') continue

    const implementation = String(parsed.args[0])
    const eventSilo0 = String(parsed.args[3]).toLowerCase()
    const eventSilo1 = String(parsed.args[4]).toLowerCase()
    const eventSiloConfig = String(parsed.args[5]).toLowerCase()

    const configMatch = eventSiloConfig === siloConfig
    const siloMatch =
      (silo0 != null && eventSilo0 === silo0) ||
      (silo1 != null && eventSilo1 === silo1)

    if (!configMatch && !siloMatch) continue
    if (!ethers.isAddress(implementation)) continue

    return {
      implementation: ethers.getAddress(implementation),
      transactionHash: log.transactionHash ?? null
    }
  }

  return null
}

export function implementationFromDeployReceipt(
  receipt: ethers.TransactionReceipt
): NewSiloImplementationMatch | null {
  const parsed = parseDeployTxReceipt(receipt)
  if (!parsed.implementation || !ethers.isAddress(parsed.implementation)) {
    return null
  }
  return {
    implementation: ethers.getAddress(parsed.implementation),
    transactionHash: receipt.hash ?? null
  }
}

export function parseFactoryDeployBlock(deploymentJson: unknown): number | null {
  if (!deploymentJson || typeof deploymentJson !== 'object') return null
  const data = deploymentJson as Record<string, unknown>
  const receipt = data.receipt
  if (receipt && typeof receipt === 'object') {
    const fromReceipt = parseBlockNumber((receipt as Record<string, unknown>).blockNumber)
    if (fromReceipt != null) return fromReceipt
  }
  return parseBlockNumber(data.blockNumber)
}

function parseBlockNumber(value: unknown): number | null {
  if (typeof value === 'number' && Number.isFinite(value) && value >= 0) {
    return Math.floor(value)
  }
  if (typeof value === 'string' && value !== '') {
    const parsed = value.startsWith('0x') ? Number.parseInt(value, 16) : Number.parseInt(value, 10)
    if (Number.isFinite(parsed) && parsed >= 0) return parsed
  }
  return null
}

/**
 * Official SiloFactory.sol.json deploy block, only when that file is for this factory.
 * Older markets may have been created by a different factory.
 */
export async function fetchFactoryDeployFromBlock(params: {
  chainName: string
  factoryAddress: string
}): Promise<number | null> {
  if (!ethers.isAddress(params.factoryAddress)) return null
  try {
    const response = await fetch(
      `https://raw.githubusercontent.com/silo-finance/silo-contracts-v2/master/silo-core/deployments/${params.chainName}/SiloFactory.sol.json`
    )
    if (!response.ok) return null
    const data = await response.json()
    const address = typeof data?.address === 'string' ? data.address : ''
    if (!address || !ethers.isAddress(address)) return null
    if (ethers.getAddress(address) !== ethers.getAddress(params.factoryAddress)) return null
    return parseFactoryDeployBlock(data)
  } catch {
    return null
  }
}

export function parseExplorerCreationTxHash(payload: unknown): string | null {
  if (!payload || typeof payload !== 'object') return null
  const hash = (payload as { creation_transaction_hash?: unknown }).creation_transaction_hash
  if (typeof hash !== 'string' || !TX_HASH_PATTERN.test(hash)) return null
  return hash
}

/**
 * Blockscout-style creation lookup. No API key. Explorers that do not speak this
 * API, or that block the browser, return null and the caller continues.
 */
export async function fetchCreationTxHashFromExplorer(params: {
  explorerBaseUrl: string
  address: string
  fetchImpl?: typeof fetch
}): Promise<string | null> {
  const base = params.explorerBaseUrl.trim().replace(/\/+$/, '')
  if (!base || !ethers.isAddress(params.address)) return null

  const fetchImpl = params.fetchImpl ?? fetch
  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), EXPLORER_TIMEOUT_MS)
  try {
    const response = await fetchImpl(
      `${base}/api/v2/addresses/${ethers.getAddress(params.address)}`,
      { signal: controller.signal, headers: { accept: 'application/json' } }
    )
    if (!response.ok) return null
    return parseExplorerCreationTxHash(await response.json())
  } catch {
    return null
  } finally {
    clearTimeout(timer)
  }
}

/**
 * First block that contains this contract.
 * Returns null when the node has no historical state, ignores block tags, or the
 * archive window already contains the code (deploy is older than retained state).
 */
export async function findContractBirthBlock(
  provider: ethers.Provider,
  address: string,
  latestBlock?: number
): Promise<number | null> {
  if (!ethers.isAddress(address)) return null
  const latest = latestBlock ?? await provider.getBlockNumber()
  if (!Number.isFinite(latest) || latest < 1) return null

  const atTip = await probeContractCode(provider, address, latest)
  if (atTip !== 'code') return null

  let left = 0
  let right = latest
  let probes = 0
  while (left + 1 < right && probes < MAX_BIRTH_PROBES) {
    const mid = Math.floor((left + right) / 2)
    probes += 1
    const code = await probeContractCode(provider, address, mid)
    if (code === 'code') right = mid
    else left = mid
  }

  if (right < 1) return null
  const atBirth = await probeContractCode(provider, address, right)
  const beforeBirth = await probeContractCode(provider, address, right - 1)
  if (atBirth === 'code' && beforeBirth === 'empty') return right
  return null
}

function newSiloTopics(token0: string, token1: string): (string | null)[] {
  return [
    NEW_SILO_TOPIC,
    null,
    ethers.zeroPadValue(ethers.getAddress(token0), 32),
    ethers.zeroPadValue(ethers.getAddress(token1), 32)
  ]
}

function marketFilter(params: {
  siloConfig: string
  silo0?: string
  silo1?: string
}): MarketNewSiloFilter {
  return {
    siloConfig: params.siloConfig,
    silo0: params.silo0,
    silo1: params.silo1
  }
}

async function implementationFromCreationReceipt(
  receipt: ethers.TransactionReceipt,
  filter: MarketNewSiloFilter
): Promise<NewSiloImplementationMatch | null> {
  if (receipt.status !== 1) return null
  const match = matchNewSiloLogs(receipt.logs, filter)
  if (!match) return null
  return {
    implementation: match.implementation,
    transactionHash: match.transactionHash ?? receipt.hash ?? null
  }
}

export async function fetchSiloImplementationFromNewSilo(params: {
  provider: ethers.Provider
  receipt?: ethers.TransactionReceipt | null
  factoryAddress: string
  token0: string
  token1: string
  siloConfig: string
  silo0?: string
  silo1?: string
  fromBlock?: number | null
  explorerBaseUrl?: string | null
  explorerFetch?: typeof fetch
}): Promise<NewSiloImplementationMatch | null> {
  if (params.receipt) {
    const fromReceipt = implementationFromDeployReceipt(params.receipt)
    if (fromReceipt) return fromReceipt
  }

  if (
    !ethers.isAddress(params.factoryAddress) ||
    !ethers.isAddress(params.token0) ||
    !ethers.isAddress(params.token1) ||
    !ethers.isAddress(params.siloConfig)
  ) {
    return null
  }

  const filter = marketFilter(params)
  const factoryAddress = ethers.getAddress(params.factoryAddress)

  if (params.explorerBaseUrl) {
    const creationTx = await fetchCreationTxHashFromExplorer({
      explorerBaseUrl: params.explorerBaseUrl,
      address: params.siloConfig,
      fetchImpl: params.explorerFetch
    })
    if (creationTx) {
      try {
        const receipt = await getReceiptWithTimeout(params.provider, creationTx)
        if (receipt) {
          const fromCreation = await implementationFromCreationReceipt(receipt, filter)
          if (fromCreation) return fromCreation
        }
      } catch {
        // Receipt lookup failed; try the birth block next.
      }
    }
  }

  const latest = await params.provider.getBlockNumber()
  const birthBlock = await findContractBirthBlock(params.provider, params.siloConfig, latest)
  if (birthBlock != null) {
    try {
      const logs = await getLogsWithTimeout(params.provider, {
        address: factoryAddress,
        fromBlock: birthBlock,
        toBlock: birthBlock,
        topics: [NEW_SILO_TOPIC]
      })
      const match = matchNewSiloLogs(logs, filter)
      if (match) return match
    } catch (err) {
      console.warn('Failed to query NewSilo logs at contract birth block:', err)
    }
  }

  const requestedFrom =
    params.fromBlock != null && params.fromBlock >= 0 ? Math.floor(params.fromBlock) : null
  if (requestedFrom == null || requestedFrom > latest) return null
  const span = latest - requestedFrom + 1
  if (span > MAX_SINGLE_GET_LOGS_SPAN) return null

  try {
    const logs = await getLogsWithTimeout(params.provider, {
      address: factoryAddress,
      fromBlock: requestedFrom,
      toBlock: latest,
      topics: newSiloTopics(params.token0, params.token1)
    })
    return matchNewSiloLogs(logs, filter)
  } catch (err) {
    console.warn('Failed to query NewSilo logs:', err)
    return null
  }
}
