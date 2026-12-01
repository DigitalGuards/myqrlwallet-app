jest.mock('expo-local-authentication', () => ({}));
jest.mock('../SeedStorageService', () => ({ __esModule: true, default: {} }));
jest.mock('../NativeBridge', () => ({
  __esModule: true,
  NATIVE_PIN_CHANGE_AMBIGUOUS_ERROR: 'ambiguous',
  NATIVE_PIN_COMMIT_ERROR: 'commit',
  default: {},
}));
jest.mock('../DeviceLoginState', () => ({
  __esModule: true,
  default: { disable: jest.fn(() => Promise.resolve()) },
}));
jest.mock('../Logger', () => ({ __esModule: true, default: { debug: jest.fn(), error: jest.fn() } }));

import BiometricService from '../BiometricService';
import { GracePin } from '../GracePin';

describe('the PIN held for the lock delay', () => {
  beforeEach(() => {
    GracePin.remember('1234', { documentGeneration: 1, documentId: 'doc' });
  });
  afterEach(() => {
    GracePin.clear();
  });

  it('is cleared when a PIN change is queued', () => {
    BiometricService.queuePinChange('1234', '5678');
    expect(GracePin.has()).toBe(false);
  });

  it('is cleared when Device Login is turned off', async () => {
    await BiometricService.disableDeviceLogin();
    expect(GracePin.has()).toBe(false);
  });

  it('is not cleared by dropping pending operations when the app is left', () => {
    BiometricService.clearPendingSecurityOperations('lock');
    expect(GracePin.has()).toBe(true);
  });
});
