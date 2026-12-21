import { getAddress } from 'ethers'
import {
  fetchLiveLiquidationBot,
  fetchLiveTrustedLiquidators,
  getStaticTrustedLiquidators,
  LEGACY_HARDCODED_LIQUIDATION_BOT_ADDRESS,
  LIQUIDATION_BOT_LABEL,
  LIQUIDATION_BOT_MAINNET_FALLBACK_LABEL,
  replaceStaleLiquidationBot
} from '@/config/liquidationDefaults'

const CHAIN_BOT = getAddress('0x731e9aBA5507B93b3425393918EDE31D7C8E9Dab')
const MAINNET_BOT = getAddress('0x731e9aBA5507B93b3425393918EDE31D7C8E9Dab')
const MANUAL_HELPER = getAddress('0x3ce73ca5c85253B6c16d5f877DfC61809066d967')
const LEGACY_BOT = getAddress(LEGACY_HARDCODED_LIQUIDATION_BOT_ADDRESS)
const OTHER_ADDRESS = getAddress('0x1fF60e85852Ac73cd05B69A8B6641fc24A3FC011')

function jsonResponse(body: unknown, ok = true): Response {
  return {
    ok,
    json: async () => body
  } as Response
}

describe('liquidationDefaults', () => {
  const originalFetch = global.fetch

  afterEach(() => {
    global.fetch = originalFetch
    jest.restoreAllMocks()
  })

  it('does not keep the liquidation bot in static trusted liquidators', () => {
    const addresses = getStaticTrustedLiquidators().map(item => item.address.toLowerCase())
    expect(addresses).not.toContain(LEGACY_BOT.toLowerCase())
    expect(getStaticTrustedLiquidators().some(item => item.label === LIQUIDATION_BOT_LABEL)).toBe(false)
  })

  it('returns the chain LIQUIDATION_BOT when the current network has one', async () => {
    global.fetch = jest.fn(async (input: RequestInfo | URL) => {
      const url = String(input)
      if (url.endsWith('/common/addresses/sonic.json')) {
        return jsonResponse({ LIQUIDATION_BOT: CHAIN_BOT })
      }
      return jsonResponse({}, false)
    }) as typeof fetch

    await expect(fetchLiveLiquidationBot('146')).resolves.toEqual({
      label: LIQUIDATION_BOT_LABEL,
      address: CHAIN_BOT,
      source: 'live'
    })
  })

  it('falls back to the mainnet bot when the current network has no LIQUIDATION_BOT', async () => {
    global.fetch = jest.fn(async (input: RequestInfo | URL) => {
      const url = String(input)
      if (url.endsWith('/common/addresses/pharos.json')) {
        return jsonResponse({ DAO: OTHER_ADDRESS })
      }
      if (url.endsWith('/common/addresses/mainnet.json')) {
        return jsonResponse({ LIQUIDATION_BOT: MAINNET_BOT })
      }
      return jsonResponse({}, false)
    }) as typeof fetch

    await expect(fetchLiveLiquidationBot('1672')).resolves.toEqual({
      label: LIQUIDATION_BOT_MAINNET_FALLBACK_LABEL,
      address: MAINNET_BOT,
      source: 'live'
    })
  })

  it('does not invent a bot when mainnet itself has no LIQUIDATION_BOT', async () => {
    global.fetch = jest.fn(async () => jsonResponse({ DAO: OTHER_ADDRESS })) as typeof fetch

    await expect(fetchLiveLiquidationBot('1')).resolves.toBeNull()
  })

  it('includes the live bot in trusted defaults after helper lookups', async () => {
    global.fetch = jest.fn(async (input: RequestInfo | URL) => {
      const url = String(input)
      if (url.endsWith('/pharos/ManualLiquidationHelper.sol.json')) {
        return jsonResponse({ address: MANUAL_HELPER })
      }
      if (url.endsWith('/common/addresses/pharos.json')) {
        return jsonResponse({})
      }
      if (url.endsWith('/common/addresses/mainnet.json')) {
        return jsonResponse({ LIQUIDATION_BOT: MAINNET_BOT })
      }
      return jsonResponse({}, false)
    }) as typeof fetch

    await expect(fetchLiveTrustedLiquidators('1672')).resolves.toEqual([
      {
        label: 'Manual Liquidation',
        address: MANUAL_HELPER,
        source: 'live'
      },
      {
        label: LIQUIDATION_BOT_MAINNET_FALLBACK_LABEL,
        address: MAINNET_BOT,
        source: 'live'
      }
    ])
  })

  it('replaces the legacy hardcoded bot and leaves other addresses unchanged', () => {
    expect(
      replaceStaleLiquidationBot([OTHER_ADDRESS, LEGACY_BOT], CHAIN_BOT)
    ).toEqual([OTHER_ADDRESS, CHAIN_BOT])
  })

  it('drops the legacy bot when the live bot is already on the list', () => {
    expect(
      replaceStaleLiquidationBot([LEGACY_BOT, CHAIN_BOT, OTHER_ADDRESS], CHAIN_BOT)
    ).toEqual([CHAIN_BOT, OTHER_ADDRESS])
  })
})
