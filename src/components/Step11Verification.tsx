'use client'

import React, { useState, useEffect, useCallback, useRef } from 'react'
import { useRouter, useSearchParams } from 'next/navigation'
import { ethers } from 'ethers'
import { useWizard } from '@/contexts/WizardContext'
import { parseDeployTxReceipt } from '@/utils/parseDeployTxEvents'
import { fetchMarketConfig, MarketConfig, formatAddress, formatQuotePriceAs18Decimals } from '@/utils/fetchMarketConfig'
import { resolveAddressToSiloConfig, resolveSiloIdToSiloConfig } from '@/utils/resolveAddressToSiloConfig'
import MarketConfigTree from '@/components/MarketConfigTree'
import CopyButton from '@/components/CopyButton'
import ContractInfo from '@/components/ContractInfo'
import { VersionStatus } from '@/components/VersionStatus'
import { fetchSiloLensVersionsWithCache, isUsableContractVersion } from '@/utils/siloLensVersions'
import { verifySiloAddresses } from '@/utils/verification/siloAddressVerification'
import { verifySiloImplementation } from '@/utils/verification/siloImplementationVerification'
import {
  fetchFactoryDeployFromBlock,
  fetchSiloImplementationFromNewSilo,
  implementationFromDeployReceipt
} from '@/utils/verification/fetchSiloImplementationFromNewSilo'
import { verifyAddressInJson } from '@/utils/verification/addressInJsonVerification'
import { detectSiloConfigNetwork } from '@/utils/verification/siloConfigNetworkDetection'
import { displayNumberToBigint } from '@/utils/verification/normalization'
import { getChainName, getExplorerBaseUrl, getNetworkDisplayName, isChainSupported } from '@/utils/networks'
import { resolveAddressToName } from '@/utils/symbolToAddress'
import { buildSiloDeploymentKey } from '@/utils/siloDeploymentsJson'
import { extractHexAddressLike } from '@/utils/addressFromInput'
import { fetchHookGaugeInfo, fetchIrmDisplayAux, type HookGaugeInfo } from '@/utils/fetchVerificationAux'
import { buildMarketCompareMap } from '@/utils/marketCompareMap'
import Image from 'next/image'
import prWorkflowImage from '@/data/pr.png'
import Button from '@/components/Button'
import { wizardMonoInputClass, wizardSansInputClass } from '@/constants/formStyles'

function parseChainQueryParam(chainParam: string | null): { chainId: number | null; error: string | null } {
  if (!chainParam) {
    return { chainId: null, error: null }
  }

  const trimmed = chainParam.trim()
  if (trimmed === '') {
    return { chainId: null, error: null }
  }

  const isHex = /^0x[0-9a-fA-F]+$/.test(trimmed)
  const isDecimal = /^[0-9]+$/.test(trimmed)
  if (!isHex && !isDecimal) {
    return {
      chainId: null,
      error: `Invalid "chain" query parameter: "${trimmed}". Expected decimal or 0x-prefixed chain ID.`
    }
  }

  const parsed = Number.parseInt(trimmed, isHex ? 16 : 10)
  if (!Number.isFinite(parsed) || parsed <= 0) {
    return {
      chainId: null,
      error: `Invalid "chain" query parameter: "${trimmed}".`
    }
  }

  return { chainId: parsed, error: null }
}

export default function Step11Verification() {
  const router = useRouter()
  const searchParams = useSearchParams()
  const { wizardData, setVerificationFromWizard } = useWizard()
  const isMountedRef = useRef(true)
  const lastAutoVerifyKeyRef = useRef<string | null>(null)
  const [input, setInput] = useState<string>('')
  const [txHash, setTxHash] = useState<string | null>(null)
  const [config, setConfig] = useState<MarketConfig | null>(null)
  const [loading, setLoading] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [showForm, setShowForm] = useState(false)
  const [siloFactory, setSiloFactory] = useState<{ address: string; version: string } | null>(null)
  const [siloLensAddress, setSiloLensAddress] = useState<string>('')
  const [detectedChainId, setDetectedChainId] = useState<string>('')
  const [effectiveChainId, setEffectiveChainId] = useState<string>('')
  const [siloVerification, setSiloVerification] = useState<{ silo0: boolean | null; silo1: boolean | null; error: string | null }>({
    silo0: null,
    silo1: null,
    error: null
  })
  const [implementationFromEvent, setImplementationFromEvent] = useState<string | null>(null)
  const [implementationFromRepo, setImplementationFromRepo] = useState<{ address: string; version: string; description?: string } | null>(null)
  const [implementationVerified, setImplementationVerified] = useState<boolean | null>(null)
  const [implementationLookupFailed, setImplementationLookupFailed] = useState(false)
  const [implementationLookupPending, setImplementationLookupPending] = useState(false)
  const [deploymentTxInput, setDeploymentTxInput] = useState('')
  const [deploymentTxError, setDeploymentTxError] = useState<string | null>(null)
  const [deploymentTxLoading, setDeploymentTxLoading] = useState(false)
  const implementationLookupIdRef = useRef(0)
  const [hookOwnerVerification, setHookOwnerVerification] = useState<{ onChainOwner: string | null; wizardOwner: string | null; isInAddressesJson: boolean | null }>({
    onChainOwner: null,
    wizardOwner: null,
    isInAddressesJson: null
  })
  const [irmOwnerVerification, setIrmOwnerVerification] = useState<{ onChainOwner: string | null; wizardOwner: string | null; isInAddressesJson: boolean | null }>({
    onChainOwner: null,
    wizardOwner: null,
    isInAddressesJson: null
  })
  const [oracleOwnerVerification, setOracleOwnerVerification] = useState<{
    silo0: { onChainOwner: string | null; wizardOwner: string | null; isInAddressesJson: boolean | null } | null
    silo1: { onChainOwner: string | null; wizardOwner: string | null; isInAddressesJson: boolean | null } | null
  }>({ silo0: null, silo1: null })
  const [tokenVerification, setTokenVerification] = useState<{ 
    token0: { onChainToken: string | null; wizardToken: string | null } | null
    token1: { onChainToken: string | null; wizardToken: string | null } | null
  }>({
    token0: null,
    token1: null
  })
  const [numericValueVerification, setNumericValueVerification] = useState<{
    silo0: {
      maxLtv: bigint | null
      lt: bigint | null
      liquidationTargetLtv: bigint | null
      liquidationFee: bigint | null
      flashloanFee: bigint | null
    } | null
    silo1: {
      maxLtv: bigint | null
      lt: bigint | null
      liquidationTargetLtv: bigint | null
      liquidationFee: bigint | null
      flashloanFee: bigint | null
    } | null
  }>({
    silo0: null,
    silo1: null
  })
  // Address in JSON verification - always performed regardless of wizard data
  const [addressInJsonVerification, setAddressInJsonVerification] = useState<Map<string, boolean>>(new Map())
  const [addressVersions, setAddressVersions] = useState<Map<string, string>>(new Map())
  const [hookGaugeInfo, setHookGaugeInfo] = useState<HookGaugeInfo>(null)
  const [irmConfigNames, setIrmConfigNames] = useState<{ silo0: string | null; silo1: string | null }>({
    silo0: null,
    silo1: null
  })
  const [pendingIrmInfo, setPendingIrmInfo] = useState<{
    silo0: { name: string | null; activateAt: number | null } | null
    silo1: { name: string | null; activateAt: number | null } | null
  }>({ silo0: null, silo1: null })
  const [irmConfigHistory, setIrmConfigHistory] = useState<{
    silo0: string[] | null
    silo1: string[] | null
  }>({ silo0: null, silo1: null })
  const [compareInput, setCompareInput] = useState('')
  const [compareLoading, setCompareLoading] = useState(false)
  const [compareError, setCompareError] = useState<string | null>(null)
  const [compareConfig, setCompareConfig] = useState<MarketConfig | null>(null)
  const [compareHookGaugeInfo, setCompareHookGaugeInfo] = useState<HookGaugeInfo>(null)
  const [compareIrmConfigNames, setCompareIrmConfigNames] = useState<{ silo0: string | null; silo1: string | null }>({
    silo0: null,
    silo1: null
  })
  const [comparePendingIrmInfo, setComparePendingIrmInfo] = useState<{
    silo0: { name: string | null; activateAt: number | null } | null
    silo1: { name: string | null; activateAt: number | null } | null
  }>({ silo0: null, silo1: null })
  const [compareIrmConfigHistory, setCompareIrmConfigHistory] = useState<{
    silo0: string[] | null
    silo1: string[] | null
  }>({ silo0: null, silo1: null })
  const [showPriceSourcesModal, setShowPriceSourcesModal] = useState(false)
  const [priceSourcesInput, setPriceSourcesInput] = useState('')
  const [priceSourcesError, setPriceSourcesError] = useState<string | null>(null)
  const [wrongAddressVersion, setWrongAddressVersion] = useState<string | null>(null)
  const [networkSwitchToast, setNetworkSwitchToast] = useState<string | null>(null)
  const [isOpenPrSectionVisible, setIsOpenPrSectionVisible] = useState(false)
  const networkSwitchToastTimeoutRef = useRef<ReturnType<typeof setTimeout> | null>(null)
  const chainParamRaw = searchParams.get('chain')
  const parsedChainParam = React.useMemo(
    () => parseChainQueryParam(chainParamRaw),
    [chainParamRaw]
  )
  const chainId = effectiveChainId || detectedChainId || wizardData.networkInfo?.chainId || ''
  const explorerUrl = chainId ? getExplorerBaseUrl(chainId) : 'https://etherscan.io'
  const updateVerificationUrl = useCallback(
    (
      params: {
        txHash?: string
        siloConfigAddress?: string
        siloAddress?: string
        chainId?: number | string | null
      },
      options?: { preserveChain?: boolean }
    ) => {
      const query = new URLSearchParams(searchParams.toString())
      query.set('step', 'verification')
      const hasIdentityParam =
        typeof params.txHash !== 'undefined' ||
        typeof params.siloAddress !== 'undefined' ||
        typeof params.siloConfigAddress !== 'undefined'
      if (params.txHash) {
        query.set('tx', params.txHash)
        query.delete('silo')
        query.delete('address')
        query.delete('contract')
      } else if (params.siloAddress) {
        query.set('silo', params.siloAddress)
        query.delete('tx')
        query.delete('address')
        query.delete('contract')
      } else if (params.siloConfigAddress) {
        query.set('address', params.siloConfigAddress)
        query.delete('tx')
        query.delete('silo')
        query.delete('contract')
      } else if (hasIdentityParam) {
        query.delete('tx')
        query.delete('silo')
        query.delete('address')
        query.delete('contract')
      }
      if (params.chainId != null) {
        query.set('chain', String(params.chainId))
      } else if (options?.preserveChain !== false) {
        const fallbackChainId = effectiveChainId || detectedChainId || wizardData.networkInfo?.chainId || chainParamRaw
        if (fallbackChainId) {
          query.set('chain', String(fallbackChainId))
        }
      }
      const nextQuery = query.toString()
      if (nextQuery === searchParams.toString()) {
        return
      }
      router.replace(`/wizard?${nextQuery}`, { scroll: false })
    },
    [router, searchParams, effectiveChainId, detectedChainId, wizardData.networkInfo?.chainId, chainParamRaw]
  )

  const showNetworkSwitchToast = useCallback((targetChainId: number) => {
    if (networkSwitchToastTimeoutRef.current) {
      clearTimeout(networkSwitchToastTimeoutRef.current)
    }
    setNetworkSwitchToast(`Switched network to ${getNetworkDisplayName(targetChainId)}.`)
    networkSwitchToastTimeoutRef.current = setTimeout(() => {
      setNetworkSwitchToast(null)
      networkSwitchToastTimeoutRef.current = null
    }, 3000)
  }, [])

  // Avoid updating URL/state after user left verification (e.g. Reset → Landing → Create new market)
  useEffect(() => {
    isMountedRef.current = true
    return () => {
      isMountedRef.current = false
      if (networkSwitchToastTimeoutRef.current) {
        clearTimeout(networkSwitchToastTimeoutRef.current)
      }
    }
  }, [])

  useEffect(() => {
    if (!effectiveChainId && wizardData.networkInfo?.chainId) {
      setEffectiveChainId(wizardData.networkInfo.chainId)
    }
  }, [effectiveChainId, wizardData.networkInfo?.chainId])

  useEffect(() => {
    if (parsedChainParam.chainId != null) {
      setEffectiveChainId(String(parsedChainParam.chainId))
    }
  }, [parsedChainParam.chainId])

  // Fetch Silo Factory address and version
  // Always fetch - this is independent verification that doesn't require wizard data
  useEffect(() => {
    if (!chainId || !config) return

    const fetchSiloFactory = async () => {
      const chainName = getChainName(chainId)
      const factoryContractName = 'SiloFactory.sol'
      
      try {
        // Fetch Silo Factory address
        const response = await fetch(
          `https://raw.githubusercontent.com/silo-finance/silo-contracts-v2/master/silo-core/deployments/${chainName}/${factoryContractName}.json`
        )
        if (response.ok) {
          const data = await response.json()
          const address = data.address || ''
          if (address && ethers.isAddress(address)) {
            setSiloFactory(prev => {
              if (prev && prev.address.toLowerCase() === address.toLowerCase()) {
                return prev
              }
              return { address, version: '—' }
            })
          }
        }
      } catch (err) {
        console.warn('Failed to fetch Silo Factory:', err)
      }

      // Fetch SiloLens address
      try {
        const lensResponse = await fetch(
          `https://raw.githubusercontent.com/silo-finance/silo-contracts-v2/master/silo-core/deployments/${chainName}/SiloLens.sol.json`
        )
        if (lensResponse.ok) {
          const lensData = await lensResponse.json()
          const lensAddr = lensData.address || ''
          if (lensAddr && ethers.isAddress(lensAddr)) {
            setSiloLensAddress(lensAddr)
          } else {
            setSiloLensAddress('')
          }
        } else {
          // Missing deployment file is non-fatal (e.g. chain not deployed yet).
          setSiloLensAddress('')
        }
      } catch (err) {
        // Network errors must not block other verification logic.
        console.warn('Failed to fetch SiloLens (non-fatal):', err)
        setSiloLensAddress('')
      }
    }

    fetchSiloFactory()
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [chainId, config])

  // Compare NewSilo implementation (from the deploy tx / factory event) to the official repo list.
  useEffect(() => {
    if (!chainId || !implementationFromEvent) {
      setImplementationFromRepo(null)
      setImplementationVerified(null)
      return
    }

    let cancelled = false
    const rememberImplementation = (
      address: string,
      verified: boolean,
      description?: string
    ) => {
      if (cancelled) return
      setImplementationVerified(verified)
      // The version read can finish before this JSON lookup. Do not clear it.
      setImplementationFromRepo(prev => {
        const sameAddress = !!prev?.address &&
          ethers.getAddress(prev.address) === ethers.getAddress(address)
        const version = sameAddress && isUsableContractVersion(prev?.version) ? prev.version : ''
        return { address, version, description }
      })
    }

    const fetchImplementation = async () => {
      const chainName = getChainName(chainId)
      
      try {
        const response = await fetch(
          `https://raw.githubusercontent.com/silo-finance/silo-contracts-v2/master/silo-core/deploy/silo/_siloImplementations.json`
        )
        if (cancelled) return
        if (response.ok) {
          const data = await response.json()
          const chainImplementations = data[chainName] || []
          
          // Find matching implementation address
          const normalizedEventAddress = ethers.getAddress(implementationFromEvent).toLowerCase()
          const matchingImpl = chainImplementations.find((impl: { implementation: string }) => 
            ethers.getAddress(impl.implementation).toLowerCase() === normalizedEventAddress
          )
          
          if (matchingImpl) {
            const repoAddress = matchingImpl.implementation
            
            // Use centralized verification function
            // implementationFromEvent: Implementation address from NewSilo event (on-chain)
            // repoAddress: Implementation address from repository JSON file
            const verified = verifySiloImplementation(implementationFromEvent, repoAddress)
            rememberImplementation(repoAddress, verified, matchingImpl.description)
          } else {
            // If not found in repo, still show the event address but mark as not verified
            // Use centralized verification function (will return false since repoAddress is null)
            const verified = verifySiloImplementation(implementationFromEvent, null)
            rememberImplementation(implementationFromEvent, verified)
          }
        } else {
          rememberImplementation(implementationFromEvent, false)
        }
      } catch (err) {
        console.warn('Failed to fetch Silo Implementation:', err)
        rememberImplementation(implementationFromEvent, false)
      }
    }

    fetchImplementation()
    return () => {
      cancelled = true
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [chainId, implementationFromEvent])

  // Fetch Silo Factory + verified implementation versions via one bulk Silo Lens getVersions call.
  useEffect(() => {
    if (!siloLensAddress || !chainId) return
    if (typeof window === 'undefined' || !window.ethereum) return

    const factoryAddress = siloFactory?.address
    const implementationAddress = implementationFromRepo?.address || implementationFromEvent || undefined

    const addresses = [factoryAddress, implementationAddress].filter(
      (value): value is string => !!value
    )
    if (addresses.length === 0) return

    let cancelled = false
    const fetchVersions = async () => {
      const ethereum = window.ethereum
      if (!ethereum) return
      const provider = new ethers.BrowserProvider(ethereum)

      for (let attempt = 1; attempt <= 3; attempt++) {
        if (cancelled) return
        try {
          const versionsByAddress = await fetchSiloLensVersionsWithCache({
            provider,
            lensAddress: siloLensAddress,
            chainId,
            addresses
          })
          if (cancelled) return

          const getVersion = (address?: string) =>
            address ? versionsByAddress.get(address.toLowerCase()) ?? '' : ''

          const factoryVersion = factoryAddress ? getVersion(factoryAddress) : ''
          const implementationVersion = implementationAddress ? getVersion(implementationAddress) : ''

          if (factoryAddress && isUsableContractVersion(factoryVersion)) {
            setSiloFactory(prev => (prev ? { ...prev, version: factoryVersion } : null))
          }

          if (implementationAddress && isUsableContractVersion(implementationVersion)) {
            setImplementationFromRepo(prev => ({
              address: prev?.address ?? implementationAddress,
              version: implementationVersion,
              description: prev?.description
            }))
          }

          const needsFactoryRetry = !!factoryAddress && !isUsableContractVersion(factoryVersion)
          const needsImplementationRetry = !!implementationAddress && !isUsableContractVersion(implementationVersion)

          if (!needsFactoryRetry && !needsImplementationRetry) return
        } catch (err) {
          if (attempt === 3) {
            console.warn('Failed to fetch Silo Factory/Implementation versions:', err)
          }
        }

        if (attempt < 3) {
          await new Promise(resolve => setTimeout(resolve, 800 * attempt))
        }
      }

      if (cancelled) return
      if (factoryAddress) {
        setSiloFactory(prev => (
          prev && !isUsableContractVersion(prev.version) ? { ...prev, version: '—' } : prev
        ))
      }
      if (implementationAddress) {
        setImplementationFromRepo(prev => (
          prev && !isUsableContractVersion(prev.version) ? { ...prev, version: '—' } : prev
        ))
      }
    }

    fetchVersions()
    return () => {
      cancelled = true
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [
    implementationFromEvent,
    implementationFromRepo?.address,
    siloFactory?.address,
    siloLensAddress,
    chainId
  ])

  // Verify silo addresses using Silo Factory isSilo method
  // Always run verification - this is independent verification that doesn't require wizard data
  useEffect(() => {
    if (!siloFactory?.address || !config || typeof window === 'undefined' || !window.ethereum) {
      return
    }

    const verifySilos = async () => {
      try {
        const ethereum = window.ethereum
        if (!ethereum) return
        const provider = new ethers.BrowserProvider(ethereum)

        // Use centralized verification function from src/utils/verification/siloAddressVerification.ts
        // config.silo0.silo: Silo address from on-chain config
        // config.silo1.silo: Silo address from on-chain config
        // siloFactory.address: Silo Factory contract address (from repository deployment JSON)
        // provider: Ethers.js provider for making on-chain contract calls
        const [silo0Verified, silo1Verified] = await verifySiloAddresses(
          [config.silo0.silo, config.silo1.silo],
          siloFactory.address,
          provider
        )

        setSiloVerification({
          silo0: silo0Verified ?? false,
          silo1: silo1Verified ?? false,
          error: null
        })
      } catch (err) {
        console.error('Failed to verify silo addresses:', err)
        setSiloVerification({
          silo0: null,
          silo1: null,
          error: err instanceof Error ? err.message : 'Failed to verify silo addresses'
        })
      }
    }

    verifySilos()
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [siloFactory?.address, config])

  // Fetch versions for all addresses displayed in market configuration tree.
  // Keep existing behavior where addresses with known versions keep their own value.
  useEffect(() => {
    if (!config || !siloLensAddress || !chainId) {
      setAddressVersions(new Map())
      return
    }
    if (typeof window === 'undefined' || !window.ethereum) return

    const fetchTreeAddressVersions = async () => {
      try {
        const ethereum = window.ethereum
        if (!ethereum) return

        const provider = new ethers.BrowserProvider(ethereum)

        const addresses = new Set<string>()
        const addAddress = (value?: string | null) => {
          if (!value || !ethers.isAddress(value) || value === ethers.ZeroAddress) return
          addresses.add(ethers.getAddress(value).toLowerCase())
        }

        const collectConfigAddresses = (cfg: MarketConfig) => {
          addAddress(cfg.siloConfig)
          addAddress(cfg.silo0.silo)
          addAddress(cfg.silo1.silo)
          addAddress(cfg.silo0.token)
          addAddress(cfg.silo1.token)
          addAddress(cfg.silo0.protectedShareToken)
          addAddress(cfg.silo0.collateralShareToken)
          addAddress(cfg.silo0.debtShareToken)
          addAddress(cfg.silo1.protectedShareToken)
          addAddress(cfg.silo1.collateralShareToken)
          addAddress(cfg.silo1.debtShareToken)
          addAddress(cfg.silo0.hookReceiver)
          addAddress(cfg.silo1.hookReceiver)
          addAddress(cfg.silo0.solvencyOracle.address)
          addAddress(cfg.silo0.maxLtvOracle.address)
          addAddress(cfg.silo1.solvencyOracle.address)
          addAddress(cfg.silo1.maxLtvOracle.address)
          addAddress(cfg.silo0.interestRateModel.address)
          addAddress(cfg.silo1.interestRateModel.address)
          addAddress(cfg.silo0.factory)
          addAddress(cfg.silo1.factory)
          addAddress(cfg.silo0.hookReceiverOwner)
          addAddress(cfg.silo1.hookReceiverOwner)
          addAddress(cfg.silo0.interestRateModel.owner)
          addAddress(cfg.silo1.interestRateModel.owner)
        }

        collectConfigAddresses(config)
        if (compareConfig) collectConfigAddresses(compareConfig)

        const versionsByAddress = await fetchSiloLensVersionsWithCache({
          provider,
          lensAddress: siloLensAddress,
          chainId,
          addresses: Array.from(addresses)
        })

        const versions = new Map<string, string>()
        versionsByAddress.forEach((version, address) => {
          if (version !== '') versions.set(address, version)
        })

        setAddressVersions(versions)
      } catch (err) {
        console.warn('Failed to fetch tree address versions:', err)
      }
    }

    fetchTreeAddressVersions()
  }, [config, compareConfig, siloLensAddress, chainId])

  // If factory version was fetched through the general addressVersions flow, sync it to the top SiloFactory card.
  useEffect(() => {
    if (!siloFactory?.address) return
    const versionFromMap = addressVersions.get(siloFactory.address.toLowerCase())
    if (!versionFromMap || versionFromMap === '') return
    setSiloFactory(prev => (prev ? { ...prev, version: versionFromMap } : null))
  }, [siloFactory?.address, addressVersions])

  const refreshConfig = useCallback(async () => {
    if (!config?.siloConfig || !window.ethereum) return
    try {
      const provider = new ethers.BrowserProvider(window.ethereum)
      const refreshed = await fetchMarketConfig(provider, config.siloConfig)
      if (isMountedRef.current) setConfig(refreshed)
    } catch {
      // silently ignore — the user can manually re-verify if needed
    }
  }, [config?.siloConfig])

  const handleVerify = useCallback(async (
    value: string,
    isTxHash: boolean,
    isKnownSilo = false,
    forcedChainId: number | null = null,
    isSiloIdInput = false
  ) => {
    if (!value.trim()) {
      setError('Please enter a Silo Config address, Silo address, SILO_ID, or transaction hash')
      return
    }

    if (!window.ethereum) {
      setError('Wallet not available. Please connect MetaMask.')
      return
    }

    setLoading(true)
    setError(null)
    setWrongAddressVersion(null)
    setConfig(null)
    setCompareError(null)
    setCompareInput('')
    setCompareConfig(null)
    setCompareLoading(false)
    setCompareHookGaugeInfo(null)
    setCompareIrmConfigNames({ silo0: null, silo1: null })
    setComparePendingIrmInfo({ silo0: null, silo1: null })
    setCompareIrmConfigHistory({ silo0: null, silo1: null })
    setShowForm(false)
    setIsOpenPrSectionVisible(false)
    setPendingIrmInfo({ silo0: null, silo1: null })
    setIrmConfigHistory({ silo0: null, silo1: null })
    setImplementationFromEvent(null)
    setImplementationFromRepo(null)
    setImplementationVerified(null)
    setImplementationLookupFailed(false)
    setImplementationLookupPending(false)
    setDeploymentTxInput('')
    setDeploymentTxError(null)
    setDeploymentTxLoading(false)
    const requestId = ++implementationLookupIdRef.current
    const isCurrentRequest = () =>
      isMountedRef.current && implementationLookupIdRef.current === requestId

    let chainIdForCatch: string | undefined
    let failedAddressForCatch: string | undefined

    try {
      let provider = new ethers.BrowserProvider(window.ethereum)
      let network = await provider.getNetwork()
      chainIdForCatch = network.chainId.toString()
      setDetectedChainId(chainIdForCatch)
      setEffectiveChainId(chainIdForCatch)

      if (forcedChainId != null) {
        if (!isChainSupported(forcedChainId)) {
          throw new Error(`Chain ${forcedChainId} is not supported.`)
        }

        const currentChainId = Number(network.chainId)
        if (currentChainId !== forcedChainId) {
          const targetChainHex = `0x${forcedChainId.toString(16)}`
          try {
            await window.ethereum.request({
              method: 'wallet_switchEthereumChain',
              params: [{ chainId: targetChainHex }]
            })
            showNetworkSwitchToast(forcedChainId)
          } catch (switchError) {
            const error = switchError as { code?: number; message?: string }
            if (error.code === 4001) {
              throw new Error('Network switch rejected in wallet. Please accept network switch and try again.')
            }
            if (error.code === -32002) {
              throw new Error('Network switch request already pending in wallet. Please confirm it and retry.')
            }
            throw new Error(
              `Failed to switch wallet network to chain ${forcedChainId}.${error.message ? ` ${error.message}` : ''}`
            )
          }

          // Refresh provider/network after forced switch attempt.
          provider = new ethers.BrowserProvider(window.ethereum)
          network = await provider.getNetwork()
          chainIdForCatch = network.chainId.toString()
          setDetectedChainId(chainIdForCatch)
          setEffectiveChainId(chainIdForCatch)
        }
      }
      let siloConfigAddress: string
      let resolvedFromSilo = false
      let deployReceipt: ethers.TransactionReceipt | null = null
      let implementationMatch: { implementation: string; transactionHash: string | null } | null = null

      if (isTxHash) {
        // Check that the transaction exists on the current network first
        const receipt = await provider.getTransactionReceipt(value.trim())
        if (!receipt) {
          setError(
            'Transaction not found on the current network. You might be connected to the wrong network, or the transaction hash is invalid.'
          )
          setShowForm(true)
          return
        }
        if (receipt.status !== 1) {
          throw new Error('Transaction failed or not yet confirmed.')
        }
        const parsed = parseDeployTxReceipt(receipt)
        if (!parsed.siloConfig) {
          throw new Error('Silo Config address not found in transaction events.')
        }
        siloConfigAddress = parsed.siloConfig
        deployReceipt = receipt
        setTxHash(value.trim())
        if (parsed.implementation) {
          implementationMatch = {
            implementation: parsed.implementation,
            transactionHash: value.trim()
          }
        }
      } else {
        if (isSiloIdInput) {
          const siloId = BigInt(value.trim())
          siloConfigAddress = await resolveSiloIdToSiloConfig(
            provider,
            network.chainId.toString(),
            siloId
          )
          setTxHash(null)
        } else {
        // Validate address format
        if (!ethers.isAddress(value.trim())) {
          throw new Error('Invalid address format')
        }
        const inputAddress = ethers.getAddress(value.trim())
        failedAddressForCatch = inputAddress

        // For address verification without explicit ?chain=, try to detect the target network
        // and switch first. Failures here are non-fatal: verification then continues and may
        // still show a network/address error on the current chain.
        if (!isKnownSilo && forcedChainId == null) {
          try {
            const detectedNetwork = await detectSiloConfigNetwork(inputAddress)
            if (detectedNetwork) {
              const currentChainHexRaw = await window.ethereum.request({ method: 'eth_chainId' }) as string
              const currentChainId = parseInt(String(currentChainHexRaw), 16)

              if (currentChainId !== detectedNetwork.chainId) {
                const targetChainHex = `0x${detectedNetwork.chainId.toString(16)}`
                try {
                  await window.ethereum.request({
                    method: 'wallet_switchEthereumChain',
                    params: [{ chainId: targetChainHex }]
                  })
                  showNetworkSwitchToast(detectedNetwork.chainId)
                } catch (switchError) {
                  const error = switchError as { code?: number; message?: string }
                  if (error.code === 4001) {
                    console.info('Verification network auto-switch rejected by user')
                  } else if (error.code === -32002) {
                    console.info('Verification network auto-switch request already pending')
                  } else {
                    console.warn(
                      `Verification network auto-switch failed (${detectedNetwork.chainName}).`,
                      error.message ?? error
                    )
                  }
                }

                // Refresh provider/network after switch attempt so subsequent calls use latest wallet network.
                provider = new ethers.BrowserProvider(window.ethereum)
                network = await provider.getNetwork()
                chainIdForCatch = network.chainId.toString()
                setDetectedChainId(chainIdForCatch)
                setEffectiveChainId(chainIdForCatch)
              }
            }
          } catch (detectError) {
            console.warn('Failed to auto-detect verification network for SiloConfig address:', detectError)
          }
        }

        // Check that the address is a contract on the current network before calling it
        const code = await provider.getCode(inputAddress)
        if (!code || code === '0x' || code === '0x0') {
          // Fallback path: try repository-based network detection once before final error.
          const detectedNetwork = await detectSiloConfigNetwork(inputAddress).catch(() => null)
          if (detectedNetwork && Number(network.chainId) !== detectedNetwork.chainId) {
            try {
              await window.ethereum.request({
                method: 'wallet_switchEthereumChain',
                params: [{ chainId: `0x${detectedNetwork.chainId.toString(16)}` }]
              })
              showNetworkSwitchToast(detectedNetwork.chainId)
              provider = new ethers.BrowserProvider(window.ethereum)
              network = await provider.getNetwork()
              chainIdForCatch = network.chainId.toString()
              setDetectedChainId(chainIdForCatch)
              setEffectiveChainId(chainIdForCatch)
            } catch {
              // Non-fatal: fall through to the final address/network error below.
            }
          }

          const codeAfterFallback = await provider.getCode(inputAddress)
          if (!codeAfterFallback || codeAfterFallback === '0x' || codeAfterFallback === '0x0') {
            setError(
              forcedChainId != null
                ? 'Address not found on the URL chain and repository fallback network. Check chain or address.'
                : 'Address not found on detected network. Check address and try again.'
            )
            setShowForm(true)
            return
          }
        }
        siloConfigAddress = await resolveAddressToSiloConfig(provider, inputAddress, {
          knownSilo: isKnownSilo
        })
        resolvedFromSilo = siloConfigAddress.toLowerCase() !== inputAddress.toLowerCase()
        setTxHash(null)
        }
      }

      // Only compare with wizard when we're verifying the wizard's deployment (same tx hash)
      const effectiveTxHash = isTxHash ? value.trim() : null
      const isFromWizard = !!(
        effectiveTxHash &&
        wizardData.lastDeployTxHash &&
        effectiveTxHash.toLowerCase() === wizardData.lastDeployTxHash.toLowerCase()
      )

      const marketConfig = await fetchMarketConfig(provider, siloConfigAddress)
      if (!isCurrentRequest()) return
      setConfig(marketConfig)
      // Factory card renders from config alone. Implementation lookup must not keep the tree behind the spinner.
      setLoading(false)

      if (!implementationMatch) {
        if (!isCurrentRequest()) return
        setImplementationLookupPending(true)
        setImplementationLookupFailed(false)
        const factoryAddress = marketConfig.silo0.factory
        if (factoryAddress && ethers.isAddress(factoryAddress)) {
          const chainName = getChainName(network.chainId.toString())
          const fromBlock = await fetchFactoryDeployFromBlock({
            chainName,
            factoryAddress
          })
          if (!isCurrentRequest()) return
          implementationMatch = await fetchSiloImplementationFromNewSilo({
            provider,
            receipt: deployReceipt,
            factoryAddress,
            token0: marketConfig.silo0.token,
            token1: marketConfig.silo1.token,
            siloConfig: marketConfig.siloConfig,
            silo0: marketConfig.silo0.silo,
            silo1: marketConfig.silo1.silo,
            fromBlock,
            explorerBaseUrl: getExplorerBaseUrl(network.chainId.toString())
          })
        }
        if (!isCurrentRequest()) return
        setImplementationLookupPending(false)
      }

      if (!isCurrentRequest()) return
      if (implementationMatch?.implementation) {
        setImplementationFromEvent(implementationMatch.implementation)
        if (!isTxHash && implementationMatch.transactionHash) {
          setTxHash(implementationMatch.transactionHash)
        }
        setImplementationLookupFailed(false)
      } else {
        setImplementationFromEvent(null)
        setImplementationLookupFailed(true)
      }
      setInput(isTxHash ? value.trim() : value.trim())
      // Keep standalone verification URL shareable and reproducible. Never update URL after user left (e.g. Reset).
      if (!isCurrentRequest()) return
      const trimmed = value.trim()
      updateVerificationUrl({
        txHash: isTxHash ? trimmed : undefined,
        siloAddress: !isTxHash && resolvedFromSilo ? ethers.getAddress(trimmed) : undefined,
        siloConfigAddress: !isTxHash && !resolvedFromSilo ? siloConfigAddress : undefined,
        chainId: network.chainId.toString()
      })
      
      let newHookGaugeInfo = await fetchHookGaugeInfo({
        provider,
        marketConfig,
        chainId: network.chainId.toString(),
        siloLensAddress,
        hookOwnerWizard: isFromWizard ? (wizardData.hookOwnerAddress ?? null) : null
      })

      // Get chain ID - use wizard data if available, otherwise get from provider
      const chainIdForVerification = network.chainId.toString()
      
      // Verify addresses in JSON - ALWAYS performed regardless of wizard data
      // This verification is independent and can be done for any address
      const addressesToCheck: string[] = []
      
      // Collect all owner addresses and token addresses to check
      if (marketConfig.silo0.hookReceiverOwner) {
        addressesToCheck.push(marketConfig.silo0.hookReceiverOwner)
      }
      if (newHookGaugeInfo?.gaugeVerification?.owner) {
        addressesToCheck.push(newHookGaugeInfo.gaugeVerification.owner)
      }
      if (marketConfig.silo0.interestRateModel.owner) {
        addressesToCheck.push(marketConfig.silo0.interestRateModel.owner)
      }
      if (marketConfig.silo1.interestRateModel.owner) {
        addressesToCheck.push(marketConfig.silo1.interestRateModel.owner)
      }
      if (marketConfig.silo0.solvencyOracle.owner) {
        addressesToCheck.push(marketConfig.silo0.solvencyOracle.owner)
      }
      if (marketConfig.silo1.solvencyOracle.owner) {
        addressesToCheck.push(marketConfig.silo1.solvencyOracle.owner)
      }
      // Add token addresses for JSON verification
      if (marketConfig.silo0.token) {
        addressesToCheck.push(marketConfig.silo0.token)
      }
      if (marketConfig.silo1.token) {
        addressesToCheck.push(marketConfig.silo1.token)
      }
      
      // Check all addresses using centralized verification function from src/utils/verification/addressInJsonVerification.ts
      const jsonVerificationMap = new Map<string, boolean>()
      for (const address of addressesToCheck) {
        const isInJson = await verifyAddressInJson(address, chainIdForVerification)
        jsonVerificationMap.set(address.toLowerCase(), isInJson)
      }
      setAddressInJsonVerification(jsonVerificationMap)

      // Resolve gauge owner name and ownerInJson, then set hook gauge info
      if (newHookGaugeInfo?.gaugeVerification?.owner) {
        const go = newHookGaugeInfo.gaugeVerification.owner
        const ownerInJson = jsonVerificationMap.get(go.toLowerCase()) ?? null
        const ownerName = await resolveAddressToName(chainIdForVerification, go)
        newHookGaugeInfo = {
          ...newHookGaugeInfo,
          gaugeVerification: {
            ...newHookGaugeInfo.gaugeVerification,
            ownerInJson,
            ownerName: ownerName ?? null
          }
        }
      }
      setHookGaugeInfo(newHookGaugeInfo)
      
      // Verify hook owner - always check on-chain address; wizard comparison only when from wizard
      if (marketConfig.silo0.hookReceiverOwner) {
        const onChainOwner = marketConfig.silo0.hookReceiverOwner // Hook owner address from on-chain contract
        const wizardOwner = isFromWizard ? (wizardData.hookOwnerAddress ?? null) : null
        
        // Get JSON verification result from the map (already checked above)
        const isInJson = jsonVerificationMap.get(onChainOwner.toLowerCase()) ?? null
        
        setHookOwnerVerification({
          onChainOwner,
          wizardOwner,
          isInAddressesJson: isInJson
        })
      } else {
        // Reset verification state if we don't have on-chain address
        setHookOwnerVerification({
          onChainOwner: null,
          wizardOwner: null,
          isInAddressesJson: null
        })
      }

      // Verify IRM owner - always check on-chain address; wizard comparison only when from wizard
      if (marketConfig.silo0.interestRateModel.owner) {
        const onChainOwner = marketConfig.silo0.interestRateModel.owner // IRM owner address from on-chain contract
        const wizardOwner = isFromWizard ? (wizardData.manageableOracleOwnerAddress ?? null) : null
        
        // Get JSON verification result from the map (already checked above)
        const isInJson = jsonVerificationMap.get(onChainOwner.toLowerCase()) ?? null
        
        setIrmOwnerVerification({
          onChainOwner,
          wizardOwner,
          isInAddressesJson: isInJson
        })
      } else {
        // Reset verification state if we don't have on-chain address
        setIrmOwnerVerification({
          onChainOwner: null,
          wizardOwner: null,
          isInAddressesJson: null
        })
      }

      // Verify Oracle owner (ManageableOracle) for both silos; wizard comparison only when from wizard
      const oracleWizardOwner = isFromWizard ? (wizardData.manageableOracleOwnerAddress ?? null) : null
      const silo0Oracle = marketConfig.silo0.solvencyOracle.owner
        ? {
            onChainOwner: marketConfig.silo0.solvencyOracle.owner,
            wizardOwner: oracleWizardOwner,
            isInAddressesJson: jsonVerificationMap.get(marketConfig.silo0.solvencyOracle.owner.toLowerCase()) ?? null
          }
        : null
      const silo1Oracle = marketConfig.silo1.solvencyOracle.owner
        ? {
            onChainOwner: marketConfig.silo1.solvencyOracle.owner,
            wizardOwner: oracleWizardOwner,
            isInAddressesJson: jsonVerificationMap.get(marketConfig.silo1.solvencyOracle.owner.toLowerCase()) ?? null
          }
        : null
      setOracleOwnerVerification({ silo0: silo0Oracle, silo1: silo1Oracle })

      // Verify tokens - on-chain always; wizard comparison only when from wizard
      if (marketConfig.silo0.token) {
        const onChainToken0 = marketConfig.silo0.token
        const wizardToken0 = isFromWizard && wizardData.token0?.address ? wizardData.token0.address : null
        setTokenVerification(prev => ({
          ...prev,
          token0: { onChainToken: onChainToken0, wizardToken: wizardToken0 }
        }))
      } else {
        setTokenVerification(prev => ({ ...prev, token0: null }))
      }

      if (marketConfig.silo1.token) {
        const onChainToken1 = marketConfig.silo1.token
        const wizardToken1 = isFromWizard && wizardData.token1?.address ? wizardData.token1.address : null
        setTokenVerification(prev => ({
          ...prev,
          token1: { onChainToken: onChainToken1, wizardToken: wizardToken1 }
        }))
      } else {
        setTokenVerification(prev => ({ ...prev, token1: null }))
      }

      // Verify numeric values - only when from wizard and wizard data is available
      if (isFromWizard && wizardData.borrowConfiguration && wizardData.feesConfiguration) {
        setNumericValueVerification({
          silo0: {
            maxLtv: wizardData.borrowConfiguration.token0?.maxLTV ?? null,
            lt: wizardData.borrowConfiguration.token0?.liquidationThreshold ?? null,
            liquidationTargetLtv: wizardData.borrowConfiguration.token0?.liquidationTargetLTV ?? null,
            liquidationFee: wizardData.feesConfiguration.token0?.liquidationFee ?? null,
            flashloanFee: wizardData.feesConfiguration.token0?.flashloanFee ?? null
          },
          silo1: {
            maxLtv: wizardData.borrowConfiguration.token1?.maxLTV ?? null,
            lt: wizardData.borrowConfiguration.token1?.liquidationThreshold ?? null,
            liquidationTargetLtv: wizardData.borrowConfiguration.token1?.liquidationTargetLTV ?? null,
            liquidationFee: wizardData.feesConfiguration.token1?.liquidationFee ?? null,
            flashloanFee: wizardData.feesConfiguration.token1?.flashloanFee ?? null
          }
        })
      } else {
        setNumericValueVerification({ silo0: null, silo1: null })
      }

      try {
        const irmAux = await fetchIrmDisplayAux(provider, marketConfig)
        if (isMountedRef.current) {
          setIrmConfigNames(irmAux.irmConfigNames)
          setPendingIrmInfo(irmAux.pendingIrmInfo)
          setIrmConfigHistory(irmAux.irmConfigHistory)
        }
      } catch {
        setIrmConfigNames({ silo0: null, silo1: null })
        setPendingIrmInfo({ silo0: null, silo1: null })
        setIrmConfigHistory({ silo0: null, silo1: null })
      }
    } catch (e) {
      if (!isCurrentRequest()) return
      const msg = e instanceof Error ? e.message : String(e)
      const friendly =
        msg.includes('CALL_EXCEPTION') || msg.includes('execution reverted')
          ? 'Contract call failed: the address may not be a Silo Config or Silo, or the contract reverted. Check the address and network.'
          : msg
      setError(friendly)
      setShowForm(true)

      // When address input failed (neither Silo nor SiloConfig), try to read version as a hint
      if (!isTxHash && failedAddressForCatch && chainIdForCatch) {
        try {
          const chainName = getChainName(chainIdForCatch)
          const lensRes = await fetch(
            `https://raw.githubusercontent.com/silo-finance/silo-contracts-v2/master/silo-core/deployments/${chainName}/SiloLens.sol.json`
          )
          if (lensRes.ok) {
            const lensData = await lensRes.json()
            const lensAddr = lensData.address || ''
            if (lensAddr && ethers.isAddress(lensAddr) && window.ethereum) {
              const provider = new ethers.BrowserProvider(window.ethereum)
              const versions = await fetchSiloLensVersionsWithCache({
                provider,
                lensAddress: lensAddr,
                chainId: chainIdForCatch,
                addresses: [failedAddressForCatch]
              })
              const v = versions.get(failedAddressForCatch.toLowerCase()) ?? ''
              if (v && v.toLowerCase() !== 'legacy') {
                setWrongAddressVersion(v)
              }
            }
          }
        } catch {
          // Ignore – version fetch is best-effort only
        }
      }
    } finally {
      if (isCurrentRequest()) {
        setLoading(false)
        setImplementationLookupPending(false)
      }
    }
  }, [
    siloLensAddress,
    wizardData.borrowConfiguration,
    wizardData.feesConfiguration,
    wizardData.hookOwnerAddress,
    wizardData.lastDeployTxHash,
    wizardData.manageableOracleOwnerAddress,
    wizardData.token0?.address,
    wizardData.token1?.address,
    updateVerificationUrl,
    showNetworkSwitchToast
  ])

  const runVerificationFromUrl = useCallback(() => {
    const urlHash = searchParams.get('tx')
    const urlSilo = searchParams.get('silo')
    const urlAddress = searchParams.get('address') || searchParams.get('contract')
    const forcedChainId = parsedChainParam.chainId
    // Keep key independent from `chain` so internal URL chain updates do not re-trigger auto-verify loops.
    const autoVerifyKey = `${urlHash ?? ''}|${urlSilo ?? ''}|${urlAddress ?? ''}`
    if (parsedChainParam.error) {
      setError(parsedChainParam.error)
      setTxHash(null)
      setConfig(null)
      setShowForm(true)
      lastAutoVerifyKeyRef.current = null
      return
    }
    if (urlHash) {
      if (lastAutoVerifyKeyRef.current === autoVerifyKey) return
      lastAutoVerifyKeyRef.current = autoVerifyKey
      setInput(urlHash)
      void handleVerify(urlHash, true, false, forcedChainId)
    } else if (urlSilo) {
      if (lastAutoVerifyKeyRef.current === autoVerifyKey) return
      lastAutoVerifyKeyRef.current = autoVerifyKey
      setInput(urlSilo)
      void handleVerify(urlSilo, false, true, forcedChainId)
    } else if (urlAddress) {
      if (lastAutoVerifyKeyRef.current === autoVerifyKey) return
      lastAutoVerifyKeyRef.current = autoVerifyKey
      setInput(urlAddress)
      void handleVerify(urlAddress, false, false, forcedChainId)
    } else {
      lastAutoVerifyKeyRef.current = null
      // No URL params: show form only. Optionally pre-fill with last deploy tx so user can Verify with one click; do NOT auto-run handleVerify or we would overwrite input when async call completes.
      const savedHash = wizardData.lastDeployTxHash
      if (savedHash) {
        setInput(savedHash)
      }
      setShowForm(true)
      setVerificationFromWizard(false)
    }
  }, [
    handleVerify,
    parsedChainParam.chainId,
    parsedChainParam.error,
    searchParams,
    setVerificationFromWizard,
    wizardData.lastDeployTxHash
  ])

  // Whether we're verifying the wizard's deployment (show summary) or standalone (hide summary)
  useEffect(() => {
    const fromWizard =
      wizardData.lastDeployTxHash != null &&
      wizardData.lastDeployTxHash !== '' &&
      txHash != null &&
      txHash.toLowerCase() === wizardData.lastDeployTxHash.toLowerCase()
    if (wizardData.verificationFromWizard !== fromWizard) {
      setVerificationFromWizard(fromWizard)
    }
  }, [txHash, wizardData.lastDeployTxHash, wizardData.verificationFromWizard, setVerificationFromWizard])

  // When URL has tx= or address=, run verification once. When URL has neither, only show form (never auto-run with lastDeployTxHash so we don't overwrite user input).
  useEffect(() => {
    runVerificationFromUrl()
  }, [runVerificationFromUrl])

  // If user opens a share URL before wallet is connected, auto-retry once wallet gets connected.
  useEffect(() => {
    const ethereumProvider = window.ethereum as
      | {
          on?: (event: string, callback: (...args: unknown[]) => void) => void
          removeListener?: (event: string, callback: (...args: unknown[]) => void) => void
        }
      | undefined

    if (!ethereumProvider?.on) return

    const handleAccountsChanged = (accountsArg: unknown) => {
      if (loading) return
      const accounts = Array.isArray(accountsArg) ? accountsArg : []
      if (accounts.length === 0) return

      const hasUrlInput =
        !!searchParams.get('tx') ||
        !!searchParams.get('silo') ||
        !!searchParams.get('address') ||
        !!searchParams.get('contract')
      if (!hasUrlInput) return

      void runVerificationFromUrl()
    }

    ethereumProvider.on('accountsChanged', handleAccountsChanged)
    return () => {
      ethereumProvider.removeListener?.('accountsChanged', handleAccountsChanged)
    }
  }, [loading, runVerificationFromUrl, searchParams])

  const handleSubmit = (e: React.FormEvent) => {
    e.preventDefault()
    const trimmed = input.trim()
    
    // Check if input looks like a transaction hash (66 chars starting with 0x)
    // or if it's a valid address (42 chars starting with 0x)
    const isTxHash = trimmed.length === 66 && trimmed.startsWith('0x') && /^0x[a-fA-F0-9]{64}$/.test(trimmed)
    const isAddress = ethers.isAddress(trimmed)
    const isSiloId = /^[0-9]+$/.test(trimmed)
    
    if (!isTxHash && !isAddress && !isSiloId) {
      setError('Invalid input. Please provide a valid Silo Config address, Silo address, SILO_ID, or transaction hash.')
      return
    }
    
    // Manual input verification should not be forced by URL chain parameter.
    handleVerify(trimmed, isTxHash, false, null, isSiloId)
  }

  const handleInputChange = (e: React.ChangeEvent<HTMLInputElement>) => {
    const value = e.target.value
    const normalized = extractHexAddressLike(value)
    setInput(normalized)
    setError(null)
    setWrongAddressVersion(null)
  }

  const [shareCopied, setShareCopied] = useState(false)
  const handleShare = useCallback(async () => {
    try {
      const url = typeof window !== 'undefined' ? new URL(window.location.href) : null
      if (url) {
        const shareChainId = effectiveChainId || detectedChainId || wizardData.networkInfo?.chainId || chainParamRaw
        if (shareChainId) {
          url.searchParams.set('chain', String(shareChainId))
          if (searchParams.get('chain') !== String(shareChainId)) {
            updateVerificationUrl({ chainId: String(shareChainId) })
          }
        }
        await navigator.clipboard.writeText(url.toString())
        setShareCopied(true)
        setTimeout(() => setShareCopied(false), 2000)
      }
    } catch (err) {
      console.error('Share failed:', err)
      setError('Failed to copy URL')
    }
  }, [effectiveChainId, detectedChainId, wizardData.networkInfo?.chainId, chainParamRaw, searchParams, updateVerificationUrl])

  const goToDeployment = () => router.push('/wizard?step=13')
  const clearCompareState = useCallback(() => {
    setCompareError(null)
    setCompareInput('')
    setCompareConfig(null)
    setCompareHookGaugeInfo(null)
    setCompareIrmConfigNames({ silo0: null, silo1: null })
    setComparePendingIrmInfo({ silo0: null, silo1: null })
    setCompareIrmConfigHistory({ silo0: null, silo1: null })
  }, [])

  const handleVerifyAnotherMarket = () => {
    setShowForm(true)
    setError(null)
    setWrongAddressVersion(null)
    setTxHash(null)
    setConfig(null)
    setInput('')
    clearCompareState()
    setVerificationFromWizard(false)
    setImplementationFromEvent(null)
    setImplementationFromRepo(null)
    setImplementationVerified(null)
    setImplementationLookupFailed(false)
    setImplementationLookupPending(false)
    setDeploymentTxInput('')
    setDeploymentTxError(null)
    setDeploymentTxLoading(false)
    implementationLookupIdRef.current += 1
    updateVerificationUrl({})
  }

  const handleDeploymentTxSubmit = async (event: React.FormEvent) => {
    event.preventDefault()
    const hash = deploymentTxInput.trim()
    if (!/^0x[0-9a-fA-F]{64}$/.test(hash)) {
      setDeploymentTxError('Enter the deployment transaction hash.')
      return
    }
    if (!window.ethereum) {
      setDeploymentTxError('Wallet not available. Please connect MetaMask.')
      return
    }

    const requestId = ++implementationLookupIdRef.current
    const isCurrentRequest = () =>
      isMountedRef.current && implementationLookupIdRef.current === requestId
    setDeploymentTxLoading(true)
    setDeploymentTxError(null)
    setImplementationLookupPending(true)
    try {
      const provider = new ethers.BrowserProvider(window.ethereum)
      const receipt = await provider.getTransactionReceipt(hash)
      if (!isCurrentRequest()) return
      if (!receipt) {
        setDeploymentTxError('Transaction not found on the current network.')
        return
      }
      if (receipt.status !== 1) {
        setDeploymentTxError('Transaction failed or is not yet confirmed.')
        return
      }
      const parsed = parseDeployTxReceipt(receipt)
      if (
        config?.siloConfig &&
        parsed.siloConfig &&
        ethers.getAddress(parsed.siloConfig) !== ethers.getAddress(config.siloConfig)
      ) {
        setDeploymentTxError('This transaction does not create the loaded Silo Config.')
        return
      }
      const match = implementationFromDeployReceipt(receipt)
      if (!match) {
        setDeploymentTxError('NewSilo event was not found in this transaction.')
        return
      }
      setImplementationFromEvent(match.implementation)
      setTxHash(match.transactionHash ?? hash)
      setImplementationLookupFailed(false)
      setDeploymentTxInput('')
    } catch (error) {
      if (!isCurrentRequest()) return
      const message = error instanceof Error ? error.message : String(error)
      setDeploymentTxError(message)
    } finally {
      if (isCurrentRequest()) {
        setDeploymentTxLoading(false)
        setImplementationLookupPending(false)
      }
    }
  }

  const handleCompareSubmit = useCallback(async () => {
    const trimmed = compareInput.trim()
    if (!trimmed) {
      setCompareError('Please enter a Silo Config address, Silo address, SILO_ID, or transaction hash')
      return
    }
    if (!window.ethereum) {
      setCompareError('Wallet not available. Please connect MetaMask.')
      return
    }

    setCompareLoading(true)
    setCompareError(null)
    try {
      const isTxHash = trimmed.length === 66 && trimmed.startsWith('0x') && /^0x[a-fA-F0-9]{64}$/.test(trimmed)
      const isSiloId = /^[0-9]+$/.test(trimmed)
      const provider = new ethers.BrowserProvider(window.ethereum)
      let siloConfigAddress = ''
      if (isTxHash) {
        const receipt = await provider.getTransactionReceipt(trimmed)
        if (!receipt) {
          throw new Error('Transaction not found on the current network.')
        }
        if (receipt.status !== 1) {
          throw new Error('Transaction failed or not yet confirmed.')
        }
        const parsed = parseDeployTxReceipt(receipt)
        if (!parsed.siloConfig) {
          throw new Error('Silo Config address not found in transaction events.')
        }
        siloConfigAddress = parsed.siloConfig
      } else if (isSiloId) {
        const network = await provider.getNetwork()
        siloConfigAddress = await resolveSiloIdToSiloConfig(
          provider,
          network.chainId.toString(),
          trimmed
        )
      } else {
        if (!ethers.isAddress(trimmed)) {
          throw new Error('Invalid input. Please provide a valid Silo Config address, Silo address, SILO_ID, or transaction hash.')
        }
        const inputAddress = ethers.getAddress(trimmed)
        const code = await provider.getCode(inputAddress)
        if (!code || code === '0x' || code === '0x0') {
          throw new Error('Address not found on current network.')
        }
        siloConfigAddress = await resolveAddressToSiloConfig(provider, inputAddress, {
          knownSilo: false
        })
      }

      const marketConfig = await fetchMarketConfig(provider, siloConfigAddress)
      const network = await provider.getNetwork()
      const hookInfo = await fetchHookGaugeInfo({
        provider,
        marketConfig,
        chainId: network.chainId.toString(),
        siloLensAddress,
        hookOwnerWizard: null
      })
      const irmAux = await fetchIrmDisplayAux(provider, marketConfig)
      if (!isMountedRef.current) return

      setCompareConfig(marketConfig)
      setCompareHookGaugeInfo(hookInfo)
      setCompareIrmConfigNames(irmAux.irmConfigNames)
      setComparePendingIrmInfo(irmAux.pendingIrmInfo)
      setCompareIrmConfigHistory(irmAux.irmConfigHistory)
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err)
      setCompareError(message)
      setCompareConfig(null)
    } finally {
      if (isMountedRef.current) {
        setCompareLoading(false)
      }
    }
  }, [compareInput, siloLensAddress])

  const siloDeploymentsLine =
    config && chainId && config.siloId != null
      ? `"${buildSiloDeploymentKey(
          config.silo0.tokenSymbol ?? 'ASSET0',
          config.silo1.tokenSymbol ?? 'ASSET1',
          config.siloId
        )}": "${config.siloConfig.startsWith('0x') ? config.siloConfig : `0x${config.siloConfig}`}"`
      : ''

  const marketCompareMap = React.useMemo(() => {
    if (!config || !compareConfig) return undefined
    return buildMarketCompareMap({
      currentConfig: config,
      otherConfig: compareConfig,
      addressVersions,
      manageableOracleTimelockSeconds: wizardData.manageableOracleTimelock,
      currentHookGaugeInfo: hookGaugeInfo,
      otherHookGaugeInfo: compareHookGaugeInfo,
      currentIrmConfigNames: irmConfigNames,
      otherIrmConfigNames: compareIrmConfigNames,
      currentPendingIrmInfo: pendingIrmInfo,
      otherPendingIrmInfo: comparePendingIrmInfo,
      currentIrmConfigHistory: irmConfigHistory,
      otherIrmConfigHistory: compareIrmConfigHistory
    })
  }, [
    compareConfig,
    compareHookGaugeInfo,
    compareIrmConfigHistory,
    compareIrmConfigNames,
    comparePendingIrmInfo,
    config,
    addressVersions,
    hookGaugeInfo,
    irmConfigHistory,
    irmConfigNames,
    pendingIrmInfo,
    wizardData.manageableOracleTimelock
  ])

  return (
    <div className="max-w-6xl mx-auto">
      {networkSwitchToast && (
        <div className="fixed top-24 right-4 z-[10000] max-w-sm">
          <div className="silo-panel-soft flex items-start gap-3 px-4 py-3 shadow-lg">
            <div className="mt-0.5 flex h-5 w-5 shrink-0 items-center justify-center rounded-full bg-[color-mix(in_srgb,var(--silo-accent)_18%,var(--silo-surface))]">
              <svg className="h-3.5 w-3.5 text-[var(--silo-accent)]" fill="none" stroke="currentColor" viewBox="0 0 24 24">
                <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2.5} d="M5 13l4 4L19 7" />
              </svg>
            </div>
            <p className="text-sm silo-text-main">{networkSwitchToast}</p>
            <button
              type="button"
              onClick={() => {
                setNetworkSwitchToast(null)
                if (networkSwitchToastTimeoutRef.current) {
                  clearTimeout(networkSwitchToastTimeoutRef.current)
                  networkSwitchToastTimeoutRef.current = null
                }
              }}
              className="ml-1 rounded p-1 silo-text-soft hover:text-[var(--silo-text)] hover:bg-[var(--silo-surface)]"
              aria-label="Close network switch notification"
            >
              <svg className="h-4 w-4" fill="none" stroke="currentColor" viewBox="0 0 24 24">
                <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2.5} d="M6 18L18 6M6 6l12 12" />
              </svg>
            </button>
          </div>
        </div>
      )}
      <div className="text-center sm:text-left mb-8">
        <h1 className="text-4xl font-bold text-white mb-4">
          Verification
        </h1>
        <div className="flex flex-col gap-3 sm:flex-row sm:items-center sm:justify-between">
          <p className="text-gray-300 text-lg inline-flex items-center gap-2">
            View complete market configuration tree
            {config && !loading && (
              <button
                type="button"
                onClick={handleShare}
                title={shareCopied ? 'Copied!' : 'Copy verification URL'}
                className="inline-flex items-center justify-center gap-1.5 rounded p-1.5 text-gray-400 hover:text-white hover:bg-gray-700 transition-colors -mb-0.5"
                aria-label={shareCopied ? 'Copied' : 'Share'}
              >
                {shareCopied ? (
                  <>
                    <svg className="w-5 h-5 text-[var(--silo-success)] shrink-0" fill="none" stroke="currentColor" viewBox="0 0 24 24">
                      <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M5 13l4 4L19 7" />
                    </svg>
                    <span className="text-[var(--silo-success)] text-sm font-medium">Copied</span>
                  </>
                ) : (
                  <svg className="w-5 h-5" fill="none" stroke="currentColor" viewBox="0 0 24 24">
                    <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M8.684 13.342C8.886 12.938 9 12.482 9 12c0-.482-.114-.938-.316-1.342m0 2.684a3 3 0 110-2.684m0 2.684l6.632 3.316m-6.632-6l6.632-3.316m0 0a3 3 0 105.367-2.684 3 3 0 00-5.367 2.684zm0 9.316a3 3 0 105.368 2.684 3 3 0 00-5.368-2.684z" />
                  </svg>
                )}
              </button>
            )}
          </p>
          {config && !loading && (
            <div className="flex items-center justify-end gap-2">
              <Button variant="secondary" size="sm" onClick={handleVerifyAnotherMarket}>
                Verify New Market
              </Button>
              <Button variant="secondary" size="sm" onClick={() => setIsOpenPrSectionVisible(true)}>
                Open PR
              </Button>
            </div>
          )}
        </div>
      </div>

      {showForm && !loading && (
        <form onSubmit={handleSubmit} className="mb-6">
          <div className="silo-panel p-6">
            <label htmlFor="input" className="block text-sm font-medium silo-text-main mb-2">
              Silo Config, Silo Address, SILO_ID, or Transaction Hash
            </label>
            <div className="flex gap-2 items-center">
              <input
                id="input"
                type="text"
                value={input}
                onChange={handleInputChange}
                placeholder="0x... / 123 (Silo Config, Silo address, SILO_ID, or tx hash)"
                className={`flex-1 min-w-0 ${wizardMonoInputClass}`}
              />
              <Button
                type="submit"
                disabled={loading || !input.trim()}
                variant="primary"
                size="mdWide"
                className="shrink-0"
              >
                {loading ? 'Loading...' : 'Verify'}
              </Button>
            </div>
            <p className="text-xs silo-text-soft mt-2">
              Paste a Silo Config address, Silo address, SILO_ID, or transaction hash
            </p>
          </div>
        </form>
      )}

      {txHash && (
        <div className="silo-panel p-6 mb-6">
          <h3 className="text-lg font-semibold silo-text-main mb-3">Transaction</h3>
          <div className="flex flex-wrap items-center gap-2">
            <a
              href={`${explorerUrl}/tx/${txHash}`}
              target="_blank"
              rel="noopener noreferrer"
              className="text-[var(--silo-accent)] hover:opacity-90 font-mono text-sm break-all"
            >
              {txHash}
            </a>
            <CopyButton value={txHash} title="Copy transaction hash" className="ml-0" />
          </div>
        </div>
      )}

      {config && siloFactory && (
        <div className="mb-6">
          <ContractInfo
            contractName="SiloFactory"
            address={siloFactory.address}
            version={siloFactory.version || '—'}
            chainId={chainId}
            isOracle={false}
          />
        </div>
      )}

      {config && implementationLookupPending && !implementationFromEvent && (
        <div className="silo-panel p-4 mb-6">
          <p className="silo-text-soft text-sm">
            Reading the Silo implementation from the deployment transaction…
          </p>
        </div>
      )}

      {config && implementationLookupFailed && !implementationFromEvent && !implementationLookupPending && (
        <div className="bg-red-900/50 border border-red-500 rounded-lg p-4 mb-6">
          <p className="text-red-400">
            Silo implementation address could not be read from the NewSilo factory event.
          </p>
          <form onSubmit={handleDeploymentTxSubmit} className="mt-3">
            <label htmlFor="deployment-tx" className="block text-sm font-medium text-red-200 mb-2">
              Deployment transaction hash
            </label>
            <p className="text-xs text-red-200/80 mb-2">
              Paste the market deployment transaction hash to read the NewSilo event.
            </p>
            <div className="flex gap-2 items-center">
              <input
                id="deployment-tx"
                type="text"
                value={deploymentTxInput}
                onChange={(event) => {
                  setDeploymentTxInput(event.target.value)
                  setDeploymentTxError(null)
                }}
                placeholder="0x…"
                className={`flex-1 min-w-0 ${wizardMonoInputClass}`}
              />
              <Button
                type="submit"
                disabled={deploymentTxLoading || !deploymentTxInput.trim()}
                variant="primary"
                size="mdWide"
                className="shrink-0"
              >
                {deploymentTxLoading ? 'Checking...' : 'Check transaction'}
              </Button>
            </div>
            {deploymentTxError && (
              <p className="text-red-300 text-sm mt-2">{deploymentTxError}</p>
            )}
          </form>
        </div>
      )}

      {config && implementationFromEvent && (
        <div className="mb-6">
          <ContractInfo
            contractName="SILO implementation used for market deployment"
            address={implementationFromRepo?.address ?? implementationFromEvent}
            version={implementationFromRepo?.version || '…'}
            chainId={chainId}
            isOracle={false}
            isImplementation={true}
            renderVersion={<VersionStatus version={implementationFromRepo?.version || null} />}
            verificationIcon={implementationVerified === true ? (
              <div className="relative group inline-block">
                <div className="flex items-center justify-center">
                  <svg className="w-6 h-6 text-[var(--silo-success)]" fill="none" stroke="currentColor" viewBox="0 0 24 24">
                    <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2.75} d="M5 13l4 4L19 7" />
                  </svg>
                </div>
                <div className="absolute left-0 top-full mt-2 w-64 p-2 bg-gray-800 border border-gray-700 rounded-lg text-xs text-white opacity-0 group-hover:opacity-100 transition-opacity pointer-events-none z-10">
                  Implementation address verified: matches NewSilo event from the deployment transaction and exists in repository
                </div>
              </div>
            ) : implementationVerified === false ? (
              <div className="relative group inline-block">
                <div className="flex items-center justify-center">
                  <svg className="w-5 h-5 text-red-500" fill="none" stroke="currentColor" viewBox="0 0 24 24">
                    <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={3.5} d="M6 18L18 6M6 6l12 12" />
                  </svg>
                </div>
                <div className="absolute left-0 top-full mt-2 w-80 p-2 bg-gray-800 border border-gray-700 rounded-lg text-xs text-white opacity-0 group-hover:opacity-100 transition-opacity pointer-events-none z-10">
                  Implementation address not found in repository: event value {implementationFromEvent} is not listed in _siloImplementations.json
                </div>
              </div>
            ) : undefined}
          />
        </div>
      )}

      {siloVerification.error && (
        <div className="bg-red-900/50 border border-red-500 rounded-lg p-4 mb-6">
          <p className="text-red-400">Silo verification error: {siloVerification.error}</p>
        </div>
      )}

      {loading && (
        <div className="flex items-center justify-center py-12 text-gray-400">
          <svg className="animate-spin h-8 w-8 mr-2" fill="none" viewBox="0 0 24 24">
            <circle className="opacity-25" cx="12" cy="12" r="10" stroke="currentColor" strokeWidth="4" />
            <path className="opacity-75" fill="currentColor" d="M4 12a8 8 0 018-8V0C5.373 0 0 5.373 0 12h4zm2 5.291A7.962 7.962 0 014 12H0c0 3.042 1.135 5.824 3 7.938l3-2.647z" />
          </svg>
          <span>Loading market configuration...</span>
        </div>
      )}

      {error && !loading && (
        <div className="bg-red-900/50 border border-red-500 rounded-lg p-4 mb-6">
          <p className="text-red-400">{error}</p>
          {wrongAddressVersion && (
            <p className="text-gray-400 text-sm mt-2">
              Detected contract version: {wrongAddressVersion}
            </p>
          )}
          {!showForm && (
            <button
              type="button"
              onClick={() => setShowForm(true)}
              className="mt-3 text-[var(--silo-accent)] hover:opacity-90 text-sm"
            >
              Try again with different input
            </button>
          )}
        </div>
      )}

      {config && !loading && chainId && config.siloId != null && siloDeploymentsLine && isOpenPrSectionVisible && (
        <div className="mb-6 flex flex-col sm:flex-row gap-6 sm:gap-3 items-start">
          <div className="sm:order-1 order-2 w-full sm:w-auto sm:max-w-[240px] min-w-[120px] shrink-0">
            <Image
              src={prWorkflowImage}
              alt="GitHub Actions Run workflow form with Market configuration field"
              className="rounded-lg border border-gray-200 dark:border-gray-700 w-full h-auto"
              placeholder="blur"
            />
          </div>
          <div className="relative flex-1 min-w-0 text-left sm:order-2 order-1">
            <button
              type="button"
              onClick={() => setIsOpenPrSectionVisible(false)}
              className="absolute right-0 top-0 rounded p-1 text-gray-400 hover:text-gray-700 dark:hover:text-gray-200 hover:bg-gray-100 dark:hover:bg-gray-800 transition-colors"
              aria-label="Close Open PR section"
              title="Close"
            >
              <svg className="h-4 w-4" fill="none" stroke="currentColor" viewBox="0 0 24 24">
                <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2.5} d="M6 18L18 6M6 6l12 12" />
              </svg>
            </button>
            <h3 className="text-lg font-semibold text-gray-900 dark:text-white mb-3">Open PR for developer</h3>
            <p className="text-sm text-gray-500 dark:text-gray-400 mb-3">
              Click the button below to open the workflow for the developer. Do not copy anything – everything will be copied automatically to your clipboard. After redirecting to GitHub, paste the clipboard content into the <strong>Market configuration</strong> field shown in the screenshot.
            </p>
            <div className="flex flex-wrap items-center gap-3">
            <Button
              variant="primary"
              size="md"
              onClick={() => {
                setPriceSourcesInput('')
                setPriceSourcesError(null)
                setShowPriceSourcesModal(true)
              }}
            >
              <svg className="w-5 h-5" fill="none" stroke="currentColor" viewBox="0 0 24 24">
                <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M10 6H6a2 2 0 00-2 2v10a2 2 0 002 2h10a2 2 0 002-2v-4M14 4h6m0 0v6m0-6L10 14" />
              </svg>
              Open workflow
            </Button>
            </div>
          </div>
        </div>
      )}

      {showPriceSourcesModal && config && chainId && config.siloId != null && (
        <div
          className="fixed inset-0 z-50 flex items-center justify-center bg-black/50 p-4"
          role="dialog"
          aria-modal="true"
          aria-labelledby="price-sources-modal-title"
          onClick={() => {
            setShowPriceSourcesModal(false)
            setPriceSourcesInput('')
            setPriceSourcesError(null)
          }}
        >
          <div
            className="bg-white dark:bg-gray-800 rounded-lg shadow-xl max-w-lg w-full p-6"
            onClick={(e) => e.stopPropagation()}
          >
            <h3 id="price-sources-modal-title" className="text-lg font-semibold text-gray-900 dark:text-white mb-4">
              Price sources
            </h3>
            <p className="text-sm text-gray-500 dark:text-gray-400 mb-4">
              Please provide external sources where we can verify the price of the token(s).
            </p>
            <textarea
              value={priceSourcesInput}
              onChange={(e) => {
                setPriceSourcesInput(e.target.value)
                setPriceSourcesError(null)
              }}
              className={`w-full ${wizardSansInputClass}`}
              rows={3}
              required
            />
            {priceSourcesError && (
              <p className="text-sm text-red-600 dark:text-red-400 mt-2">{priceSourcesError}</p>
            )}
            <div className="flex gap-3 mt-4">
              <Button
                fullWidth
                variant="primary"
                size="sm"
                onClick={async () => {
                  const trimmed = priceSourcesInput.trim()
                  if (!trimmed) {
                    setPriceSourcesError('This field is required.')
                    return
                  }
                  const symbol0 = config.silo0.tokenSymbol ?? 'ASSET0'
                  const symbol1 = config.silo1.tokenSymbol ?? 'ASSET1'
                  const deploymentKey = buildSiloDeploymentKey(symbol0, symbol1, config.siloId!)
                  const address = config.siloConfig.startsWith('0x') ? config.siloConfig : `0x${config.siloConfig}`
                  const network = getNetworkDisplayName(chainId)
                  const baseUrl = typeof window !== 'undefined'
                    ? `${window.location.origin}${(window.location.pathname.replace(/\/wizard.*$/, '') || '/').replace(/\/$/, '')}`
                    : 'https://silo-finance.github.io/silo-market-crafter'
                  const verificationParams = new URLSearchParams()
                  verificationParams.set('step', 'verification')
                  verificationParams.set('address', address)
                  verificationParams.set('chain', String(chainId))
                  const verificationUrl = `${baseUrl}/wizard?${verificationParams.toString()}`

                  const toExternalPrice = (
                    quotePriceRaw: string | undefined,
                    oracleAddress: string,
                    tokenDecimals: number | undefined
                  ): number => {
                    const decimalsSafe = typeof tokenDecimals === 'number' ? tokenDecimals : 18
                    const effectivePriceRaw =
                      !oracleAddress || oracleAddress === ethers.ZeroAddress
                        ? BigInt(`1${'0'.repeat(Math.max(0, Math.floor(decimalsSafe)))}`).toString()
                        : quotePriceRaw
                    if (!effectivePriceRaw) return 1
                    const priceStr = formatQuotePriceAs18Decimals(effectivePriceRaw)
                    const price = parseFloat(priceStr)
                    return Math.round(price * 1000)
                  }
                  const externalPrice0 = toExternalPrice(
                    config.silo0.solvencyOracle?.quotePrice,
                    config.silo0.solvencyOracle?.address ?? '',
                    config.silo0.tokenDecimals
                  )
                  const externalPrice1 = toExternalPrice(
                    config.silo1.solvencyOracle?.quotePrice,
                    config.silo1.solvencyOracle?.address ?? '',
                    config.silo1.tokenDecimals
                  )

                  const siloConfigJson = JSON.stringify({
                    chainName: getChainName(chainId),
                    deploymentKey,
                    address,
                    symbol0,
                    symbol1,
                    network,
                    verificationUrl,
                    externalPrice0,
                    externalPrice1,
                    priceSources: trimmed
                  })
                  try {
                    await navigator.clipboard.writeText(siloConfigJson)
                    setShowPriceSourcesModal(false)
                    setPriceSourcesInput('')
                    setPriceSourcesError(null)
                    window.open(
                      'https://github.com/silo-finance/silo-contracts-v2/actions/workflows/create-silo-deployment-pr.yml',
                      '_blank',
                      'noopener,noreferrer'
                    )
                  } catch (err) {
                    console.error('Failed to copy:', err)
                    setPriceSourcesError('Failed to copy to clipboard.')
                  }
                }}
              >
                OK
              </Button>
              <Button
                variant="ghost"
                size="sm"
                onClick={() => {
                  setShowPriceSourcesModal(false)
                  setPriceSourcesInput('')
                  setPriceSourcesError(null)
                }}
              >
                Cancel
              </Button>
            </div>
          </div>
        </div>
      )}

      {config && !loading && (
        <div className="silo-panel p-4 mb-6">
          <div className="flex flex-col gap-3">
            <div className="flex flex-col sm:flex-row sm:items-center sm:justify-between gap-2">
              <p className="text-sm text-gray-300 font-medium">Compare to another market</p>
              {compareConfig && (
                <span className="text-xs text-gray-500">
                  Comparison active for {formatAddress(compareConfig.siloConfig)}
                </span>
              )}
            </div>
            <form
              onSubmit={(e) => {
                e.preventDefault()
                if (compareLoading || !compareInput.trim()) return
                void handleCompareSubmit()
              }}
              className="flex flex-col sm:flex-row gap-2 items-stretch sm:items-center"
            >
              <input
                type="text"
                value={compareInput}
                onChange={(e) => {
                  setCompareInput(extractHexAddressLike(e.target.value))
                  setCompareError(null)
                }}
                placeholder="0x... / 123 (Silo Config, Silo address, SILO_ID, or tx hash)"
                className={`flex-1 min-w-0 ${wizardMonoInputClass}`}
              />
              <Button
                type="submit"
                variant="secondary"
                size="md"
                disabled={compareLoading || !compareInput.trim()}
              >
                {compareLoading ? 'Comparing...' : 'Compare to'}
              </Button>
              <Button
                type="button"
                variant="ghost"
                size="md"
                onClick={clearCompareState}
                disabled={compareLoading && !compareConfig}
              >
                Clear
              </Button>
            </form>
            {compareError && (
              <p className="text-sm text-red-400">{compareError}</p>
            )}
            <p className="text-xs text-gray-500">
              Enter a transaction hash, Silo Config address, Silo address, or SILO_ID. Comparison reads values only and does not run wizard validation.
            </p>
          </div>
        </div>
      )}

      {config && !loading && (() => {
        const ptOracleBaseDiscountVerification = {
          silo0: (config.silo0.solvencyOracle.type === 'PT-Linear' || config.silo0.solvencyOracle.type === 'PTLinear') && config.silo0.solvencyOracle.config && typeof (config.silo0.solvencyOracle.config as Record<string, unknown>).baseDiscountPerYear !== 'undefined'
            ? {
                onChain: BigInt(String((config.silo0.solvencyOracle.config as Record<string, unknown>).baseDiscountPerYear)),
                wizard: wizardData.verificationFromWizard && wizardData.oracleConfiguration?.token0?.ptLinearOracle?.maxYieldPercent != null
                  ? displayNumberToBigint(Number(wizardData.oracleConfiguration.token0.ptLinearOracle.maxYieldPercent))
                  : null
              }
            : undefined,
          silo1: (config.silo1.solvencyOracle.type === 'PT-Linear' || config.silo1.solvencyOracle.type === 'PTLinear') && config.silo1.solvencyOracle.config && typeof (config.silo1.solvencyOracle.config as Record<string, unknown>).baseDiscountPerYear !== 'undefined'
            ? {
                onChain: BigInt(String((config.silo1.solvencyOracle.config as Record<string, unknown>).baseDiscountPerYear)),
                wizard: wizardData.verificationFromWizard && wizardData.oracleConfiguration?.token1?.ptLinearOracle?.maxYieldPercent != null
                  ? displayNumberToBigint(Number(wizardData.oracleConfiguration.token1.ptLinearOracle.maxYieldPercent))
                  : null
              }
            : undefined
        }
        return (
          <>
            <MarketConfigTree 
              config={config} 
              explorerUrl={explorerUrl}
              chainId={chainId}
              currentSiloFactoryAddress={siloFactory?.address}
              wizardDaoFee={wizardData.feesConfiguration?.daoFee ?? null}
              wizardDeployerFee={wizardData.feesConfiguration?.deployerFee ?? null}
              siloVerification={siloVerification}
              hookOwnerVerification={hookOwnerVerification}
              irmOwnerVerification={irmOwnerVerification}
               oracleOwnerVerification={oracleOwnerVerification}
              tokenVerification={tokenVerification}
              numericValueVerification={numericValueVerification}
              addressInJsonVerification={addressInJsonVerification}
              addressVersions={addressVersions}
              ptOracleBaseDiscountVerification={ptOracleBaseDiscountVerification}
              onRequestRefresh={refreshConfig}
              wizardCustomMethodSignatures={{
                silo0: wizardData.verificationFromWizard
                  ? (wizardData.oracleConfiguration?.token0?.customMethodOracle?.methodSignature ?? null)
                  : null,
                silo1: wizardData.verificationFromWizard
                  ? (wizardData.oracleConfiguration?.token1?.customMethodOracle?.methodSignature ?? null)
                  : null
              }}
              callBeforeQuoteVerification={wizardData.verificationFromWizard 
                ? { 
                    silo0: { wizard: null }, // TODO: Add callBeforeQuote to wizardData if needed
                    silo1: { wizard: null } 
                  }
                : undefined
              }
              manageableOracleTimelockSeconds={wizardData.manageableOracleTimelock}
              irmConfigNames={irmConfigNames}
              pendingIrmInfo={pendingIrmInfo}
              irmConfigHistory={irmConfigHistory}
              hookGaugeInfo={hookGaugeInfo}
              marketCompareMap={marketCompareMap}
            />
          </>
        )
      })()}

      <div className="flex justify-between mt-8">
        {wizardData.verificationFromWizard && (
          <Button variant="secondary" size="lg" onClick={goToDeployment}>
            Back to Deployment
          </Button>
        )}
      </div>
    </div>
  )
}
