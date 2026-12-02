jest.mock('expo-local-authentication', () => ({
  authenticateAsync: jest.fn(() => Promise.resolve({ success: true })),
}));
jest.mock('../SeedStorageService', () => ({
  __esModule: true,
  default: { getWalletGeneration: jest.fn(() => 0), isWalletGenerationCurrent: jest.fn(() => true) },
}));
jest.mock('../NativeBridge', () => ({
  __esModule: true,
  NATIVE_PIN_CHANGE_AMBIGUOUS_ERROR: 'ambiguous',
  NATIVE_PIN_COMMIT_ERROR: 'commit',
  default: { verifyPin: jest.fn() },
}));
jest.mock('../DeviceLoginState', () => ({ __esModule: true, default: {} }));
jest.mock('../Logger', () => ({ __esModule: true, default: { debug: jest.fn(), error: jest.fn(), warn: jest.fn() } }));

import * as LocalAuthentication from 'expo-local-authentication';
import AsyncStorage from '@react-native-async-storage/async-storage';
import BiometricService from '../BiometricService';
import NativeBridge from '../NativeBridge';
import { isApprovalPinRequired, resetApprovalPinForTests, setApprovalPinRequired } from '../ApprovalPin';

const bridge = jest.mocked(NativeBridge);

describe('turning off the approval PIN switch', () => {
  beforeEach(async () => {
    resetApprovalPinForTests();
    bridge.verifyPin.mockReset();
    BiometricService.clearPendingSecurityOperations();
    await setApprovalPinRequired(true);
  });

  it('turns off only with a verified wallet PIN', async () => {
    bridge.verifyPin.mockResolvedValue({ success: true });
    BiometricService.queueApprovalPinOff('123456');
    await expect(BiometricService.executePendingApprovalPinOff()).resolves.toEqual({ success: true });
    expect(bridge.verifyPin.mock.calls).toEqual([['123456', 30000]]);
    expect(isApprovalPinRequired()).toBe(false);
  });

  it('keeps the PIN nowhere after the one check', async () => {
    bridge.verifyPin.mockResolvedValue({ success: true });
    BiometricService.queueApprovalPinOff('123456');
    await BiometricService.executePendingApprovalPinOff();
    expect(BiometricService.hasPendingApprovalPinOff()).toBe(false);
    bridge.verifyPin.mockClear();
    await expect(BiometricService.executePendingApprovalPinOff()).resolves.toEqual({ success: false });
    expect(bridge.verifyPin.mock.calls).toHaveLength(0);
  });

  it.each([
    ['a wrong PIN, with the page counting the attempt', { success: false, error: 'Incorrect PIN. 4 attempts remaining.' }],
    ['a locked-out wallet', { success: false, error: 'Too many failed attempts. Please wait 5 minutes.' }],
    ['a page that is not ready', { success: false, error: 'Web app not ready. Please try again.' }],
    ['no answer from the page', { success: false, error: 'Timed out' }],
  ])('stays on after %s and passes the page text on', async (_name, answer) => {
    bridge.verifyPin.mockResolvedValue(answer);
    BiometricService.queueApprovalPinOff('123456');
    await expect(BiometricService.executePendingApprovalPinOff()).resolves.toEqual({
      success: false,
      error: answer.error,
    });
    expect(isApprovalPinRequired()).toBe(true);
  });

  it('stays on when the check throws', async () => {
    bridge.verifyPin.mockRejectedValue(new Error('bridge failure'));
    BiometricService.queueApprovalPinOff('123456');
    await expect(BiometricService.executePendingApprovalPinOff()).resolves.toEqual({ success: false });
    expect(isApprovalPinRequired()).toBe(true);
  });

  it('never asks the phone check, so the phone check alone cannot turn it off', async () => {
    bridge.verifyPin.mockResolvedValue({ success: false, error: 'Incorrect PIN. 4 attempts remaining.' });
    BiometricService.queueApprovalPinOff('000000');
    await BiometricService.executePendingApprovalPinOff();
    expect(jest.mocked(LocalAuthentication.authenticateAsync)).not.toHaveBeenCalled();
    expect(isApprovalPinRequired()).toBe(true);
  });

  it('drops a queued PIN when the app is left (pending operations are cleared)', async () => {
    BiometricService.queueApprovalPinOff('123456');
    BiometricService.clearPendingSecurityOperations('lock');
    expect(BiometricService.hasPendingApprovalPinOff()).toBe(false);
    await expect(BiometricService.executePendingApprovalPinOff()).resolves.toEqual({ success: false });
    expect(bridge.verifyPin.mock.calls).toHaveLength(0);
  });

  it('stays on when the wallet changed during the check', async () => {
    bridge.verifyPin.mockImplementation(() => {
      BiometricService.clearPendingSecurityOperations();
      return Promise.resolve({ success: true });
    });
    BiometricService.queueApprovalPinOff('123456');
    await expect(BiometricService.executePendingApprovalPinOff()).resolves.toEqual({
      success: false,
      reason: 'stale',
    });
    expect(isApprovalPinRequired()).toBe(true);
  });

  it('gives its own reason when the PIN was right and the save failed, and stays on', async () => {
    bridge.verifyPin.mockResolvedValue({ success: true });
    jest.mocked(AsyncStorage.setItem)
      .mockRejectedValueOnce(new Error('disk full'))
      .mockRejectedValueOnce(new Error('disk full'));
    BiometricService.queueApprovalPinOff('123456');
    await expect(BiometricService.executePendingApprovalPinOff()).resolves.toEqual({
      success: false,
      reason: 'save',
    });
    expect(isApprovalPinRequired()).toBe(true);
  });
});
