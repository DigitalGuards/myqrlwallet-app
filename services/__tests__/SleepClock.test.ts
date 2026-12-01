const mockNative: { elapsedMs: jest.Mock<unknown, []> | undefined } = { elapsedMs: undefined };
let mockModule: { elapsedMs: () => unknown } | null = null;
jest.mock('expo', () => ({ requireOptionalNativeModule: () => mockModule }));

function load() {
  let loaded: typeof import('../../modules/sleep-clock') | undefined;
  jest.isolateModules(() => {
    loaded = jest.requireActual('../../modules/sleep-clock');
  });
  if (!loaded) throw new Error('Module did not load');
  return loaded;
}

describe('sleepClockMs', () => {
  beforeEach(() => {
    mockNative.elapsedMs = jest.fn<unknown, []>();
    mockModule = { elapsedMs: () => mockNative.elapsedMs?.() };
  });

  it('returns the native reading', () => {
    mockNative.elapsedMs?.mockReturnValue(12_345);
    expect(load().sleepClockMs()).toBe(12_345);
  });

  it('is null when the module is missing', () => {
    mockModule = null;
    expect(load().sleepClockMs()).toBeNull();
  });

  it('is null when the module throws', () => {
    mockNative.elapsedMs?.mockImplementation(() => { throw new Error('native failure'); });
    expect(load().sleepClockMs()).toBeNull();
  });

  it.each([Number.NaN, Number.POSITIVE_INFINITY, -1, '5', undefined, null])(
    'is null for the reading %p',
    (value) => {
      mockNative.elapsedMs?.mockReturnValue(value);
      expect(load().sleepClockMs()).toBeNull();
    },
  );
});
