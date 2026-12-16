import { Interface, getAddress, type Provider, type TransactionReceipt } from 'ethers'
import factoryArtifact from '@/abis/silo/ISiloFactory.json'
import { getAbi } from '@/utils/abiArtifact'
import { parseDeployTxReceipt } from '@/utils/parseDeployTxEvents'
import { verifySiloImplementation } from '@/utils/verification/siloImplementationVerification'
import {
  fetchCreationTxHashFromExplorer,
  fetchSiloImplementationFromNewSilo,
  findContractBirthBlock,
  implementationFromDeployReceipt,
  matchNewSiloLogs,
  parseExplorerCreationTxHash,
  parseFactoryDeployBlock
} from '@/utils/verification/fetchSiloImplementationFromNewSilo'

const factoryIface = new Interface(getAbi(factoryArtifact))
function requireNewSiloEvent() {
  const event = factoryIface.getEvent('NewSilo')
  if (!event) {
    throw new Error('NewSilo event missing from ISiloFactory ABI')
  }
  return event
}
const newSiloFragment = requireNewSiloEvent()

const IMPL_A = getAddress('0x1111111111111111111111111111111111111111')
const IMPL_B = getAddress('0x2222222222222222222222222222222222222222')
const TOKEN0 = getAddress('0xaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa')
const TOKEN1 = getAddress('0xbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb')
const SILO0 = getAddress('0x3333333333333333333333333333333333333333')
const SILO1 = getAddress('0x4444444444444444444444444444444444444444')
const SILO_CONFIG_A = getAddress('0x5555555555555555555555555555555555555555')
const SILO_CONFIG_B = getAddress('0x6666666666666666666666666666666666666666')
const FACTORY = getAddress('0x7777777777777777777777777777777777777777')
const TX_A = `0x${'aa'.repeat(32)}`
const TX_B = `0x${'bb'.repeat(32)}`

function encodeNewSiloLog(params: {
  implementation: string
  token0: string
  token1: string
  silo0: string
  silo1: string
  siloConfig: string
  transactionHash: string
}) {
  const encoded = factoryIface.encodeEventLog(newSiloFragment, [
    params.implementation,
    params.token0,
    params.token1,
    params.silo0,
    params.silo1,
    params.siloConfig
  ])
  return {
    address: FACTORY,
    topics: encoded.topics,
    data: encoded.data,
    transactionHash: params.transactionHash,
    index: 0,
    blockNumber: 100,
    blockHash: `0x${'11'.repeat(32)}`
  }
}

function mockReceipt(logs: ReturnType<typeof encodeNewSiloLog>[]): TransactionReceipt {
  return {
    hash: TX_A,
    logs,
    status: 1
  } as unknown as TransactionReceipt
}

function mockProvider(params: {
  blockNumber?: number
  getLogsImpl?: (filter: { fromBlock?: number; toBlock?: number | string }) => Promise<ReturnType<typeof encodeNewSiloLog>[]>
  getCodeImpl?: (address: string, blockNumber?: number) => Promise<string>
  getTransactionReceiptImpl?: (hash: string) => Promise<TransactionReceipt | null>
}): Provider {
  return {
    getBlockNumber: async () => params.blockNumber ?? 200_000,
    getLogs: params.getLogsImpl ?? (async () => []),
    getCode: params.getCodeImpl,
    getTransactionReceipt: params.getTransactionReceiptImpl
  } as unknown as Provider
}

const CODE = '0x60806040'
const EXPLORER = 'https://explorer.example'

function codeByBirth(birth: number, archiveFloor: number) {
  return async (_address: string, blockNumber?: number) => {
    const block = Number(blockNumber ?? 0)
    if (block < archiveFloor) {
      throw new Error('no eligible backend for historical query')
    }
    return block < birth ? '0x' : CODE
  }
}

describe('matchNewSiloLogs', () => {
  const samePairLogs = [
    encodeNewSiloLog({
      implementation: IMPL_A,
      token0: TOKEN0,
      token1: TOKEN1,
      silo0: SILO0,
      silo1: SILO1,
      siloConfig: SILO_CONFIG_A,
      transactionHash: TX_A
    }),
    encodeNewSiloLog({
      implementation: IMPL_B,
      token0: TOKEN0,
      token1: TOKEN1,
      silo0: getAddress('0x8888888888888888888888888888888888888888'),
      silo1: getAddress('0x9999999999999999999999999999999999999999'),
      siloConfig: SILO_CONFIG_B,
      transactionHash: TX_B
    })
  ]

  it('returns the implementation for the matching siloConfig when the token pair is reused', () => {
    const match = matchNewSiloLogs(samePairLogs, { siloConfig: SILO_CONFIG_B })
    expect(match).toEqual({
      implementation: IMPL_B,
      transactionHash: TX_B
    })
  })

  it('matches by silo0 when siloConfig is not the discriminator used', () => {
    const match = matchNewSiloLogs(samePairLogs, {
      siloConfig: getAddress('0x0000000000000000000000000000000000000001'),
      silo0: SILO0
    })
    expect(match).toEqual({
      implementation: IMPL_A,
      transactionHash: TX_A
    })
  })

  it('returns null when no log belongs to the market', () => {
    expect(
      matchNewSiloLogs(samePairLogs, {
        siloConfig: getAddress('0x0000000000000000000000000000000000000001')
      })
    ).toBeNull()
  })
})

describe('implementationFromDeployReceipt', () => {
  it('decodes NewSilo.implementation from a deploy receipt', () => {
    const receipt = mockReceipt([
      encodeNewSiloLog({
        implementation: IMPL_A,
        token0: TOKEN0,
        token1: TOKEN1,
        silo0: SILO0,
        silo1: SILO1,
        siloConfig: SILO_CONFIG_A,
        transactionHash: TX_A
      })
    ])
    expect(parseDeployTxReceipt(receipt).implementation).toBe(IMPL_A)
    expect(implementationFromDeployReceipt(receipt)).toEqual({
      implementation: IMPL_A,
      transactionHash: TX_A
    })
  })
})

describe('fetchSiloImplementationFromNewSilo', () => {
  it('uses the receipt path and does not query logs', async () => {
    let getLogsCalls = 0
    const provider = mockProvider({
      getLogsImpl: async () => {
        getLogsCalls += 1
        return []
      }
    })
    const receipt = mockReceipt([
      encodeNewSiloLog({
        implementation: IMPL_A,
        token0: TOKEN0,
        token1: TOKEN1,
        silo0: SILO0,
        silo1: SILO1,
        siloConfig: SILO_CONFIG_A,
        transactionHash: TX_A
      })
    ])

    const match = await fetchSiloImplementationFromNewSilo({
      provider,
      receipt,
      factoryAddress: FACTORY,
      token0: TOKEN0,
      token1: TOKEN1,
      siloConfig: SILO_CONFIG_A,
      silo0: SILO0,
      silo1: SILO1
    })

    expect(match).toEqual({ implementation: IMPL_A, transactionHash: TX_A })
    expect(getLogsCalls).toBe(0)
  })

  it('queries factory logs and keeps the NewSilo for this siloConfig', async () => {
    const provider = mockProvider({
      blockNumber: 150,
      getLogsImpl: async () => [
        encodeNewSiloLog({
          implementation: IMPL_A,
          token0: TOKEN0,
          token1: TOKEN1,
          silo0: SILO0,
          silo1: SILO1,
          siloConfig: SILO_CONFIG_A,
          transactionHash: TX_A
        }),
        encodeNewSiloLog({
          implementation: IMPL_B,
          token0: TOKEN0,
          token1: TOKEN1,
          silo0: getAddress('0x8888888888888888888888888888888888888888'),
          silo1: getAddress('0x9999999999999999999999999999999999999999'),
          siloConfig: SILO_CONFIG_B,
          transactionHash: TX_B
        })
      ]
    })

    const match = await fetchSiloImplementationFromNewSilo({
      provider,
      factoryAddress: FACTORY,
      token0: TOKEN0,
      token1: TOKEN1,
      siloConfig: SILO_CONFIG_B,
      fromBlock: 1
    })

    expect(match).toEqual({ implementation: IMPL_B, transactionHash: TX_B })
  })

  it('reads NewSilo from the birth block when archive history does not reach genesis', async () => {
    const birth = 80
    const ranges: Array<{ fromBlock: number; toBlock: number }> = []
    const provider = mockProvider({
      blockNumber: 200,
      getCodeImpl: codeByBirth(birth, 50),
      getLogsImpl: async (filter) => {
        const fromBlock = Number(filter.fromBlock ?? 0)
        const toBlock = Number(filter.toBlock ?? 0)
        ranges.push({ fromBlock, toBlock })
        if (fromBlock === birth && toBlock === birth) {
          return [
            encodeNewSiloLog({
              implementation: IMPL_A,
              token0: TOKEN0,
              token1: TOKEN1,
              silo0: SILO0,
              silo1: SILO1,
              siloConfig: SILO_CONFIG_A,
              transactionHash: TX_A
            })
          ]
        }
        return []
      }
    })

    const match = await fetchSiloImplementationFromNewSilo({
      provider,
      factoryAddress: FACTORY,
      token0: TOKEN0,
      token1: TOKEN1,
      siloConfig: SILO_CONFIG_A,
      silo0: SILO0,
      silo1: SILO1
    })

    expect(match).toEqual({ implementation: IMPL_A, transactionHash: TX_A })
    expect(ranges).toEqual([{ fromBlock: birth, toBlock: birth }])
  })

  it('does not query logs when historical state already contains the contract', async () => {
    let calls = 0
    const provider = mockProvider({
      blockNumber: 200,
      getCodeImpl: async (_address, blockNumber) => {
        if (Number(blockNumber) < 100) throw new Error('historical state unavailable')
        return CODE
      },
      getLogsImpl: async () => {
        calls += 1
        return []
      }
    })

    const match = await fetchSiloImplementationFromNewSilo({
      provider,
      factoryAddress: FACTORY,
      token0: TOKEN0,
      token1: TOKEN1,
      siloConfig: SILO_CONFIG_A
    })

    expect(match).toBeNull()
    expect(calls).toBe(0)
  })

  it('does not walk logs when the factory deploy block is millions of blocks behind', async () => {
    let calls = 0
    const provider = mockProvider({
      blockNumber: 6_000_000,
      getCodeImpl: async () => {
        throw new Error('historical state unavailable')
      },
      getLogsImpl: async () => {
        calls += 1
        return []
      }
    })

    const match = await fetchSiloImplementationFromNewSilo({
      provider,
      factoryAddress: FACTORY,
      token0: TOKEN0,
      token1: TOKEN1,
      siloConfig: SILO_CONFIG_A,
      fromBlock: 1
    })

    expect(match).toBeNull()
    expect(calls).toBe(0)
  })

  it('uses the explorer creation transaction and does not scan logs', async () => {
    let logCalls = 0
    const receipt = mockReceipt([
      encodeNewSiloLog({
        implementation: IMPL_A,
        token0: TOKEN0,
        token1: TOKEN1,
        silo0: SILO0,
        silo1: SILO1,
        siloConfig: SILO_CONFIG_A,
        transactionHash: TX_A
      })
    ])
    const provider = mockProvider({
      getLogsImpl: async () => {
        logCalls += 1
        return []
      },
      getTransactionReceiptImpl: async () => receipt
    })
    const explorerFetch = jest.fn(async () => ({
      ok: true,
      json: async () => ({ creation_transaction_hash: TX_A })
    })) as unknown as typeof fetch

    const match = await fetchSiloImplementationFromNewSilo({
      provider,
      factoryAddress: FACTORY,
      token0: TOKEN0,
      token1: TOKEN1,
      siloConfig: SILO_CONFIG_A,
      explorerBaseUrl: EXPLORER,
      explorerFetch
    })

    expect(match).toEqual({ implementation: IMPL_A, transactionHash: TX_A })
    expect(logCalls).toBe(0)
    expect(explorerFetch).toHaveBeenCalledTimes(1)
  })
})

describe('contract birth and explorer creation hash', () => {
  it('finds the first block with code above an archive floor', async () => {
    const provider = mockProvider({
      getCodeImpl: codeByBirth(159, 100)
    })
    await expect(findContractBirthBlock(provider, SILO_CONFIG_A, 400)).resolves.toBe(159)
  })

  it('returns null when every historical read already has code', async () => {
    const provider = mockProvider({
      getCodeImpl: async () => CODE
    })
    await expect(findContractBirthBlock(provider, SILO_CONFIG_A, 400)).resolves.toBeNull()
  })

  it('reads a creation transaction hash and ignores other payloads', async () => {
    expect(parseExplorerCreationTxHash({ creation_transaction_hash: TX_A })).toBe(TX_A)
    expect(parseExplorerCreationTxHash({ creation_transaction_hash: 'not-a-hash' })).toBeNull()
    expect(parseExplorerCreationTxHash(null)).toBeNull()

    const fetchImpl = jest.fn(async () => ({
      ok: false,
      json: async () => ({ creation_transaction_hash: TX_A })
    })) as unknown as typeof fetch
    await expect(fetchCreationTxHashFromExplorer({
      explorerBaseUrl: EXPLORER,
      address: SILO_CONFIG_A,
      fetchImpl
    })).resolves.toBeNull()
  })
})

describe('verifySiloImplementation', () => {
  it('fails when the event address is missing from the repository list', () => {
    expect(verifySiloImplementation(IMPL_A, null)).toBe(false)
  })

  it('passes when the event address matches the repository address', () => {
    expect(verifySiloImplementation(IMPL_A, IMPL_A.toLowerCase())).toBe(true)
  })
})

describe('parseFactoryDeployBlock', () => {
  it('reads receipt.blockNumber when present', () => {
    expect(parseFactoryDeployBlock({ receipt: { blockNumber: 12345 } })).toBe(12345)
    expect(parseFactoryDeployBlock({ receipt: { blockNumber: '0x10' } })).toBe(16)
  })
})
