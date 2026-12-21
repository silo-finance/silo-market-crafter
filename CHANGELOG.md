# Changelog
All notable changes to this project will be documented in this file.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.1.0/),
and this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [Unreleased]

## [0.41.5] - 2026-12-21
### Updated
- Fetch the liquidation bot wallet live from silo-contracts-v3 chain addresses, with a mainnet fallback when the current network has no bot address.

## [0.41.4] - 2026-12-18
### Updated
- Default Custom Method Oracle price decimals to 18, and use a stepped slider up to 36 when the oracle implementation is 4.31.0 or newer.
### Fixed
- Read the Silo implementation version from the contract when Silo Lens has none, and keep that version after the repository lookup finishes.

## [0.41.3] - 2026-12-16
### Fixed
- Show Verify Market configuration immediately and read the Silo implementation from the deployment transaction on every supported network, falling back to a pasted transaction hash when history is unavailable.

## [0.41.2] - 2026-09-30
### Fixed
- shrink NewSilo factory log queries to 1,000 blocks so Pacific Mainnet verification can read the Silo implementation

## [0.41.1] - 2026-09-24
### Fixed
- point the deployment success explorer link at the chain that submitted the transaction, instead of reloading the wizard when network state is missing

## [0.41.0] - 2026-09-22
### Added
- add support for Pacific Mainnet (Pharos, chain ID 1672)

## [0.40.1] - 2026-09-07
### Updated
- verify Silo implementation from the on-chain NewSilo event for every verification path, not only wizard deployments

## [0.40.0] - 2026-06-26
### Fixed
- add XDC network Safe transaction-service prefix so IRM Update accepts XDC Safe queue URLs

## [0.39.1] - 2026-06-24
### Fixed
- keep IRM pending config and history visible when the current config cannot be matched, and show the raw on-chain config as single-line JSON

## 0.39.0 - 2026-06-03
### Updated
- add info about how to add additional IRM config
- do not display immutable selector if we only have one

## 0.38.0 - 2026-06-01
### Added
- IRM owner validation

## 0.37.1 - 2026-06-01
### Fixed
- lock a single deployment payload after simulation and reuse the exact same arguments for estimateGas and transaction execution.

## 0.37.0 - 2026-05-18
### Added
- liquidation whitelist

### Fixed
- fix silo classification

## 0.36.0 - 2026-05-11
### Added
- add market-to-market compare mode on verification

## 0.35.0 - 2026-05-07
### Added
- add FlatPriceOracle support

### Removed
- remove "Load Existing Config" section

## 0.34.0 - 2026-05-05
### Added
- support ERC4626 oracle with underlying ISiloOracle plus aggregator-adapter fallback deploy

## 0.33.1 - 2026-04-27
### Fixed
- adjust some ui style

## 0.33.0 - 2026-04-27
### Added
- prompt wallet to add missing selected chain

### Fixed
- fix token swap in step 1 to keep metadata and resolved addresses in sync

## 0.32.0 - 2026-04-27
### Added
- add support for Mantle and MegaETH networks

## 0.31.0 - 2026-04-21
### Updated
- use multicall

## 0.30.0 - 2026-04-20
### Added
- discover IRM flat rate for configuration tree

## 0.29.3 - 2026-04-20
### Added
- support custom static IRM rate
- support batch tx for IRM verification
- support SiloConfig address as IRM verification input

## 0.28.0 - 2026-04-01
### Updated
- improve styles by apply brandkit 

## 0.27.1 - 2026-03-31
### Updated
- improve Supra oracle verification details: display Pair ID from on-chain config

## 0.27.0 - 2026-03-31
### Added
- Supra oracle support

## 0.26.0 - 2026-03-30
### Added
- add XDC support

### Fixed
- detect available oracles

## 0.25.4 - 2026-03-27
### Updated
- update vault oracle warning

## 0.25.3 - 2026-03-27
### Updated
- update vault oracle warning

## 0.25.2 - 2026-03-27
### Fixed
- fix verification `chain` param disappearing from URL

## 0.25.1 - 2026-03-27
### Fixed
- fix Safe URL prefix handling to support all chains available in the app (including aliases)

## 0.25.0 - 2026-03-26
### Added
- display base and quote tokens on verification page
- network selector

## 0.24.0 - 2026-03-26
### Updated
- add separate virtual tokens

## 0.23.1 - 2026-03-25
### Updated
- use chain argument in PR workflow

## 0.23.0 - 2026-03-25
### Added
- add chain argument to verification page, so we can switch blockchain automatically

## 0.22.2 - 2026-03-25
### Updated
- add bg animation

## 0.22.1 - 2026-03-25
### Fixed
- fix background image

## 0.22.0 - 2026-03-25
### Changed
- update UI to match new brand

## 0.21.0 - 2026-03-24
### Added
- discover and switch to blockchain on verification when siloConfig is known

## 0.20.0 - 2026-03-24
### Added
- IRM verification

## 0.19.2 - 2026-03-24
### Fixed
- fix logo path

## 0.19.1 - 2026-03-24
### Updated
- logo

## 0.19.0 - 2026-03-24
### Added
- add support for CustomMethod oracle

## [Unreleased]
## 0.18.2 - 2026-03-19
### Added
- ensure aggregator is not the same for two oracles

### Fixed
- external price

## 0.18.1 - 2026-03-19
### Added
- add verification for price when no oracle

### Updated
- print PTLinear data

## 0.18.0 - 2026-03-19
### Updated
- option to open PR requires price sources

## 0.17.1 - 2026-03-13
### Updated
- option to open PR for market with screenshot

## 0.17.0 - 2026-03-13
### Added
- option to open PR for market

## 0.16.0 - 2026-03-13
### Added
- display pending IRM
- display IRM history

## Updated
- display verification page based on silo address

## 0.15.1 - 2026-03-10
### Updated
- improve visualy verification page

## 0.15.0 - 2026-03-10
### Updated
- improve visualy verification page

## 0.14.0 - 2026-03-10
### Added
- display chainlink info on verification page

## 0.13.0 - 2026-03-09
### Updated
- add check for same quote token

## 0.12.2 - 2026-03-09
### Fixed
- ensure we can input hash for verification
- catch error when base and quote token are the same for chainlink

### Updated
- inprove PTLinear configuration section

### Removed
- remove SiloConfig version check

## 0.12.1 - 2026-03-05
### Fixed
- fix automatic redirection to verification

## 0.12.0 - 2026-03-05
### Added
- check contract versions against repository version
- support for Vault oracle with custom quote
- display IRM config

## 0.11.0 - 2026-03-04
### Updated
- added predefined options for chainlink aggregator, DAO

### Fixed
- fix some UI errors

## 0.10.0 - 2026-03-04
### Updated
- accept url as address
- predefined selector for quote token

## 0.9.1 - 2026-03-03
### Fixed
- fix behaviour on verification page

## 0.9.0 - 2026-03-03
### Added
- add support for manageable oracle
- add support for Silo V3

### Updated
- better validation

### Removed
- remove connected wallet as owner

## 0.8.0 - 2026-02-19
### Updated
- general UI improvements
- decimals offset

## 0.7.3 - 2026-02-18
### Fixed
- general fixes

## 0.7.2 - 2026-02-18
### Fixed
- fix backwards compatibility issue with cache

## 0.7.1 - 2026-02-18
### Fixed
- added clear cache to error page

## 0.7.0 - 2026-02-18
### Updated
- Make Wizard Home Page
- Display versions of all contracts in the verification step.

### Fixed
- fix cache issue by adding option to clear it

## 0.6.0 - 2026-02-16
### Added
- OKX support
- BNB support

### Changed
- lime layout

## 0.5.0 - 2026-02-12
### Added
- Injective support

## 0.4.0 - 2026-02-06
### Added
- market verification

## 0.3.1 - 2026-02-06
### Updated
- general UI improvements

## 0.3.0 - 2026-02-05
### Added
- pendle linear oracle support

### Fixed
- non-borrowable setup

## 0.2.1 - 2026-02-05
### Fixed
- improve error handling for invalid network on market verification

## 0.2.0 - 2026-02-05
### Added
- Configuration Tree

## 0.1.0 - 2026-02-04
### Added
- Oracle support: Chainlink V3 and OracleScaler
- Hook support: SiloHookV1, SiloHookV2, SiloHookV3.
- IRM support: Dynamic Kink Model and legacy IRM V2.
- Alpha disclaimer
