'use client'

import React, { useState, useEffect, useRef } from 'react'
import { useRouter } from 'next/navigation'
import { ethers } from 'ethers'
import {
  useWizard,
  OracleConfiguration,
  ScalerOracle,
  ChainlinkOracleConfig,
  PTLinearOracleConfig,
  VaultOracleConfig,
  VaultWithUnderlyingOracleConfig,
  CustomMethodOracleConfig,
  SupraSValueOracleConfig
} from '@/contexts/WizardContext'
import { getChainName, getExplorerAddressUrl, getExplorerTxUrl } from '@/utils/networks'
import { fetchSiloLensVersionsWithCache } from '@/utils/siloLensVersions'
import {
  CUSTOM_METHOD_PRICE_DECIMALS_DEFAULT,
  CUSTOM_METHOD_PRICE_DECIMALS_MIN,
  maxPriceDecimalsForCustomMethodVersion
} from '@/utils/customMethodPriceDecimals'
import { resolveSymbolToAddress } from '@/utils/symbolToAddress'
import oracleScalerArtifact from '@/abis/oracle/OracleScaler.json'
import aggregatorV3Artifact from '@/abis/oracle/AggregatorV3Interface.json'
import iERC4526Artifact from '@/abis/IERC4526.json'
import iERC20Artifact from '@/abis/IERC20.json'
import TokenAddressInput from '@/components/TokenAddressInput'
import ContractInfo from '@/components/ContractInfo'
import AddressDisplayShort from '@/components/AddressDisplayShort'
import PredefinedOptionButton from '@/components/PredefinedOptionButton'
import { extractHexAddressLike } from '@/utils/addressFromInput'
import {
  fetchOracleFactoryAddress,
  getOracleFactoryMissingMessage,
} from '@/utils/oracleFactoryAvailability'
import supraSValueFactoryAbi from '@/abis/oracle/ISupraSValueOracleFactory.json'
import supraOracleFeedStorageAbi from '@/abis/oracle/ISupraOracleFeedStorage.json'
import chainlinkV3OracleFactoryAbi from '@/abis/oracle/IChainlinkV3Factory.json'
import flatPriceOracleFactoryAbi from '@/abis/oracle/FlatPriceOracleFactory.json'
import { getAbi } from '@/utils/abiArtifact'
import { wizardMonoInputClass, wizardSansInputClass } from '@/constants/formStyles'
import Button from '@/components/Button'
import { buildReadMulticallCall, executeReadMulticall } from '@/utils/readMulticall'
import customErrorsSelectors from '@/data/customErrorsSelectors.json'

/** Foundry artifact: ABI under "abi" key – use as-is, never modify */
const oracleScalerAbi = (oracleScalerArtifact as { abi: ethers.InterfaceAbi }).abi
const aggregatorV3Abi = (aggregatorV3Artifact as { abi: ethers.InterfaceAbi }).abi
const ierc4526Abi = iERC4526Artifact as ethers.InterfaceAbi
const ierc20Abi = (iERC20Artifact as { abi: ethers.InterfaceAbi }).abi
const flatPriceFactoryInterfaceAbi = getAbi(flatPriceOracleFactoryAbi)

const erc4626SymbolAssetAbi = [
  {
    type: 'function' as const,
    name: 'symbol',
    inputs: [],
    outputs: [{ type: 'string' }],
    stateMutability: 'view' as const
  },
  {
    type: 'function' as const,
    name: 'asset',
    inputs: [],
    outputs: [{ type: 'address' }],
    stateMutability: 'view' as const
  }
] as const

const aggregatorV3MulticallAbi = [
  {
    type: 'function' as const,
    name: 'description',
    inputs: [],
    outputs: [{ type: 'string' }],
    stateMutability: 'view' as const
  },
  {
    type: 'function' as const,
    name: 'latestRoundData',
    inputs: [],
    outputs: [
      { type: 'uint80' },
      { type: 'int256' },
      { type: 'uint256' },
      { type: 'uint256' },
      { type: 'uint80' }
    ],
    stateMutability: 'view' as const
  },
  {
    type: 'function' as const,
    name: 'decimals',
    inputs: [],
    outputs: [{ type: 'uint8' }],
    stateMutability: 'view' as const
  }
] as const

/**
 * ISiloOracle quote amounts in Silo oracles are normalized to 18 decimals (quote token precision for display).
 */
const SILO_ORACLE_QUOTE_DISPLAY_DECIMALS = 18

/**
 * Normalize `quote()` return value from multicall / ethers decode for display and formatUnits.
 */
function siloOracleQuoteRawToString(amount: unknown): string {
  if (amount == null) return ''
  if (typeof amount === 'bigint') return amount.toString()
  if (typeof amount === 'number' && Number.isFinite(amount))
    return BigInt(Math.floor(amount)).toString()
  if (typeof amount === 'string' && amount !== '') {
    try {
      return ethers.getBigInt(amount).toString()
    } catch {
      return amount
    }
  }
  try {
    return ethers.getBigInt(amount as ethers.BigNumberish).toString()
  } catch {
    /* decode sometimes nests single uint256 */
    if (typeof amount === 'object' && amount !== null && 0 in amount) {
      return siloOracleQuoteRawToString((amount as { 0: unknown })[0])
    }
  }
  return ''
}

/**
 * Minimal ISiloOracle multicall ABI for probing whether an arbitrary contract
 * implements the Silo oracle interface. Matches on-chain call order: Silo invokes
 * `beforeQuote(base)` then `quote` / reads; Multicall3 runs sub-calls in one
 * execution so that hook runs before `quote` when the oracle relies on it.
 */
const iSiloOracleMulticallAbi = [
  {
    type: 'function' as const,
    name: 'beforeQuote',
    inputs: [{ type: 'address', name: '_baseToken' }],
    outputs: [],
    stateMutability: 'nonpayable' as const
  },
  {
    type: 'function' as const,
    name: 'quoteToken',
    inputs: [],
    outputs: [{ type: 'address' }],
    stateMutability: 'view' as const
  },
  {
    type: 'function' as const,
    name: 'quote',
    inputs: [
      { type: 'uint256', name: '_baseAmount' },
      { type: 'address', name: '_baseToken' }
    ],
    outputs: [{ type: 'uint256', name: 'quoteAmount' }],
    stateMutability: 'view' as const
  }
] as const

/** ABI helpers for the Chainlink V3 adapter deploy fallback. */
const chainlinkV3FactoryInterfaceAbi = getAbi(chainlinkV3OracleFactoryAbi)
const chainlinkV3FactoryInterface = new ethers.Interface(chainlinkV3FactoryInterfaceAbi)
const flatPriceFactoryInterface = new ethers.Interface(flatPriceFactoryInterfaceAbi)

function formatSimulationError(err: unknown, contractInterface?: ethers.Interface): string {
  if (ethers.isError(err, 'ACTION_REJECTED')) {
    return 'Action rejected in wallet.'
  }
  if (ethers.isError(err, 'CALL_EXCEPTION')) {
    const ex = err as ethers.CallExceptionError
    if (ex.revert) {
      const argsStr =
        ex.revert.args && ex.revert.args.length > 0
          ? ` (${ex.revert.args.map((arg) => (typeof arg === 'bigint' ? arg.toString() : String(arg))).join(', ')})`
          : ''
      return `${ex.revert.signature}${argsStr}`
    }
    if (ex.data && typeof ex.data === 'string' && ex.data.startsWith('0x') && ex.data.length >= 10) {
      if (contractInterface) {
        try {
          const parsed = contractInterface.parseError(ex.data)
          if (parsed) {
            return parsed.signature
          }
        } catch {
          // parseError can throw on malformed revert data.
        }
      }
      const selectorHex = ex.data.slice(0, 10)
      const knownSignature = (customErrorsSelectors as { bySelector: Record<string, string> }).bySelector[selectorHex]
      if (knownSignature) {
        return knownSignature
      }
      return `Unknown revert (selector ${selectorHex})`
    }
    if (ex.reason) return ex.reason
    if (ex.shortMessage) return ex.shortMessage
  }
  if (err instanceof Error) return err.message
  return String(err)
}


interface OracleDeployments {
  [chainName: string]: {
    [oracleName: string]: string
  }
}

// Helper function to format scale factor in scientific notation
const formatScaleFactor = (scaleFactor: bigint): string => {
  const factor = Number(scaleFactor)
  if (factor === 0) return '0'
  if (factor === 1) return '1'
  
  // Convert to scientific notation
  const scientific = factor.toExponential()
  
  // Remove unnecessary decimal places and trailing zeros
  const [mantissa, exponent] = scientific.split('e')
  const cleanMantissa = parseFloat(mantissa).toString()
  
  return `${cleanMantissa}e${exponent}`
}

/** Format 10^n as 1e{n} for display; raw number for small n. */
function formatPowerOfTen(value: string): string {
  if (value === '0') return '0'
  const n = BigInt(value)
  const zero = BigInt(0)
  const one = BigInt(1)
  const ten = BigInt(10)
  if (n <= zero) return value
  let exponent = 0
  let x = n
  while (x % ten === zero && x > zero) {
    exponent++
    x /= ten
  }
  if (x === one) return exponent <= 3 ? value : `1e${exponent}`
  return value
}

interface ChainlinkOracleSectionProps {
  baseTokenSymbol: string
  baseTokenName: string
  otherTokenAddress?: string
  chainlink: Partial<ChainlinkOracleConfig> & {
    primaryAggregatorDecimals?: number
    mathLineMultiplier?: string
    mathLineDivider?: string
    aggregatorDescription?: string
    aggregatorLatestAnswer?: string
  }
  setChainlink: React.Dispatch<React.SetStateAction<Partial<ChainlinkOracleConfig> & {
    primaryAggregatorDecimals?: number
    mathLineMultiplier?: string
    mathLineDivider?: string
    aggregatorDescription?: string
    aggregatorLatestAnswer?: string
  }>>
  quoteInput: string
  setQuoteInput: (value: string) => void
  useSecondaryAggregator: boolean
  setUseSecondaryAggregator: (value: boolean) => void
  virtualTokenOptions: VirtualTokenOption[]
  usdcAddress: string | null
  chainlinkV3OracleFactory: { address: string; version: string } | null
  networkChainId?: string
  idSuffix: string
}

const CHAINLINK_AGGREGATOR_KEY_DEFAULT = 'CHAINLINK_USDC_USD_aggregator'
const CHAINLINK_AGGREGATOR_KEY_SONIC = 'CHAINLINK_USDC.e_USD_aggregator'
const VIRTUAL_TOKEN_KEYS = ['SILO_VIRTUAL_BTC', 'SILO_VIRTUAL_EUR', 'SILO_VIRTUAL_USD'] as const

type VirtualTokenKey = (typeof VIRTUAL_TOKEN_KEYS)[number]
type VirtualTokenOption = {
  key: VirtualTokenKey
  label: string
  address: string
}

const VIRTUAL_TOKEN_LABELS: Record<VirtualTokenKey, string> = {
  SILO_VIRTUAL_BTC: 'virtual BTC',
  SILO_VIRTUAL_USD: 'virtual USD',
  SILO_VIRTUAL_EUR: 'virtual EUR'
}

interface VaultOracleSectionProps {
  /** Token this oracle is for (for display). */
  baseTokenSymbol: string
  baseTokenName: string
  /** The other market token's address – vault asset must match this. */
  otherTokenAddress?: string
  otherTokenSymbol?: string
  vault: Partial<VaultOracleConfig> & {
    vaultSymbol?: string
    vaultAssetAddress?: string
    vaultAssetSymbol?: string
    assetMatchesBase?: boolean
    priceManipulationRiskAcknowledged?: boolean
  }
  setVault: React.Dispatch<
    React.SetStateAction<
      Partial<VaultOracleConfig> & {
        vaultSymbol?: string
        vaultAssetAddress?: string
        vaultAssetSymbol?: string
        assetMatchesBase?: boolean
        priceManipulationRiskAcknowledged?: boolean
      }
    >
  >
  quoteInput: string
  setQuoteInput: (value: string) => void
  virtualTokenOptions: VirtualTokenOption[]
  usdcAddress: string | null
  networkChainId?: string
  vaultFactory: { address: string; version: string } | null
  vaultFactoryMissing?: string | null
  onValidationChange: (valid: boolean) => void
}

function ChainlinkOracleSection({
  baseTokenSymbol,
  baseTokenName,
  baseTokenDecimals,
  otherTokenAddress,
  chainlink,
  setChainlink,
  quoteInput,
  setQuoteInput,
  useSecondaryAggregator,
  setUseSecondaryAggregator,
  virtualTokenOptions,
  usdcAddress,
  networkChainId,
  idSuffix
}: ChainlinkOracleSectionProps & { baseTokenDecimals?: number }) {
  const [aggregatorPresetLoading, setAggregatorPresetLoading] = useState(false)

  const handleUsdcUsdAggregator = async () => {
    if (!networkChainId) return
    setAggregatorPresetLoading(true)
    try {
      const key = getChainName(networkChainId) === 'sonic' ? CHAINLINK_AGGREGATOR_KEY_SONIC : CHAINLINK_AGGREGATOR_KEY_DEFAULT
      const res = await resolveSymbolToAddress(networkChainId, key)
      if (res?.address) {
        setChainlink(prev => ({ ...prev, primaryAggregator: res.address }))
      }
    } finally {
      setAggregatorPresetLoading(false)
    }
  }

  return (
    <div className="space-y-6">
      <p className="text-sm text-gray-400">
        Base token: <span className="text-white font-medium">{baseTokenSymbol}</span> <span className="text-gray-500">({baseTokenName})</span>
      </p>
      {typeof baseTokenDecimals === 'number' && (
        <p className="text-sm text-gray-400 mb-2">
          Token decimals: {baseTokenDecimals}
        </p>
      )}
      {/* Primary aggregator */}
      <div className="silo-panel p-4 space-y-3">
        <h4 className="text-sm font-semibold silo-text-main tracking-wide">Primary aggregator</h4>
        <div>
          <label className="block text-sm font-medium text-gray-300 mb-1">Primary aggregator address *</label>
          <div className="flex flex-wrap gap-2 mb-2">
            <PredefinedOptionButton
              disabled={!networkChainId || aggregatorPresetLoading}
              loading={aggregatorPresetLoading}
              onClick={handleUsdcUsdAggregator}
            >
              <span>USDC/USD</span>
            </PredefinedOptionButton>
          </div>
          <input
            type="text"
            value={chainlink.primaryAggregator}
            onChange={(e) => setChainlink(prev => ({ ...prev, primaryAggregator: extractHexAddressLike(e.target.value) }))}
            placeholder="0x..."
            className={wizardMonoInputClass}
          />
          {(chainlink.aggregatorDescription != null || chainlink.aggregatorLatestAnswer != null || chainlink.primaryAggregatorDecimals != null) && (
            <div className="mt-2 p-3 bg-gray-800/80 border border-gray-700 rounded-lg text-sm space-y-1">
              <p className="text-gray-500 text-xs uppercase tracking-wide">Aggregator verification</p>
              {chainlink.primaryAggregator?.trim() && (
                <div className="flex items-center gap-2 flex-wrap">
                  <span className="text-gray-500">Address:</span>
                  <AddressDisplayShort
                    address={chainlink.primaryAggregator}
                    chainId={networkChainId ? parseInt(networkChainId, 10) : undefined}
                    className="text-sm"
                    showVersion={false}
                  />
                </div>
              )}
              {chainlink.aggregatorDescription != null && (
                <p><span className="text-gray-500">Description:</span> <span className="text-gray-300">{chainlink.aggregatorDescription || '—'}</span></p>
              )}
              {chainlink.primaryAggregatorDecimals != null && (
                <p><span className="text-gray-500">Decimals:</span> <span className="text-gray-300">{chainlink.primaryAggregatorDecimals}</span></p>
              )}
              {chainlink.aggregatorLatestAnswer != null && (
                <p><span className="text-gray-500">Latest price (with decimals):</span> <span className="text-gray-300 font-mono">{chainlink.aggregatorLatestAnswer}</span></p>
              )}
            </div>
          )}
        </div>
      </div>

      {/* Quote token */}
      <div className="silo-panel p-4 space-y-2">
        <h4 className="text-sm font-semibold silo-text-main tracking-wide">
          Quote token
        </h4>
        <div className="flex flex-wrap gap-2">
          <PredefinedOptionButton
            onClick={() => {
              const addr = otherTokenAddress || ''
              setQuoteInput(addr)
              setChainlink(prev => ({ ...prev, useOtherTokenAsQuote: true, customQuoteTokenAddress: addr }))
            }}
          >
            <span>Other token</span>
          </PredefinedOptionButton>
          {usdcAddress && (
            <PredefinedOptionButton
              onClick={() => {
                setQuoteInput('USDC')
                setChainlink(prev => ({ ...prev, useOtherTokenAsQuote: false }))
              }}
            >
              <span>USDC</span>
            </PredefinedOptionButton>
          )}
          {virtualTokenOptions.map((virtualToken) => (
            <PredefinedOptionButton
              key={virtualToken.key}
              onClick={() => {
                setQuoteInput(virtualToken.key)
                setChainlink(prev => ({ ...prev, useOtherTokenAsQuote: false }))
              }}
            >
              <span>{virtualToken.label}</span>
            </PredefinedOptionButton>
          ))}
        </div>
        <TokenAddressInput
          value={quoteInput}
          onChange={(value) => {
            setQuoteInput(value)
            setChainlink(prev => ({ ...prev, useOtherTokenAsQuote: false }))
          }}
          onResolve={(address, metadata) => {
            if (metadata && address) {
              setChainlink(prev => ({
                ...prev,
                useOtherTokenAsQuote: false,
                customQuoteTokenAddress: address,
                customQuoteTokenMetadata: { symbol: metadata.symbol, decimals: metadata.decimals }
              }))
            } else {
              setChainlink(prev => ({ ...prev, customQuoteTokenAddress: '', customQuoteTokenMetadata: undefined }))
            }
          }}
          chainId={networkChainId}
          label="Quote token address or symbol"
          placeholder="0x… or symbol from addresses JSON"
        />
      </div>

      {/* Secondary aggregator */}
      <div className="silo-panel p-4 space-y-2">
        <div className="flex items-center gap-2 mb-1">
          <input
            type="checkbox"
            id={`useSecondary-${idSuffix}`}
            checked={useSecondaryAggregator}
            onChange={(e) => {
              const checked = e.target.checked
              setUseSecondaryAggregator(checked)
              if (!checked) setChainlink(prev => ({ ...prev, secondaryAggregator: '', invertSecondPrice: false }))
            }}
            className="rounded"
          />
          <label htmlFor={`useSecondary-${idSuffix}`} className="text-sm font-medium text-gray-300">Secondary aggregator (optional)</label>
        </div>
        {useSecondaryAggregator && (
          <input
            type="text"
            value={chainlink.secondaryAggregator}
            onChange={(e) => setChainlink(prev => ({ ...prev, secondaryAggregator: extractHexAddressLike(e.target.value) }))}
            placeholder="0x..."
            className={wizardMonoInputClass}
          />
        )}
      </div>
      {useSecondaryAggregator && chainlink.secondaryAggregator?.trim() && (
        <div className="flex items-center gap-2">
          <input
            type="checkbox"
            id={`invert-${idSuffix}`}
            checked={chainlink.invertSecondPrice}
            onChange={(e) => setChainlink(prev => ({ ...prev, invertSecondPrice: e.target.checked }))}
            className="rounded"
          />
          <label htmlFor={`invert-${idSuffix}`} className="text-sm text-gray-300">Invert second price</label>
        </div>
      )}
      {(chainlink.normalizationDivider !== '0' || chainlink.normalizationMultiplier !== '0') && (
        <div className="bg-gray-800 border border-gray-700 rounded-lg p-4 space-y-4">
          <div className={chainlink.normalizationMultiplier === '0' ? 'opacity-60' : ''}>
            <p className={`text-sm font-medium text-gray-300 mb-0.5 ${chainlink.normalizationMultiplier === '0' ? 'line-through' : ''}`}>normalizationMultiplier</p>
            <p className="text-sm text-white font-mono">{formatPowerOfTen(chainlink.normalizationMultiplier ?? '0')}</p>
            {chainlink.normalizationMultiplier !== '0' && chainlink.mathLineMultiplier && (
              <p className="text-xs text-gray-400 mt-1 font-mono">{chainlink.mathLineMultiplier}</p>
            )}
          </div>
          <div className={chainlink.normalizationDivider === '0' ? 'opacity-60' : ''}>
            <p className={`text-sm font-medium text-gray-300 mb-0.5 ${chainlink.normalizationDivider === '0' ? 'line-through' : ''}`}>normalizationDivider</p>
            <p className="text-sm text-white font-mono">{formatPowerOfTen(chainlink.normalizationDivider ?? '0')}</p>
            {chainlink.normalizationDivider !== '0' && chainlink.mathLineDivider && (
              <p className="text-xs text-gray-400 mt-1 font-mono">{chainlink.mathLineDivider}</p>
            )}
          </div>
        </div>
      )}
    </div>
  )
}

function VaultOracleSection({
  baseTokenSymbol,
  baseTokenName,
  otherTokenAddress,
  otherTokenSymbol,
  vault,
  setVault,
  quoteInput,
  setQuoteInput,
  virtualTokenOptions,
  usdcAddress,
  networkChainId,
  vaultFactory,
  vaultFactoryMissing,
  onValidationChange
}: VaultOracleSectionProps) {
  const [vaultInput, setVaultInput] = useState(vault.vaultAddress ?? '')
  const [loadingVault, setLoadingVault] = useState(false)
  const [loadingAsset, setLoadingAsset] = useState(false)
  const [localError, setLocalError] = useState<string | null>(null)

  useEffect(() => {
    const addressOk = !!vault.vaultAddress && ethers.isAddress(vault.vaultAddress)
    const ack = vault.priceManipulationRiskAcknowledged === true
    onValidationChange(addressOk && ack)
  }, [vault.vaultAddress, vault.priceManipulationRiskAcknowledged, onValidationChange])

  const resolveVault = async (address: string) => {
    if (!address || !ethers.isAddress(address) || !window.ethereum) {
      setVault(prev => ({
        ...prev,
        vaultAddress: '',
        vaultSymbol: undefined,
        vaultAssetAddress: undefined,
        vaultAssetSymbol: undefined,
        assetMatchesBase: undefined,
        priceManipulationRiskAcknowledged: false
      }))
      setLocalError(null)
      return
    }
    setLoadingVault(true)
    setLoadingAsset(true)
    setLocalError(null)
    try {
      const provider = new ethers.BrowserProvider(window.ethereum)
      void ierc4526Abi // retained for compatibility; reads below go through Multicall3
      const [symbol, assetAddress] = await executeReadMulticall<unknown>(
        provider,
        [
          buildReadMulticallCall<unknown>({
            target: address as `0x${string}`,
            abi: erc4626SymbolAssetAbi,
            functionName: 'symbol'
          }),
          buildReadMulticallCall<unknown>({
            target: address as `0x${string}`,
            abi: erc4626SymbolAssetAbi,
            functionName: 'asset'
          })
        ],
        { debugLabel: 'erc4626SymbolAsset' }
      )
      const assetAddr = ethers.getAddress(String(assetAddress))
      const resolvedVault = ethers.getAddress(address)
      setVault(prev => {
        const addrChanged = prev.vaultAddress?.toLowerCase() !== resolvedVault.toLowerCase()
        return {
          ...prev,
          vaultAddress: resolvedVault,
          vaultSymbol: String(symbol ?? ''),
          vaultAssetAddress: assetAddr,
          ...(addrChanged ? { priceManipulationRiskAcknowledged: false } : {})
        }
      })
      const erc20 = new ethers.Contract(assetAddr, ierc20Abi, provider)
      const [assetSymbol] = await Promise.all([erc20.symbol()])
      const assetNorm = assetAddr.toLowerCase()
      let otherNorm = ''
      if (otherTokenAddress != null && otherTokenAddress.trim() !== '') {
        try {
          otherNorm = ethers.getAddress(otherTokenAddress.trim()).toLowerCase()
        } catch {
          otherNorm = otherTokenAddress.trim().toLowerCase()
        }
      }
      const matchesOtherToken = otherNorm !== '' && assetNorm === otherNorm
      setVault(prev => ({
        ...prev,
        vaultAssetSymbol: String(assetSymbol ?? ''),
        assetMatchesBase: matchesOtherToken
      }))
      if (otherNorm === '') {
        setLocalError('Other token address is missing. Vault asset must match the other market token.')
      } else {
        setLocalError(null)
      }
    } catch (err) {
      console.warn('Failed to resolve ERC4626 vault metadata:', err)
      setVault(prev => ({
        ...prev,
        vaultSymbol: undefined,
        vaultAssetAddress: undefined,
        vaultAssetSymbol: undefined,
        assetMatchesBase: undefined,
        priceManipulationRiskAcknowledged: false
      }))
      setLocalError('Failed to load vault metadata. Check address and network.')
    } finally {
      setLoadingVault(false)
      setLoadingAsset(false)
    }
  }

  const vaultAssetSymLabel = vault.vaultAssetSymbol ?? '?'
  const otherMarketSymLabel = otherTokenSymbol ?? '?'

  return (
    <div className="space-y-4">
      <p className="text-sm text-gray-400 mb-2">
        Base token:{' '}
        <span className="text-white font-medium">{baseTokenSymbol}</span>{' '}
        <span className="text-gray-500">({baseTokenName})</span>
      </p>

      {/* Factory info */}
      {vaultFactory ? (
        <ContractInfo
          contractName="ERC4626OracleHardcodeQuoteFactory"
          address={vaultFactory.address}
          version={vaultFactory.version || '…'}
          chainId={networkChainId}
          isOracle={true}
        />
      ) : vaultFactoryMissing ? (
        <p className="text-sm text-red-400">{vaultFactoryMissing}</p>
      ) : (
        <p className="text-sm text-yellow-400">Loading ERC4626OracleHardcodeQuoteFactory for this chain…</p>
      )}

      {/* Vault address */}
      <div className="space-y-2">
        <label className="block text-sm font-medium text-gray-300 mb-1">
          Vault address (ERC4626) *
        </label>
        <input
          type="text"
          value={vaultInput}
          onChange={e => {
            const v = e.target.value.trim()
            setVaultInput(v)
          }}
          onBlur={() => resolveVault(vaultInput)}
          placeholder="0x…"
          className={wizardMonoInputClass}
        />
      </div>

      {/* Vault metadata */}
      {(vault.vaultSymbol || vault.vaultAssetAddress) && (
        <div className="mt-2 p-3 bg-gray-800/80 border border-gray-700 rounded-lg text-sm space-y-1">
          <p className="text-gray-500 text-xs uppercase tracking-wide">
            Vault metadata
          </p>
          {vault.vaultSymbol && (
            <p>
              <span className="text-gray-500">Vault symbol:</span>{' '}
              <span className="text-gray-300">{vault.vaultSymbol}</span>
            </p>
          )}
          {vault.vaultAssetAddress && (
            <div className="flex items-center gap-2 flex-wrap">
              <span className="text-gray-500">Asset address:</span>
              <AddressDisplayShort
                address={vault.vaultAssetAddress}
                chainId={networkChainId ? parseInt(networkChainId, 10) : undefined}
                className="text-sm"
                showVersion={false}
              />
            </div>
          )}
          {vault.vaultAssetSymbol && (
            <p>
              <span className="text-gray-500">Asset symbol:</span>{' '}
              <span className="text-gray-300">{vault.vaultAssetSymbol}</span>
            </p>
          )}
          {vault.assetMatchesBase === true && (
            <p className="text-xs status-muted-success flex items-center gap-1">
              <span>✓</span>
              <span>
                Vault asset matches the other token{otherTokenSymbol ? ` (${otherTokenSymbol})` : ''}
              </span>
            </p>
          )}
          {vault.assetMatchesBase === false && (
            <p className="text-xs text-yellow-400 flex items-center gap-1">
              <span>⚠</span>
              <span>
                Vault asset does not match the other token. Symbol differs: vault asset is &quot;{vaultAssetSymLabel}&quot;, other token is &quot;{otherMarketSymLabel}&quot;. The vault&apos;s underlying asset should normally be the other market token. If you deliberately peg &quot;{vaultAssetSymLabel}&quot; to &quot;{otherMarketSymLabel}&quot; 1:1 (same economic exposure), that is fine.
              </span>
            </p>
          )}
          <div className="mt-3 pt-3 border-t border-gray-600/50 space-y-2">
            <p className="text-xs text-amber-400/95 leading-relaxed">
              <span className="font-semibold">Warning:</span> Vault-based oracles can be susceptible to{' '}
              <span className="font-medium">price manipulation</span>, which can seriously harm the market. Use this only if you are confident the vault has adequate protections.
            </p>
            <label className="flex items-start gap-2 cursor-pointer text-xs text-gray-300 leading-snug">
              <input
                type="checkbox"
                className="mt-0.5 accent-[var(--silo-accent)] shrink-0"
                checked={vault.priceManipulationRiskAcknowledged === true}
                onChange={e =>
                  setVault(prev => ({
                    ...prev,
                    priceManipulationRiskAcknowledged: e.target.checked
                  }))
                }
              />
              <span>
                I understand that if the vault is not resistant to price manipulation, this poses a serious risk to the Silo market.
              </span>
            </label>
          </div>
        </div>
      )}

      {/* Quote token – copy Chainlink pattern */}
      <div className="mt-4 space-y-2">
        <h4 className="text-sm font-semibold silo-text-main tracking-wide">
          Quote token
        </h4>
        <div className="flex flex-wrap gap-2">
          <PredefinedOptionButton
            onClick={() => {
              const addr = otherTokenAddress || ''
              setQuoteInput(addr)
              setVault(prev => ({
                ...prev,
                useOtherTokenAsQuote: true,
                customQuoteTokenAddress: addr
              }))
            }}
          >
            <span>Other token</span>
          </PredefinedOptionButton>
          {usdcAddress && (
            <PredefinedOptionButton
              onClick={() => {
                setQuoteInput('USDC')
                setVault(prev => ({ ...prev, useOtherTokenAsQuote: false }))
              }}
            >
              <span>USDC</span>
            </PredefinedOptionButton>
          )}
          {virtualTokenOptions.map((virtualToken) => (
            <PredefinedOptionButton
              key={virtualToken.key}
              onClick={() => {
                setQuoteInput(virtualToken.key)
                setVault(prev => ({ ...prev, useOtherTokenAsQuote: false }))
              }}
            >
              <span>{virtualToken.label}</span>
            </PredefinedOptionButton>
          ))}
        </div>
        <TokenAddressInput
          value={quoteInput}
          onChange={value => {
            setQuoteInput(value)
            setVault(prev => ({ ...prev, useOtherTokenAsQuote: false }))
          }}
          onResolve={(address, metadata) => {
            if (metadata && address) {
              setVault(prev => ({
                ...prev,
                useOtherTokenAsQuote: false,
                customQuoteTokenAddress: address,
                customQuoteTokenMetadata: {
                  symbol: metadata.symbol,
                  decimals: metadata.decimals
                }
              }))
            } else {
              setVault(prev => ({
                ...prev,
                customQuoteTokenAddress: '',
                customQuoteTokenMetadata: undefined
              }))
            }
          }}
          chainId={networkChainId}
          label="Quote token address or symbol"
          placeholder="0x… or symbol from addresses JSON"
        />
      </div>

      {(loadingVault || loadingAsset) && (
        <p className="text-xs text-gray-400">Loading vault metadata…</p>
      )}
      {localError && (
        <p className="text-xs text-red-400">
          {localError}
        </p>
      )}
    </div>
  )
}

/**
 * Underlying-probe state for `ERC4626 Oracle With Underlying`.
 * `silo` = ISiloOracle probe succeeded, oracle is usable directly.
 * `aggregator` = Aggregator probe succeeded; an adapter must be deployed first.
 * `error` = neither probe matched.
 */
type UnderlyingProbeStatus =
  | { kind: 'idle' }
  | { kind: 'loading' }
  | {
      kind: 'silo'
      quoteToken: string
      quoteTokenSymbol?: string
      /** Raw uint256 from quote(1 unit of vault asset in vault-asset decimals, vaultAsset) */
      quoteValueRaw: string
    }
  | {
      kind: 'aggregator'
      description: string
      decimals: number
      latestAnswer: string
    }
  | { kind: 'error'; message: string }

interface VaultWithUnderlyingOracleSectionProps {
  baseTokenSymbol: string
  baseTokenName: string
  otherTokenAddress?: string
  otherTokenSymbol?: string
  vault: Partial<VaultWithUnderlyingOracleConfig> & {
    vaultSymbol?: string
    vaultAssetAddress?: string
    vaultAssetSymbol?: string
    vaultAssetDecimals?: number
    assetMatchesBase?: boolean
    priceManipulationRiskAcknowledged?: boolean
    /** After ISiloOracle probe: true if quoteToken() matches configured vault oracle quote. */
    underlyingOracleQuoteMatchesConfigured?: boolean
  }
  setVault: React.Dispatch<
    React.SetStateAction<
      Partial<VaultWithUnderlyingOracleConfig> & {
        vaultSymbol?: string
        vaultAssetAddress?: string
        vaultAssetSymbol?: string
        vaultAssetDecimals?: number
        assetMatchesBase?: boolean
        priceManipulationRiskAcknowledged?: boolean
        underlyingOracleQuoteMatchesConfigured?: boolean
      }
    >
  >
  quoteInput: string
  setQuoteInput: (value: string) => void
  virtualTokenOptions: VirtualTokenOption[]
  usdcAddress: string | null
  networkChainId?: string
  vaultFactory: { address: string; version: string } | null
  vaultFactoryMissing?: string | null
  chainlinkV3OracleFactory: { address: string; version: string } | null
}

function VaultWithUnderlyingOracleSection({
  baseTokenSymbol,
  baseTokenName,
  otherTokenAddress,
  otherTokenSymbol,
  vault,
  setVault,
  quoteInput,
  setQuoteInput,
  virtualTokenOptions,
  usdcAddress,
  networkChainId,
  vaultFactory,
  vaultFactoryMissing,
  chainlinkV3OracleFactory
}: VaultWithUnderlyingOracleSectionProps) {
  const [vaultInput, setVaultInput] = useState(vault.vaultAddress ?? '')
  const [loadingVault, setLoadingVault] = useState(false)
  const [loadingAsset, setLoadingAsset] = useState(false)
  const [localError, setLocalError] = useState<string | null>(null)
  const [underlyingInput, setUnderlyingInput] = useState(vault.underlyingOracleAddress ?? '')
  const [probe, setProbe] = useState<UnderlyingProbeStatus>({ kind: 'idle' })
  const [deploying, setDeploying] = useState(false)
  const [deployError, setDeployError] = useState<string | null>(null)

  // Parent restores `vault` from wizard/localStorage after mount; keep inputs in sync.
  useEffect(() => {
    setVaultInput(vault.vaultAddress ?? '')
  }, [vault.vaultAddress])

  // Mirror vault.underlyingOracleAddress into the input when it updates from outside (e.g. restore
  // from wizard, deploy adapter). Do not mirror while probing or when we intentionally cleared the
  // vault field for "aggregator pending" (user must keep the aggregator address in the input until deploy).
  useEffect(() => {
    const next = vault.underlyingOracleAddress ?? ''
    if (probe.kind === 'loading') return
    if (probe.kind === 'aggregator' && next === '') return
    setUnderlyingInput(next)
  }, [vault.underlyingOracleAddress, probe.kind])

  const resolveVault = async (address: string) => {
    if (!address || !ethers.isAddress(address) || !window.ethereum) {
      setVault(prev => ({
        ...prev,
        vaultAddress: '',
        vaultSymbol: undefined,
        vaultAssetAddress: undefined,
        vaultAssetSymbol: undefined,
        vaultAssetDecimals: undefined,
        assetMatchesBase: undefined,
        priceManipulationRiskAcknowledged: false,
        underlyingOracleQuoteMatchesConfigured: undefined
      }))
      setLocalError(null)
      return
    }
    setLoadingVault(true)
    setLoadingAsset(true)
    setLocalError(null)
    try {
      const provider = new ethers.BrowserProvider(window.ethereum)
      const [symbol, assetAddress] = await executeReadMulticall<unknown>(
        provider,
        [
          buildReadMulticallCall<unknown>({
            target: address as `0x${string}`,
            abi: erc4626SymbolAssetAbi,
            functionName: 'symbol'
          }),
          buildReadMulticallCall<unknown>({
            target: address as `0x${string}`,
            abi: erc4626SymbolAssetAbi,
            functionName: 'asset'
          })
        ],
        { debugLabel: 'erc4626SymbolAsset' }
      )
      const assetAddr = ethers.getAddress(String(assetAddress))
      const resolvedVault = ethers.getAddress(address)
      setVault(prev => {
        const addrChanged = prev.vaultAddress?.toLowerCase() !== resolvedVault.toLowerCase()
        return {
          ...prev,
          vaultAddress: resolvedVault,
          vaultSymbol: String(symbol ?? ''),
          vaultAssetAddress: assetAddr,
          ...(addrChanged
            ? {
                priceManipulationRiskAcknowledged: false,
                underlyingOracleQuoteMatchesConfigured: undefined
              }
            : {})
        }
      })
      const erc20 = new ethers.Contract(assetAddr, ierc20Abi, provider)
      const [assetSymbol, assetDecimalsRaw] = await Promise.all([erc20.symbol(), erc20.decimals()])
      const assetDecimals = Number(assetDecimalsRaw)
      const assetNorm = assetAddr.toLowerCase()
      let otherNorm = ''
      if (otherTokenAddress != null && otherTokenAddress.trim() !== '') {
        try {
          otherNorm = ethers.getAddress(otherTokenAddress.trim()).toLowerCase()
        } catch {
          otherNorm = otherTokenAddress.trim().toLowerCase()
        }
      }
      const matchesOtherToken = otherNorm !== '' && assetNorm === otherNorm
      setVault(prev => ({
        ...prev,
        vaultAssetSymbol: String(assetSymbol ?? ''),
        vaultAssetDecimals: Number.isFinite(assetDecimals) ? assetDecimals : undefined,
        assetMatchesBase: matchesOtherToken
      }))
      setLocalError(null)
    } catch (err) {
      console.warn('Failed to resolve ERC4626 vault metadata:', err)
      setVault(prev => ({
        ...prev,
        vaultSymbol: undefined,
        vaultAssetAddress: undefined,
        vaultAssetSymbol: undefined,
        vaultAssetDecimals: undefined,
        assetMatchesBase: undefined,
        priceManipulationRiskAcknowledged: false,
        underlyingOracleQuoteMatchesConfigured: undefined
      }))
      setLocalError('Failed to load vault metadata. Check address and network.')
    } finally {
      setLoadingVault(false)
      setLoadingAsset(false)
    }
  }

  const resolvedQuoteToken = (): { address: string; decimals?: number; symbol?: string } | null => {
    if (vault.useOtherTokenAsQuote !== false) {
      if (!otherTokenAddress || !ethers.isAddress(otherTokenAddress)) return null
      return { address: ethers.getAddress(otherTokenAddress), symbol: otherTokenSymbol }
    }
    const customAddr = vault.customQuoteTokenAddress?.trim()
    if (!customAddr || !ethers.isAddress(customAddr)) return null
    return {
      address: ethers.getAddress(customAddr),
      decimals: vault.customQuoteTokenMetadata?.decimals,
      symbol: vault.customQuoteTokenMetadata?.symbol
    }
  }

  /**
   * Probe the underlying oracle address: first try ISiloOracle (preferred), then
   * fall back to Chainlink-style Aggregator. Updates `probe` state used by the UI.
   */
  const probeUnderlyingOracle = async (rawAddress: string) => {
    setDeployError(null)
    setVault(prev => ({ ...prev, underlyingOracleQuoteMatchesConfigured: undefined }))
    if (!rawAddress || !ethers.isAddress(rawAddress) || !window.ethereum) {
      setProbe({ kind: 'idle' })
      setVault(prev => ({ ...prev, underlyingOracleAddress: '' }))
      return
    }
    if (!vault.vaultAssetAddress || !ethers.isAddress(vault.vaultAssetAddress)) {
      setProbe({ kind: 'error', message: 'Resolve the vault first to derive vault.asset() before probing the underlying oracle.' })
      return
    }
    const baseToken = vault.vaultAssetAddress
    const sampleAmount = (() => {
      const d = Number(vault.vaultAssetDecimals)
      const safe = Number.isFinite(d) && d >= 0 && d <= 36 ? d : 18
      let acc = BigInt(1)
      for (let i = 0; i < safe; i++) acc *= BigInt(10)
      return acc
    })()
    setProbe({ kind: 'loading' })
    const oracleAddr = ethers.getAddress(rawAddress)
    const provider = new ethers.BrowserProvider(window.ethereum)
    try {
      const probeResults = await executeReadMulticall<unknown>(
        provider,
        [
          buildReadMulticallCall<unknown>({
            target: oracleAddr as `0x${string}`,
            abi: iSiloOracleMulticallAbi,
            functionName: 'beforeQuote',
            args: [baseToken as `0x${string}`],
            allowFailure: true
          }),
          buildReadMulticallCall<unknown>({
            target: oracleAddr as `0x${string}`,
            abi: iSiloOracleMulticallAbi,
            functionName: 'quoteToken'
          }),
          buildReadMulticallCall<unknown>({
            target: oracleAddr as `0x${string}`,
            abi: iSiloOracleMulticallAbi,
            functionName: 'quote',
            args: [sampleAmount, baseToken as `0x${string}`]
          })
        ],
        { debugLabel: 'iSiloOracleProbe' }
      )
      const quoteToken = probeResults[1]
      const quoteValue = probeResults[2]
      const qt = ethers.getAddress(String(quoteToken))
      const quoteValueRaw = siloOracleQuoteRawToString(quoteValue)
      let qtSymbol: string | undefined
      try {
        const erc20 = new ethers.Contract(qt, ierc20Abi, provider)
        qtSymbol = String(await erc20.symbol())
      } catch {
        qtSymbol = undefined
      }
      const expectedQt = resolvedQuoteToken()
      let underlyingOracleQuoteMatchesConfigured: boolean | undefined
      if (expectedQt != null && expectedQt.address && ethers.isAddress(expectedQt.address)) {
        underlyingOracleQuoteMatchesConfigured =
          qt.toLowerCase() === ethers.getAddress(expectedQt.address).toLowerCase()
      }
      setProbe({
        kind: 'silo',
        quoteToken: qt,
        quoteTokenSymbol: qtSymbol,
        quoteValueRaw
      })
      setVault(prev => ({
        ...prev,
        underlyingOracleAddress: oracleAddr,
        underlyingOracleSourceAggregator: prev.underlyingOracleSourceAggregator,
        underlyingOracleQuoteMatchesConfigured
      }))
      return
    } catch {
      // ISiloOracle probe failed – attempt aggregator fallback.
    }
    try {
      const [description, latestRoundData, decimalsRaw] = await executeReadMulticall<unknown>(
        provider,
        [
          buildReadMulticallCall<unknown>({
            target: oracleAddr as `0x${string}`,
            abi: aggregatorV3MulticallAbi,
            functionName: 'description'
          }),
          buildReadMulticallCall<unknown>({
            target: oracleAddr as `0x${string}`,
            abi: aggregatorV3MulticallAbi,
            functionName: 'latestRoundData'
          }),
          buildReadMulticallCall<unknown>({
            target: oracleAddr as `0x${string}`,
            abi: aggregatorV3MulticallAbi,
            functionName: 'decimals'
          })
        ],
        { debugLabel: 'aggregatorProbe' }
      )
      const dec = Number(decimalsRaw)
      const lr = latestRoundData as ReadonlyArray<unknown>
      const answer = lr && lr.length >= 2 ? String(lr[1]) : ''
      setProbe({
        kind: 'aggregator',
        description: String(description ?? ''),
        decimals: Number.isFinite(dec) ? dec : 0,
        latestAnswer: answer
      })
      setVault(prev => ({
        ...prev,
        underlyingOracleAddress: '',
        underlyingOracleSourceAggregator: ethers.getAddress(oracleAddr),
        underlyingOracleDeployTxHash: undefined,
        underlyingOracleQuoteMatchesConfigured: undefined
      }))
    } catch (err) {
      console.warn('Underlying oracle probe failed both ISiloOracle and Aggregator:', err)
      setProbe({
        kind: 'error',
        message: 'Address does not implement ISiloOracle or Chainlink AggregatorV3Interface.'
      })
      setVault(prev => ({ ...prev, underlyingOracleAddress: '' }))
    }
  }

  /**
   * Build the Chainlink adapter config for the user-supplied aggregator and
   * deploy via ChainlinkV3OracleFactory. The deployed adapter then becomes the
   * underlying ISiloOracle for the vault oracle.
   */
  const buildAdapterConfigTuple = (): [string, string, string, number, string, number, bigint, bigint, boolean] | null => {
    if (probe.kind !== 'aggregator') return null
    const baseAddr = vault.vaultAssetAddress
    const baseDecimals = Number(vault.vaultAssetDecimals)
    if (!baseAddr || !Number.isFinite(baseDecimals)) return null
    const quote = resolvedQuoteToken()
    if (!quote) return null
    const aggregatorAddr = underlyingInput.trim()
    if (!ethers.isAddress(aggregatorAddr)) return null
    const { divider, multiplier } = computeChainlinkNormalization(baseDecimals, 18, probe.decimals)
    return [
      ethers.getAddress(baseAddr),
      ethers.getAddress(quote.address),
      ethers.getAddress(aggregatorAddr),
      0,
      ethers.ZeroAddress,
      0,
      BigInt(divider || '0'),
      BigInt(multiplier || '0'),
      false
    ]
  }

  const handleDeployAdapter = async () => {
    setDeployError(null)
    if (!chainlinkV3OracleFactory?.address) {
      setDeployError('ChainlinkV3OracleFactory address is not available on this chain.')
      return
    }
    if (!window.ethereum) {
      setDeployError('Wallet not connected.')
      return
    }
    const tuple = buildAdapterConfigTuple()
    if (!tuple) {
      setDeployError('Cannot build adapter config: vault, quote token, and aggregator must all be valid first.')
      return
    }
    const aggregatorAddr = underlyingInput.trim()
    setDeploying(true)
    try {
      const provider = new ethers.BrowserProvider(window.ethereum)
      const signer = await provider.getSigner()
      const factory = new ethers.Contract(
        chainlinkV3OracleFactory.address,
        chainlinkV3FactoryInterfaceAbi,
        signer
      )
      // Deterministic prediction for verification post-tx.
      let predictedAddr = ''
      try {
        const predicted = await factory.create.staticCall(tuple, ethers.ZeroHash)
        predictedAddr = ethers.getAddress(String(predicted))
      } catch (err) {
        console.warn('Adapter staticCall prediction failed (will rely on event log):', formatSimulationError(err, chainlinkV3FactoryInterface))
      }
      // estimateGas preflight per repo policy (senior-coding-actions skill).
      try {
        await factory.create.estimateGas(tuple, ethers.ZeroHash)
      } catch (err) {
        const msg = formatSimulationError(err, chainlinkV3FactoryInterface)
        throw new Error(`Adapter deploy preflight (estimateGas) failed: ${msg}`)
      }
      const tx = await factory.create(tuple, ethers.ZeroHash)
      const receipt = await tx.wait()
      let deployedAddr = predictedAddr
      try {
        const evTopic = chainlinkV3FactoryInterface.getEvent('NewOracle')?.topicHash
        const log = receipt?.logs?.find(
          (l: { topics: ReadonlyArray<string>; address: string }) =>
            l.address.toLowerCase() === chainlinkV3OracleFactory.address.toLowerCase() &&
            l.topics?.[0] === evTopic
        )
        if (log) {
          const parsed = chainlinkV3FactoryInterface.parseLog(log)
          if (parsed?.args?.[0]) deployedAddr = ethers.getAddress(String(parsed.args[0]))
        }
      } catch (err) {
        console.warn('Failed to parse NewOracle event from adapter receipt:', err)
      }
      if (!deployedAddr || !ethers.isAddress(deployedAddr)) {
        throw new Error('Adapter deployed but its address could not be determined (no event and no static-call prediction).')
      }
      // Confirm on-chain code present.
      const code = await provider.getCode(deployedAddr)
      if (!code || code === '0x') {
        throw new Error(`Adapter address ${deployedAddr} has no code on chain (deploy may have failed silently).`)
      }
      setVault(prev => ({
        ...prev,
        underlyingOracleAddress: deployedAddr,
        underlyingOracleSourceAggregator: ethers.getAddress(aggregatorAddr),
        underlyingOracleDeployTxHash: tx.hash
      }))
      setUnderlyingInput(deployedAddr)
      // Re-run ISiloOracle probe against the deployed adapter.
      await probeUnderlyingOracle(deployedAddr)
    } catch (err) {
      const msg = formatSimulationError(err, chainlinkV3FactoryInterface)
      setDeployError(msg)
    } finally {
      setDeploying(false)
    }
  }

  const vaultAssetSymLabel = vault.vaultAssetSymbol ?? '?'
  const otherMarketSymLabel = otherTokenSymbol ?? '?'
  const parsedUnderlyingInput =
    underlyingInput.trim() !== '' && ethers.isAddress(underlyingInput.trim())
      ? ethers.getAddress(underlyingInput.trim())
      : null
  const chainIdNum = networkChainId ? parseInt(networkChainId, 10) : undefined

  return (
    <div className="space-y-4">
      <p className="text-sm text-gray-400 mb-2">
        Base token:{' '}
        <span className="text-white font-medium">{baseTokenSymbol}</span>{' '}
        <span className="text-gray-500">({baseTokenName})</span>
      </p>

      {vaultFactory ? (
        <ContractInfo
          contractName="ERC4626OracleWithUnderlyingFactory"
          address={vaultFactory.address}
          version={vaultFactory.version || '…'}
          chainId={networkChainId}
          isOracle={true}
        />
      ) : vaultFactoryMissing ? (
        <p className="text-sm text-red-400">{vaultFactoryMissing}</p>
      ) : (
        <p className="text-sm text-yellow-400">Loading ERC4626OracleWithUnderlyingFactory for this chain…</p>
      )}

      <div className="space-y-2">
        <label className="block text-sm font-medium text-gray-300 mb-1">
          Vault address (ERC4626) *
        </label>
        <input
          type="text"
          value={vaultInput}
          onChange={e => setVaultInput(e.target.value.trim())}
          onBlur={() => resolveVault(vaultInput)}
          placeholder="0x…"
          className={wizardMonoInputClass}
        />
      </div>

      {(vault.vaultSymbol || vault.vaultAssetAddress) && (
        <div className="mt-2 p-3 border border-gray-700 rounded-lg text-sm space-y-1">
          <p className="text-gray-500 text-xs uppercase tracking-wide">Vault metadata</p>
          {vault.vaultSymbol && (
            <p>
              <span className="text-gray-500">Vault symbol:</span>{' '}
              <span className="text-gray-300">{vault.vaultSymbol}</span>
            </p>
          )}
          {vault.vaultAssetAddress && (
            <div className="flex items-center gap-2 flex-wrap">
              <span className="text-gray-500">Asset address:</span>
              <AddressDisplayShort
                address={vault.vaultAssetAddress}
                chainId={networkChainId ? parseInt(networkChainId, 10) : undefined}
                className="text-sm"
                showVersion={false}
              />
            </div>
          )}
          {vault.vaultAssetSymbol && (
            <p>
              <span className="text-gray-500">Asset symbol:</span>{' '}
              <span className="text-gray-300">{vault.vaultAssetSymbol}</span>
            </p>
          )}
          {typeof vault.vaultAssetDecimals === 'number' && (
            <p>
              <span className="text-gray-500">Asset decimals:</span>{' '}
              <span className="text-gray-300">{vault.vaultAssetDecimals}</span>
            </p>
          )}
          {vault.assetMatchesBase === true && (
            <p className="text-xs status-muted-success flex items-center gap-1">
              <span>✓</span>
              <span>
                Vault asset matches the other token{otherTokenSymbol ? ` (${otherTokenSymbol})` : ''}
              </span>
            </p>
          )}
          {vault.assetMatchesBase === false && (
            <p className="text-xs text-yellow-400 flex items-center gap-1">
              <span>⚠</span>
              <span>
                Vault asset does not match the other token. Symbol differs: vault asset is &quot;{vaultAssetSymLabel}&quot;, other token is &quot;{otherMarketSymLabel}&quot;. With an underlying oracle this is expected: the underlying oracle prices vault.asset() against the configured quote token.
              </span>
            </p>
          )}
          <div className="mt-3 pt-3 border-t border-gray-600/50 space-y-2">
            <p className="text-xs text-amber-400/95 leading-relaxed">
              <span className="font-semibold">Warning:</span> Vault-based oracles can be susceptible to{' '}
              <span className="font-medium">price manipulation</span>, which can seriously harm the market. Use this only if you are confident the vault has adequate protections.
            </p>
            <label className="flex items-start gap-2 cursor-pointer text-xs text-gray-300 leading-snug">
              <input
                type="checkbox"
                className="mt-0.5 accent-[var(--silo-accent)] shrink-0"
                checked={vault.priceManipulationRiskAcknowledged === true}
                onChange={e =>
                  setVault(prev => ({
                    ...prev,
                    priceManipulationRiskAcknowledged: e.target.checked
                  }))
                }
              />
              <span>
                I understand that if the vault is not resistant to price manipulation, this poses a serious risk to the Silo market.
              </span>
            </label>
          </div>
        </div>
      )}

      {/* Quote token */}
      <div className="mt-4 space-y-2">
        <h4 className="text-sm font-semibold silo-text-main tracking-wide">Quote token</h4>
        <div className="flex flex-wrap gap-2">
          <PredefinedOptionButton
            onClick={() => {
              const addr = otherTokenAddress || ''
              setQuoteInput(addr)
              setVault(prev => ({
                ...prev,
                useOtherTokenAsQuote: true,
                customQuoteTokenAddress: addr,
                underlyingOracleQuoteMatchesConfigured: undefined
              }))
            }}
          >
            <span>Other token</span>
          </PredefinedOptionButton>
          {usdcAddress && (
            <PredefinedOptionButton
              onClick={() => {
                setQuoteInput('USDC')
                setVault(prev => ({
                  ...prev,
                  useOtherTokenAsQuote: false,
                  underlyingOracleQuoteMatchesConfigured: undefined
                }))
              }}
            >
              <span>USDC</span>
            </PredefinedOptionButton>
          )}
          {virtualTokenOptions.map((virtualToken) => (
            <PredefinedOptionButton
              key={virtualToken.key}
              onClick={() => {
                setQuoteInput(virtualToken.key)
                setVault(prev => ({
                  ...prev,
                  useOtherTokenAsQuote: false,
                  underlyingOracleQuoteMatchesConfigured: undefined
                }))
              }}
            >
              <span>{virtualToken.label}</span>
            </PredefinedOptionButton>
          ))}
        </div>
        <TokenAddressInput
          value={quoteInput}
          onChange={value => {
            setQuoteInput(value)
            setVault(prev => ({
              ...prev,
              useOtherTokenAsQuote: false,
              underlyingOracleQuoteMatchesConfigured: undefined
            }))
          }}
          onResolve={(address, metadata) => {
            if (metadata && address) {
              setVault(prev => ({
                ...prev,
                useOtherTokenAsQuote: false,
                customQuoteTokenAddress: address,
                customQuoteTokenMetadata: {
                  symbol: metadata.symbol,
                  decimals: metadata.decimals
                },
                underlyingOracleQuoteMatchesConfigured: undefined
              }))
            } else {
              setVault(prev => ({
                ...prev,
                customQuoteTokenAddress: '',
                customQuoteTokenMetadata: undefined,
                underlyingOracleQuoteMatchesConfigured: undefined
              }))
            }
          }}
          chainId={networkChainId}
          label="Quote token address or symbol"
          placeholder="0x… or symbol from addresses JSON"
        />
      </div>

      {/* Underlying ISiloOracle */}
      <div className="mt-4 space-y-2 p-3 border border-gray-700 rounded-lg">
        <h4 className="text-sm font-semibold silo-text-main tracking-wide">
          Underlying ISiloOracle *
        </h4>
        <p className="text-xs text-gray-400">
          Address of the oracle that prices vault.asset()
          {vault.vaultAssetSymbol ? ` (${vault.vaultAssetSymbol})` : ''} against the quote token.
        </p>
        <input
          type="text"
          value={underlyingInput}
          onChange={e => {
            const v = extractHexAddressLike(e.target.value)
            setUnderlyingInput(v)
            setVault(prev => ({ ...prev, underlyingOracleQuoteMatchesConfigured: undefined }))
          }}
          onBlur={() => probeUnderlyingOracle(underlyingInput.trim())}
          placeholder="0x…"
          className={wizardMonoInputClass}
        />
        {parsedUnderlyingInput != null && (
          <div className="flex items-center gap-2 flex-wrap mt-1">
            <span className="text-xs text-gray-500">Address:</span>
            <AddressDisplayShort
              address={parsedUnderlyingInput}
              chainId={chainIdNum}
              className="text-xs"
              showVersion={false}
            />
          </div>
        )}

        {probe.kind === 'loading' && (
          <p className="text-xs text-gray-400">Probing underlying oracle…</p>
        )}

        {probe.kind === 'silo' && (() => {
          let quoteWithDecimals = '—'
          try {
            if (probe.quoteValueRaw !== '') {
              quoteWithDecimals = ethers.formatUnits(
                probe.quoteValueRaw,
                SILO_ORACLE_QUOTE_DISPLAY_DECIMALS
              )
            }
          } catch {
            quoteWithDecimals = '—'
          }
          const expectedQuote = resolvedQuoteToken()
          return (
          <div className="mt-2 p-3 border border-gray-700 rounded-lg text-xs space-y-1">
            <p className="status-muted-success">✓ ISiloOracle interface confirmed.</p>
            <div className="flex items-center gap-2 flex-wrap">
              <span className="text-gray-500">Quote token:</span>
              <AddressDisplayShort
                address={probe.quoteToken}
                chainId={networkChainId ? parseInt(networkChainId, 10) : undefined}
                className="text-xs"
                showVersion={false}
              />
              {probe.quoteTokenSymbol && (
                <span className="text-gray-300">({probe.quoteTokenSymbol})</span>
              )}
            </div>
            {expectedQuote == null ? (
              <p className="text-xs text-amber-400/95 mt-2 leading-relaxed">
                Set and resolve a quote token above to verify it matches this oracle&apos;s{' '}
                <span className="font-mono">quoteToken()</span>.
              </p>
            ) : vault.underlyingOracleQuoteMatchesConfigured === true ? (
              <p className="text-xs status-muted-success mt-2 leading-relaxed">
                ✓ Underlying <span className="font-mono">quoteToken()</span> matches the quote token configured for this
                vault oracle.
              </p>
            ) : vault.underlyingOracleQuoteMatchesConfigured === false ? (
              <p className="text-xs text-red-400 mt-2 leading-relaxed">
                <span className="font-semibold">Quote token mismatch.</span> This ISiloOracle uses a different{' '}
                <span className="font-mono">quoteToken()</span> than the quote selected for this vault oracle (see Quote
                token above). Choose a compatible oracle or change the quote token.
              </p>
            ) : null}
            <p>
              <span className="text-gray-500">Decimals:</span>{' '}
              <span className="text-gray-300">{SILO_ORACLE_QUOTE_DISPLAY_DECIMALS}</span>
            </p>
            <p className="text-gray-300">
              <span className="text-gray-500">Raw price:</span>{' '}
              <span className="font-mono">{probe.quoteValueRaw || '—'}</span>{' '}
              <span className="text-gray-500">
                (with decimals:{' '}
                <span className="font-mono text-gray-300">{quoteWithDecimals}</span>)
              </span>
            </p>
          </div>
          )
        })()}

        {probe.kind === 'aggregator' && (() => {
          const baseDec = Number(vault.vaultAssetDecimals)
          const adapterNorm =
            Number.isFinite(baseDec) && baseDec >= 0
              ? computeChainlinkNormalization(baseDec, 18, probe.decimals)
              : null
          const quoteRes = resolvedQuoteToken()
          let latestAnswerHuman = '—'
          try {
            if (
              probe.latestAnswer !== '' &&
              Number.isFinite(probe.decimals) &&
              probe.decimals >= 0
            ) {
              latestAnswerHuman = ethers.formatUnits(probe.latestAnswer, probe.decimals)
            }
          } catch {
            latestAnswerHuman = '—'
          }
          return (
          <div className="mt-2 p-3 border border-yellow-700/60 rounded-lg text-xs space-y-2">
            <p className="text-yellow-300">
              ⚠ Address is a Chainlink-style Aggregator, not an ISiloOracle. An adapter
              must be deployed before this can be used.
            </p>
            <ul className="text-gray-300 list-disc list-inside text-xs space-y-1">
              <li>
                <span className="text-gray-500">Description:</span>{' '}
                <span className="text-gray-300">{probe.description || '—'}</span>
              </li>
              <li>
                <span className="text-gray-500">Decimals:</span>{' '}
                <span className="text-gray-300">{probe.decimals}</span>
              </li>
              <li>
                <span className="text-gray-500">Latest answer:</span>{' '}
                <span className="font-mono">{probe.latestAnswer || '—'}</span>{' '}
                <span className="text-gray-500">
                  (with decimals:{' '}
                  <span className="font-mono text-gray-300">{latestAnswerHuman}</span>)
                </span>
              </li>
            </ul>
            <div className="pt-2 border-t border-gray-700">
              <p className="text-gray-400">Adapter inputs that will be sent to ChainlinkV3OracleFactory.create:</p>
              <ul className="text-gray-300 list-disc list-outside text-[11px] mt-1 space-y-1.5 pl-5 marker:text-gray-500">
                <li className="flex flex-wrap items-center gap-x-2 gap-y-0.5">
                  <span className="text-gray-500 shrink-0">baseToken:</span>
                  {vault.vaultAssetAddress ? (
                    <>
                      <AddressDisplayShort
                        address={vault.vaultAssetAddress}
                        chainId={chainIdNum}
                        className="text-[11px]"
                        showVersion={false}
                      />
                      {vault.vaultAssetSymbol ? (
                        <span className="text-gray-400">({vault.vaultAssetSymbol})</span>
                      ) : null}
                    </>
                  ) : (
                    <span>—</span>
                  )}
                </li>
                <li className="flex flex-wrap items-center gap-x-2 gap-y-0.5">
                  <span className="text-gray-500 shrink-0">quoteToken:</span>
                  {quoteRes?.address ? (
                    <>
                      <AddressDisplayShort
                        address={quoteRes.address}
                        chainId={chainIdNum}
                        className="text-[11px]"
                        showVersion={false}
                      />
                      {quoteRes.symbol ? (
                        <span className="text-gray-400">({quoteRes.symbol})</span>
                      ) : null}
                    </>
                  ) : (
                    <span>—</span>
                  )}
                </li>
                <li className="flex flex-wrap items-center gap-x-2 gap-y-0.5">
                  <span className="text-gray-500 shrink-0">primaryAggregator:</span>
                  {parsedUnderlyingInput ? (
                    <AddressDisplayShort
                      address={parsedUnderlyingInput}
                      chainId={chainIdNum}
                      className="text-[11px]"
                      showVersion={false}
                    />
                  ) : (
                    <span>—</span>
                  )}
                </li>
                <li>
                  <span className="text-gray-500">secondaryAggregator:</span>{' '}
                  <span className="font-mono text-gray-300">{ethers.ZeroAddress}</span>
                </li>
                <li>
                  <span className="text-gray-500">primaryHeartbeat / secondaryHeartbeat:</span>{' '}
                  <span className="text-gray-300">0 / 0</span>
                </li>
                <li>
                  <span className="text-gray-500">invertSecondPrice:</span>{' '}
                  <span className="text-gray-300">false</span>
                </li>
                {adapterNorm &&
                  (adapterNorm.divider !== '0' || adapterNorm.multiplier !== '0') && (
                    <li>
                      <span className="text-gray-500">
                        normalization (same as Chainlink oracle step):
                      </span>
                      <div className="grid grid-cols-1 sm:grid-cols-2 gap-2 mt-1.5">
                        <div
                          className={
                            adapterNorm.multiplier === '0' ? 'opacity-60' : ''
                          }
                        >
                          <p
                            className={`font-medium text-gray-300 mb-0.5 ${
                              adapterNorm.multiplier === '0' ? 'line-through' : ''
                            }`}
                          >
                            normalizationMultiplier
                          </p>
                          <p className="text-white font-mono">
                            {formatPowerOfTen(adapterNorm.multiplier)}
                          </p>
                          {adapterNorm.multiplier !== '0' &&
                            adapterNorm.mathLineMultiplier && (
                              <p className="text-[10px] text-gray-400">
                                {adapterNorm.mathLineMultiplier}
                              </p>
                            )}
                        </div>
                        <div
                          className={adapterNorm.divider === '0' ? 'opacity-60' : ''}
                        >
                          <p
                            className={`font-medium text-gray-300 mb-0.5 ${
                              adapterNorm.divider === '0' ? 'line-through' : ''
                            }`}
                          >
                            normalizationDivider
                          </p>
                          <p className="text-white font-mono">
                            {formatPowerOfTen(adapterNorm.divider)}
                          </p>
                          {adapterNorm.divider !== '0' &&
                            adapterNorm.mathLineDivider && (
                              <p className="text-[10px] text-gray-400">
                                {adapterNorm.mathLineDivider}
                              </p>
                            )}
                        </div>
                      </div>
                    </li>
                  )}
                {adapterNorm &&
                  adapterNorm.divider === '0' &&
                  adapterNorm.multiplier === '0' && (
                    <li className="text-gray-500">
                      normalization: resolve vault asset decimals to compute multiplier/divider.
                    </li>
                  )}
              </ul>
            </div>
            <Button
              type="button"
              variant="primary"
              size="sm"
              onClick={handleDeployAdapter}
              disabled={
                deploying ||
                !chainlinkV3OracleFactory?.address ||
                !vault.vaultAssetAddress ||
                !resolvedQuoteToken()
              }
            >
              {deploying ? 'Deploying adapter…' : 'Deploy ChainlinkV3 adapter'}
            </Button>
            {!chainlinkV3OracleFactory?.address && (
              <p className="text-[11px] text-red-400">
                ChainlinkV3OracleFactory not available on this chain – adapter cannot be deployed here.
              </p>
            )}
          </div>
          )
        })()}

        {probe.kind === 'error' && (
          <p className="text-xs text-red-400">{probe.message}</p>
        )}

        {vault.underlyingOracleDeployTxHash && (
          <p className="text-xs text-gray-400">
            Adapter deployed in this wizard: tx{' '}
            {networkChainId ? (
              <a
                href={getExplorerTxUrl(networkChainId, vault.underlyingOracleDeployTxHash)}
                target="_blank"
                rel="noopener noreferrer"
                className="text-[var(--silo-accent)] underline break-all"
              >
                {vault.underlyingOracleDeployTxHash}
              </a>
            ) : (
              <span className="font-mono break-all">{vault.underlyingOracleDeployTxHash}</span>
            )}
          </p>
        )}

        {deployError && (
          <p className="text-xs text-red-400">{deployError}</p>
        )}
      </div>

      {(loadingVault || loadingAsset) && (
        <p className="text-xs text-gray-400">Loading vault metadata…</p>
      )}
      {localError && (
        <p className="text-xs text-red-400">{localError}</p>
      )}
    </div>
  )
}

function ensureNoArgsMethodSignature(input: string): string {
  const trimmed = input.trim()
  if (!trimmed) return ''
  if (trimmed.includes('(')) {
    const openIdx = trimmed.indexOf('(')
    const closeIdx = trimmed.lastIndexOf(')')
    const methodName = openIdx > 0 ? trimmed.slice(0, openIdx).trim() : ''
    if (methodName === '') return trimmed
    if (closeIdx > openIdx) {
      const args = trimmed.slice(openIdx + 1, closeIdx).trim()
      return `${methodName}(${args})`
    }
    return `${methodName}(`
  }
  return `${trimmed}()`
}

function parseNoArgSignature(methodInput: string): { signature: string; error?: string } {
  const signature = ensureNoArgsMethodSignature(methodInput)
  if (!signature) return { signature: '', error: 'Method name is required.' }
  const openIdx = signature.indexOf('(')
  const closeIdx = signature.indexOf(')')
  if (openIdx < 1 || closeIdx < openIdx || closeIdx !== signature.length - 1) {
    return { signature, error: 'Method signature must be in format methodName() with no parameters.' }
  }
  const argsPart = signature.slice(openIdx + 1, closeIdx).trim()
  if (argsPart.length > 0) {
    return { signature, error: 'Only no-argument methods are supported (use methodName()).' }
  }
  return { signature }
}

function signatureToSelector(signature: string): string {
  return ethers.id(signature).slice(0, 10)
}

/** Labeled stops. 36 is omitted while the implementation cap is 18. */
const PRICE_DECIMAL_LANDMARKS = [6, 18, 36]

/** Native range thumbs sit inset from the track ends. Ticks use the same inset so 6, 18, and 36 line up with the thumb. */
const PRICE_DECIMAL_THUMB_PX = 16

function priceDecimalTickCenter(value: number, min: number, max: number): string {
  const span = max - min
  const ratio = span <= 0 ? 0 : (value - min) / span
  return `calc(${ratio} * (100% - ${PRICE_DECIMAL_THUMB_PX}px) + ${PRICE_DECIMAL_THUMB_PX / 2}px)`
}

function PriceDecimalsSlider({
  priceDecimals,
  maxDecimals,
  onChange
}: {
  priceDecimals: number | undefined
  maxDecimals: number
  onChange: (decimals: number) => void
}) {
  const minDecimals = CUSTOM_METHOD_PRICE_DECIMALS_MIN
  const selected = priceDecimals == null || !Number.isInteger(Number(priceDecimals))
    ? CUSTOM_METHOD_PRICE_DECIMALS_DEFAULT
    : Number(priceDecimals)
  const thumb = Math.min(Math.max(selected, minDecimals), maxDecimals)
  const ticks = Array.from({ length: maxDecimals - minDecimals + 1 }, (_, index) => minDecimals + index)
  const labeled = new Set([minDecimals, maxDecimals, ...PRICE_DECIMAL_LANDMARKS.filter(value => value >= minDecimals && value <= maxDecimals)])

  return (
    <div className="space-y-2">
      <div className="flex items-baseline justify-between gap-3">
        <h4 className="text-sm font-semibold silo-text-main tracking-wide">Price decimals</h4>
        <span className="text-sm font-medium text-[var(--silo-text)] tabular-nums">
          {thumb}
        </span>
      </div>
      <p className="text-xs text-gray-400">
        Slide to choose decimals for the raw returned value. The displayed price is reformatted from the value already fetched.
      </p>
      <div>
        <input
          type="range"
          min={minDecimals}
          max={maxDecimals}
          step={1}
          value={thumb}
          onChange={(e) => {
            const decimals = Number(e.target.value)
            if (!Number.isInteger(decimals)) return
            onChange(decimals)
          }}
          aria-label="Price decimals"
          className="w-full accent-[var(--silo-accent)]"
        />
        <div className="relative h-7" aria-hidden="true">
          {ticks.map(value => {
            const isLabeled = labeled.has(value)
            return (
              <div
                key={value}
                className="absolute top-0 flex -translate-x-1/2 flex-col items-center"
                style={{ left: priceDecimalTickCenter(value, minDecimals, maxDecimals) }}
              >
                <span
                  className={`block ${
                    isLabeled
                      ? 'h-3 w-0.5 bg-[var(--silo-text)]'
                      : 'h-1.5 w-px bg-[var(--silo-text-faint)]'
                  }`}
                />
                {isLabeled && (
                  <span className="mt-0.5 text-[11px] leading-none font-medium text-[var(--silo-text-soft)] tabular-nums">{value}</span>
                )}
              </div>
            )
          })}
        </div>
      </div>
    </div>
  )
}

interface CustomMethodOracleSectionProps {
  baseTokenSymbol: string
  baseTokenName: string
  otherTokenAddress?: string
  otherTokenSymbol?: string
  otherTokenName?: string
  otherTokenDecimals?: number
  config: Partial<CustomMethodOracleConfig> & {
    methodInput?: string
    fetchedRawPrice?: string
    formattedPrice?: string
    fetchError?: string
  }
  setConfig: React.Dispatch<
    React.SetStateAction<
      Partial<CustomMethodOracleConfig> & {
        methodInput?: string
        fetchedRawPrice?: string
        formattedPrice?: string
        fetchError?: string
      }
    >
  >
  quoteInput: string
  setQuoteInput: (value: string) => void
  virtualTokenOptions: VirtualTokenOption[]
  usdcAddress: string | null
  networkChainId?: string
  customMethodFactory: { address: string; version: string } | null
  customMethodFactoryMissing: string | null
  customMethodImplementationAddress: string | null
  customMethodImplementationVersion: string | null
  customMethodImplementationError: string | null
}

function CustomMethodOracleSection({
  baseTokenSymbol,
  baseTokenName,
  otherTokenAddress,
  otherTokenSymbol,
  otherTokenName,
  otherTokenDecimals,
  config,
  setConfig,
  quoteInput,
  setQuoteInput,
  virtualTokenOptions,
  usdcAddress,
  networkChainId,
  customMethodFactory,
  customMethodFactoryMissing,
  customMethodImplementationAddress,
  customMethodImplementationVersion,
  customMethodImplementationError
}: CustomMethodOracleSectionProps) {
  const [testingPrice, setTestingPrice] = useState(false)
  const autoFetchKeyRef = useRef<string>('')

  const refreshFormattedPrice = (rawPrice?: string, decimals?: number) => {
    if (!rawPrice || decimals == null) return ''
    try {
      return ethers.formatUnits(BigInt(rawPrice), decimals)
    } catch {
      return ''
    }
  }

  const quoteInitialMetadata =
    config.useOtherTokenAsQuote !== false && otherTokenSymbol && typeof otherTokenDecimals === 'number'
      ? {
          symbol: otherTokenSymbol,
          decimals: otherTokenDecimals,
          name: otherTokenName || otherTokenSymbol
        }
      : (config.customQuoteTokenMetadata
          ? {
              symbol: config.customQuoteTokenMetadata.symbol,
              decimals: config.customQuoteTokenMetadata.decimals,
              name: config.customQuoteTokenMetadata.symbol
            }
          : null)

  const testMethodCall = async () => {
    const target = config.target?.trim() ?? ''
    const methodInput = config.methodInput ?? ''
    if (!target || !ethers.isAddress(target)) {
      setConfig(prev => ({ ...prev, fetchedRawPrice: undefined, formattedPrice: undefined, fetchError: undefined }))
      return
    }
    const parsed = parseNoArgSignature(methodInput)
    if (parsed.error) {
      setConfig(prev => ({ ...prev, fetchedRawPrice: undefined, formattedPrice: undefined, fetchError: parsed.error }))
      return
    }
    if (!window.ethereum) {
      setConfig(prev => ({ ...prev, fetchedRawPrice: undefined, formattedPrice: undefined, fetchError: 'Wallet provider is not available.' }))
      return
    }

    setTestingPrice(true)
    try {
      const selector = signatureToSelector(parsed.signature)
      const provider = new ethers.BrowserProvider(window.ethereum)
      const returnData = await provider.call({
        to: ethers.getAddress(target),
        data: selector
      })
      if (!returnData || returnData === '0x' || returnData.length < 66) {
        throw new Error('Method returned empty data.')
      }
      const [decoded] = ethers.AbiCoder.defaultAbiCoder().decode(['uint256'], returnData)
      const rawPrice = decoded.toString()
      const selectedDecimals = config.priceDecimals == null ? null : Number(config.priceDecimals)
      const formattedPrice = selectedDecimals == null ? '' : refreshFormattedPrice(rawPrice, selectedDecimals)
      setConfig(prev => ({
        ...prev,
        methodSignature: parsed.signature,
        callSelector: selector,
        fetchedRawPrice: rawPrice,
        formattedPrice,
        fetchError: undefined
      }))
    } catch (err) {
      setConfig(prev => ({
        ...prev,
        fetchedRawPrice: undefined,
        formattedPrice: undefined,
        fetchError: err instanceof Error ? err.message : 'Failed to call target method.'
      }))
    } finally {
      setTestingPrice(false)
    }
  }

  // Auto-fetch method test result when returning to this step with pre-filled config.
  // This avoids requiring a blur action when target + method are already restored from cache/context.
  useEffect(() => {
    const target = config.target?.trim() ?? ''
    const methodInput = config.methodInput ?? config.methodSignature ?? ''
    if (!target || !ethers.isAddress(target) || !methodInput) return

    const parsed = parseNoArgSignature(methodInput)
    if (parsed.error || !parsed.signature) return

    const selector = signatureToSelector(parsed.signature)
    const normalizedTarget = ethers.getAddress(target).toLowerCase()
    const key = `${normalizedTarget}|${selector}`
    const alreadyHasResult =
      !!config.fetchedRawPrice && (config.callSelector ?? '').toLowerCase() === selector.toLowerCase()

    if (alreadyHasResult || testingPrice || autoFetchKeyRef.current === key) return
    autoFetchKeyRef.current = key
    void testMethodCall()
    // Intentionally react only to restored/changed inputs.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [config.target, config.methodInput, config.methodSignature, config.fetchedRawPrice, config.callSelector, testingPrice])

  return (
    <div className="space-y-4">
      <p className="text-sm text-gray-400 mb-2">
        Base token:{' '}
        <span className="text-white font-medium">{baseTokenSymbol}</span>{' '}
        <span className="text-gray-500">({baseTokenName})</span>
      </p>

      {/* Oracle implementation (version sourced from factory) */}
      {customMethodFactoryMissing ? (
        <div className="silo-alert silo-alert-error">
          <p className="text-sm font-medium">Custom Method Oracle unavailable</p>
          <p className="text-sm mt-1">{customMethodFactoryMissing}</p>
        </div>
      ) : !customMethodFactory ? (
        <p className="text-sm text-yellow-400">Loading CustomMethodOracle for this chain…</p>
      ) : customMethodImplementationError ? (
        <div className="silo-alert silo-alert-error">
          <p className="text-sm font-medium">Failed to resolve oracle implementation</p>
          <p className="text-sm mt-1">{customMethodImplementationError}</p>
        </div>
      ) : customMethodImplementationAddress ? (
        <div className="bg-gray-800 border border-gray-700 rounded-lg p-4 space-y-2">
          <div className="flex items-center gap-2">
            <p className="text-sm font-medium text-white">CustomMethodOracle (implementation)</p>
            {customMethodFactory && (
              <span className="text-xs text-gray-400">
                Source:{' '}
                <a
                  href={getExplorerAddressUrl(networkChainId ?? '1', customMethodFactory.address)}
                  target="_blank"
                  rel="noopener noreferrer"
                  className="text-gray-400 hover:text-gray-300 underline"
                >
                  Factory
                </a>
              </span>
            )}
          </div>
          <div className="space-y-2">
            <AddressDisplayShort
              address={customMethodImplementationAddress}
              chainId={networkChainId ? parseInt(String(networkChainId), 10) : undefined}
              className="text-sm"
              showVersion={false}
            />
            <div className="text-sm text-gray-300 whitespace-nowrap">
              version:{' '}
              <span className="text-version-muted">
                {customMethodImplementationVersion ?? '…'}
              </span>
            </div>
          </div>
        </div>
      ) : (
        <p className="text-sm text-yellow-400">Resolving oracle implementation…</p>
      )}

      {/* Section 2: Target Contract Method + Price Decimals */}
      <div className="silo-panel p-4 space-y-4">
        <div className="space-y-2">
          <h4 className="text-sm font-semibold silo-text-main tracking-wide">Target contract method</h4>
          <label className="block text-sm font-medium text-gray-300 mb-1">
            Target contract *
          </label>
          <input
            type="text"
            value={config.target ?? ''}
            onChange={(e) => setConfig(prev => ({ ...prev, target: extractHexAddressLike(e.target.value) }))}
            placeholder="0x… or explorer URL"
            className={wizardMonoInputClass}
          />
        </div>

        <div className="space-y-2">
          <label className="block text-sm font-medium text-gray-300 mb-1">
            Method name *
          </label>
          <input
            type="text"
            value={config.methodInput ?? ''}
            onChange={(e) =>
              setConfig(prev => ({
                ...prev,
                methodInput: e.target.value,
                methodSignature: ensureNoArgsMethodSignature(e.target.value),
                fetchedRawPrice: undefined,
                formattedPrice: undefined,
                fetchError: undefined
              }))
            }
            onBlur={testMethodCall}
            placeholder="e.g. price or latestAnswer()"
            className={wizardSansInputClass}
          />
          <p className="text-xs text-gray-400">
            Only methods without arguments are supported. If you type just the name, the app uses <span className="font-mono">()</span> internally.
          </p>
        </div>

        <PriceDecimalsSlider
          priceDecimals={config.priceDecimals}
          maxDecimals={maxPriceDecimalsForCustomMethodVersion(customMethodImplementationVersion)}
          onChange={(decimals) => {
            setConfig(prev => ({
              ...prev,
              priceDecimals: decimals,
              formattedPrice: prev.fetchedRawPrice ? refreshFormattedPrice(prev.fetchedRawPrice, decimals) : ''
            }))
          }}
        />
      </div>

      <div className="bg-gray-800 border border-gray-700 rounded-lg p-3 space-y-1">
        <p className="text-gray-500 text-xs uppercase tracking-wide">Method test</p>
        {testingPrice ? (
          <p className="text-sm text-gray-300">Calling method…</p>
        ) : config.fetchError ? (
          <p className="text-sm text-red-400">{config.fetchError}</p>
        ) : config.fetchedRawPrice ? (
          <>
            <p className="text-sm text-gray-300">
              Raw price: <span className="font-mono">{config.fetchedRawPrice}</span>
            </p>
            <p className="text-sm text-gray-300">
              Price ({config.priceDecimals == null ? '—' : config.priceDecimals} decimals): <span className="font-mono">{config.formattedPrice ?? ''}</span>
            </p>
            {config.callSelector && (
              <p className="text-xs text-gray-500">
                callSelector: <span className="font-mono">{config.callSelector}</span>
              </p>
            )}
          </>
        ) : (
          <p className="text-sm text-gray-400">
            {(() => {
              const target = config.target?.trim() ?? ''
              const methodInput = config.methodInput ?? config.methodSignature ?? ''
              const parsed = parseNoArgSignature(methodInput)
              if (target && ethers.isAddress(target) && methodInput && !parsed.error) {
                return 'Method result is fetched automatically when the configuration is complete.'
              }
              return 'Method result will appear after leaving the method field.'
            })()}
          </p>
        )}
      </div>

      {/* Section 3: Quote Token */}
      <div className="silo-panel p-4 space-y-2">
        <h4 className="text-sm font-semibold silo-text-main tracking-wide">Quote token</h4>
        <div className="flex flex-wrap gap-2">
          <PredefinedOptionButton
            onClick={() => {
              const addr = otherTokenAddress || ''
              setQuoteInput(addr)
              setConfig(prev => ({
                ...prev,
                useOtherTokenAsQuote: true,
                customQuoteTokenAddress: addr,
                customQuoteTokenMetadata:
                  otherTokenSymbol && typeof otherTokenDecimals === 'number'
                    ? { symbol: otherTokenSymbol, decimals: otherTokenDecimals }
                    : prev.customQuoteTokenMetadata
              }))
            }}
          >
            <span>Other token</span>
          </PredefinedOptionButton>
          {usdcAddress && (
            <PredefinedOptionButton
              onClick={() => {
                setQuoteInput('USDC')
                setConfig(prev => ({ ...prev, useOtherTokenAsQuote: false }))
              }}
            >
              <span>USDC</span>
            </PredefinedOptionButton>
          )}
          {virtualTokenOptions.map((virtualToken) => (
            <PredefinedOptionButton
              key={virtualToken.key}
              onClick={() => {
                setQuoteInput(virtualToken.key)
                setConfig(prev => ({ ...prev, useOtherTokenAsQuote: false }))
              }}
            >
              <span>{virtualToken.label}</span>
            </PredefinedOptionButton>
          ))}
        </div>
        <TokenAddressInput
          value={quoteInput}
          onChange={(value) => {
            setQuoteInput(value)
            setConfig(prev => ({ ...prev, useOtherTokenAsQuote: false }))
          }}
          onResolve={(address, metadata) => {
            if (metadata && address) {
              setConfig(prev => ({
                ...prev,
                useOtherTokenAsQuote: false,
                customQuoteTokenAddress: address,
                customQuoteTokenMetadata: {
                  symbol: metadata.symbol,
                  decimals: metadata.decimals
                }
              }))
            } else {
              setConfig(prev => ({
                ...prev,
                customQuoteTokenAddress: '',
                customQuoteTokenMetadata: undefined
              }))
            }
          }}
          chainId={networkChainId}
          label="Quote token address or symbol"
          placeholder="0x… or symbol from addresses JSON"
          initialResolvedAddress={config.customQuoteTokenAddress || null}
          initialMetadata={quoteInitialMetadata}
        />
      </div>
    </div>
  )
}

interface SupraSValueOracleSectionProps {
  baseTokenAddress: string
  baseTokenSymbol: string
  baseTokenName: string
  otherTokenAddress?: string
  otherTokenSymbol?: string
  otherTokenName?: string
  otherTokenDecimals?: number
  config: Partial<SupraSValueOracleConfig> & {
    verifiedDecimals?: number
    verifiedFeedAddress?: string
    fetchedRawPrice?: string
    formattedPrice?: string
    lastUpdatedTimestamp?: number
    fetchError?: string
  }
  setConfig: React.Dispatch<React.SetStateAction<Partial<SupraSValueOracleConfig> & {
    verifiedDecimals?: number
    verifiedFeedAddress?: string
    fetchedRawPrice?: string
    formattedPrice?: string
    lastUpdatedTimestamp?: number
    fetchError?: string
  }>>
  quoteInput: string
  setQuoteInput: (value: string) => void
  virtualTokenOptions: VirtualTokenOption[]
  usdcAddress: string | null
  networkChainId?: string
  factory: { address: string; version: string } | null
  factoryMissing: string | null
  implementationAddress: string | null
  implementationVersion: string | null
  implementationError: string | null
}

function SupraSValueOracleSection({
  baseTokenAddress,
  baseTokenSymbol,
  baseTokenName,
  otherTokenAddress,
  otherTokenSymbol,
  otherTokenName,
  otherTokenDecimals,
  config,
  setConfig,
  quoteInput,
  setQuoteInput,
  virtualTokenOptions,
  usdcAddress,
  networkChainId,
  factory,
  factoryMissing,
  implementationAddress,
  implementationVersion,
  implementationError
}: SupraSValueOracleSectionProps) {
  const [testingConfig, setTestingConfig] = useState(false)
  const lastAutoCheckKeyRef = useRef<string>('')
  const quoteInitialMetadata =
    config.useOtherTokenAsQuote !== false && otherTokenSymbol && typeof otherTokenDecimals === 'number'
      ? { symbol: otherTokenSymbol, decimals: otherTokenDecimals, name: otherTokenName || otherTokenSymbol }
      : (config.customQuoteTokenMetadata
          ? { symbol: config.customQuoteTokenMetadata.symbol, decimals: config.customQuoteTokenMetadata.decimals, name: config.customQuoteTokenMetadata.symbol }
          : null)

  const formatUtc = (timestamp: number): string => {
    const tsSeconds = timestamp > 1_000_000_000_000 ? Math.floor(timestamp / 1000) : timestamp
    const d = new Date(tsSeconds * 1000)
    const pad = (v: number) => String(v).padStart(2, '0')
    const y = d.getUTCFullYear()
    const m = pad(d.getUTCMonth() + 1)
    const day = pad(d.getUTCDate())
    const h = pad(d.getUTCHours())
    const min = pad(d.getUTCMinutes())
    const s = pad(d.getUTCSeconds())
    return `${y}-${m}-${day} ${h}:${min}:${s} UTC (${timestamp})`
  }

  const verifyConfigAndFetchPrice = async () => {
    if (!window.ethereum || !factory?.address) return
    const pairIdRaw = config.pairId?.trim() ?? ''
    const quoteAddress = config.customQuoteTokenAddress?.trim() ?? ''
    if (!pairIdRaw || !/^\d+$/.test(pairIdRaw)) {
      setConfig(prev => ({ ...prev, fetchError: 'Pair ID must be a non-negative integer.' }))
      return
    }
    if (!baseTokenAddress || !ethers.isAddress(baseTokenAddress)) {
      setConfig(prev => ({ ...prev, fetchError: 'Base token address is invalid.' }))
      return
    }
    if (!quoteAddress || !ethers.isAddress(quoteAddress)) {
      setConfig(prev => ({ ...prev, fetchError: 'Quote token is required and must be a valid address.' }))
      return
    }

    setTestingConfig(true)
    try {
      const provider = new ethers.BrowserProvider(window.ethereum)
      const factoryContract = new ethers.Contract(factory.address, supraSValueFactoryAbi as unknown as ethers.InterfaceAbi, provider)
      const verifyTuple = [ethers.getAddress(baseTokenAddress), ethers.getAddress(quoteAddress), BigInt(pairIdRaw)]
      const [, , priceDecimalsRaw, feedAddressRaw] = await factoryContract.verifyConfig(verifyTuple)
      const priceDecimals = Number(priceDecimalsRaw)
      const feedAddress = String(feedAddressRaw)
      if (!ethers.isAddress(feedAddress) || feedAddress === ethers.ZeroAddress) {
        throw new Error('Factory verification returned invalid feed address.')
      }
      const feed = new ethers.Contract(feedAddress, supraOracleFeedStorageAbi as unknown as ethers.InterfaceAbi, provider)
      const sValue = await feed["getSvalue(uint256)"](BigInt(pairIdRaw))
      const rawPrice = sValue?.price != null ? sValue.price.toString() : ''
      const updatedAt = sValue?.time != null ? Number(sValue.time) : 0
      const formattedPrice = rawPrice ? ethers.formatUnits(rawPrice, priceDecimals) : ''
      setConfig(prev => ({
        ...prev,
        verifiedDecimals: priceDecimals,
        verifiedFeedAddress: feedAddress,
        fetchedRawPrice: rawPrice,
        formattedPrice,
        lastUpdatedTimestamp: updatedAt,
        fetchError: undefined
      }))
    } catch (err) {
      setConfig(prev => ({
        ...prev,
        fetchedRawPrice: undefined,
        formattedPrice: undefined,
        lastUpdatedTimestamp: undefined,
        verifiedDecimals: undefined,
        verifiedFeedAddress: undefined,
        fetchError: err instanceof Error ? err.message : 'Failed to verify Supra config.'
      }))
    } finally {
      setTestingConfig(false)
    }
  }

  useEffect(() => {
    if (!factory?.address) return
    const pairIdRaw = config.pairId?.trim() ?? ''
    const quoteAddress = config.customQuoteTokenAddress?.trim() ?? ''
    if (!pairIdRaw || !/^\d+$/.test(pairIdRaw) || !quoteAddress || !ethers.isAddress(quoteAddress)) return
    const key = `${factory.address.toLowerCase()}|${baseTokenAddress.toLowerCase()}|${quoteAddress.toLowerCase()}|${pairIdRaw}`
    if (lastAutoCheckKeyRef.current === key || testingConfig) return
    lastAutoCheckKeyRef.current = key
    void verifyConfigAndFetchPrice()
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [factory?.address, baseTokenAddress, config.pairId, config.customQuoteTokenAddress, testingConfig])

  return (
    <div className="space-y-4">
      <p className="text-sm text-gray-400 mb-2">
        Base token: <span className="text-white font-medium">{baseTokenSymbol}</span> <span className="text-gray-500">({baseTokenName})</span>
      </p>

      {factoryMissing ? (
        <div className="silo-alert silo-alert-error"><p className="text-sm">{factoryMissing}</p></div>
      ) : !factory ? (
        <p className="text-sm text-yellow-400">Loading SupraSValueOracle for this chain…</p>
      ) : implementationError ? (
        <div className="silo-alert silo-alert-error">
          <p className="text-sm font-medium">Failed to resolve oracle implementation</p>
          <p className="text-sm mt-1">{implementationError}</p>
        </div>
      ) : implementationAddress ? (
        <div className="bg-gray-800 border border-gray-700 rounded-lg p-4 space-y-2">
          <div className="flex items-center gap-2">
            <p className="text-sm font-medium text-white">SupraSValueOracle (implementation)</p>
            <span className="text-xs text-gray-400">
              Source:{' '}
              <a
                href={getExplorerAddressUrl(networkChainId ?? '1', factory.address)}
                target="_blank"
                rel="noopener noreferrer"
                className="text-gray-400 hover:text-gray-300 underline"
              >
                Factory
              </a>
            </span>
          </div>
          <AddressDisplayShort
            address={implementationAddress}
            chainId={networkChainId ? parseInt(String(networkChainId), 10) : undefined}
            className="text-sm"
            showVersion={false}
          />
          <div className="text-sm text-gray-300 whitespace-nowrap">
            version: <span className="text-version-muted">{implementationVersion ?? '…'}</span>
          </div>
        </div>
      ) : (
        <p className="text-sm text-yellow-400">Resolving oracle implementation…</p>
      )}

      <div className="silo-panel p-4 space-y-2">
        <label className="block text-sm font-medium text-gray-300 mb-1">Provide pair ID *</label>
        <p className="text-xs text-gray-400 mb-1">
          Based on{' '}
          <a
            href="https://docs.supra.com/oracles/data-feeds/data-feeds-index"
            target="_blank"
            rel="noopener noreferrer"
            className="inline-flex items-center gap-1 underline hover:text-gray-300"
          >
            Supra data feeds index
            <svg
              className="w-3.5 h-3.5"
              fill="none"
              stroke="currentColor"
              viewBox="0 0 24 24"
              aria-hidden="true"
            >
              <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M14 3h7m0 0v7m0-7L10 14" />
              <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M5 5h6M5 5v14h14v-6" />
            </svg>
          </a>
        </p>
        <input
          type="text"
          value={config.pairId ?? ''}
          onChange={(e) => setConfig(prev => ({ ...prev, pairId: e.target.value.replace(/[^\d]/g, '') }))}
          placeholder="e.g. 123"
          className={wizardMonoInputClass}
        />
        {config.pairId?.trim() && (
          <div className="mt-2">
            {testingConfig ? (
              <p className="text-sm text-gray-400">Verifying config and reading feed…</p>
            ) : config.fetchError ? (
              <p className="text-sm text-red-400">{config.fetchError}</p>
            ) : config.fetchedRawPrice ? (
              <ul className="space-y-1 text-sm text-gray-400">
                <li>• Raw price value: <span className="font-mono font-medium text-white">{config.fetchedRawPrice}</span></li>
                <li>• With decimals ({config.verifiedDecimals}): <span className="font-mono font-medium text-white">{config.formattedPrice}</span></li>
                {config.lastUpdatedTimestamp != null && (
                  <li>• Last time update: <span className="font-mono font-medium text-white">{formatUtc(config.lastUpdatedTimestamp)}</span></li>
                )}
              </ul>
            ) : null}
          </div>
        )}
      </div>

      <div className="silo-panel p-4 space-y-2">
        <h4 className="text-sm font-semibold silo-text-main tracking-wide">Quote token</h4>
        <div className="flex flex-wrap gap-2">
          <PredefinedOptionButton onClick={() => {
            const addr = otherTokenAddress || ''
            setQuoteInput(addr)
            setConfig(prev => ({ ...prev, useOtherTokenAsQuote: true, customQuoteTokenAddress: addr }))
          }}><span>Other token</span></PredefinedOptionButton>
          {usdcAddress && <PredefinedOptionButton onClick={() => { setQuoteInput('USDC'); setConfig(prev => ({ ...prev, useOtherTokenAsQuote: false })) }}><span>USDC</span></PredefinedOptionButton>}
          {virtualTokenOptions.map((v) => (
            <PredefinedOptionButton key={v.key} onClick={() => { setQuoteInput(v.key); setConfig(prev => ({ ...prev, useOtherTokenAsQuote: false })) }}><span>{v.label}</span></PredefinedOptionButton>
          ))}
        </div>
        <TokenAddressInput
          value={quoteInput}
          onChange={(value) => { setQuoteInput(value); setConfig(prev => ({ ...prev, useOtherTokenAsQuote: false })) }}
          onResolve={(address, metadata) => {
            if (address && metadata) {
              setConfig(prev => ({ ...prev, customQuoteTokenAddress: address, customQuoteTokenMetadata: { symbol: metadata.symbol, decimals: metadata.decimals } }))
              if (config.pairId?.trim()) void verifyConfigAndFetchPrice()
            } else {
              setConfig(prev => ({ ...prev, customQuoteTokenAddress: '', customQuoteTokenMetadata: undefined }))
            }
          }}
          chainId={networkChainId}
          label="Quote token address or symbol"
          placeholder="0x… or symbol from addresses JSON"
          initialResolvedAddress={config.customQuoteTokenAddress || null}
          initialMetadata={quoteInitialMetadata}
        />
      </div>

    </div>
  )
}

/** Short Ethereum address for inline UI hints (oracle quote display). */
function shortenQuoteAddressUi(addr: string): string {
  const a = addr.trim()
  return a.length >= 12 ? `${a.slice(0, 6)}…${a.slice(-4)}` : (a || '—')
}

function normalizeFlatPriceInput(value: string): string {
  return value.trim().replace(',', '.')
}

function parseFlatPriceRawWei(value: string): string | null {
  const normalized = normalizeFlatPriceInput(value)
  if (!normalized || !/^\d+(\.\d+)?$/.test(normalized)) return null
  try {
    const parsed = ethers.parseUnits(normalized, 18)
    const zero = BigInt(0)
    const maxInt256 = BigInt('57896044618658097711785492504343953926634992332820282019728792003956564819967')
    if (parsed <= zero || parsed > maxInt256) return null
    return parsed.toString()
  } catch {
    return null
  }
}

interface FlatPriceOracleSectionProps {
  baseTokenSymbol: string
  quoteTokenSymbol: string
  baseTokenAddress?: string
  quoteTokenAddress?: string
  inputValue: string
  setInputValue: (value: string) => void
  factory: { address: string; version: string } | null
  factoryMissing: string | null
  implementationAddress: string | null
  implementationVersion: string | null
  implementationError: string | null
  networkChainId?: string
  onQuoteTokenRefresh?: () => void
}

function FlatPriceOracleSection({
  baseTokenSymbol,
  quoteTokenSymbol,
  baseTokenAddress,
  quoteTokenAddress,
  inputValue,
  setInputValue,
  factory,
  factoryMissing,
  implementationAddress,
  implementationVersion,
  implementationError,
  networkChainId,
  onQuoteTokenRefresh
}: FlatPriceOracleSectionProps) {
  const rawWei = parseFlatPriceRawWei(inputValue)
  const human18 = rawWei ? ethers.formatUnits(rawWei, 18).replace('.', ',') : null
  const trimmedQuoteAddr = (quoteTokenAddress ?? '').trim()
  const trimmedBaseAddr = (baseTokenAddress ?? '').trim()
  // Hide the resolved quote when peer state has not been hydrated yet (empty)
  // or when it collapses to base (peer uses base as quote). Refresh button rehydrates from saved.
  const quoteResolutionEmpty =
    !trimmedQuoteAddr ||
    !ethers.isAddress(trimmedQuoteAddr) ||
    (!!trimmedBaseAddr &&
      ethers.isAddress(trimmedBaseAddr) &&
      ethers.getAddress(trimmedQuoteAddr) === ethers.getAddress(trimmedBaseAddr))
  const displayQuoteSymbol = quoteResolutionEmpty ? '' : quoteTokenSymbol
  const [simulationState, setSimulationState] = useState<'idle' | 'loading' | 'success' | 'error'>('idle')
  const [simulationMessage, setSimulationMessage] = useState<string>('')
  const [refreshState, setRefreshState] = useState<'idle' | 'spinning' | 'done'>('idle')

  const handleQuoteRefreshClick = () => {
    if (!onQuoteTokenRefresh) return
    onQuoteTokenRefresh()
    setRefreshState('spinning')
    window.setTimeout(() => setRefreshState('done'), 500)
    window.setTimeout(() => setRefreshState('idle'), 1400)
  }

  useEffect(() => {
    setSimulationState('idle')
    setSimulationMessage('')
  }, [inputValue, rawWei, baseTokenAddress, quoteTokenAddress, factory?.address])

  const simulateOracleCreation = async () => {
    if (!factory?.address) {
      setSimulationState('error')
      setSimulationMessage('FlatPriceOracleFactory is not available.')
      return
    }
    if (!rawWei) {
      setSimulationState('error')
      setSimulationMessage('Enter a valid price before simulation.')
      return
    }
    if (!baseTokenAddress || !quoteTokenAddress || !ethers.isAddress(baseTokenAddress) || !ethers.isAddress(quoteTokenAddress)) {
      setSimulationState('error')
      setSimulationMessage('Base/quote token addresses are missing or invalid.')
      return
    }
    if (!window.ethereum) {
      setSimulationState('error')
      setSimulationMessage('Wallet provider is not available.')
      return
    }

    setSimulationState('loading')
    setSimulationMessage('')
    try {
      const provider = new ethers.BrowserProvider(window.ethereum)
      const flatFactory = new ethers.Contract(
        factory.address,
        flatPriceFactoryInterfaceAbi as unknown as ethers.InterfaceAbi,
        provider
      )
      await flatFactory.create.staticCall(
        BigInt(rawWei),
        ethers.getAddress(baseTokenAddress),
        ethers.getAddress(quoteTokenAddress),
        ethers.ZeroHash
      )
      setSimulationState('success')
      setSimulationMessage('Oracle creation simulation passed.')
    } catch (err) {
      const msg = formatSimulationError(err, flatPriceFactoryInterface)
      setSimulationState('error')
      setSimulationMessage(msg || 'Simulation failed. Check FlatPrice arguments and selected network.')
    }
  }

  return (
    <div className="space-y-4">
      {factoryMissing ? (
        <div className="silo-alert silo-alert-error"><p className="text-sm">{factoryMissing}</p></div>
      ) : !factory ? (
        <p className="text-sm text-yellow-400">Loading FlatPriceOracleFactory for this chain…</p>
      ) : (
        <ContractInfo
          contractName="FlatPriceOracleFactory"
          address={factory.address}
          version={implementationVersion ?? ''}
          versionLabel="implementation version"
          chainId={networkChainId}
          isOracle={true}
        />
      )}
      {implementationError ? (
        <div className="silo-alert silo-alert-error">
          <p className="text-sm font-medium">Failed to resolve oracle implementation</p>
          <p className="text-sm mt-1">{implementationError}</p>
        </div>
      ) : !implementationAddress && factory ? (
        <p className="text-sm text-yellow-400">Resolving oracle implementation…</p>
      ) : null}
      <div className="silo-panel p-4 space-y-2">
        <label className="block text-sm font-medium text-gray-300 mb-1">
          Price of {baseTokenSymbol} in {displayQuoteSymbol || '—'}
        </label>
        <input
          type="text"
          value={inputValue}
          onChange={(e) => setInputValue(e.target.value)}
          placeholder={`Price of ${baseTokenSymbol} in ${displayQuoteSymbol || 'quote token'} (e.g. 1.123 or 1,123)`}
          className={wizardMonoInputClass}
        />
        {inputValue.trim() !== '' && (
          <ul className="space-y-1 text-sm text-gray-400">
            <li>
              • Raw price:{' '}
              <span className="font-mono font-medium text-white">{human18 ?? 'Invalid price format'}</span>
              {rawWei ? (
                <span className="text-gray-500 text-xs font-normal"> ({rawWei})</span>
              ) : null}
            </li>
            <li>• {baseTokenSymbol} / {displayQuoteSymbol || '—'} price with 18 decimals: <span className="font-mono font-medium text-white">{human18 ?? 'Invalid price format'}</span></li>
            <li>• Base token: <span className="font-mono font-medium text-white">{baseTokenSymbol}</span></li>
            <li className="flex flex-wrap items-center gap-2">
              <span>
                • Quote token:{' '}
                {displayQuoteSymbol ? (
                  <span className="font-mono font-medium text-white">{displayQuoteSymbol}</span>
                ) : (
                  <span className="text-gray-500">— click refresh to load from saved configuration</span>
                )}
              </span>
              {onQuoteTokenRefresh ? (
                <>
                  <button
                    type="button"
                    onClick={handleQuoteRefreshClick}
                    title="Refresh quote token from the other oracle configuration"
                    className={`inline-flex items-center justify-center rounded-md p-1 border transition-colors ${
                      refreshState === 'done'
                        ? 'border-[color-mix(in_srgb,var(--silo-accent)_55%,var(--silo-border))] bg-[var(--silo-surface)] text-[var(--silo-accent)]'
                        : 'border-[var(--silo-border)] bg-[var(--silo-surface)] text-[var(--silo-text-soft)] hover:border-[color-mix(in_srgb,var(--silo-accent)_45%,var(--silo-border))] hover:text-[var(--silo-text)]'
                    }`}
                    aria-label="Refresh quote token from the other oracle"
                  >
                    {refreshState === 'done' ? (
                      <svg className="w-3.5 h-3.5" fill="none" stroke="currentColor" viewBox="0 0 24 24" aria-hidden="true">
                        <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2.5} d="M5 13l4 4L19 7" />
                      </svg>
                    ) : (
                      <svg
                        className={`w-3.5 h-3.5 ${refreshState === 'spinning' ? 'animate-spin' : ''}`}
                        fill="none"
                        stroke="currentColor"
                        viewBox="0 0 24 24"
                        aria-hidden="true"
                      >
                        <path
                          strokeLinecap="round"
                          strokeLinejoin="round"
                          strokeWidth={2}
                          d="M4 4v5h.582m15.356 2A8.001 8.001 0 004.582 9m0 0H9m11 11v-5h-.581m0 0a8.003 8.003 0 01-15.357-2m15.357 2H15"
                        />
                      </svg>
                    )}
                  </button>
                  {refreshState === 'done' ? (
                    <span className="text-xs text-[var(--silo-accent)]">Refreshed</span>
                  ) : null}
                </>
              ) : null}
            </li>
          </ul>
        )}
        <div className="pt-2">
          <button
            type="button"
            onClick={simulateOracleCreation}
            disabled={simulationState === 'loading' || simulationState === 'success'}
            className={`inline-flex items-center gap-2 rounded-md px-3 py-2 text-sm font-medium transition-colors ${
              simulationState === 'success'
                ? 'silo-panel-soft border border-[color-mix(in_srgb,var(--silo-accent)_28%,var(--silo-border))] status-muted-success cursor-not-allowed'
                : simulationState === 'loading'
                ? 'bg-[var(--silo-surface-2)] text-[var(--silo-text-soft)] border border-[var(--silo-border)] cursor-wait'
                : 'bg-[var(--silo-accent)] text-[#141a3c] hover:opacity-90 border border-transparent'
            }`}
          >
            {simulationState === 'success' && (
              <span className="inline-flex h-4 w-4 items-center justify-center rounded-full bg-[var(--silo-accent)] text-[10px] text-[#141a3c]">✓</span>
            )}
            {simulationState === 'loading'
              ? 'Simulating oracle creation...'
              : 'Simulate oracle creation'}
          </button>
          {simulationState === 'error' && simulationMessage && (
            <p className="text-xs text-red-400 mt-2 break-words">{simulationMessage}</p>
          )}
        </div>
      </div>
    </div>
  )
}

/**
 * Normalization so oracle output is 18 decimals.
 * Equation: base decimals + aggregator decimals ± normalization = 18.
 * Only base and aggregator decimals are used (quote/target is always 18).
 * exponent = 18 - baseDecimals - aggregatorDecimals:
 * - exponent ≥ 0 → normalizationMultiplier = 10^exponent, normalizationDivider = 0
 * - exponent < 0 → normalizationDivider = 10^(-exponent), normalizationMultiplier = 0
 */
function computeChainlinkNormalization(
  baseDecimals: number,
  _quoteDecimals: number,
  aggregatorDecimals: number
): { divider: string; multiplier: string; mathLineMultiplier: string; mathLineDivider: string } {
  const targetDecimals = 18
  const exponent = targetDecimals - baseDecimals - aggregatorDecimals
  let divider = '0'
  let multiplier = '0'
  let mathLineMultiplier = ''
  let mathLineDivider = ''
  if (exponent >= 0) {
    multiplier = String(10 ** exponent)
    mathLineMultiplier = `base ${baseDecimals} + aggregator ${aggregatorDecimals} + normalization ${exponent} = ${targetDecimals} (QUOTE)`
  } else {
    const divExp = -exponent
    divider = String(10 ** divExp)
    mathLineDivider = `base ${baseDecimals} + aggregator ${aggregatorDecimals} − normalization ${divExp} = ${targetDecimals} (QUOTE)`
  }
  return { divider, multiplier, mathLineMultiplier, mathLineDivider }
}

// Helper function to validate if scaler can be used with token decimals
const validateScalerForToken = (scaleFactor: bigint, tokenDecimals: number): { valid: boolean; resultDecimals: number } => {
  // Calculate: 10^token_decimals * Factor
  const tokenMultiplier = Math.pow(10, tokenDecimals)
  const factor = Number(scaleFactor)
  const result = tokenMultiplier * factor
  
  // Check if result equals 1e18 (10^18)
  const targetValue = Math.pow(10, 18)
  const tolerance = 1e-10 // Small tolerance for floating point comparison
  
  const valid = Math.abs(result - targetValue) < tolerance
  
  // Calculate what decimals the result would have
  const resultDecimals = Math.log10(result)
  
  
  return { valid, resultDecimals }
}

export default function Step3OracleConfiguration() {
  const router = useRouter()
  const { wizardData, updateOracleConfiguration, markStepCompleted } = useWizard()
  
  const [oracleDeployments, setOracleDeployments] = useState<OracleDeployments | null>(null)
  const [availableScalers, setAvailableScalers] = useState<{
    token0: ScalerOracle[]
    token1: ScalerOracle[]
  }>({ token0: [], token1: [] })
  const [selectedScalers, setSelectedScalers] = useState<{
    token0: ScalerOracle | null
    token1: ScalerOracle | null
  }>({ token0: null, token1: null })
  const [chainlink0, setChainlink0] = useState<Partial<ChainlinkOracleConfig> & {
    primaryAggregatorDecimals?: number
    mathLineMultiplier?: string
    mathLineDivider?: string
    aggregatorDescription?: string
    aggregatorLatestAnswer?: string
  }>({
    baseToken: 'token0',
    useOtherTokenAsQuote: true,
    primaryAggregator: '',
    secondaryAggregator: '',
    normalizationDivider: '0',
    normalizationMultiplier: '0',
    invertSecondPrice: false
  })
  const [chainlink1, setChainlink1] = useState<Partial<ChainlinkOracleConfig> & {
    primaryAggregatorDecimals?: number
    mathLineMultiplier?: string
    mathLineDivider?: string
    aggregatorDescription?: string
    aggregatorLatestAnswer?: string
  }>({
    baseToken: 'token0',
    useOtherTokenAsQuote: true,
    primaryAggregator: '',
    secondaryAggregator: '',
    normalizationDivider: '0',
    normalizationMultiplier: '0',
    invertSecondPrice: false
  })
  const [chainlink0QuoteInput, setChainlink0QuoteInput] = useState('')
  const [chainlink1QuoteInput, setChainlink1QuoteInput] = useState('')
  const [loading, setLoading] = useState(false)
  const [error, setError] = useState('')
  const [loadingOracles, setLoadingOracles] = useState(true)
  const [oracleScalerFactory, setOracleScalerFactory] = useState<{ address: string; version: string } | null>(null)
  const [oracleScalerFactoryMissing, setOracleScalerFactoryMissing] = useState<string | null>(null)
  const [chainlinkV3OracleFactory, setChainlinkV3OracleFactory] = useState<{ address: string; version: string } | null>(null)
  const [siloLensAddress, setSiloLensAddress] = useState<string>('')
  const [useSecondaryAggregator0, setUseSecondaryAggregator0] = useState(false)
  const [useSecondaryAggregator1, setUseSecondaryAggregator1] = useState(false)
  const [erc4626OracleFactory, setErc4626OracleFactory] = useState<{ address: string; version: string } | null>(null)
  const [vaultFactoryMissing, setVaultFactoryMissing] = useState<string | null>(null)
  const [erc4626OracleWithUnderlyingFactory, setErc4626OracleWithUnderlyingFactory] = useState<{ address: string; version: string } | null>(null)
  const [vaultWithUnderlyingFactoryMissing, setVaultWithUnderlyingFactoryMissing] = useState<string | null>(null)

  const [vault0, setVault0] = useState<
    Partial<VaultOracleConfig> & {
      vaultSymbol?: string
      vaultAssetAddress?: string
      vaultAssetSymbol?: string
      assetMatchesBase?: boolean
    }
  >({
    baseToken: 'token0',
    useOtherTokenAsQuote: true,
    vaultAddress: ''
  })
  const [vault1, setVault1] = useState<
    Partial<VaultOracleConfig> & {
      vaultSymbol?: string
      vaultAssetAddress?: string
      vaultAssetSymbol?: string
      assetMatchesBase?: boolean
    }
  >({
    baseToken: 'token1',
    useOtherTokenAsQuote: true,
    vaultAddress: ''
  })
  const [vault0QuoteInput, setVault0QuoteInput] = useState('')
  const [vault1QuoteInput, setVault1QuoteInput] = useState('')
  const [vault0Valid, setVault0Valid] = useState(false)
  const [vault1Valid, setVault1Valid] = useState(false)
  const [vaultWithUnderlying0, setVaultWithUnderlying0] = useState<
    Partial<VaultWithUnderlyingOracleConfig> & {
      vaultSymbol?: string
      vaultAssetAddress?: string
      vaultAssetSymbol?: string
      vaultAssetDecimals?: number
      assetMatchesBase?: boolean
      underlyingOracleQuoteMatchesConfigured?: boolean
    }
  >({
    baseToken: 'token0',
    useOtherTokenAsQuote: true,
    vaultAddress: '',
    underlyingOracleAddress: ''
  })
  const [vaultWithUnderlying1, setVaultWithUnderlying1] = useState<
    Partial<VaultWithUnderlyingOracleConfig> & {
      vaultSymbol?: string
      vaultAssetAddress?: string
      vaultAssetSymbol?: string
      vaultAssetDecimals?: number
      assetMatchesBase?: boolean
      underlyingOracleQuoteMatchesConfigured?: boolean
    }
  >({
    baseToken: 'token1',
    useOtherTokenAsQuote: true,
    vaultAddress: '',
    underlyingOracleAddress: ''
  })
  const [vaultWithUnderlying0QuoteInput, setVaultWithUnderlying0QuoteInput] = useState('')
  const [vaultWithUnderlying1QuoteInput, setVaultWithUnderlying1QuoteInput] = useState('')

  const [ptLinear0, setPTLinear0] = useState<Partial<PTLinearOracleConfig>>({
    maxYieldPercent: 0,
    useSecondTokenAsQuote: true,
    hardcodedQuoteTokenAddress: ''
  })
  const [ptLinear1, setPTLinear1] = useState<Partial<PTLinearOracleConfig>>({
    maxYieldPercent: 0,
    useSecondTokenAsQuote: true,
    hardcodedQuoteTokenAddress: ''
  })
  const [ptLinearFactory, setPTLinearFactory] = useState<{ address: string; version: string } | null>(null)
  const [ptLinearFactoryMissing, setPTLinearFactoryMissing] = useState<string | null>(null)
  const [pt0QuoteInput, setPT0QuoteInput] = useState('')
  // eslint-disable-next-line @typescript-eslint/no-unused-vars
  const [pt0QuoteMetadata, setPT0QuoteMetadata] = useState<{ symbol: string; decimals: number; name: string } | null>(null)
  const [pt1QuoteInput, setPT1QuoteInput] = useState('')
  // eslint-disable-next-line @typescript-eslint/no-unused-vars
  const [pt1QuoteMetadata, setPT1QuoteMetadata] = useState<{ symbol: string; decimals: number; name: string } | null>(null)
  const [customMethodFactory, setCustomMethodFactory] = useState<{ address: string; version: string } | null>(null)
  const [customMethodFactoryMissing, setCustomMethodFactoryMissing] = useState<string | null>(null)
  const [supraSValueFactory, setSupraSValueFactory] = useState<{ address: string; version: string } | null>(null)
  const [supraSValueFactoryMissing, setSupraSValueFactoryMissing] = useState<string | null>(null)
  const [flatPriceFactory, setFlatPriceFactory] = useState<{ address: string; version: string } | null>(null)
  const [flatPriceFactoryMissing, setFlatPriceFactoryMissing] = useState<string | null>(null)
  const [flatPriceImplementationAddress, setFlatPriceImplementationAddress] = useState<string | null>(null)
  const [flatPriceImplementationVersion, setFlatPriceImplementationVersion] = useState<string | null>(null)
  const [flatPriceImplementationError, setFlatPriceImplementationError] = useState<string | null>(null)
  const [flatPrice0Input, setFlatPrice0Input] = useState('')
  const [flatPrice1Input, setFlatPrice1Input] = useState('')
  // Bumped by the Flat Price Refresh button to force per-oracle sync useEffects to re-copy
  // wizardData.oracleConfiguration into live state, so the resolver picks up saved values.
  const [peerOracleSyncNonce, setPeerOracleSyncNonce] = useState(0)
  const [supraSValueImplementationAddress, setSupraSValueImplementationAddress] = useState<string | null>(null)
  const [supraSValueImplementationVersion, setSupraSValueImplementationVersion] = useState<string | null>(null)
  const [supraSValueImplementationError, setSupraSValueImplementationError] = useState<string | null>(null)
  const [customMethodImplementationAddress, setCustomMethodImplementationAddress] = useState<string | null>(null)
  const [customMethodImplementationVersion, setCustomMethodImplementationVersion] = useState<string | null>(null)
  const [customMethodImplementationError, setCustomMethodImplementationError] = useState<string | null>(null)
  const [customMethod0, setCustomMethod0] = useState<
    Partial<CustomMethodOracleConfig> & {
      methodInput?: string
      fetchedRawPrice?: string
      formattedPrice?: string
      fetchError?: string
    }
  >({
    baseToken: 'token0',
    useOtherTokenAsQuote: true,
    customQuoteTokenAddress: '',
    target: '',
    methodSignature: '',
    methodInput: '',
    callSelector: '',
    priceDecimals: CUSTOM_METHOD_PRICE_DECIMALS_DEFAULT
  })
  const [customMethod1, setCustomMethod1] = useState<
    Partial<CustomMethodOracleConfig> & {
      methodInput?: string
      fetchedRawPrice?: string
      formattedPrice?: string
      fetchError?: string
    }
  >({
    baseToken: 'token1',
    useOtherTokenAsQuote: true,
    customQuoteTokenAddress: '',
    target: '',
    methodSignature: '',
    methodInput: '',
    callSelector: '',
    priceDecimals: CUSTOM_METHOD_PRICE_DECIMALS_DEFAULT
  })
  const [customMethod0QuoteInput, setCustomMethod0QuoteInput] = useState('')
  const [customMethod1QuoteInput, setCustomMethod1QuoteInput] = useState('')
  const [supraSValue0, setSupraSValue0] = useState<
    Partial<SupraSValueOracleConfig> & {
      verifiedDecimals?: number
      verifiedFeedAddress?: string
      fetchedRawPrice?: string
      formattedPrice?: string
      lastUpdatedTimestamp?: number
      fetchError?: string
    }
  >({
    baseToken: 'token0',
    useOtherTokenAsQuote: true,
    customQuoteTokenAddress: '',
    pairId: ''
  })
  const [supraSValue1, setSupraSValue1] = useState<
    Partial<SupraSValueOracleConfig> & {
      verifiedDecimals?: number
      verifiedFeedAddress?: string
      fetchedRawPrice?: string
      formattedPrice?: string
      lastUpdatedTimestamp?: number
      fetchError?: string
    }
  >({
    baseToken: 'token1',
    useOtherTokenAsQuote: true,
    customQuoteTokenAddress: '',
    pairId: ''
  })
  const [supraSValue0QuoteInput, setSupraSValue0QuoteInput] = useState('')
  const [supraSValue1QuoteInput, setSupraSValue1QuoteInput] = useState('')

  // Optional virtual quote tokens – loaded from addresses JSON per chain.
  const [virtualTokenOptions, setVirtualTokenOptions] = useState<VirtualTokenOption[]>([])
  const [virtualTokensLoadedChain, setVirtualTokensLoadedChain] = useState<string | null>(null)
  // Optional USDC quote token – loaded from addresses JSON per chain (key: USDC).
  const [usdcAddress, setUsdcAddress] = useState<string | null>(null)
  const [usdcLoadedChain, setUsdcLoadedChain] = useState<string | null>(null)

  // Chain ID to chain name mapping - using centralized network config
  // getChainName is imported from @/utils/networks
  const selectedOracleTypes = [wizardData.oracleType0?.type, wizardData.oracleType1?.type]
  const needsScalerFactory = selectedOracleTypes.includes('scaler')
  const needsChainlinkFactory = selectedOracleTypes.includes('chainlink')
  const needsPtLinearFactory = selectedOracleTypes.includes('ptLinear')
  const needsVaultFactory = selectedOracleTypes.includes('vault')
  const needsVaultWithUnderlyingFactory = selectedOracleTypes.includes('vaultWithUnderlying')
  const needsCustomMethodFactory = selectedOracleTypes.includes('customMethod')
  const needsSupraSValueFactory = selectedOracleTypes.includes('supraSValue')
  const needsFlatPriceFactory = selectedOracleTypes.includes('flatPrice')

  // Load virtual quote tokens if available in addresses JSON.
  useEffect(() => {
    const chainId = wizardData.networkInfo?.chainId
    if (!chainId) {
      setVirtualTokenOptions([])
      setVirtualTokensLoadedChain(null)
      return
    }
    if (virtualTokensLoadedChain === chainId) {
      return
    }
    let cancelled = false
    const run = async () => {
      try {
        const resolvedVirtualTokens = await Promise.all(
          VIRTUAL_TOKEN_KEYS.map(async (key) => {
            const res = await resolveSymbolToAddress(chainId, key)
            if (!res?.address) return null
            return {
              key,
              label: VIRTUAL_TOKEN_LABELS[key],
              address: res.address
            } satisfies VirtualTokenOption
          })
        )
        if (cancelled) return
        setVirtualTokenOptions(resolvedVirtualTokens.filter((token): token is VirtualTokenOption => token !== null))
        setVirtualTokensLoadedChain(chainId)
      } catch {
        if (!cancelled) {
          setVirtualTokenOptions([])
          setVirtualTokensLoadedChain(chainId)
        }
      }
    }
    run()
    return () => {
      cancelled = true
    }
  }, [wizardData.networkInfo?.chainId, virtualTokensLoadedChain])

  // Load USDC address if available in addresses JSON (key: USDC)
  useEffect(() => {
    const chainId = wizardData.networkInfo?.chainId
    if (!chainId) {
      setUsdcAddress(null)
      setUsdcLoadedChain(null)
      return
    }
    if (usdcLoadedChain === chainId) {
      return
    }
    let cancelled = false
    const run = async () => {
      try {
        const res = await resolveSymbolToAddress(chainId, 'USDC')
        if (cancelled) return
        setUsdcAddress(res?.address ?? null)
        setUsdcLoadedChain(chainId)
      } catch {
        if (!cancelled) {
          setUsdcAddress(null)
          setUsdcLoadedChain(chainId)
        }
      }
    }
    run()
    return () => {
      cancelled = true
    }
  }, [wizardData.networkInfo?.chainId, usdcLoadedChain, usdcAddress])


  // Fetch oracle deployments from GitHub
  useEffect(() => {
    if (!needsScalerFactory) {
      setOracleDeployments(null)
      setAvailableScalers({ token0: [], token1: [] })
      setLoadingOracles(false)
      return
    }
    const fetchOracleDeployments = async () => {
      setLoadingOracles(true)
      try {
        const response = await fetch('https://raw.githubusercontent.com/silo-finance/silo-contracts-v2/master/silo-oracles/deploy/_oraclesDeployments.json')
        if (!response.ok) {
          throw new Error('Failed to fetch oracle deployments')
        }
        const data = await response.json()
        setOracleDeployments(data)
      } catch (err) {
        console.error('Error fetching oracle deployments:', err)
        setError('Failed to load oracle deployments')
      } finally {
        setLoadingOracles(false)
      }
    }

    fetchOracleDeployments()
  }, [needsScalerFactory])

  // Fetch OracleScalerFactory address for current chain
  useEffect(() => {
    const fetchScalerFactory = async () => {
      if (!wizardData.networkInfo?.chainId || !needsScalerFactory) {
        setOracleScalerFactory(null)
        setOracleScalerFactoryMissing(null)
        return
      }
      try {
        const address = await fetchOracleFactoryAddress(wizardData.networkInfo.chainId, 'scaler')
        setOracleScalerFactory(address ? { address, version: '' } : null)
        setOracleScalerFactoryMissing(
          address ? null : getOracleFactoryMissingMessage('scaler', wizardData.networkInfo.chainId)
        )
      } catch {
        setOracleScalerFactory(null)
        setOracleScalerFactoryMissing('Failed to load OracleScalerFactory for this chain.')
      }
    }
    fetchScalerFactory()
  }, [wizardData.networkInfo?.chainId, needsScalerFactory])

  // Fetch ChainlinkV3OracleFactory address for current chain (master only).
  // We also load it when vaultWithUnderlying is selected because that type may
  // need an adapter deploy via ChainlinkV3OracleFactory when the supplied
  // underlying address is an Aggregator (not an ISiloOracle).
  useEffect(() => {
    const fetchChainlinkFactory = async () => {
      if (!wizardData.networkInfo?.chainId || (!needsChainlinkFactory && !needsVaultWithUnderlyingFactory)) {
        setChainlinkV3OracleFactory(null)
        return
      }
      try {
        const address = await fetchOracleFactoryAddress(wizardData.networkInfo.chainId, 'chainlink')
        setChainlinkV3OracleFactory(address ? { address, version: '' } : null)
      } catch {
        setChainlinkV3OracleFactory(null)
      }
    }
    fetchChainlinkFactory()
  }, [wizardData.networkInfo?.chainId, needsChainlinkFactory, needsVaultWithUnderlyingFactory])

  // Fetch PTLinearOracleFactory address for current chain
  useEffect(() => {
    const fetchPTLinearFactory = async () => {
      if (!wizardData.networkInfo?.chainId || !needsPtLinearFactory) {
        setPTLinearFactory(null)
        setPTLinearFactoryMissing(null)
        return
      }
      try {
        const address = await fetchOracleFactoryAddress(wizardData.networkInfo.chainId, 'ptLinear')
        setPTLinearFactory(address ? { address, version: '' } : null)
        setPTLinearFactoryMissing(
          address ? null : getOracleFactoryMissingMessage('ptLinear', wizardData.networkInfo.chainId)
        )
      } catch {
        setPTLinearFactory(null)
        setPTLinearFactoryMissing('Failed to load PTLinearOracleFactory for this chain.')
      }
    }
    fetchPTLinearFactory()
  }, [wizardData.networkInfo?.chainId, needsPtLinearFactory])

  // Fetch ERC4626OracleHardcodeQuoteFactory address for current chain
  useEffect(() => {
    const fetchVaultFactory = async () => {
      if (!wizardData.networkInfo?.chainId || !needsVaultFactory) {
        setErc4626OracleFactory(null)
        setVaultFactoryMissing(null)
        return
      }
      try {
        const address = await fetchOracleFactoryAddress(wizardData.networkInfo.chainId, 'vault')
        setErc4626OracleFactory(address ? { address, version: '' } : null)
        setVaultFactoryMissing(
          address ? null : getOracleFactoryMissingMessage('vault', wizardData.networkInfo.chainId)
        )
      } catch {
        setErc4626OracleFactory(null)
        setVaultFactoryMissing('Failed to load ERC4626OracleHardcodeQuoteFactory for this chain.')
      }
    }
    fetchVaultFactory()
  }, [wizardData.networkInfo?.chainId, needsVaultFactory])

  // Fetch ERC4626OracleWithUnderlyingFactory address for current chain
  useEffect(() => {
    const fetchVaultWithUnderlyingFactory = async () => {
      if (!wizardData.networkInfo?.chainId || !needsVaultWithUnderlyingFactory) {
        setErc4626OracleWithUnderlyingFactory(null)
        setVaultWithUnderlyingFactoryMissing(null)
        return
      }
      try {
        const address = await fetchOracleFactoryAddress(wizardData.networkInfo.chainId, 'vaultWithUnderlying')
        setErc4626OracleWithUnderlyingFactory(address ? { address, version: '' } : null)
        setVaultWithUnderlyingFactoryMissing(
          address ? null : getOracleFactoryMissingMessage('vaultWithUnderlying', wizardData.networkInfo.chainId)
        )
      } catch {
        setErc4626OracleWithUnderlyingFactory(null)
        setVaultWithUnderlyingFactoryMissing('Failed to load ERC4626OracleWithUnderlyingFactory for this chain.')
      }
    }
    fetchVaultWithUnderlyingFactory()
  }, [wizardData.networkInfo?.chainId, needsVaultWithUnderlyingFactory])

  // Fetch CustomMethodOracleFactory address for current chain
  useEffect(() => {
    const fetchCustomMethodFactory = async () => {
      if (!wizardData.networkInfo?.chainId || !needsCustomMethodFactory) {
        setCustomMethodFactory(null)
        setCustomMethodFactoryMissing(null)
        return
      }
      try {
        const address = await fetchOracleFactoryAddress(wizardData.networkInfo.chainId, 'customMethod')
        setCustomMethodFactory(address ? { address, version: '' } : null)
        setCustomMethodFactoryMissing(
          address ? null : getOracleFactoryMissingMessage('customMethod', wizardData.networkInfo.chainId)
        )
      } catch {
        setCustomMethodFactory(null)
        setCustomMethodFactoryMissing('Failed to load CustomMethodOracleFactory for this chain.')
      }
    }
    fetchCustomMethodFactory()
  }, [wizardData.networkInfo?.chainId, needsCustomMethodFactory])

  // Fetch SupraSValueOracleFactory address for current chain
  useEffect(() => {
    const fetchSupraFactory = async () => {
      if (!wizardData.networkInfo?.chainId || !needsSupraSValueFactory) {
        setSupraSValueFactory(null)
        setSupraSValueFactoryMissing(null)
        return
      }
      try {
        const address = await fetchOracleFactoryAddress(wizardData.networkInfo.chainId, 'supraSValue')
        setSupraSValueFactory(address ? { address, version: '' } : null)
        setSupraSValueFactoryMissing(
          address ? null : getOracleFactoryMissingMessage('supraSValue', wizardData.networkInfo.chainId)
        )
      } catch {
        setSupraSValueFactory(null)
        setSupraSValueFactoryMissing('Failed to load SupraSValueOracleFactory for this chain.')
      }
    }
    fetchSupraFactory()
  }, [wizardData.networkInfo?.chainId, needsSupraSValueFactory])

  // Fetch FlatPriceOracleFactory address for current chain
  useEffect(() => {
    const fetchFlatPriceFactory = async () => {
      if (!wizardData.networkInfo?.chainId || !needsFlatPriceFactory) {
        setFlatPriceFactory(null)
        setFlatPriceFactoryMissing(null)
        return
      }
      try {
        const address = await fetchOracleFactoryAddress(wizardData.networkInfo.chainId, 'flatPrice')
        setFlatPriceFactory(address ? { address, version: '' } : null)
        setFlatPriceFactoryMissing(
          address ? null : getOracleFactoryMissingMessage('flatPrice', wizardData.networkInfo.chainId)
        )
      } catch {
        setFlatPriceFactory(null)
        setFlatPriceFactoryMissing('Failed to load FlatPriceOracleFactory for this chain.')
      }
    }
    fetchFlatPriceFactory()
  }, [wizardData.networkInfo?.chainId, needsFlatPriceFactory])

  // Resolve FlatPriceOracle implementation from factory (ORACLE_IMPLEMENTATION)
  useEffect(() => {
    const factoryAddr = flatPriceFactory?.address
    if (!factoryAddr || !ethers.isAddress(factoryAddr)) {
      setFlatPriceImplementationAddress(null)
      setFlatPriceImplementationVersion(null)
      setFlatPriceImplementationError(null)
      return
    }
    if (typeof window === 'undefined' || !window.ethereum) {
      setFlatPriceImplementationAddress(null)
      setFlatPriceImplementationError('Wallet provider is not available to resolve oracle implementation.')
      return
    }
    let cancelled = false
    const run = async () => {
      try {
        setFlatPriceImplementationError(null)
        const eth = window.ethereum
        if (!eth) {
          setFlatPriceImplementationAddress(null)
          setFlatPriceImplementationVersion(null)
          setFlatPriceImplementationError('Wallet provider is not available to resolve oracle implementation.')
          return
        }
        const provider = new ethers.BrowserProvider(eth)
        const factory = new ethers.Contract(factoryAddr, flatPriceFactoryInterfaceAbi as unknown as ethers.InterfaceAbi, provider)
        const impl = await factory.ORACLE_IMPLEMENTATION()
        if (cancelled) return
        if (impl && ethers.isAddress(String(impl))) {
          setFlatPriceImplementationAddress(ethers.getAddress(String(impl)))
        } else {
          setFlatPriceImplementationAddress(null)
          setFlatPriceImplementationVersion(null)
          setFlatPriceImplementationError('Factory returned an invalid ORACLE_IMPLEMENTATION address.')
        }
      } catch (err) {
        if (cancelled) return
        setFlatPriceImplementationAddress(null)
        setFlatPriceImplementationVersion(null)
        setFlatPriceImplementationError(err instanceof Error ? err.message : 'Failed to resolve ORACLE_IMPLEMENTATION from factory.')
      }
    }
    run()
    return () => { cancelled = true }
  }, [flatPriceFactory?.address])

  // Resolve SupraSValueOracle implementation from factory (ORACLE_IMPLEMENTATION)
  useEffect(() => {
    const factoryAddr = supraSValueFactory?.address
    if (!factoryAddr || !ethers.isAddress(factoryAddr)) {
      setSupraSValueImplementationAddress(null)
      setSupraSValueImplementationVersion(null)
      setSupraSValueImplementationError(null)
      return
    }
    if (typeof window === 'undefined' || !window.ethereum) {
      setSupraSValueImplementationAddress(null)
      setSupraSValueImplementationError('Wallet provider is not available to resolve oracle implementation.')
      return
    }
    let cancelled = false
    const run = async () => {
      try {
        setSupraSValueImplementationError(null)
        const eth = window.ethereum
        if (!eth) {
          setSupraSValueImplementationAddress(null)
          setSupraSValueImplementationVersion(null)
          setSupraSValueImplementationError('Wallet provider is not available to resolve oracle implementation.')
          return
        }
        const provider = new ethers.BrowserProvider(eth)
        const abi = ['function ORACLE_IMPLEMENTATION() view returns (address)'] as const
        const factory = new ethers.Contract(factoryAddr, abi, provider)
        const impl = await factory.ORACLE_IMPLEMENTATION()
        if (cancelled) return
        if (impl && ethers.isAddress(String(impl))) {
          setSupraSValueImplementationAddress(ethers.getAddress(String(impl)))
        } else {
          setSupraSValueImplementationAddress(null)
          setSupraSValueImplementationVersion(null)
          setSupraSValueImplementationError('Factory returned an invalid ORACLE_IMPLEMENTATION address.')
        }
      } catch (err) {
        if (cancelled) return
        setSupraSValueImplementationAddress(null)
        setSupraSValueImplementationVersion(null)
        setSupraSValueImplementationError(err instanceof Error ? err.message : 'Failed to resolve ORACLE_IMPLEMENTATION from factory.')
      }
    }
    run()
    return () => { cancelled = true }
  }, [supraSValueFactory?.address])

  // Resolve CustomMethodOracle implementation from factory (ORACLE_IMPLEMENTATION)
  useEffect(() => {
    const factoryAddr = customMethodFactory?.address
    if (!factoryAddr || !ethers.isAddress(factoryAddr)) {
      setCustomMethodImplementationAddress(null)
      setCustomMethodImplementationVersion(null)
      setCustomMethodImplementationError(null)
      return
    }
    if (typeof window === 'undefined' || !window.ethereum) {
      setCustomMethodImplementationAddress(null)
      setCustomMethodImplementationError('Wallet provider is not available to resolve oracle implementation.')
      return
    }
    let cancelled = false
    const run = async () => {
      try {
        setCustomMethodImplementationError(null)
        const eth = window.ethereum
        if (!eth) {
          setCustomMethodImplementationAddress(null)
          setCustomMethodImplementationVersion(null)
          setCustomMethodImplementationError('Wallet provider is not available to resolve oracle implementation.')
          return
        }
        const provider = new ethers.BrowserProvider(eth)
        const abi = ['function ORACLE_IMPLEMENTATION() view returns (address)'] as const
        const factory = new ethers.Contract(factoryAddr, abi, provider)
        const impl = await factory.ORACLE_IMPLEMENTATION()
        if (cancelled) return
        if (impl && ethers.isAddress(String(impl))) {
          setCustomMethodImplementationAddress(ethers.getAddress(String(impl)))
        } else {
          setCustomMethodImplementationAddress(null)
          setCustomMethodImplementationVersion(null)
          setCustomMethodImplementationError('Factory returned an invalid ORACLE_IMPLEMENTATION address.')
        }
      } catch (err) {
        if (cancelled) return
        setCustomMethodImplementationAddress(null)
        setCustomMethodImplementationVersion(null)
        setCustomMethodImplementationError(err instanceof Error ? err.message : 'Failed to resolve ORACLE_IMPLEMENTATION from factory.')
      }
    }
    run()
    return () => { cancelled = true }
  }, [customMethodFactory?.address])

  // Fetch SiloLens address for current chain (same pattern as Step10)
  useEffect(() => {
    const fetchLens = async () => {
      if (!wizardData.networkInfo?.chainId) return
      const chainName = getChainName(wizardData.networkInfo.chainId)
      try {
        const response = await fetch(
          `https://raw.githubusercontent.com/silo-finance/silo-contracts-v2/master/silo-core/deployments/${chainName}/SiloLens.sol.json`
        )
        if (response.ok) {
          const data = await response.json()
          const address = data.address && ethers.isAddress(data.address) ? data.address : ''
          setSiloLensAddress(address)
        } else {
          setSiloLensAddress('')
        }
      } catch {
        setSiloLensAddress('')
      }
    }
    fetchLens()
  }, [wizardData.networkInfo?.chainId])

  // Fetch oracle factory versions via Silo Lens in one bulk getVersions call.
  useEffect(() => {
    const chainId = wizardData.networkInfo?.chainId
    if (!siloLensAddress || !chainId) return
    const addresses = [
      oracleScalerFactory?.address,
      chainlinkV3OracleFactory?.address,
      ptLinearFactory?.address,
      erc4626OracleFactory?.address,
      erc4626OracleWithUnderlyingFactory?.address,
      customMethodFactory?.address,
      supraSValueFactory?.address,
      flatPriceFactory?.address,
      customMethodImplementationAddress,
      supraSValueImplementationAddress,
      flatPriceImplementationAddress
    ].filter((value): value is string => !!value)
    if (addresses.length === 0) return

    const fetchFactoryVersions = async () => {
      if (!window.ethereum) return
      try {
        const provider = new ethers.BrowserProvider(window.ethereum)
        const versionsByAddress = await fetchSiloLensVersionsWithCache({
          provider,
          lensAddress: siloLensAddress,
          chainId,
          addresses
        })

        const getVersion = (address?: string) =>
          address ? versionsByAddress.get(address.toLowerCase()) ?? '' : ''

        setOracleScalerFactory(prev =>
          prev ? { ...prev, version: getVersion(prev.address) || '—' } : null
        )
        setChainlinkV3OracleFactory(prev =>
          prev ? { ...prev, version: getVersion(prev.address) || '—' } : null
        )
        setPTLinearFactory(prev =>
          prev ? { ...prev, version: getVersion(prev.address) || '—' } : null
        )
        setErc4626OracleFactory(prev =>
          prev ? { ...prev, version: getVersion(prev.address) || '—' } : null
        )
        setErc4626OracleWithUnderlyingFactory(prev =>
          prev ? { ...prev, version: getVersion(prev.address) || '—' } : null
        )
        setCustomMethodFactory(prev =>
          prev ? { ...prev, version: getVersion(prev.address) || '—' } : null
        )
        setSupraSValueFactory(prev =>
          prev ? { ...prev, version: getVersion(prev.address) || '—' } : null
        )
        setFlatPriceFactory(prev =>
          prev ? { ...prev, version: getVersion(prev.address) || '—' } : null
        )
        setCustomMethodImplementationVersion(
          customMethodImplementationAddress
            ? getVersion(customMethodImplementationAddress) || '—'
            : null
        )
        setSupraSValueImplementationVersion(
          supraSValueImplementationAddress
            ? getVersion(supraSValueImplementationAddress) || '—'
            : null
        )
        setFlatPriceImplementationVersion(
          flatPriceImplementationAddress
            ? getVersion(flatPriceImplementationAddress) || '—'
            : null
        )
      } catch (err) {
        console.warn('Failed to fetch oracle factory versions from Silo Lens:', err)
        setOracleScalerFactory(prev => (prev ? { ...prev, version: '—' } : null))
        setChainlinkV3OracleFactory(prev => (prev ? { ...prev, version: '—' } : null))
        setPTLinearFactory(prev => (prev ? { ...prev, version: '—' } : null))
        setErc4626OracleFactory(prev => (prev ? { ...prev, version: '—' } : null))
        setErc4626OracleWithUnderlyingFactory(prev => (prev ? { ...prev, version: '—' } : null))
        setCustomMethodFactory(prev => (prev ? { ...prev, version: '—' } : null))
        setSupraSValueFactory(prev => (prev ? { ...prev, version: '—' } : null))
        setFlatPriceFactory(prev => (prev ? { ...prev, version: '—' } : null))
        setCustomMethodImplementationVersion(
          customMethodImplementationAddress ? '—' : null
        )
        setSupraSValueImplementationVersion(
          supraSValueImplementationAddress ? '—' : null
        )
        setFlatPriceImplementationVersion(
          flatPriceImplementationAddress ? '—' : null
        )
      }
    }
    fetchFactoryVersions()
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [
    oracleScalerFactory?.address,
    chainlinkV3OracleFactory?.address,
    ptLinearFactory?.address,
    erc4626OracleFactory?.address,
    erc4626OracleWithUnderlyingFactory?.address,
    customMethodFactory?.address,
    supraSValueFactory?.address,
    flatPriceFactory?.address,
    customMethodImplementationAddress,
    supraSValueImplementationAddress,
    flatPriceImplementationAddress,
    siloLensAddress,
    wizardData.networkInfo?.chainId
  ])

  // Sync PT-Linear state from wizard when returning to step
  useEffect(() => {
    const p0 = wizardData.oracleConfiguration?.token0?.ptLinearOracle
    if (p0) {
      setPTLinear0({
        maxYieldPercent: p0.maxYieldPercent,
        useSecondTokenAsQuote: p0.useSecondTokenAsQuote,
        hardcodedQuoteTokenAddress: p0.hardcodedQuoteTokenAddress
      })
      if (p0.hardcodedQuoteTokenAddress) {
        setPT0QuoteInput(p0.hardcodedQuoteTokenAddress)
      }
    }
    const p1 = wizardData.oracleConfiguration?.token1?.ptLinearOracle
    if (p1) {
      setPTLinear1({
        maxYieldPercent: p1.maxYieldPercent,
        useSecondTokenAsQuote: p1.useSecondTokenAsQuote,
        hardcodedQuoteTokenAddress: p1.hardcodedQuoteTokenAddress
      })
      if (p1.hardcodedQuoteTokenAddress) {
        setPT1QuoteInput(p1.hardcodedQuoteTokenAddress)
      }
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [wizardData.oracleConfiguration?.token0?.ptLinearOracle, wizardData.oracleConfiguration?.token1?.ptLinearOracle, peerOracleSyncNonce])

  // Sync Vault oracle state from wizard when returning to step
  useEffect(() => {
    const v0 = wizardData.oracleConfiguration?.token0?.vaultOracle
    if (v0) {
      setVault0(prev => ({
        ...prev,
        baseToken: v0.baseToken,
        useOtherTokenAsQuote: v0.useOtherTokenAsQuote ?? true,
        vaultAddress: v0.vaultAddress,
        customQuoteTokenAddress: v0.customQuoteTokenAddress,
        customQuoteTokenMetadata: v0.customQuoteTokenMetadata,
        priceManipulationRiskAcknowledged: v0.priceManipulationRiskAcknowledged === true
      }))
      setVault0QuoteInput(v0.customQuoteTokenAddress ?? '')
    }
    const v1 = wizardData.oracleConfiguration?.token1?.vaultOracle
    if (v1) {
      setVault1(prev => ({
        ...prev,
        baseToken: v1.baseToken,
        useOtherTokenAsQuote: v1.useOtherTokenAsQuote ?? true,
        vaultAddress: v1.vaultAddress,
        customQuoteTokenAddress: v1.customQuoteTokenAddress,
        customQuoteTokenMetadata: v1.customQuoteTokenMetadata,
        priceManipulationRiskAcknowledged: v1.priceManipulationRiskAcknowledged === true
      }))
      setVault1QuoteInput(v1.customQuoteTokenAddress ?? '')
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [
    wizardData.oracleConfiguration?.token0?.vaultOracle,
    wizardData.oracleConfiguration?.token1?.vaultOracle,
    peerOracleSyncNonce
  ])

  // Sync Vault With Underlying oracle state from wizard when returning to step
  useEffect(() => {
    const v0 = wizardData.oracleConfiguration?.token0?.vaultWithUnderlyingOracle
    if (v0) {
      setVaultWithUnderlying0(prev => ({
        ...prev,
        baseToken: v0.baseToken,
        useOtherTokenAsQuote: v0.useOtherTokenAsQuote ?? true,
        vaultAddress: v0.vaultAddress,
        customQuoteTokenAddress: v0.customQuoteTokenAddress,
        customQuoteTokenMetadata: v0.customQuoteTokenMetadata,
        priceManipulationRiskAcknowledged:
          prev.priceManipulationRiskAcknowledged === true ||
          v0.priceManipulationRiskAcknowledged === true,
        underlyingOracleAddress: v0.underlyingOracleAddress,
        underlyingOracleDeployTxHash: v0.underlyingOracleDeployTxHash,
        underlyingOracleSourceAggregator: v0.underlyingOracleSourceAggregator,
        underlyingOracleQuoteMatchesConfigured: undefined
      }))
      setVaultWithUnderlying0QuoteInput(v0.customQuoteTokenAddress ?? '')
    }
    const v1 = wizardData.oracleConfiguration?.token1?.vaultWithUnderlyingOracle
    if (v1) {
      setVaultWithUnderlying1(prev => ({
        ...prev,
        baseToken: v1.baseToken,
        useOtherTokenAsQuote: v1.useOtherTokenAsQuote ?? true,
        vaultAddress: v1.vaultAddress,
        customQuoteTokenAddress: v1.customQuoteTokenAddress,
        customQuoteTokenMetadata: v1.customQuoteTokenMetadata,
        priceManipulationRiskAcknowledged:
          prev.priceManipulationRiskAcknowledged === true ||
          v1.priceManipulationRiskAcknowledged === true,
        underlyingOracleAddress: v1.underlyingOracleAddress,
        underlyingOracleDeployTxHash: v1.underlyingOracleDeployTxHash,
        underlyingOracleSourceAggregator: v1.underlyingOracleSourceAggregator,
        underlyingOracleQuoteMatchesConfigured: undefined
      }))
      setVaultWithUnderlying1QuoteInput(v1.customQuoteTokenAddress ?? '')
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [
    wizardData.oracleConfiguration?.token0?.vaultWithUnderlyingOracle,
    wizardData.oracleConfiguration?.token1?.vaultWithUnderlyingOracle,
    peerOracleSyncNonce
  ])

  // Sync Custom Method oracle state from wizard when returning to step
  useEffect(() => {
    const cm0 = wizardData.oracleConfiguration?.token0?.customMethodOracle
    if (cm0) {
      setCustomMethod0(prev => ({
        ...prev,
        baseToken: cm0.baseToken,
        useOtherTokenAsQuote: cm0.useOtherTokenAsQuote ?? true,
        customQuoteTokenAddress: cm0.customQuoteTokenAddress,
        customQuoteTokenMetadata: cm0.customQuoteTokenMetadata,
        target: cm0.target,
        methodSignature: cm0.methodSignature,
        methodInput: cm0.methodSignature,
        callSelector: cm0.callSelector,
        priceDecimals: cm0.priceDecimals == null || !Number.isInteger(Number(cm0.priceDecimals))
          ? CUSTOM_METHOD_PRICE_DECIMALS_DEFAULT
          : Number(cm0.priceDecimals)
      }))
      setCustomMethod0QuoteInput(cm0.customQuoteTokenAddress ?? '')
    }
    const cm1 = wizardData.oracleConfiguration?.token1?.customMethodOracle
    if (cm1) {
      setCustomMethod1(prev => ({
        ...prev,
        baseToken: cm1.baseToken,
        useOtherTokenAsQuote: cm1.useOtherTokenAsQuote ?? true,
        customQuoteTokenAddress: cm1.customQuoteTokenAddress,
        customQuoteTokenMetadata: cm1.customQuoteTokenMetadata,
        target: cm1.target,
        methodSignature: cm1.methodSignature,
        methodInput: cm1.methodSignature,
        callSelector: cm1.callSelector,
        priceDecimals: cm1.priceDecimals == null || !Number.isInteger(Number(cm1.priceDecimals))
          ? CUSTOM_METHOD_PRICE_DECIMALS_DEFAULT
          : Number(cm1.priceDecimals)
      }))
      setCustomMethod1QuoteInput(cm1.customQuoteTokenAddress ?? '')
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [
    wizardData.oracleConfiguration?.token0?.customMethodOracle,
    wizardData.oracleConfiguration?.token1?.customMethodOracle,
    peerOracleSyncNonce
  ])

  // Sync Supra s-value oracle state from wizard when returning to step
  useEffect(() => {
    const s0 = wizardData.oracleConfiguration?.token0?.supraSValueOracle
    if (s0) {
      setSupraSValue0(prev => ({
        ...prev,
        baseToken: s0.baseToken,
        useOtherTokenAsQuote: s0.useOtherTokenAsQuote ?? true,
        customQuoteTokenAddress: s0.customQuoteTokenAddress,
        customQuoteTokenMetadata: s0.customQuoteTokenMetadata,
        pairId: s0.pairId
      }))
      setSupraSValue0QuoteInput(s0.customQuoteTokenAddress ?? '')
    }
    const s1 = wizardData.oracleConfiguration?.token1?.supraSValueOracle
    if (s1) {
      setSupraSValue1(prev => ({
        ...prev,
        baseToken: s1.baseToken,
        useOtherTokenAsQuote: s1.useOtherTokenAsQuote ?? true,
        customQuoteTokenAddress: s1.customQuoteTokenAddress,
        customQuoteTokenMetadata: s1.customQuoteTokenMetadata,
        pairId: s1.pairId
      }))
      setSupraSValue1QuoteInput(s1.customQuoteTokenAddress ?? '')
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [
    wizardData.oracleConfiguration?.token0?.supraSValueOracle,
    wizardData.oracleConfiguration?.token1?.supraSValueOracle,
    peerOracleSyncNonce
  ])

  // Sync Flat Price oracle state from wizard when returning to step
  useEffect(() => {
    const fp0 = wizardData.oracleConfiguration?.token0?.flatPriceOracle
    if (fp0) setFlatPrice0Input(fp0.priceInput ?? '')
    const fp1 = wizardData.oracleConfiguration?.token1?.flatPriceOracle
    if (fp1) setFlatPrice1Input(fp1.priceInput ?? '')
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [
    wizardData.oracleConfiguration?.token0?.flatPriceOracle,
    wizardData.oracleConfiguration?.token1?.flatPriceOracle,
    peerOracleSyncNonce
  ])


  // When no pre-deployed scalers for token0 but we have factory, set custom scaler (quote = token0)
  useEffect(() => {
    if (
      wizardData.oracleType0?.type === 'scaler' &&
      availableScalers.token0.length === 0 &&
      oracleScalerFactory &&
      wizardData.token0
    ) {
      const quoteToken = wizardData.token0.address
      setSelectedScalers(prev => {
        // Don't override if we already have a scaler from context (even if it's customCreate)
        if (prev.token0?.customCreate && prev.token0.customCreate.factoryAddress === oracleScalerFactory.address && prev.token0.customCreate.quoteToken === quoteToken) return prev
        // Don't override if we have a saved scaler from context that doesn't match available scalers
        const savedScaler0 = wizardData.oracleConfiguration?.token0.scalerOracle
        if (savedScaler0 && savedScaler0.customCreate) return prev
        return {
          ...prev,
          token0: {
            name: 'PLACEHOLDER',
            address: '',
            scaleFactor: '1',
            valid: true,
            customCreate: { factoryAddress: oracleScalerFactory.address, quoteToken }
          }
        }
      })
    }
    // Intentionally narrow: only react to type, list length, factory and token0 address
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [wizardData.oracleType0?.type, availableScalers.token0.length, oracleScalerFactory, wizardData.token0?.address])

  // When no pre-deployed scalers for token1 but we have factory, set custom scaler (quote = token1)
  useEffect(() => {
    if (
      wizardData.oracleType1?.type === 'scaler' &&
      availableScalers.token1.length === 0 &&
      oracleScalerFactory &&
      wizardData.token1
    ) {
      const quoteToken = wizardData.token1.address
      setSelectedScalers(prev => {
        // Don't override if we already have a scaler from context (even if it's customCreate)
        if (prev.token1?.customCreate && prev.token1.customCreate.factoryAddress === oracleScalerFactory.address && prev.token1.customCreate.quoteToken === quoteToken) return prev
        // Don't override if we have a saved scaler from context that doesn't match available scalers
        const savedScaler1 = wizardData.oracleConfiguration?.token1.scalerOracle
        if (savedScaler1 && savedScaler1.customCreate) return prev
        return {
          ...prev,
          token1: {
            name: 'PLACEHOLDER',
            address: '',
            scaleFactor: '1',
            valid: true,
            customCreate: { factoryAddress: oracleScalerFactory.address, quoteToken }
          }
        }
      })
    }
    // Intentionally narrow: only react to type, list length, factory and token1 address
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [wizardData.oracleType1?.type, availableScalers.token1.length, oracleScalerFactory, wizardData.token1?.address])

  // Fetch Chainlink primary aggregator: description, latestRoundData (answer), decimals; compute normalization (token0)
  useEffect(() => {
    if (wizardData.oracleType0?.type !== 'chainlink' || !wizardData.token0 || !wizardData.token1) return
    const token0 = wizardData.token0
    const token1 = wizardData.token1
    const useOther = chainlink0.useOtherTokenAsQuote !== false
    const quoteDecimals = useOther ? token1.decimals : (chainlink0.customQuoteTokenMetadata?.decimals ?? 18)
    const addr = chainlink0.primaryAggregator?.trim()
    if (!addr || !ethers.isAddress(addr)) {
      setChainlink0(prev => ({
        ...prev,
        primaryAggregatorDecimals: undefined,
        mathLineMultiplier: undefined,
        mathLineDivider: undefined,
        normalizationDivider: '0',
        normalizationMultiplier: '0',
        aggregatorDescription: undefined,
        aggregatorLatestAnswer: undefined
      }))
      return
    }
    let cancelled = false
    const run = async () => {
      try {
        if (!window.ethereum) return
        const provider = new ethers.BrowserProvider(window.ethereum)
        void aggregatorV3Abi
        const [description, roundData, dec] = await executeReadMulticall<unknown>(
          provider,
          [
            buildReadMulticallCall<unknown>({
              target: addr as `0x${string}`,
              abi: aggregatorV3MulticallAbi,
              functionName: 'description'
            }),
            buildReadMulticallCall<unknown>({
              target: addr as `0x${string}`,
              abi: aggregatorV3MulticallAbi,
              functionName: 'latestRoundData'
            }),
            buildReadMulticallCall<unknown>({
              target: addr as `0x${string}`,
              abi: aggregatorV3MulticallAbi,
              functionName: 'decimals'
            })
          ],
          { debugLabel: 'chainlink0Aggregator' }
        )
        const aggregatorDecimals = Number(dec)
        if (cancelled) return
        const roundDataTuple = roundData as unknown as [bigint, bigint, bigint, bigint, bigint]
        const answer = roundDataTuple[1]
        const answerFormatted = ethers.formatUnits(answer, aggregatorDecimals)
        const base = token0.decimals
        const quote = quoteDecimals
        const { divider, multiplier, mathLineMultiplier, mathLineDivider } = computeChainlinkNormalization(base, quote, aggregatorDecimals)
        if (cancelled) return
        setChainlink0(prev => ({
          ...prev,
          primaryAggregatorDecimals: aggregatorDecimals,
          mathLineMultiplier,
          mathLineDivider,
          normalizationDivider: divider,
          normalizationMultiplier: multiplier,
          aggregatorDescription: String(description ?? ''),
          aggregatorLatestAnswer: answerFormatted
        }))
      } catch {
        if (!cancelled) setChainlink0(prev => ({
          ...prev,
          primaryAggregatorDecimals: undefined,
          mathLineMultiplier: undefined,
          mathLineDivider: undefined,
          normalizationDivider: '0',
          normalizationMultiplier: '0',
          aggregatorDescription: undefined,
          aggregatorLatestAnswer: undefined
        }))
      }
    }
    run()
    return () => { cancelled = true }
    // Intentionally narrow: avoid re-running on every wizardData reference change
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [wizardData.oracleType0?.type, wizardData.token0?.decimals, wizardData.token1?.decimals, chainlink0.primaryAggregator, chainlink0.useOtherTokenAsQuote, chainlink0.customQuoteTokenMetadata?.decimals])

  // Fetch Chainlink primary aggregator: description, latestRoundData (answer), decimals; compute normalization (token1)
  useEffect(() => {
    if (wizardData.oracleType1?.type !== 'chainlink' || !wizardData.token0 || !wizardData.token1) return
    const token0 = wizardData.token0
    const token1 = wizardData.token1
    const useOther = chainlink1.useOtherTokenAsQuote !== false
    const quoteDecimals = useOther ? token0.decimals : (chainlink1.customQuoteTokenMetadata?.decimals ?? 18)
    const addr = chainlink1.primaryAggregator?.trim()
    if (!addr || !ethers.isAddress(addr)) {
      setChainlink1(prev => ({
        ...prev,
        primaryAggregatorDecimals: undefined,
        mathLineMultiplier: undefined,
        mathLineDivider: undefined,
        normalizationDivider: '0',
        normalizationMultiplier: '0',
        aggregatorDescription: undefined,
        aggregatorLatestAnswer: undefined
      }))
      return
    }
    let cancelled = false
    const run = async () => {
      try {
        if (!window.ethereum) return
        const provider = new ethers.BrowserProvider(window.ethereum)
        const [description, roundData, dec] = await executeReadMulticall<unknown>(
          provider,
          [
            buildReadMulticallCall<unknown>({
              target: addr as `0x${string}`,
              abi: aggregatorV3MulticallAbi,
              functionName: 'description'
            }),
            buildReadMulticallCall<unknown>({
              target: addr as `0x${string}`,
              abi: aggregatorV3MulticallAbi,
              functionName: 'latestRoundData'
            }),
            buildReadMulticallCall<unknown>({
              target: addr as `0x${string}`,
              abi: aggregatorV3MulticallAbi,
              functionName: 'decimals'
            })
          ],
          { debugLabel: 'chainlink1Aggregator' }
        )
        const aggregatorDecimals = Number(dec)
        if (cancelled) return
        const roundDataTuple = roundData as unknown as [bigint, bigint, bigint, bigint, bigint]
        const answer = roundDataTuple[1]
        const answerFormatted = ethers.formatUnits(answer, aggregatorDecimals)
        const base = token1.decimals
        const quote = quoteDecimals
        const { divider, multiplier, mathLineMultiplier, mathLineDivider } = computeChainlinkNormalization(base, quote, aggregatorDecimals)
        if (cancelled) return
        setChainlink1(prev => ({
          ...prev,
          primaryAggregatorDecimals: aggregatorDecimals,
          mathLineMultiplier,
          mathLineDivider,
          normalizationDivider: divider,
          normalizationMultiplier: multiplier,
          aggregatorDescription: String(description ?? ''),
          aggregatorLatestAnswer: answerFormatted
        }))
      } catch {
        if (!cancelled) setChainlink1(prev => ({
          ...prev,
          primaryAggregatorDecimals: undefined,
          mathLineMultiplier: undefined,
          mathLineDivider: undefined,
          normalizationDivider: '0',
          normalizationMultiplier: '0',
          aggregatorDescription: undefined,
          aggregatorLatestAnswer: undefined
        }))
      }
    }
    run()
    return () => { cancelled = true }
    // Intentionally narrow: avoid re-running on every wizardData reference change
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [wizardData.oracleType1?.type, wizardData.token0?.decimals, wizardData.token1?.decimals, chainlink1.primaryAggregator, chainlink1.useOtherTokenAsQuote, chainlink1.customQuoteTokenMetadata?.decimals])

  // Sync chainlink state from wizard when returning to step
  useEffect(() => {
    const c0 = wizardData.oracleConfiguration?.token0?.chainlinkOracle
    if (c0) {
      setChainlink0(prev => ({
        ...prev,
        baseToken: c0.baseToken,
        useOtherTokenAsQuote: c0.useOtherTokenAsQuote ?? true,
        customQuoteTokenAddress: c0.customQuoteTokenAddress,
        customQuoteTokenMetadata: c0.customQuoteTokenMetadata,
        primaryAggregator: c0.primaryAggregator,
        secondaryAggregator: c0.secondaryAggregator || '',
        normalizationDivider: c0.normalizationDivider,
        normalizationMultiplier: c0.normalizationMultiplier,
        invertSecondPrice: c0.invertSecondPrice
      }))
      setChainlink0QuoteInput(c0.customQuoteTokenAddress ?? '')
      const hasSecondary = !!(c0.secondaryAggregator && c0.secondaryAggregator !== ethers.ZeroAddress && c0.secondaryAggregator.trim() !== '')
      setUseSecondaryAggregator0(hasSecondary)
    }
    const c1 = wizardData.oracleConfiguration?.token1?.chainlinkOracle
    if (c1) {
      setChainlink1(prev => ({
        ...prev,
        baseToken: c1.baseToken,
        useOtherTokenAsQuote: c1.useOtherTokenAsQuote ?? true,
        customQuoteTokenAddress: c1.customQuoteTokenAddress,
        customQuoteTokenMetadata: c1.customQuoteTokenMetadata,
        primaryAggregator: c1.primaryAggregator,
        secondaryAggregator: c1.secondaryAggregator || '',
        normalizationDivider: c1.normalizationDivider,
        normalizationMultiplier: c1.normalizationMultiplier,
        invertSecondPrice: c1.invertSecondPrice
      }))
      setChainlink1QuoteInput(c1.customQuoteTokenAddress ?? '')
      const hasSecondary = !!(c1.secondaryAggregator && c1.secondaryAggregator !== ethers.ZeroAddress && c1.secondaryAggregator.trim() !== '')
      setUseSecondaryAggregator1(hasSecondary)
    }
    // Intentionally narrow: sync only when saved chainlink config refs change
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [wizardData.oracleConfiguration?.token0?.chainlinkOracle, wizardData.oracleConfiguration?.token1?.chainlinkOracle, peerOracleSyncNonce])

  // Find and validate scaler oracles for each token
  useEffect(() => {
    const findScalerOracles = async () => {
      if (!oracleDeployments || !wizardData.networkInfo || !wizardData.token0 || !wizardData.token1) {
        return
      }

      const chainName = getChainName(wizardData.networkInfo.chainId)
      const chainOracles = oracleDeployments[chainName]
      
      if (!chainOracles) {
        console.warn(`No oracles found for chain: ${chainName}`)
        return
      }

      // Find SCALER oracles
      const scalerOracles = Object.entries(chainOracles)
        .filter(([name]) => name.includes('SCALER'))
        .map(([name, address]) => ({ name, address }))

      if (scalerOracles.length === 0) {
        console.warn(`No SCALER oracles found for chain: ${chainName}`)
        return
      }

      // Validate oracles for both tokens using two layered Multicall3 batches:
      //   Layer 1: read QUOTE_TOKEN() for every scaler oracle in one batch.
      //   Layer 2: read SCALE_FACTOR() only for scalers whose QUOTE_TOKEN matched either token.
      void oracleScalerAbi // retained for compatibility; reads below go through Multicall3

      const scalerMulticallAbi = [
        {
          type: 'function' as const,
          name: 'QUOTE_TOKEN',
          inputs: [],
          outputs: [{ type: 'address' }],
          stateMutability: 'view' as const
        },
        {
          type: 'function' as const,
          name: 'SCALE_FACTOR',
          inputs: [],
          outputs: [{ type: 'uint256' }],
          stateMutability: 'view' as const
        }
      ] as const

      let token0OraclesRaw: ScalerOracle[] = []
      let token1OraclesRaw: ScalerOracle[] = []
      const token0Info = wizardData.token0
      const token1Info = wizardData.token1
      if (window.ethereum && scalerOracles.length > 0 && token0Info && token1Info) {
        const provider = new ethers.BrowserProvider(window.ethereum)

        // Layer 1: QUOTE_TOKEN per scaler oracle (allowFailure: true).
        const quoteCalls = scalerOracles.map((oracle) =>
          buildReadMulticallCall<string>({
            target: oracle.address as `0x${string}`,
            abi: scalerMulticallAbi,
            functionName: 'QUOTE_TOKEN',
            allowFailure: true,
            decodeResult: (v) => String(v)
          })
        )
        const quoteTokens = await executeReadMulticall<string>(provider, quoteCalls, {
          debugLabel: 'scalerQuoteTokens'
        })

        const token0Lower = token0Info.address.toLowerCase()
        const token1Lower = token1Info.address.toLowerCase()

        const scaleFactorTargets: { oracleIdx: number; tokenSlot: 0 | 1 }[] = []
        const scaleFactorCalls: ReturnType<typeof buildReadMulticallCall<bigint>>[] = []

        scalerOracles.forEach((oracle, i) => {
          const qt = quoteTokens[i]
          if (!qt) return
          const qtLower = qt.toLowerCase()
          const matches0 = qtLower === token0Lower
          const matches1 = qtLower === token1Lower
          if (!matches0 && !matches1) return
          if (matches0) {
            scaleFactorTargets.push({ oracleIdx: i, tokenSlot: 0 })
            scaleFactorCalls.push(
              buildReadMulticallCall<bigint>({
                target: oracle.address as `0x${string}`,
                abi: scalerMulticallAbi,
                functionName: 'SCALE_FACTOR',
                allowFailure: true,
                decodeResult: (v) => BigInt(String(v))
              })
            )
          }
          if (matches1) {
            scaleFactorTargets.push({ oracleIdx: i, tokenSlot: 1 })
            scaleFactorCalls.push(
              buildReadMulticallCall<bigint>({
                target: oracle.address as `0x${string}`,
                abi: scalerMulticallAbi,
                functionName: 'SCALE_FACTOR',
                allowFailure: true,
                decodeResult: (v) => BigInt(String(v))
              })
            )
          }
        })

        const scaleFactorResults = scaleFactorCalls.length > 0
          ? await executeReadMulticall<bigint>(provider, scaleFactorCalls, {
              debugLabel: 'scalerScaleFactors'
            })
          : []

        const token0Collected: ScalerOracle[] = []
        const token1Collected: ScalerOracle[] = []
        scaleFactorTargets.forEach((tgt, i) => {
          const scaleFactor = scaleFactorResults[i]
          if (scaleFactor == null) return
          const oracle = scalerOracles[tgt.oracleIdx]
          const tokenDecimals = tgt.tokenSlot === 0
            ? token0Info.decimals
            : token1Info.decimals
          const scaleFactorFormatted = formatScaleFactor(scaleFactor)
          const validation = validateScalerForToken(scaleFactor, tokenDecimals)
          const entry: ScalerOracle = {
            name: oracle.name,
            address: oracle.address,
            scaleFactor: scaleFactorFormatted,
            valid: validation.valid,
            resultDecimals: validation.resultDecimals
          }
          if (tgt.tokenSlot === 0) token0Collected.push(entry)
          else token1Collected.push(entry)
        })
        token0OraclesRaw = token0Collected
        token1OraclesRaw = token1Collected
      }

      let token0Oracles = token0OraclesRaw
      let token1Oracles = token1OraclesRaw

      // Enrich contract addresses with versions from Silo Lens when available.
      if (siloLensAddress && window.ethereum) {
        try {
          const provider = new ethers.BrowserProvider(window.ethereum)
          const chainId = wizardData.networkInfo.chainId
          const allScalerAddresses = Array.from(
            new Set([...token0OraclesRaw, ...token1OraclesRaw].map(oracle => oracle.address))
          )
          const versionsByAddress = await fetchSiloLensVersionsWithCache({
            provider,
            lensAddress: siloLensAddress,
            chainId,
            addresses: allScalerAddresses
          })
          const withVersion = (oracle: ScalerOracle): ScalerOracle => ({
            ...oracle,
            version: versionsByAddress.get(oracle.address.toLowerCase()) ?? '—'
          })
          token0Oracles = token0OraclesRaw.map(withVersion)
          token1Oracles = token1OraclesRaw.map(withVersion)
        } catch {
          token0Oracles = token0OraclesRaw.map(oracle => ({ ...oracle, version: '—' }))
          token1Oracles = token1OraclesRaw.map(oracle => ({ ...oracle, version: '—' }))
        }
      } else {
        token0Oracles = token0OraclesRaw.map(oracle => ({ ...oracle, version: '—' }))
        token1Oracles = token1OraclesRaw.map(oracle => ({ ...oracle, version: '—' }))
      }

      setAvailableScalers({
        token0: token0Oracles,
        token1: token1Oracles
      })

      // Update selected scalers with new validation results and load from context
      setSelectedScalers(prev => {
        const updated = { ...prev }
        
        const savedScaler0 = wizardData.oracleConfiguration?.token0.scalerOracle
        const savedScaler1 = wizardData.oracleConfiguration?.token1.scalerOracle
        
        // Token0: when we have pre-deployed scalers, customCreate from "0 available" state is invalid – clear it
        if (token0Oracles.length > 0) {
          if (prev.token0?.customCreate) {
            updated.token0 = null
          }
          // Restore from context when saved config matches an available scaler (e.g. user returned to step)
          if (savedScaler0 && !savedScaler0.customCreate) {
            const matchedScaler0 = token0Oracles.find(o => o.address.toLowerCase() === savedScaler0.address.toLowerCase())
            if (matchedScaler0) updated.token0 = matchedScaler0
          } else if (savedScaler0?.customCreate) {
            // customCreate only valid when no pre-deployed scalers
          } else if (prev.token0 && !prev.token0.customCreate) {
            const updatedOracle = token0Oracles.find(o => o.address.toLowerCase() === prev.token0?.address.toLowerCase())
            if (updatedOracle) updated.token0 = updatedOracle
          }
        }
        
        // Token1: when we have pre-deployed scalers, customCreate from "0 available" state is invalid – clear it
        if (token1Oracles.length > 0) {
          if (prev.token1?.customCreate) {
            updated.token1 = null
          }
          // Restore from context when saved config matches an available scaler (e.g. user returned to step)
          if (savedScaler1 && !savedScaler1.customCreate) {
            const matchedScaler1 = token1Oracles.find(o => o.address.toLowerCase() === savedScaler1.address.toLowerCase())
            if (matchedScaler1) updated.token1 = matchedScaler1
          } else if (savedScaler1?.customCreate) {
            // customCreate only valid when no pre-deployed scalers
          } else if (prev.token1 && !prev.token1.customCreate) {
            const updatedOracle = token1Oracles.find(o => o.address.toLowerCase() === prev.token1?.address.toLowerCase())
            if (updatedOracle) updated.token1 = updatedOracle
          }
        }
        
        return updated
      })
    }

    findScalerOracles()
  }, [oracleDeployments, wizardData.networkInfo, wizardData.token0, wizardData.token1, wizardData.oracleConfiguration, siloLensAddress])

  // Load existing selections from context when availableScalers are loaded
  // This ensures that when we return to this step, the saved scaler is automatically selected
  // This is the PRIMARY mechanism for loading saved scalers from context
  useEffect(() => {
    if (!wizardData.oracleConfiguration) return
    
    const savedScaler0 = wizardData.oracleConfiguration.token0.scalerOracle
    const savedScaler1 = wizardData.oracleConfiguration.token1.scalerOracle
    
    setSelectedScalers(prev => {
      const updated = { ...prev }
      let changed = false
      
      // Token0: restore from context when saved scaler matches available (user returned to step); customCreate only when no pre-deployed scalers
      if (savedScaler0 && !savedScaler0.customCreate && availableScalers.token0.length > 0) {
        const matchedScaler0 = availableScalers.token0.find(s => s.address.toLowerCase() === savedScaler0.address.toLowerCase())
        if (matchedScaler0 && prev.token0?.address?.toLowerCase() !== matchedScaler0.address.toLowerCase()) {
          updated.token0 = matchedScaler0
          changed = true
        }
      } else if (savedScaler0?.customCreate && availableScalers.token0.length === 0 && prev.token0 !== savedScaler0) {
        updated.token0 = savedScaler0
        changed = true
      }
      
      // Token1: restore from context when saved scaler matches available (user returned to step); customCreate only when no pre-deployed scalers
      if (savedScaler1 && !savedScaler1.customCreate && availableScalers.token1.length > 0) {
        const matchedScaler1 = availableScalers.token1.find(s => s.address.toLowerCase() === savedScaler1.address.toLowerCase())
        if (matchedScaler1 && prev.token1?.address?.toLowerCase() !== matchedScaler1.address.toLowerCase()) {
          updated.token1 = matchedScaler1
          changed = true
        }
      } else if (savedScaler1?.customCreate && availableScalers.token1.length === 0 && prev.token1 !== savedScaler1) {
        updated.token1 = savedScaler1
        changed = true
      }
      
      return changed ? updated : prev
    })
  }, [wizardData.oracleConfiguration, availableScalers])

  /**
   * Effective quote token for an oracle slot (addresses + symbols for UI/submit/guardrails).
   * Reads strictly from live per-oracle state. Manual Refresh button rehydrates that live state
   * from `wizardData.oracleConfiguration` so this resolver picks the saved value up automatically.
   * When the slot is Flat Price Oracle, resolves to the *peer* slot's configured quote token.
   */
  const resolveEffectiveOracleQuote = (side: '0' | '1', flatDepth = 0): { address: string; symbol: string } => {
    const missing = { address: '', symbol: '' }
    const t0 = wizardData.token0
    const t1 = wizardData.token1
    if (!t0 || !t1) return missing

    const t0a = t0.address.trim()
    const t1a = t1.address.trim()

    const type = side === '0' ? wizardData.oracleType0?.type : wizardData.oracleType1?.type
    if (!type) return missing

    if (type === 'flatPrice') {
      if (flatDepth > 2) return side === '0' ? { address: t0a, symbol: t0.symbol } : { address: t1a, symbol: t1.symbol }
      const peer: '0' | '1' = side === '0' ? '1' : '0'
      return resolveEffectiveOracleQuote(peer, flatDepth + 1)
    }

    if (type === 'none' || type === 'scaler') {
      return side === '0' ? { address: t0a, symbol: t0.symbol } : { address: t1a, symbol: t1.symbol }
    }

    if (type === 'chainlink') {
      const c = side === '0' ? chainlink0 : chainlink1
      const useOther = c.useOtherTokenAsQuote !== false
      if (side === '0') {
        const addr = useOther ? t1a : (c.customQuoteTokenAddress?.trim() ?? '')
        const sym = useOther ? t1.symbol : (c.customQuoteTokenMetadata?.symbol?.trim() || shortenQuoteAddressUi(addr))
        return { address: addr, symbol: sym }
      }
      const addr = useOther ? t0a : (c.customQuoteTokenAddress?.trim() ?? '')
      const sym = useOther ? t0.symbol : (c.customQuoteTokenMetadata?.symbol?.trim() || shortenQuoteAddressUi(addr))
      return { address: addr, symbol: sym }
    }

    if (type === 'ptLinear') {
      const pt = side === '0' ? ptLinear0 : ptLinear1
      const useSecond = pt.useSecondTokenAsQuote !== false
      if (side === '0') {
        const addr = useSecond ? t1a : (pt.hardcodedQuoteTokenAddress?.trim() ?? '')
        const sym = useSecond ? t1.symbol : shortenQuoteAddressUi(addr)
        return { address: addr, symbol: sym }
      }
      const addr = useSecond ? t0a : (pt.hardcodedQuoteTokenAddress?.trim() ?? '')
      const sym = useSecond ? t0.symbol : shortenQuoteAddressUi(addr)
      return { address: addr, symbol: sym }
    }

    if (type === 'vault') {
      const v = side === '0' ? vault0 : vault1
      const useOther = v.useOtherTokenAsQuote !== false
      if (side === '0') {
        const addr = useOther ? t1a : (v.customQuoteTokenAddress?.trim() ?? '')
        const sym = useOther ? t1.symbol : (v.customQuoteTokenMetadata?.symbol?.trim() || shortenQuoteAddressUi(addr))
        return { address: addr, symbol: sym }
      }
      const addr = useOther ? t0a : (v.customQuoteTokenAddress?.trim() ?? '')
      const sym = useOther ? t0.symbol : (v.customQuoteTokenMetadata?.symbol?.trim() || shortenQuoteAddressUi(addr))
      return { address: addr, symbol: sym }
    }

    if (type === 'vaultWithUnderlying') {
      const v = side === '0' ? vaultWithUnderlying0 : vaultWithUnderlying1
      const useOther = v.useOtherTokenAsQuote !== false
      if (side === '0') {
        const addr = useOther ? t1a : (v.customQuoteTokenAddress?.trim() ?? '')
        const sym = useOther ? t1.symbol : (v.customQuoteTokenMetadata?.symbol?.trim() || shortenQuoteAddressUi(addr))
        return { address: addr, symbol: sym }
      }
      const addr = useOther ? t0a : (v.customQuoteTokenAddress?.trim() ?? '')
      const sym = useOther ? t0.symbol : (v.customQuoteTokenMetadata?.symbol?.trim() || shortenQuoteAddressUi(addr))
      return { address: addr, symbol: sym }
    }

    if (type === 'customMethod') {
      const cm = side === '0' ? customMethod0 : customMethod1
      const useOther = cm.useOtherTokenAsQuote !== false
      if (side === '0') {
        const addr = useOther ? t1a : (cm.customQuoteTokenAddress?.trim() ?? '')
        const sym = useOther ? t1.symbol : (cm.customQuoteTokenMetadata?.symbol?.trim() || shortenQuoteAddressUi(addr))
        return { address: addr, symbol: sym }
      }
      const addr = useOther ? t0a : (cm.customQuoteTokenAddress?.trim() ?? '')
      const sym = useOther ? t0.symbol : (cm.customQuoteTokenMetadata?.symbol?.trim() || shortenQuoteAddressUi(addr))
      return { address: addr, symbol: sym }
    }

    if (type === 'supraSValue') {
      const s = side === '0' ? supraSValue0 : supraSValue1
      const useOther = s.useOtherTokenAsQuote !== false
      if (side === '0') {
        const addr = useOther ? t1a : (s.customQuoteTokenAddress?.trim() ?? '')
        const sym = useOther ? t1.symbol : (s.customQuoteTokenMetadata?.symbol?.trim() || shortenQuoteAddressUi(addr))
        return { address: addr, symbol: sym }
      }
      const addr = useOther ? t0a : (s.customQuoteTokenAddress?.trim() ?? '')
      const sym = useOther ? t0.symbol : (s.customQuoteTokenMetadata?.symbol?.trim() || shortenQuoteAddressUi(addr))
      return { address: addr, symbol: sym }
    }

    return missing
  }

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault()

    const errors: string[] = []
    if (!wizardData.oracleType0 || !wizardData.oracleType1) {
      errors.push('Oracle types not selected. Please go back to Step 2.')
    }
    if (wizardData.oracleType0?.type === 'scaler' && (!selectedScalers.token0 || (!selectedScalers.token0.customCreate && !selectedScalers.token0.valid))) {
      errors.push('Please select or configure a scaler oracle for Token 0')
    }
    if (wizardData.oracleType1?.type === 'scaler' && (!selectedScalers.token1 || (!selectedScalers.token1.customCreate && !selectedScalers.token1.valid))) {
      errors.push('Please select or configure a scaler oracle for Token 1')
    }
    if (wizardData.oracleType0?.type === 'scaler' && !oracleScalerFactory && availableScalers.token0.length === 0) {
      errors.push('Scaler Oracle (Token 0): this oracle is not available on the selected chain (missing OracleScalerFactory and no pre-deployed scaler).')
    }
    if (wizardData.oracleType1?.type === 'scaler' && !oracleScalerFactory && availableScalers.token1.length === 0) {
      errors.push('Scaler Oracle (Token 1): this oracle is not available on the selected chain (missing OracleScalerFactory and no pre-deployed scaler).')
    }
    if (wizardData.oracleType0?.type === 'chainlink') {
      if (!chainlinkV3OracleFactory) {
        errors.push('Chainlink Oracle (Token 0): this oracle is not available on the selected chain (missing ChainlinkV3OracleFactory).')
      }
      const quoteAddr0 = chainlink0.customQuoteTokenAddress?.trim() ?? ''
      const quoteEmpty0 = !quoteAddr0 || !ethers.isAddress(quoteAddr0)
      if (quoteEmpty0) {
        errors.push('Chainlink (Token 0): quote token is required. Use a predefined option or enter and resolve a custom quote address.')
      }
      const effectiveQuoteAddr0 = chainlink0.useOtherTokenAsQuote ? (wizardData.token1?.address?.trim() ?? '') : quoteAddr0
      const baseAddr0 = wizardData.token0?.address?.trim() ?? ''
      if (baseAddr0 && effectiveQuoteAddr0 && ethers.isAddress(baseAddr0) && ethers.isAddress(effectiveQuoteAddr0) &&
          baseAddr0.toLowerCase() === effectiveQuoteAddr0.toLowerCase()) {
        errors.push('Chainlink (Token 0): base token cannot be the same as quote token. Consider using virtual Quote Token if the oracle is required.')
      }
      if (!chainlink0.primaryAggregator?.trim() || !ethers.isAddress(chainlink0.primaryAggregator)) {
        errors.push('Please enter a valid primary aggregator address for Token 0 Chainlink oracle')
      } else if ((!chainlink0.normalizationDivider && !chainlink0.normalizationMultiplier) || (chainlink0.normalizationDivider === '0' && chainlink0.normalizationMultiplier === '0')) {
        errors.push('Chainlink normalization not computed for Token 0. Enter a valid primary aggregator.')
      }
    }
    if (wizardData.oracleType1?.type === 'chainlink') {
      if (!chainlinkV3OracleFactory) {
        errors.push('Chainlink Oracle (Token 1): this oracle is not available on the selected chain (missing ChainlinkV3OracleFactory).')
      }
      const quoteAddr1 = chainlink1.customQuoteTokenAddress?.trim() ?? ''
      const quoteEmpty1 = !quoteAddr1 || !ethers.isAddress(quoteAddr1)
      if (quoteEmpty1) {
        errors.push('Chainlink (Token 1): quote token is required. Use a predefined option or enter and resolve a custom quote address.')
      }
      const effectiveQuoteAddr1 = chainlink1.useOtherTokenAsQuote ? (wizardData.token0?.address?.trim() ?? '') : quoteAddr1
      const baseAddr1 = wizardData.token1?.address?.trim() ?? ''
      if (baseAddr1 && effectiveQuoteAddr1 && ethers.isAddress(baseAddr1) && ethers.isAddress(effectiveQuoteAddr1) &&
          baseAddr1.toLowerCase() === effectiveQuoteAddr1.toLowerCase()) {
        errors.push('Chainlink (Token 1): base token cannot be the same as quote token. Consider using virtual Quote Token if the oracle is required.')
      }
      if (!chainlink1.primaryAggregator?.trim() || !ethers.isAddress(chainlink1.primaryAggregator)) {
        errors.push('Please enter a valid primary aggregator address for Token 1 Chainlink oracle')
      } else if ((!chainlink1.normalizationDivider && !chainlink1.normalizationMultiplier) || (chainlink1.normalizationDivider === '0' && chainlink1.normalizationMultiplier === '0')) {
        errors.push('Chainlink normalization not computed for Token 1. Enter a valid primary aggregator.')
      }
    }
    // Both sides use Chainlink: primary aggregators must be different.
    if (wizardData.oracleType0?.type === 'chainlink' && wizardData.oracleType1?.type === 'chainlink') {
      const primary0 = chainlink0.primaryAggregator?.trim() ?? ''
      const primary1 = chainlink1.primaryAggregator?.trim() ?? ''
      if (
        ethers.isAddress(primary0) &&
        ethers.isAddress(primary1) &&
        primary0.toLowerCase() === primary1.toLowerCase()
      ) {
        errors.push('Chainlink: primary aggregator for Token 0 must be different than primary aggregator for Token 1.')
      }
    }
    if (wizardData.oracleType0?.type === 'ptLinear') {
      if (!ptLinearFactory) {
        errors.push('PT-Linear Oracle (Token 0): this oracle is not available on the selected chain (missing PTLinearOracleFactory).')
      }
      const max0 = Number(ptLinear0.maxYieldPercent)
      if (Number.isNaN(max0) || max0 <= 0) {
        errors.push('Please enter a valid max yield (%) for Token 0 PT-Linear oracle')
      }
      if (!ptLinear0.useSecondTokenAsQuote) {
        const addr0 = ptLinear0.hardcodedQuoteTokenAddress?.trim()
        if (!addr0 || !ethers.isAddress(addr0)) {
          errors.push('Please enter or resolve a valid quote token address for Token 0 PT-Linear oracle')
        }
      }
    }
    if (wizardData.oracleType1?.type === 'ptLinear') {
      if (!ptLinearFactory) {
        errors.push('PT-Linear Oracle (Token 1): this oracle is not available on the selected chain (missing PTLinearOracleFactory).')
      }
      const max1 = Number(ptLinear1.maxYieldPercent)
      if (Number.isNaN(max1) || max1 <= 0) {
        errors.push('Please enter a valid max yield (%) for Token 1 PT-Linear oracle')
      }
      if (!ptLinear1.useSecondTokenAsQuote) {
        const addr1 = ptLinear1.hardcodedQuoteTokenAddress?.trim()
        if (!addr1 || !ethers.isAddress(addr1)) {
          errors.push('Please enter or resolve a valid quote token address for Token 1 PT-Linear oracle')
        }
      }
    }
    if (wizardData.oracleType0?.type === 'vault') {
      if (!erc4626OracleFactory) {
        errors.push('Vault Oracle (Token 0): this oracle is not available on the selected chain (missing ERC4626OracleHardcodeQuoteFactory).')
      }
      const addr = vault0.vaultAddress?.trim() ?? ''
      if (!addr || !ethers.isAddress(addr)) {
        errors.push('Vault Oracle (Token 0): vault address is required and must be a valid address')
      }
      if (!vault0Valid) {
        errors.push(
          'Vault Oracle (Token 0): enter a valid vault address and confirm the price-manipulation risk acknowledgement.'
        )
      }
      const quoteAddr0 = vault0.customQuoteTokenAddress?.trim() ?? ''
      const quoteEmpty0 = !quoteAddr0 || !ethers.isAddress(quoteAddr0)
      if (quoteEmpty0 && vault0.useOtherTokenAsQuote === false) {
        errors.push(
          'Vault Oracle (Token 0): quote token is required when not using the other token as quote'
        )
      }
    }
    if (wizardData.oracleType1?.type === 'vault') {
      if (!erc4626OracleFactory) {
        errors.push('Vault Oracle (Token 1): this oracle is not available on the selected chain (missing ERC4626OracleHardcodeQuoteFactory).')
      }
      const addr = vault1.vaultAddress?.trim() ?? ''
      if (!addr || !ethers.isAddress(addr)) {
        errors.push('Vault Oracle (Token 1): vault address is required and must be a valid address')
      }
      if (!vault1Valid) {
        errors.push(
          'Vault Oracle (Token 1): enter a valid vault address and confirm the price-manipulation risk acknowledgement.'
        )
      }
      const quoteAddr1 = vault1.customQuoteTokenAddress?.trim() ?? ''
      const quoteEmpty1 = !quoteAddr1 || !ethers.isAddress(quoteAddr1)
      if (quoteEmpty1 && vault1.useOtherTokenAsQuote === false) {
        errors.push(
          'Vault Oracle (Token 1): quote token is required when not using the other token as quote'
        )
      }
    }
    if (wizardData.oracleType0?.type === 'vaultWithUnderlying') {
      if (!erc4626OracleWithUnderlyingFactory) {
        errors.push('Vault With Underlying Oracle (Token 0): this oracle is not available on the selected chain (missing ERC4626OracleWithUnderlyingFactory).')
      }
      const addr = vaultWithUnderlying0.vaultAddress?.trim() ?? ''
      if (!addr || !ethers.isAddress(addr)) {
        errors.push('Vault With Underlying Oracle (Token 0): vault address is required and must be a valid address')
      }
      if (
        addr &&
        ethers.isAddress(addr) &&
        vaultWithUnderlying0.priceManipulationRiskAcknowledged !== true
      ) {
        errors.push(
          'Vault With Underlying Oracle (Token 0): confirm the price-manipulation risk acknowledgement.'
        )
      }
      const underlying = vaultWithUnderlying0.underlyingOracleAddress?.trim() ?? ''
      if (!underlying || !ethers.isAddress(underlying)) {
        errors.push('Vault With Underlying Oracle (Token 0): underlying ISiloOracle address is required (deploy adapter if needed).')
      }
      if (vaultWithUnderlying0.underlyingOracleQuoteMatchesConfigured === false) {
        errors.push(
          'Vault With Underlying Oracle (Token 0): underlying ISiloOracle quoteToken() does not match the quote token configured for this vault oracle. Use a compatible oracle or change the quote token.'
        )
      }
      const quoteAddr0 = vaultWithUnderlying0.customQuoteTokenAddress?.trim() ?? ''
      const quoteEmpty0 = !quoteAddr0 || !ethers.isAddress(quoteAddr0)
      if (quoteEmpty0 && vaultWithUnderlying0.useOtherTokenAsQuote === false) {
        errors.push(
          'Vault With Underlying Oracle (Token 0): quote token is required when not using the other token as quote'
        )
      }
    }
    if (wizardData.oracleType1?.type === 'vaultWithUnderlying') {
      if (!erc4626OracleWithUnderlyingFactory) {
        errors.push('Vault With Underlying Oracle (Token 1): this oracle is not available on the selected chain (missing ERC4626OracleWithUnderlyingFactory).')
      }
      const addr = vaultWithUnderlying1.vaultAddress?.trim() ?? ''
      if (!addr || !ethers.isAddress(addr)) {
        errors.push('Vault With Underlying Oracle (Token 1): vault address is required and must be a valid address')
      }
      if (
        addr &&
        ethers.isAddress(addr) &&
        vaultWithUnderlying1.priceManipulationRiskAcknowledged !== true
      ) {
        errors.push(
          'Vault With Underlying Oracle (Token 1): confirm the price-manipulation risk acknowledgement.'
        )
      }
      const underlying = vaultWithUnderlying1.underlyingOracleAddress?.trim() ?? ''
      if (!underlying || !ethers.isAddress(underlying)) {
        errors.push('Vault With Underlying Oracle (Token 1): underlying ISiloOracle address is required (deploy adapter if needed).')
      }
      if (vaultWithUnderlying1.underlyingOracleQuoteMatchesConfigured === false) {
        errors.push(
          'Vault With Underlying Oracle (Token 1): underlying ISiloOracle quoteToken() does not match the quote token configured for this vault oracle. Use a compatible oracle or change the quote token.'
        )
      }
      const quoteAddr1 = vaultWithUnderlying1.customQuoteTokenAddress?.trim() ?? ''
      const quoteEmpty1 = !quoteAddr1 || !ethers.isAddress(quoteAddr1)
      if (quoteEmpty1 && vaultWithUnderlying1.useOtherTokenAsQuote === false) {
        errors.push(
          'Vault With Underlying Oracle (Token 1): quote token is required when not using the other token as quote'
        )
      }
    }
    if (wizardData.oracleType0?.type === 'customMethod') {
      if (customMethodFactoryMissing || !customMethodFactory) {
        errors.push('Custom Method Oracle (Token 0): this oracle is not available on the selected chain (factory missing).')
      }
      const quoteAddr0 = customMethod0.customQuoteTokenAddress?.trim() ?? ''
      const quoteEmpty0 = !quoteAddr0 || !ethers.isAddress(quoteAddr0)
      if (quoteEmpty0) {
        errors.push('Custom Method Oracle (Token 0): quote token is required. Use a predefined option or enter and resolve a custom quote address.')
      }
      const target0 = customMethod0.target?.trim() ?? ''
      if (!target0 || !ethers.isAddress(target0)) {
        errors.push('Custom Method Oracle (Token 0): target contract must be a valid address.')
      }
      const parsed = parseNoArgSignature(customMethod0.methodInput ?? customMethod0.methodSignature ?? '')
      if (parsed.error) {
        errors.push(`Custom Method Oracle (Token 0): ${parsed.error}`)
      }
      const decimals = Number(customMethod0.priceDecimals)
      const maxDecimals = maxPriceDecimalsForCustomMethodVersion(customMethodImplementationVersion)
      if (customMethod0.priceDecimals == null) {
        errors.push('Custom Method Oracle (Token 0): select price decimals.')
      } else if (!Number.isInteger(decimals) || decimals < CUSTOM_METHOD_PRICE_DECIMALS_MIN || decimals > maxDecimals) {
        errors.push(`Custom Method Oracle (Token 0): price decimals must be an integer between ${CUSTOM_METHOD_PRICE_DECIMALS_MIN} and ${maxDecimals}.`)
      }
    }
    if (wizardData.oracleType1?.type === 'customMethod') {
      if (customMethodFactoryMissing || !customMethodFactory) {
        errors.push('Custom Method Oracle (Token 1): this oracle is not available on the selected chain (factory missing).')
      }
      const quoteAddr1 = customMethod1.customQuoteTokenAddress?.trim() ?? ''
      const quoteEmpty1 = !quoteAddr1 || !ethers.isAddress(quoteAddr1)
      if (quoteEmpty1) {
        errors.push('Custom Method Oracle (Token 1): quote token is required. Use a predefined option or enter and resolve a custom quote address.')
      }
      const target1 = customMethod1.target?.trim() ?? ''
      if (!target1 || !ethers.isAddress(target1)) {
        errors.push('Custom Method Oracle (Token 1): target contract must be a valid address.')
      }
      const parsed = parseNoArgSignature(customMethod1.methodInput ?? customMethod1.methodSignature ?? '')
      if (parsed.error) {
        errors.push(`Custom Method Oracle (Token 1): ${parsed.error}`)
      }
      const decimals = Number(customMethod1.priceDecimals)
      const maxDecimals = maxPriceDecimalsForCustomMethodVersion(customMethodImplementationVersion)
      if (customMethod1.priceDecimals == null) {
        errors.push('Custom Method Oracle (Token 1): select price decimals.')
      } else if (!Number.isInteger(decimals) || decimals < CUSTOM_METHOD_PRICE_DECIMALS_MIN || decimals > maxDecimals) {
        errors.push(`Custom Method Oracle (Token 1): price decimals must be an integer between ${CUSTOM_METHOD_PRICE_DECIMALS_MIN} and ${maxDecimals}.`)
      }
    }
    if (wizardData.oracleType0?.type === 'supraSValue') {
      if (supraSValueFactoryMissing || !supraSValueFactory) {
        errors.push('Supra s-value Oracle (Token 0): this oracle is not available on the selected chain (factory missing).')
      }
      const quoteAddr0 = supraSValue0.customQuoteTokenAddress?.trim() ?? ''
      if (!quoteAddr0 || !ethers.isAddress(quoteAddr0)) {
        errors.push('Supra s-value Oracle (Token 0): quote token is required and must be a valid address.')
      }
      if (
        wizardData.token0?.address &&
        quoteAddr0 &&
        ethers.isAddress(quoteAddr0) &&
        wizardData.token0.address.toLowerCase() === quoteAddr0.toLowerCase()
      ) {
        errors.push('Supra s-value Oracle (Token 0): base token and quote token must be different.')
      }
      const pairId0 = supraSValue0.pairId?.trim() ?? ''
      if (!pairId0 || !/^\d+$/.test(pairId0)) {
        errors.push('Supra s-value Oracle (Token 0): pair ID must be a non-negative integer.')
      }
      if (!supraSValue0.fetchedRawPrice || supraSValue0.fetchError) {
        errors.push('Supra s-value Oracle (Token 0): sanity check failed. Verify Pair ID and quote token.')
      }
    }
    if (wizardData.oracleType1?.type === 'supraSValue') {
      if (supraSValueFactoryMissing || !supraSValueFactory) {
        errors.push('Supra s-value Oracle (Token 1): this oracle is not available on the selected chain (factory missing).')
      }
      const quoteAddr1 = supraSValue1.customQuoteTokenAddress?.trim() ?? ''
      if (!quoteAddr1 || !ethers.isAddress(quoteAddr1)) {
        errors.push('Supra s-value Oracle (Token 1): quote token is required and must be a valid address.')
      }
      if (
        wizardData.token1?.address &&
        quoteAddr1 &&
        ethers.isAddress(quoteAddr1) &&
        wizardData.token1.address.toLowerCase() === quoteAddr1.toLowerCase()
      ) {
        errors.push('Supra s-value Oracle (Token 1): base token and quote token must be different.')
      }
      const pairId1 = supraSValue1.pairId?.trim() ?? ''
      if (!pairId1 || !/^\d+$/.test(pairId1)) {
        errors.push('Supra s-value Oracle (Token 1): pair ID must be a non-negative integer.')
      }
      if (!supraSValue1.fetchedRawPrice || supraSValue1.fetchError) {
        errors.push('Supra s-value Oracle (Token 1): sanity check failed. Verify Pair ID and quote token.')
      }
    }
    if (wizardData.oracleType0?.type === 'flatPrice') {
      if (flatPriceFactoryMissing || !flatPriceFactory) {
        errors.push('Flat Price Oracle (Token 0): this oracle is not available on the selected chain (factory missing).')
      }
      if (!parseFlatPriceRawWei(flatPrice0Input)) {
        errors.push('Flat Price Oracle (Token 0): enter a valid positive decimal price (dot/comma supported, > 0, <= int256 max).')
      }
      const peerQ = resolveEffectiveOracleQuote('1')
      if (!peerQ.address || !ethers.isAddress(peerQ.address)) {
        errors.push(
          'Flat Price Oracle (Token 0): quote token could not be resolved from Token 1 oracle. Configure Token 1 quote or press Refresh next to Quote token.'
        )
      }
    }
    if (wizardData.oracleType1?.type === 'flatPrice') {
      if (flatPriceFactoryMissing || !flatPriceFactory) {
        errors.push('Flat Price Oracle (Token 1): this oracle is not available on the selected chain (factory missing).')
      }
      if (!parseFlatPriceRawWei(flatPrice1Input)) {
        errors.push('Flat Price Oracle (Token 1): enter a valid positive decimal price (dot/comma supported, > 0, <= int256 max).')
      }
      const peerQ = resolveEffectiveOracleQuote('0')
      if (!peerQ.address || !ethers.isAddress(peerQ.address)) {
        errors.push(
          'Flat Price Oracle (Token 1): quote token could not be resolved from Token 0 oracle. Configure Token 0 quote or press Refresh next to Quote token.'
        )
      }
    }

    const quote0 = resolveEffectiveOracleQuote('0').address.toLowerCase()
    const quote1 = resolveEffectiveOracleQuote('1').address.toLowerCase()
    if (quote0 && quote1 && quote0 !== quote1) {
      errors.push('Quote tokens for both oracles must be the same. Token 0 and Token 1 oracle quote tokens have different addresses.')
    }

    if (errors.length > 0) {
      setError(errors.join('\n'))
      return
    }

    setError('')
    setLoading(true)

    try {
      // Resolve quote address for PT-Linear when using second token
      const pt0QuoteAddress =
        wizardData.oracleType0!.type === 'ptLinear'
          ? (ptLinear0.useSecondTokenAsQuote ? wizardData.token1!.address : ptLinear0.hardcodedQuoteTokenAddress!)
          : ''
      const pt1QuoteAddress =
        wizardData.oracleType1!.type === 'ptLinear'
          ? (ptLinear1.useSecondTokenAsQuote ? wizardData.token0!.address : ptLinear1.hardcodedQuoteTokenAddress!)
          : ''
      const customMethod0Parsed = parseNoArgSignature(customMethod0.methodInput ?? customMethod0.methodSignature ?? '')
      const customMethod1Parsed = parseNoArgSignature(customMethod1.methodInput ?? customMethod1.methodSignature ?? '')
      const cm0Signature = customMethod0Parsed.signature
      const cm1Signature = customMethod1Parsed.signature
      const cm0Selector = cm0Signature ? signatureToSelector(cm0Signature) : ''
      const cm1Selector = cm1Signature ? signatureToSelector(cm1Signature) : ''

      // Create oracle configuration
      const config: OracleConfiguration = {
        token0: {
          type: wizardData.oracleType0!.type,
          scalerOracle: wizardData.oracleType0!.type === 'scaler' ? selectedScalers.token0! : undefined,
          chainlinkOracle: wizardData.oracleType0!.type === 'chainlink' ? {
            baseToken: 'token0',
            useOtherTokenAsQuote: chainlink0.useOtherTokenAsQuote ?? true,
            customQuoteTokenAddress: (chainlink0.useOtherTokenAsQuote !== false && wizardData.token1?.address
              ? wizardData.token1.address
              : chainlink0.customQuoteTokenAddress?.trim()) || undefined,
            customQuoteTokenMetadata: chainlink0.customQuoteTokenMetadata,
            primaryAggregator: chainlink0.primaryAggregator!.trim(),
            secondaryAggregator: chainlink0.secondaryAggregator?.trim() || ethers.ZeroAddress,
            normalizationDivider: chainlink0.normalizationDivider ?? '0',
            normalizationMultiplier: chainlink0.normalizationMultiplier ?? '0',
            invertSecondPrice: chainlink0.invertSecondPrice ?? false
          } : undefined,
          ptLinearOracle: wizardData.oracleType0!.type === 'ptLinear' ? {
            maxYieldPercent: Number(ptLinear0.maxYieldPercent) || 0,
            useSecondTokenAsQuote: ptLinear0.useSecondTokenAsQuote ?? true,
            hardcodedQuoteTokenAddress: pt0QuoteAddress
          } : undefined,
          vaultOracle: wizardData.oracleType0!.type === 'vault'
            ? {
                baseToken: 'token0',
                useOtherTokenAsQuote: vault0.useOtherTokenAsQuote ?? true,
                vaultAddress: vault0.vaultAddress!.trim(),
                customQuoteTokenAddress:
                  vault0.useOtherTokenAsQuote !== false && wizardData.token1?.address
                    ? wizardData.token1.address
                    : vault0.customQuoteTokenAddress?.trim(),
                customQuoteTokenMetadata: vault0.customQuoteTokenMetadata,
                priceManipulationRiskAcknowledged: vault0.priceManipulationRiskAcknowledged === true
              }
            : undefined,
          vaultWithUnderlyingOracle: wizardData.oracleType0!.type === 'vaultWithUnderlying'
            ? {
                baseToken: 'token0',
                useOtherTokenAsQuote: vaultWithUnderlying0.useOtherTokenAsQuote ?? true,
                vaultAddress: vaultWithUnderlying0.vaultAddress!.trim(),
                customQuoteTokenAddress:
                  vaultWithUnderlying0.useOtherTokenAsQuote !== false && wizardData.token1?.address
                    ? wizardData.token1.address
                    : vaultWithUnderlying0.customQuoteTokenAddress?.trim(),
                customQuoteTokenMetadata: vaultWithUnderlying0.customQuoteTokenMetadata,
                priceManipulationRiskAcknowledged: vaultWithUnderlying0.priceManipulationRiskAcknowledged === true,
                underlyingOracleAddress: (vaultWithUnderlying0.underlyingOracleAddress ?? '').trim(),
                underlyingOracleDeployTxHash: vaultWithUnderlying0.underlyingOracleDeployTxHash,
                underlyingOracleSourceAggregator: vaultWithUnderlying0.underlyingOracleSourceAggregator
              }
            : undefined,
          customMethodOracle: wizardData.oracleType0!.type === 'customMethod'
            ? {
                baseToken: 'token0',
                useOtherTokenAsQuote: customMethod0.useOtherTokenAsQuote ?? true,
                customQuoteTokenAddress:
                  customMethod0.useOtherTokenAsQuote !== false && wizardData.token1?.address
                    ? wizardData.token1.address
                    : customMethod0.customQuoteTokenAddress?.trim(),
                customQuoteTokenMetadata:
                  customMethod0.useOtherTokenAsQuote !== false && wizardData.token1
                    ? {
                        symbol: wizardData.token1.symbol,
                        decimals: wizardData.token1.decimals
                      }
                    : customMethod0.customQuoteTokenMetadata,
                target: customMethod0.target!.trim(),
                methodSignature: cm0Signature,
                callSelector: cm0Selector,
                priceDecimals: Number(customMethod0.priceDecimals ?? 18)
              }
            : undefined,
          supraSValueOracle: wizardData.oracleType0!.type === 'supraSValue'
            ? {
                baseToken: 'token0',
                useOtherTokenAsQuote: supraSValue0.useOtherTokenAsQuote ?? true,
                customQuoteTokenAddress:
                  supraSValue0.useOtherTokenAsQuote !== false && wizardData.token1?.address
                    ? wizardData.token1.address
                    : supraSValue0.customQuoteTokenAddress?.trim(),
                customQuoteTokenMetadata:
                  supraSValue0.useOtherTokenAsQuote !== false && wizardData.token1
                    ? { symbol: wizardData.token1.symbol, decimals: wizardData.token1.decimals }
                    : supraSValue0.customQuoteTokenMetadata,
                pairId: (supraSValue0.pairId ?? '').trim()
              }
            : undefined,
          flatPriceOracle: wizardData.oracleType0!.type === 'flatPrice'
            ? (() => {
                const qPeer = resolveEffectiveOracleQuote('1').address.trim()
                const qa = ethers.isAddress(qPeer) ? ethers.getAddress(qPeer) : qPeer
                const t0a = ethers.getAddress(wizardData.token0!.address)
                const t1a = ethers.getAddress(wizardData.token1!.address)
                let quoteTok: 'token0' | 'token1' = 'token1'
                if (qa === t1a) quoteTok = 'token1'
                else if (qa === t0a) quoteTok = 'token0'
                return {
                  priceInput: normalizeFlatPriceInput(flatPrice0Input),
                  priceRawWei: parseFlatPriceRawWei(flatPrice0Input) || '0',
                  baseToken: 'token0',
                  quoteToken: quoteTok,
                  baseTokenAddress: wizardData.token0?.address,
                  quoteTokenAddress: qa,
                }
              })()
            : undefined
        },
        token1: {
          type: wizardData.oracleType1!.type,
          scalerOracle: wizardData.oracleType1!.type === 'scaler' ? selectedScalers.token1! : undefined,
          chainlinkOracle: wizardData.oracleType1!.type === 'chainlink' ? {
            baseToken: 'token1',
            useOtherTokenAsQuote: chainlink1.useOtherTokenAsQuote ?? true,
            customQuoteTokenAddress: (chainlink1.useOtherTokenAsQuote !== false && wizardData.token0?.address
              ? wizardData.token0.address
              : chainlink1.customQuoteTokenAddress?.trim()) || undefined,
            customQuoteTokenMetadata: chainlink1.customQuoteTokenMetadata,
            primaryAggregator: chainlink1.primaryAggregator!.trim(),
            secondaryAggregator: chainlink1.secondaryAggregator?.trim() || ethers.ZeroAddress,
            normalizationDivider: chainlink1.normalizationDivider ?? '0',
            normalizationMultiplier: chainlink1.normalizationMultiplier ?? '0',
            invertSecondPrice: chainlink1.invertSecondPrice ?? false
          } : undefined,
          ptLinearOracle: wizardData.oracleType1!.type === 'ptLinear' ? {
            maxYieldPercent: Number(ptLinear1.maxYieldPercent) || 0,
            useSecondTokenAsQuote: ptLinear1.useSecondTokenAsQuote ?? true,
            hardcodedQuoteTokenAddress: pt1QuoteAddress
          } : undefined,
          vaultOracle: wizardData.oracleType1!.type === 'vault'
            ? {
                baseToken: 'token1',
                useOtherTokenAsQuote: vault1.useOtherTokenAsQuote ?? true,
                vaultAddress: vault1.vaultAddress!.trim(),
                customQuoteTokenAddress:
                  vault1.useOtherTokenAsQuote !== false && wizardData.token0?.address
                    ? wizardData.token0.address
                    : vault1.customQuoteTokenAddress?.trim(),
                customQuoteTokenMetadata: vault1.customQuoteTokenMetadata,
                priceManipulationRiskAcknowledged: vault1.priceManipulationRiskAcknowledged === true
              }
            : undefined,
          vaultWithUnderlyingOracle: wizardData.oracleType1!.type === 'vaultWithUnderlying'
            ? {
                baseToken: 'token1',
                useOtherTokenAsQuote: vaultWithUnderlying1.useOtherTokenAsQuote ?? true,
                vaultAddress: vaultWithUnderlying1.vaultAddress!.trim(),
                customQuoteTokenAddress:
                  vaultWithUnderlying1.useOtherTokenAsQuote !== false && wizardData.token0?.address
                    ? wizardData.token0.address
                    : vaultWithUnderlying1.customQuoteTokenAddress?.trim(),
                customQuoteTokenMetadata: vaultWithUnderlying1.customQuoteTokenMetadata,
                priceManipulationRiskAcknowledged: vaultWithUnderlying1.priceManipulationRiskAcknowledged === true,
                underlyingOracleAddress: (vaultWithUnderlying1.underlyingOracleAddress ?? '').trim(),
                underlyingOracleDeployTxHash: vaultWithUnderlying1.underlyingOracleDeployTxHash,
                underlyingOracleSourceAggregator: vaultWithUnderlying1.underlyingOracleSourceAggregator
              }
            : undefined,
          customMethodOracle: wizardData.oracleType1!.type === 'customMethod'
            ? {
                baseToken: 'token1',
                useOtherTokenAsQuote: customMethod1.useOtherTokenAsQuote ?? true,
                customQuoteTokenAddress:
                  customMethod1.useOtherTokenAsQuote !== false && wizardData.token0?.address
                    ? wizardData.token0.address
                    : customMethod1.customQuoteTokenAddress?.trim(),
                customQuoteTokenMetadata:
                  customMethod1.useOtherTokenAsQuote !== false && wizardData.token0
                    ? {
                        symbol: wizardData.token0.symbol,
                        decimals: wizardData.token0.decimals
                      }
                    : customMethod1.customQuoteTokenMetadata,
                target: customMethod1.target!.trim(),
                methodSignature: cm1Signature,
                callSelector: cm1Selector,
                priceDecimals: Number(customMethod1.priceDecimals ?? 18)
              }
            : undefined,
          supraSValueOracle: wizardData.oracleType1!.type === 'supraSValue'
            ? {
                baseToken: 'token1',
                useOtherTokenAsQuote: supraSValue1.useOtherTokenAsQuote ?? true,
                customQuoteTokenAddress:
                  supraSValue1.useOtherTokenAsQuote !== false && wizardData.token0?.address
                    ? wizardData.token0.address
                    : supraSValue1.customQuoteTokenAddress?.trim(),
                customQuoteTokenMetadata:
                  supraSValue1.useOtherTokenAsQuote !== false && wizardData.token0
                    ? { symbol: wizardData.token0.symbol, decimals: wizardData.token0.decimals }
                    : supraSValue1.customQuoteTokenMetadata,
                pairId: (supraSValue1.pairId ?? '').trim()
              }
            : undefined,
          flatPriceOracle: wizardData.oracleType1!.type === 'flatPrice'
            ? (() => {
                const qPeer = resolveEffectiveOracleQuote('0').address.trim()
                const qa = ethers.isAddress(qPeer) ? ethers.getAddress(qPeer) : qPeer
                const t0a = ethers.getAddress(wizardData.token0!.address)
                const t1a = ethers.getAddress(wizardData.token1!.address)
                let quoteTok: 'token0' | 'token1' = 'token0'
                if (qa === t0a) quoteTok = 'token0'
                else if (qa === t1a) quoteTok = 'token1'
                return {
                  priceInput: normalizeFlatPriceInput(flatPrice1Input),
                  priceRawWei: parseFlatPriceRawWei(flatPrice1Input) || '0',
                  baseToken: 'token1',
                  quoteToken: quoteTok,
                  baseTokenAddress: wizardData.token1?.address,
                  quoteTokenAddress: qa,
                }
              })()
            : undefined
        }
      }

      updateOracleConfiguration(config)

      // Mark step as completed
      markStepCompleted(3)

      // Move to next step
      router.push('/wizard?step=4')

    } catch (err) {
      setError(err instanceof Error ? err.message : 'An error occurred')
    } finally {
      setLoading(false)
    }
  }

  const goToPreviousStep = () => {
    router.push('/wizard?step=2')
  }

  const getBlockExplorerUrl = (address: string) => {
    const chainId = wizardData.networkInfo?.chainId || '1'
    return getExplorerAddressUrl(chainId, address)
  }

  if (!wizardData.token0 || !wizardData.token1 || !wizardData.oracleType0 || !wizardData.oracleType1) {
    return (
      <div className="max-w-2xl mx-auto">
        <div className="text-center mb-8">
          <h1 className="text-4xl font-bold text-white mb-4">
            Step 3: Oracle Configuration
          </h1>
          <p className="text-gray-300 text-lg">
            Please complete previous steps first
          </p>
        </div>
        <div className="silo-panel p-8 mb-6">
          <p className="text-gray-400 text-center">Missing required data. Please go back to previous steps.</p>
        </div>
        <div className="flex justify-between">
          <Button type="button" variant="secondary" size="lg" onClick={goToPreviousStep}>
            <svg className="w-5 h-5" fill="none" stroke="currentColor" viewBox="0 0 24 24">
              <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M15 19l-7-7 7-7" />
            </svg>
            <span>Oracle Types</span>
          </Button>
        </div>
      </div>
    )
  }

  void peerOracleSyncNonce
  const flatPriceOracle0PeerQuote =
    wizardData.oracleType0.type === 'flatPrice' ? resolveEffectiveOracleQuote('1') : null
  const flatPriceOracle1PeerQuote =
    wizardData.oracleType1.type === 'flatPrice' ? resolveEffectiveOracleQuote('0') : null
  const flatPrice0QuoteAddressDisplay =
    flatPriceOracle0PeerQuote?.address && ethers.isAddress(flatPriceOracle0PeerQuote.address.trim())
      ? ethers.getAddress(flatPriceOracle0PeerQuote.address.trim())
      : (flatPriceOracle0PeerQuote?.address?.trim() ?? '')
  const flatPrice1QuoteAddressDisplay =
    flatPriceOracle1PeerQuote?.address && ethers.isAddress(flatPriceOracle1PeerQuote.address.trim())
      ? ethers.getAddress(flatPriceOracle1PeerQuote.address.trim())
      : (flatPriceOracle1PeerQuote?.address?.trim() ?? '')
  return (
    <div className="max-w-2xl mx-auto">
      <div className="text-center mb-8">
        <h1 className="text-4xl font-bold text-white mb-4">
          Step 3: Oracle Configuration
        </h1>
        <p className="text-gray-300 text-lg">
          Configure oracle settings for each token
        </p>
      </div>

      <form onSubmit={handleSubmit} className="space-y-6">
        {/* Token 0 Configuration */}
        <div className="silo-panel p-6">
          <h3 className="text-lg font-semibold text-white mb-4">
            {(wizardData.oracleType0.type === 'none'
              ? 'No Oracle'
              : wizardData.oracleType0.type === 'scaler'
              ? 'Scaler Oracle'
              : wizardData.oracleType0.type === 'ptLinear'
              ? 'PT-Linear'
              : wizardData.oracleType0.type === 'vault'
              ? 'Vault Oracle'
              : wizardData.oracleType0.type === 'vaultWithUnderlying'
              ? 'Vault Oracle With Underlying'
              : wizardData.oracleType0.type === 'customMethod'
              ? 'Custom Method Oracle'
              : wizardData.oracleType0.type === 'supraSValue'
              ? 'Supra s-value Oracle'
              : wizardData.oracleType0.type === 'flatPrice'
              ? 'Flat Price Oracle'
              : 'Chainlink')}{' '}
            for {wizardData.token0.symbol} ({wizardData.token0.name})
          </h3>
          <p className="text-sm text-gray-400 mb-2">
            Oracle Type:{' '}
            {wizardData.oracleType0.type === 'none'
              ? 'No Oracle'
              : wizardData.oracleType0.type === 'scaler'
              ? 'Scaler Oracle'
              : wizardData.oracleType0.type === 'ptLinear'
              ? 'PT-Linear'
              : wizardData.oracleType0.type === 'vault'
              ? 'Vault Oracle'
              : wizardData.oracleType0.type === 'vaultWithUnderlying'
              ? 'Vault Oracle With Underlying'
              : wizardData.oracleType0.type === 'customMethod'
              ? 'Custom Method Oracle'
              : wizardData.oracleType0.type === 'supraSValue'
              ? 'Supra s-value Oracle'
              : wizardData.oracleType0.type === 'flatPrice'
              ? 'Flat Price Oracle'
              : 'Chainlink'}
          </p>
          {wizardData.oracleType0.type === 'none' ? (
            <div className="silo-callout-info">
              <div className="flex items-center space-x-2 mb-2">
                <svg className="w-5 h-5 text-[var(--silo-accent)]" fill="none" stroke="currentColor" viewBox="0 0 24 24">
                  <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M13 16h-1v-4h-1m1-4h.01M21 12a9 9 0 11-18 0 9 9 0 0118 0z" />
                </svg>
                <span className="text-[var(--silo-accent)] font-medium">No Oracle Configuration Needed</span>
              </div>
              <p className="text-sm text-gray-300">
                Token value will be equal to the amount since no oracle is being used.
              </p>
            </div>
          ) : wizardData.oracleType0.type === 'ptLinear' ? (
            <div className="space-y-4">
              {ptLinearFactory ? (
                <ContractInfo
                  contractName="PTLinearOracleFactory"
                  address={ptLinearFactory.address}
                  version={ptLinearFactory.version || '…'}
                  chainId={wizardData.networkInfo?.chainId}
                  isOracle={true}
                />
              ) : ptLinearFactoryMissing ? (
                <p className="text-sm text-red-400">{ptLinearFactoryMissing}</p>
              ) : (
                <p className="text-sm text-yellow-400">Loading PTLinearOracleFactory for this chain…</p>
              )}
              <div>
                <label className="block text-sm font-medium text-gray-300 mb-2">Max yield (%)</label>
                <input
                  type="number"
                  min={0}
                  step={0.01}
                  className={wizardSansInputClass}
                  value={ptLinear0.maxYieldPercent === 0 ? '' : ptLinear0.maxYieldPercent}
                  onChange={(e) => setPTLinear0(prev => ({ ...prev, maxYieldPercent: e.target.value ? Number(e.target.value) : 0 }))}
                  placeholder="e.g. 5"
                />
              </div>
              <div className="flex items-center gap-2">
                <input
                  type="checkbox"
                  id="pt0-use-second"
                  checked={ptLinear0.useSecondTokenAsQuote}
                  onChange={(e) => {
                    const checked = e.target.checked
                    const otherAddr = wizardData.token1?.address ?? ''
                    setPTLinear0(prev => ({
                      ...prev,
                      useSecondTokenAsQuote: checked,
                      hardcodedQuoteTokenAddress: checked ? otherAddr : prev.hardcodedQuoteTokenAddress
                    }))
                    if (checked) {
                      setPT0QuoteInput(otherAddr)
                      setPT0QuoteMetadata(null)
                    }
                  }}
                  className="rounded border-gray-600"
                />
                <label htmlFor="pt0-use-second" className="text-sm text-gray-300">
                  Use second token ({wizardData.token1?.symbol}) as quote
                </label>
              </div>
              {!ptLinear0.useSecondTokenAsQuote && (
                <>
                  <div className="space-y-2 mb-4">
                    <h4 className="text-sm font-semibold silo-text-main tracking-wide">Quote token</h4>
                    <div className="flex flex-wrap gap-2">
                      <PredefinedOptionButton
                        onClick={() => {
                          const otherAddr = wizardData.token1?.address ?? ''
                          setPT0QuoteInput(otherAddr)
                          setPT0QuoteMetadata(null)
                          setPTLinear0(prev => ({ ...prev, useSecondTokenAsQuote: true, hardcodedQuoteTokenAddress: otherAddr }))
                        }}
                      >
                        <span>Other token</span>
                      </PredefinedOptionButton>
                      {usdcAddress && (
                        <PredefinedOptionButton
                          onClick={() => {
                            setPT0QuoteInput('USDC')
                            setPTLinear0(prev => ({ ...prev, useSecondTokenAsQuote: false, hardcodedQuoteTokenAddress: usdcAddress }))
                          }}
                        >
                          <span>USDC</span>
                        </PredefinedOptionButton>
                      )}
                      {virtualTokenOptions.map((virtualToken) => (
                        <PredefinedOptionButton
                          key={virtualToken.key}
                          onClick={() => {
                            setPT0QuoteInput(virtualToken.key)
                            setPTLinear0(prev => ({ ...prev, useSecondTokenAsQuote: false, hardcodedQuoteTokenAddress: virtualToken.address }))
                          }}
                        >
                          <span>{virtualToken.label}</span>
                        </PredefinedOptionButton>
                      ))}
                    </div>
                  </div>
                  <TokenAddressInput
                    value={pt0QuoteInput}
                    onChange={(value) => {
                      setPT0QuoteInput(value)
                      setPTLinear0(prev => ({ ...prev, useSecondTokenAsQuote: false }))
                    }}
                    onResolve={(address, metadata) => {
                      setPT0QuoteMetadata(metadata)
                      if (metadata && address) {
                        setPTLinear0(prev => ({ ...prev, hardcodedQuoteTokenAddress: address }))
                      } else {
                        setPTLinear0(prev => ({ ...prev, hardcodedQuoteTokenAddress: '' }))
                      }
                    }}
                    chainId={wizardData.networkInfo?.chainId}
                    label="Quote token (address or symbol)"
                    placeholder="0x… or symbol from addresses JSON"
                  />
                </>
              )}
            </div>
          ) : wizardData.oracleType0.type === 'chainlink' ? (
            <ChainlinkOracleSection
              baseTokenSymbol={wizardData.token0.symbol}
              baseTokenName={wizardData.token0.name}
              baseTokenDecimals={wizardData.token0.decimals}
              otherTokenAddress={wizardData.token1?.address}
              chainlink={chainlink0}
              setChainlink={setChainlink0}
              quoteInput={chainlink0QuoteInput}
              setQuoteInput={setChainlink0QuoteInput}
              useSecondaryAggregator={useSecondaryAggregator0}
              setUseSecondaryAggregator={setUseSecondaryAggregator0}
              virtualTokenOptions={virtualTokenOptions}
              usdcAddress={usdcAddress}
              chainlinkV3OracleFactory={chainlinkV3OracleFactory}
              networkChainId={wizardData.networkInfo?.chainId}
              idSuffix="0"
            />
          ) : wizardData.oracleType0.type === 'vault' ? (
            <VaultOracleSection
              baseTokenSymbol={wizardData.token0.symbol}
              baseTokenName={wizardData.token0.name}
              otherTokenAddress={wizardData.token1?.address}
              otherTokenSymbol={wizardData.token1?.symbol}
              vault={vault0}
              setVault={setVault0}
              quoteInput={vault0QuoteInput}
              setQuoteInput={setVault0QuoteInput}
              virtualTokenOptions={virtualTokenOptions}
              usdcAddress={usdcAddress}
              networkChainId={wizardData.networkInfo?.chainId}
              vaultFactory={erc4626OracleFactory}
              vaultFactoryMissing={vaultFactoryMissing}
              onValidationChange={setVault0Valid}
            />
          ) : wizardData.oracleType0.type === 'vaultWithUnderlying' ? (
            <VaultWithUnderlyingOracleSection
              baseTokenSymbol={wizardData.token0.symbol}
              baseTokenName={wizardData.token0.name}
              otherTokenAddress={wizardData.token1?.address}
              otherTokenSymbol={wizardData.token1?.symbol}
              vault={vaultWithUnderlying0}
              setVault={setVaultWithUnderlying0}
              quoteInput={vaultWithUnderlying0QuoteInput}
              setQuoteInput={setVaultWithUnderlying0QuoteInput}
              virtualTokenOptions={virtualTokenOptions}
              usdcAddress={usdcAddress}
              networkChainId={wizardData.networkInfo?.chainId}
              vaultFactory={erc4626OracleWithUnderlyingFactory}
              vaultFactoryMissing={vaultWithUnderlyingFactoryMissing}
              chainlinkV3OracleFactory={chainlinkV3OracleFactory}
            />
          ) : wizardData.oracleType0.type === 'customMethod' ? (
            <CustomMethodOracleSection
              baseTokenSymbol={wizardData.token0.symbol}
              baseTokenName={wizardData.token0.name}
              otherTokenAddress={wizardData.token1?.address}
              otherTokenSymbol={wizardData.token1?.symbol}
              otherTokenName={wizardData.token1?.name}
              otherTokenDecimals={wizardData.token1?.decimals}
              config={customMethod0}
              setConfig={setCustomMethod0}
              quoteInput={customMethod0QuoteInput}
              setQuoteInput={setCustomMethod0QuoteInput}
              virtualTokenOptions={virtualTokenOptions}
              usdcAddress={usdcAddress}
              networkChainId={wizardData.networkInfo?.chainId}
              customMethodFactory={customMethodFactory}
              customMethodFactoryMissing={customMethodFactoryMissing}
              customMethodImplementationAddress={customMethodImplementationAddress}
              customMethodImplementationVersion={customMethodImplementationVersion}
              customMethodImplementationError={customMethodImplementationError}
            />
          ) : wizardData.oracleType0.type === 'supraSValue' ? (
            <SupraSValueOracleSection
              baseTokenAddress={wizardData.token0.address}
              baseTokenSymbol={wizardData.token0.symbol}
              baseTokenName={wizardData.token0.name}
              otherTokenAddress={wizardData.token1?.address}
              otherTokenSymbol={wizardData.token1?.symbol}
              otherTokenName={wizardData.token1?.name}
              otherTokenDecimals={wizardData.token1?.decimals}
              config={supraSValue0}
              setConfig={setSupraSValue0}
              quoteInput={supraSValue0QuoteInput}
              setQuoteInput={setSupraSValue0QuoteInput}
              virtualTokenOptions={virtualTokenOptions}
              usdcAddress={usdcAddress}
              networkChainId={wizardData.networkInfo?.chainId}
              factory={supraSValueFactory}
              factoryMissing={supraSValueFactoryMissing}
              implementationAddress={supraSValueImplementationAddress}
              implementationVersion={supraSValueImplementationVersion}
              implementationError={supraSValueImplementationError}
            />
          ) : wizardData.oracleType0.type === 'flatPrice' ? (
            <FlatPriceOracleSection
              baseTokenSymbol={wizardData.token0.symbol}
              quoteTokenSymbol={(flatPriceOracle0PeerQuote?.symbol ?? '').trim()}
              baseTokenAddress={wizardData.token0.address}
              quoteTokenAddress={flatPrice0QuoteAddressDisplay}
              inputValue={flatPrice0Input}
              setInputValue={setFlatPrice0Input}
              factory={flatPriceFactory}
              factoryMissing={flatPriceFactoryMissing}
              implementationAddress={flatPriceImplementationAddress}
              implementationVersion={flatPriceImplementationVersion}
              implementationError={flatPriceImplementationError}
              networkChainId={wizardData.networkInfo?.chainId}
              onQuoteTokenRefresh={() => setPeerOracleSyncNonce((n) => n + 1)}
            />
          ) : (
            <div>
              {loadingOracles ? (
                <div className="silo-callout-info flex items-center space-x-2">
                  <svg className="animate-spin h-4 w-4" fill="none" viewBox="0 0 24 24">
                    <circle className="opacity-25" cx="12" cy="12" r="10" stroke="currentColor" strokeWidth="4"></circle>
                    <path className="opacity-75" fill="currentColor" d="M4 12a8 8 0 018-8V0C5.373 0 0 5.373 0 12h4zm2 5.291A7.962 7.962 0 014 12H0c0 3.042 1.135 5.824 3 7.938l3-2.647z"></path>
                  </svg>
                  <span className="silo-text-soft">Loading available scaler oracles...</span>
                </div>
              ) : availableScalers.token0.length === 0 ? (
                <div className="space-y-4">
                  <p className="text-sm font-medium silo-text-main">
                    No pre-defined scaler found for this token. The scaler will be deployed together with the market.
                  </p>
                  {oracleScalerFactory ? (
                    <>
                      <ContractInfo
                        contractName="OracleScalerFactory"
                        address={oracleScalerFactory.address}
                        version={oracleScalerFactory.version || '…'}
                        chainId={wizardData.networkInfo?.chainId}
                        isOracle={true}
                      />
                      <p className="text-xs silo-text-soft">Quote token: Token 0 ({wizardData.token0.symbol})</p>
                    </>
                  ) : oracleScalerFactoryMissing ? (
                    <p className="text-sm text-red-400">{oracleScalerFactoryMissing}</p>
                  ) : (
                    <p className="text-sm text-yellow-400">Loading OracleScalerFactory for this chain…</p>
                  )}
                </div>
              ) : (
                <div className="space-y-3">
                  <label className="block text-sm font-medium silo-text-main mb-2">
                    {/* eslint-disable-next-line react/no-unescaped-entities */}
                    Select Scaler Oracle:
                  </label>
                  {availableScalers.token0.map((oracle) => {
                    const isSelected = selectedScalers.token0?.address?.toLowerCase() === oracle.address.toLowerCase()
                    return (
                      <label
                        key={`${oracle.address}-${isSelected}`}
                        className={`flex items-start space-x-3 p-4 rounded-lg border transition-all ${
                          !oracle.valid
                            ? 'border-red-500 bg-[color-mix(in_srgb,var(--silo-danger)_18%,transparent)] cursor-not-allowed opacity-60'
                            : isSelected
                            ? 'border-[var(--silo-accent)] bg-[color-mix(in_srgb,var(--silo-accent-soft)_34%,transparent)] cursor-pointer'
                            : 'border-[var(--silo-border)] bg-[color-mix(in_srgb,var(--silo-accent-soft)_16%,transparent)] hover:border-[var(--silo-accent)]/45 hover:bg-[color-mix(in_srgb,var(--silo-accent-soft)_24%,transparent)] cursor-pointer'
                        }`}
                      >
                        <input
                          type="radio"
                          name="scaler0"
                          value={oracle.address}
                          checked={isSelected}
                          onChange={() => setSelectedScalers(prev => ({ ...prev, token0: oracle }))}
                          disabled={!oracle.valid}
                          className="mt-1 accent-[var(--silo-accent)]"
                        />
                      <div className="flex-1">
                        <div className="flex items-center justify-between mb-1">
                          <span className="font-medium silo-text-main">{oracle.name}</span>
                          <div className="flex items-center space-x-2">
                            <span className="text-sm silo-text-soft">
                              Factor:{' '}
                              <a
                                href={getBlockExplorerUrl(oracle.address)}
                                target="_blank"
                                rel="noopener noreferrer"
                                className="text-[var(--silo-accent)] hover:opacity-90"
                                onClick={(e) => e.stopPropagation()}
                              >
                                {oracle.scaleFactor}
                              </a>
                            </span>
                            {oracle.valid ? (
                              <span className="status-muted-success text-xs">✓ Valid</span>
                            ) : (
                              <span className="text-red-400 text-xs">✗ Invalid</span>
                            )}
                          </div>
                        </div>
                        <div onClick={(e) => e.stopPropagation()}>
                          <AddressDisplayShort
                            address={oracle.address}
                            chainId={wizardData.networkInfo?.chainId}
                            className="text-sm"
                            version={oracle.version ?? '—'}
                          />
                        </div>
                        {!oracle.valid && oracle.resultDecimals && (
                          <div className="mt-2 text-xs text-red-400">
                            This scaler will provide price in {Math.round(oracle.resultDecimals)} decimals, but price must be in 18 decimals.
                          </div>
                        )}
                        {oracle.valid && (
                          <div className="mt-2 text-xs status-muted-success">
                            This scaler correctly scales the token price to 18 decimals for proper market calculations.
                          </div>
                        )}
                      </div>
                    </label>
                    )
                  })}
                </div>
              )}
            </div>
          )}
        </div>

        {/* Token 1 Configuration */}
        <div className="silo-panel p-6">
          <h3 className="text-lg font-semibold text-white mb-4">
            {(wizardData.oracleType1.type === 'none'
              ? 'No Oracle'
              : wizardData.oracleType1.type === 'scaler'
              ? 'Scaler Oracle'
              : wizardData.oracleType1.type === 'ptLinear'
              ? 'PT-Linear'
              : wizardData.oracleType1.type === 'vault'
              ? 'Vault Oracle'
              : wizardData.oracleType1.type === 'vaultWithUnderlying'
              ? 'Vault Oracle With Underlying'
              : wizardData.oracleType1.type === 'customMethod'
              ? 'Custom Method Oracle'
              : wizardData.oracleType1.type === 'supraSValue'
              ? 'Supra s-value Oracle'
              : wizardData.oracleType1.type === 'flatPrice'
              ? 'Flat Price Oracle'
              : 'Chainlink')}{' '}
            for {wizardData.token1.symbol} ({wizardData.token1.name})
          </h3>
          <p className="text-sm text-gray-400 mb-2">
            Oracle Type:{' '}
            {wizardData.oracleType1.type === 'none'
              ? 'No Oracle'
              : wizardData.oracleType1.type === 'scaler'
              ? 'Scaler Oracle'
              : wizardData.oracleType1.type === 'ptLinear'
              ? 'PT-Linear'
              : wizardData.oracleType1.type === 'vault'
              ? 'Vault Oracle'
              : wizardData.oracleType1.type === 'vaultWithUnderlying'
              ? 'Vault Oracle With Underlying'
              : wizardData.oracleType1.type === 'customMethod'
              ? 'Custom Method Oracle'
              : wizardData.oracleType1.type === 'supraSValue'
              ? 'Supra s-value Oracle'
              : wizardData.oracleType1.type === 'flatPrice'
              ? 'Flat Price Oracle'
              : 'Chainlink'}
          </p>
          {wizardData.oracleType1.type === 'none' ? (
            <div className="silo-callout-info">
              <div className="flex items-center space-x-2 mb-2">
                <svg className="w-5 h-5 text-[var(--silo-accent)]" fill="none" stroke="currentColor" viewBox="0 0 24 24">
                  <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M13 16h-1v-4h-1m1-4h.01M21 12a9 9 0 11-18 0 9 9 0 0118 0z" />
                </svg>
                <span className="text-[var(--silo-accent)] font-medium">No Oracle Configuration Needed</span>
              </div>
              <p className="text-sm text-gray-300">
                Token value will be equal to the amount since no oracle is being used.
              </p>
            </div>
          ) : wizardData.oracleType1.type === 'ptLinear' ? (
            <div className="space-y-4">
              {ptLinearFactory ? (
                <ContractInfo
                  contractName="PTLinearOracleFactory"
                  address={ptLinearFactory.address}
                  version={ptLinearFactory.version || '…'}
                  chainId={wizardData.networkInfo?.chainId}
                  isOracle={true}
                />
              ) : ptLinearFactoryMissing ? (
                <p className="text-sm text-red-400">{ptLinearFactoryMissing}</p>
              ) : (
                <p className="text-sm text-yellow-400">Loading PTLinearOracleFactory for this chain…</p>
              )}
              <div>
                <label className="block text-sm font-medium text-gray-300 mb-2">Max yield (%)</label>
                <input
                  type="number"
                  min={0}
                  step={0.01}
                  className={wizardSansInputClass}
                  value={ptLinear1.maxYieldPercent === 0 ? '' : ptLinear1.maxYieldPercent}
                  onChange={(e) => setPTLinear1(prev => ({ ...prev, maxYieldPercent: e.target.value ? Number(e.target.value) : 0 }))}
                  placeholder="e.g. 5"
                />
              </div>
              <div className="flex items-center gap-2">
                <input
                  type="checkbox"
                  id="pt1-use-second"
                  checked={ptLinear1.useSecondTokenAsQuote}
                  onChange={(e) => {
                    const checked = e.target.checked
                    const otherAddr = wizardData.token0?.address ?? ''
                    setPTLinear1(prev => ({
                      ...prev,
                      useSecondTokenAsQuote: checked,
                      hardcodedQuoteTokenAddress: checked ? otherAddr : prev.hardcodedQuoteTokenAddress
                    }))
                    if (checked) {
                      setPT1QuoteInput(otherAddr)
                      setPT1QuoteMetadata(null)
                    }
                  }}
                  className="rounded border-gray-600"
                />
                <label htmlFor="pt1-use-second" className="text-sm text-gray-300">
                  Use second token ({wizardData.token0?.symbol}) as quote
                </label>
              </div>
              {!ptLinear1.useSecondTokenAsQuote && (
                <>
                  <div className="space-y-2 mb-4">
                    <h4 className="text-sm font-semibold silo-text-main tracking-wide">Quote token</h4>
                    <div className="flex flex-wrap gap-2">
                      <PredefinedOptionButton
                        onClick={() => {
                          const otherAddr = wizardData.token0?.address ?? ''
                          setPT1QuoteInput(otherAddr)
                          setPT1QuoteMetadata(null)
                          setPTLinear1(prev => ({ ...prev, useSecondTokenAsQuote: true, hardcodedQuoteTokenAddress: otherAddr }))
                        }}
                      >
                        <span>Other token</span>
                      </PredefinedOptionButton>
                      {usdcAddress && (
                        <PredefinedOptionButton
                          onClick={() => {
                            setPT1QuoteInput('USDC')
                            setPTLinear1(prev => ({ ...prev, useSecondTokenAsQuote: false, hardcodedQuoteTokenAddress: usdcAddress }))
                          }}
                        >
                          <span>USDC</span>
                        </PredefinedOptionButton>
                      )}
                      {virtualTokenOptions.map((virtualToken) => (
                        <PredefinedOptionButton
                          key={virtualToken.key}
                          onClick={() => {
                            setPT1QuoteInput(virtualToken.key)
                            setPTLinear1(prev => ({ ...prev, useSecondTokenAsQuote: false, hardcodedQuoteTokenAddress: virtualToken.address }))
                          }}
                        >
                          <span>{virtualToken.label}</span>
                        </PredefinedOptionButton>
                      ))}
                    </div>
                  </div>
                  <TokenAddressInput
                    value={pt1QuoteInput}
                    onChange={(value) => {
                      setPT1QuoteInput(value)
                      setPTLinear1(prev => ({ ...prev, useSecondTokenAsQuote: false }))
                    }}
                    onResolve={(address, metadata) => {
                      setPT1QuoteMetadata(metadata)
                      if (metadata && address) {
                        setPTLinear1(prev => ({ ...prev, hardcodedQuoteTokenAddress: address }))
                      } else {
                        setPTLinear1(prev => ({ ...prev, hardcodedQuoteTokenAddress: '' }))
                      }
                    }}
                    chainId={wizardData.networkInfo?.chainId}
                    label="Quote token (address or symbol)"
                    placeholder="0x… or symbol from addresses JSON"
                  />
                </>
              )}
            </div>
          ) : wizardData.oracleType1.type === 'chainlink' ? (
            <ChainlinkOracleSection
              baseTokenSymbol={wizardData.token1.symbol}
              baseTokenName={wizardData.token1.name}
              baseTokenDecimals={wizardData.token1.decimals}
              otherTokenAddress={wizardData.token0?.address}
              chainlink={chainlink1}
              setChainlink={setChainlink1}
              quoteInput={chainlink1QuoteInput}
              setQuoteInput={setChainlink1QuoteInput}
              useSecondaryAggregator={useSecondaryAggregator1}
              setUseSecondaryAggregator={setUseSecondaryAggregator1}
              virtualTokenOptions={virtualTokenOptions}
              usdcAddress={usdcAddress}
              chainlinkV3OracleFactory={chainlinkV3OracleFactory}
              networkChainId={wizardData.networkInfo?.chainId}
              idSuffix="1"
            />
          ) : wizardData.oracleType1.type === 'vault' ? (
            <VaultOracleSection
              baseTokenSymbol={wizardData.token1.symbol}
              baseTokenName={wizardData.token1.name}
              otherTokenAddress={wizardData.token0?.address}
              otherTokenSymbol={wizardData.token0?.symbol}
              vault={vault1}
              setVault={setVault1}
              quoteInput={vault1QuoteInput}
              setQuoteInput={setVault1QuoteInput}
              virtualTokenOptions={virtualTokenOptions}
              usdcAddress={usdcAddress}
              networkChainId={wizardData.networkInfo?.chainId}
              vaultFactory={erc4626OracleFactory}
              vaultFactoryMissing={vaultFactoryMissing}
              onValidationChange={setVault1Valid}
            />
          ) : wizardData.oracleType1.type === 'vaultWithUnderlying' ? (
            <VaultWithUnderlyingOracleSection
              baseTokenSymbol={wizardData.token1.symbol}
              baseTokenName={wizardData.token1.name}
              otherTokenAddress={wizardData.token0?.address}
              otherTokenSymbol={wizardData.token0?.symbol}
              vault={vaultWithUnderlying1}
              setVault={setVaultWithUnderlying1}
              quoteInput={vaultWithUnderlying1QuoteInput}
              setQuoteInput={setVaultWithUnderlying1QuoteInput}
              virtualTokenOptions={virtualTokenOptions}
              usdcAddress={usdcAddress}
              networkChainId={wizardData.networkInfo?.chainId}
              vaultFactory={erc4626OracleWithUnderlyingFactory}
              vaultFactoryMissing={vaultWithUnderlyingFactoryMissing}
              chainlinkV3OracleFactory={chainlinkV3OracleFactory}
            />
          ) : wizardData.oracleType1.type === 'customMethod' ? (
            <CustomMethodOracleSection
              baseTokenSymbol={wizardData.token1.symbol}
              baseTokenName={wizardData.token1.name}
              otherTokenAddress={wizardData.token0?.address}
              otherTokenSymbol={wizardData.token0?.symbol}
              otherTokenName={wizardData.token0?.name}
              otherTokenDecimals={wizardData.token0?.decimals}
              config={customMethod1}
              setConfig={setCustomMethod1}
              quoteInput={customMethod1QuoteInput}
              setQuoteInput={setCustomMethod1QuoteInput}
              virtualTokenOptions={virtualTokenOptions}
              usdcAddress={usdcAddress}
              networkChainId={wizardData.networkInfo?.chainId}
              customMethodFactory={customMethodFactory}
              customMethodFactoryMissing={customMethodFactoryMissing}
              customMethodImplementationAddress={customMethodImplementationAddress}
              customMethodImplementationVersion={customMethodImplementationVersion}
              customMethodImplementationError={customMethodImplementationError}
            />
          ) : wizardData.oracleType1.type === 'supraSValue' ? (
            <SupraSValueOracleSection
              baseTokenAddress={wizardData.token1.address}
              baseTokenSymbol={wizardData.token1.symbol}
              baseTokenName={wizardData.token1.name}
              otherTokenAddress={wizardData.token0?.address}
              otherTokenSymbol={wizardData.token0?.symbol}
              otherTokenName={wizardData.token0?.name}
              otherTokenDecimals={wizardData.token0?.decimals}
              config={supraSValue1}
              setConfig={setSupraSValue1}
              quoteInput={supraSValue1QuoteInput}
              setQuoteInput={setSupraSValue1QuoteInput}
              virtualTokenOptions={virtualTokenOptions}
              usdcAddress={usdcAddress}
              networkChainId={wizardData.networkInfo?.chainId}
              factory={supraSValueFactory}
              factoryMissing={supraSValueFactoryMissing}
              implementationAddress={supraSValueImplementationAddress}
              implementationVersion={supraSValueImplementationVersion}
              implementationError={supraSValueImplementationError}
            />
          ) : wizardData.oracleType1.type === 'flatPrice' ? (
            <FlatPriceOracleSection
              baseTokenSymbol={wizardData.token1.symbol}
              quoteTokenSymbol={(flatPriceOracle1PeerQuote?.symbol ?? '').trim()}
              baseTokenAddress={wizardData.token1.address}
              quoteTokenAddress={flatPrice1QuoteAddressDisplay}
              inputValue={flatPrice1Input}
              setInputValue={setFlatPrice1Input}
              factory={flatPriceFactory}
              factoryMissing={flatPriceFactoryMissing}
              implementationAddress={flatPriceImplementationAddress}
              implementationVersion={flatPriceImplementationVersion}
              implementationError={flatPriceImplementationError}
              networkChainId={wizardData.networkInfo?.chainId}
              onQuoteTokenRefresh={() => setPeerOracleSyncNonce((n) => n + 1)}
            />
          ) : (
            <div>
              {loadingOracles ? (
                <div className="silo-callout-info flex items-center space-x-2">
                  <svg className="animate-spin h-4 w-4" fill="none" viewBox="0 0 24 24">
                    <circle className="opacity-25" cx="12" cy="12" r="10" stroke="currentColor" strokeWidth="4"></circle>
                    <path className="opacity-75" fill="currentColor" d="M4 12a8 8 0 018-8V0C5.373 0 0 5.373 0 12h4zm2 5.291A7.962 7.962 0 014 12H0c0 3.042 1.135 5.824 3 7.938l3-2.647z"></path>
                  </svg>
                  <span className="silo-text-soft">Loading available scaler oracles...</span>
                </div>
              ) : availableScalers.token1.length === 0 ? (
                <div className="space-y-4">
                  <p className="text-sm font-medium silo-text-main">
                    No pre-defined scaler found for this token. The scaler will be deployed together with the market.
                  </p>
                  {oracleScalerFactory ? (
                    <>
                      <ContractInfo
                        contractName="OracleScalerFactory"
                        address={oracleScalerFactory.address}
                        version={oracleScalerFactory.version || '…'}
                        chainId={wizardData.networkInfo?.chainId}
                        isOracle={true}
                      />
                      <p className="text-xs silo-text-soft">Quote token: Token 1 ({wizardData.token1.symbol})</p>
                    </>
                  ) : oracleScalerFactoryMissing ? (
                    <p className="text-sm text-red-400">{oracleScalerFactoryMissing}</p>
                  ) : (
                    <p className="text-sm text-yellow-400">Loading OracleScalerFactory for this chain…</p>
                  )}
                </div>
              ) : (
                <div className="space-y-3">
                  <label className="block text-sm font-medium silo-text-main mb-2">
                    {/* eslint-disable-next-line react/no-unescaped-entities */}
                    Select Scaler Oracle:
                  </label>
                  {availableScalers.token1.map((oracle) => {
                    const isSelected = selectedScalers.token1?.address?.toLowerCase() === oracle.address.toLowerCase()
                    return (
                      <label
                        key={`${oracle.address}-${isSelected}`}
                        className={`flex items-start space-x-3 p-4 rounded-lg border transition-all ${
                          !oracle.valid
                            ? 'border-red-500 bg-[color-mix(in_srgb,var(--silo-danger)_18%,transparent)] cursor-not-allowed opacity-60'
                            : isSelected
                            ? 'border-[var(--silo-accent)] bg-[color-mix(in_srgb,var(--silo-accent-soft)_34%,transparent)] cursor-pointer'
                            : 'border-[var(--silo-border)] bg-[color-mix(in_srgb,var(--silo-accent-soft)_16%,transparent)] hover:border-[var(--silo-accent)]/45 hover:bg-[color-mix(in_srgb,var(--silo-accent-soft)_24%,transparent)] cursor-pointer'
                        }`}
                      >
                        <input
                          type="radio"
                          name="scaler1"
                          value={oracle.address}
                          checked={isSelected}
                          onChange={() => setSelectedScalers(prev => ({ ...prev, token1: oracle }))}
                          disabled={!oracle.valid}
                          className="mt-1 accent-[var(--silo-accent)]"
                        />
                      <div className="flex-1">
                        <div className="flex items-center justify-between mb-1">
                          <span className="font-medium silo-text-main">{oracle.name}</span>
                          <div className="flex items-center space-x-2">
                            <span className="text-sm silo-text-soft">
                              Factor:{' '}
                              <a
                                href={getBlockExplorerUrl(oracle.address)}
                                target="_blank"
                                rel="noopener noreferrer"
                                className="text-[var(--silo-accent)] hover:opacity-90"
                                onClick={(e) => e.stopPropagation()}
                              >
                                {oracle.scaleFactor}
                              </a>
                            </span>
                            {oracle.valid ? (
                              <span className="status-muted-success text-xs">✓ Valid</span>
                            ) : (
                              <span className="text-red-400 text-xs">✗ Invalid</span>
                            )}
                          </div>
                        </div>
                        <div onClick={(e) => e.stopPropagation()}>
                          <AddressDisplayShort
                            address={oracle.address}
                            chainId={wizardData.networkInfo?.chainId}
                            className="text-sm"
                            version={oracle.version ?? '—'}
                          />
                        </div>
                        {!oracle.valid && oracle.resultDecimals && (
                          <div className="mt-2 text-xs text-red-400">
                            This scaler will provide price in {Math.round(oracle.resultDecimals)} decimals, but price must be in 18 decimals.
                          </div>
                        )}
                        {oracle.valid && (
                          <div className="mt-2 text-xs status-muted-success">
                            This scaler correctly scales the token price to 18 decimals for proper market calculations.
                          </div>
                        )}
                      </div>
                    </label>
                    )
                  })}
                </div>
              )}
            </div>
          )}
        </div>

        {error && (
          <div className="bg-red-900/50 border border-red-500 rounded-lg p-4">
            <p className="text-red-400 font-medium mb-2">Please fix the following:</p>
            <ul className="list-disc list-inside text-red-400 text-sm space-y-1">
              {error.split('\n').map((err, i) => (
                <li key={i}>{err}</li>
              ))}
            </ul>
          </div>
        )}


        <div className="flex justify-between">
          <Button type="button" variant="secondary" size="lg" onClick={goToPreviousStep}>
            <svg className="w-5 h-5" fill="none" stroke="currentColor" viewBox="0 0 24 24">
              <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M15 19l-7-7 7-7" />
            </svg>
            <span>Oracle Types</span>
          </Button>
          <Button type="submit" variant="primary" size="lg" disabled={loading}>
            {loading ? (
              <>
                <svg className="animate-spin h-5 w-5" fill="none" viewBox="0 0 24 24">
                  <circle className="opacity-25" cx="12" cy="12" r="10" stroke="currentColor" strokeWidth="4"></circle>
                  <path className="opacity-75" fill="currentColor" d="M4 12a8 8 0 018-8V0C5.373 0 0 5.373 0 12h4zm2 5.291A7.962 7.962 0 014 12H0c0 3.042 1.135 5.824 3 7.938l3-2.647z"></path>
                </svg>
                <span>Processing...</span>
              </>
            ) : (
              <>
                <span>Manageable Oracle</span>
                <svg className="w-5 h-5" fill="none" stroke="currentColor" viewBox="0 0 24 24">
                  <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M9 5l7 7-7 7" />
                </svg>
              </>
            )}
          </Button>
        </div>
      </form>
    </div>
  )
}
