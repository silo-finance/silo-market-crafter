import { maxPriceDecimalsForCustomMethodVersion } from '@/utils/customMethodPriceDecimals'

describe('maxPriceDecimalsForCustomMethodVersion', () => {
  it('allows 36 decimals from version 4.31.0 upward', () => {
    expect(maxPriceDecimalsForCustomMethodVersion('4.31.0')).toBe(36)
    expect(maxPriceDecimalsForCustomMethodVersion('v4.31.0')).toBe(36)
    expect(maxPriceDecimalsForCustomMethodVersion('4.31')).toBe(36)
    expect(maxPriceDecimalsForCustomMethodVersion('4.31.1')).toBe(36)
    expect(maxPriceDecimalsForCustomMethodVersion('CustomMethodOracle 5.0.0')).toBe(36)
  })

  it('keeps 18 decimals below 4.31.0', () => {
    expect(maxPriceDecimalsForCustomMethodVersion('4.30.9')).toBe(18)
    expect(maxPriceDecimalsForCustomMethodVersion('3.99.0')).toBe(18)
  })

  it('treats a missing or legacy version as the older cap', () => {
    expect(maxPriceDecimalsForCustomMethodVersion(null)).toBe(18)
    expect(maxPriceDecimalsForCustomMethodVersion(undefined)).toBe(18)
    expect(maxPriceDecimalsForCustomMethodVersion('')).toBe(18)
    expect(maxPriceDecimalsForCustomMethodVersion('legacy')).toBe(18)
    expect(maxPriceDecimalsForCustomMethodVersion('—')).toBe(18)
  })
})
