import { isUsableContractVersion, preferContractVersion } from '@/utils/siloLensVersions'

describe('preferContractVersion', () => {
  it('keeps a real Silo Lens version', () => {
    expect(preferContractVersion('Silo 4.1.3', 'other')).toBe('Silo 4.1.3')
  })

  it('uses VERSION() when the lens reports legacy or an empty string', () => {
    expect(preferContractVersion('legacy', 'Silo 4.1.3')).toBe('Silo 4.1.3')
    expect(preferContractVersion('', 'Silo 4.1.3')).toBe('Silo 4.1.3')
    expect(preferContractVersion('Not a contract', 'Silo 4.1.3')).toBe('Silo 4.1.3')
  })

  it('does not treat the empty-version placeholder as a fetched version', () => {
    expect(preferContractVersion('—', 'Silo 2.0.0')).toBe('Silo 2.0.0')
    expect(isUsableContractVersion('—')).toBe(false)
    expect(isUsableContractVersion('')).toBe(false)
  })
})
