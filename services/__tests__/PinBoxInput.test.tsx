import { act, type ReactElement } from 'react';
import { Platform, type TextInput } from 'react-native';
import { PinBoxInput } from '../../components/PinBoxInput';
import { isRecord } from '../guards';

interface TestInstance {
  type: unknown;
  props: Record<string, unknown>;
  findAll: (predicate: (node: TestInstance) => boolean) => TestInstance[];
}

interface TestRenderer {
  root: TestInstance;
  unmount: () => void;
}

function isNativeTestRenderer(value: unknown): value is {
  create: (element: ReactElement) => Promise<TestRenderer>;
} {
  return isRecord(value) && typeof value.create === 'function';
}

const rendererModule: unknown = jest.requireActual('@react-native/jest-preset/jest/renderer');
if (!isNativeTestRenderer(rendererModule)) throw new TypeError('Missing native test renderer');
const nativeTestRenderer = rendererModule;

function pressBoxes(screen: TestRenderer) {
  const [boxes] = screen.root.findAll(
    (node) => typeof node.props.onPress === 'function' && node.props.accessibilityElementsHidden === true,
  );
  const onPress = boxes?.props.onPress;
  if (typeof onPress !== 'function') throw new TypeError('Missing onPress on the PIN boxes');
  act(() => {
    Reflect.apply(onPress, boxes?.props, []);
  });
}

describe('PinBoxInput', () => {
  let screen: TestRenderer | undefined;
  const calls: string[] = [];
  const field = {
    focused: false,
    isFocused() {
      return this.focused;
    },
    blur: () => calls.push('blur'),
    focus: () => calls.push('focus'),
  };

  async function render() {
    const inputRef: { current: TextInput | null } = { current: null };
    await act(async () => {
      screen = await nativeTestRenderer.create(
        <PinBoxInput value="" onChangeText={jest.fn()} inputRef={inputRef} />,
      );
    });
    // Swap the mounted TextInput for the recording stand-in.
    Object.defineProperty(inputRef, 'current', { value: field, configurable: true });
  }

  beforeEach(() => {
    calls.length = 0;
    field.focused = false;
  });

  afterEach(() => {
    act(() => screen?.unmount());
    jest.restoreAllMocks();
    screen = undefined;
  });

  it('on Android blurs and then focuses a field that already has focus', async () => {
    // React Native ignores focus() on the focused field, so without the blur
    // a press could not bring back a keyboard that was hidden underneath.
    jest.replaceProperty(Platform, 'OS', 'android');
    await render();
    field.focused = true;
    pressBoxes(required(screen));
    expect(calls).toEqual(['blur', 'focus']);
  });

  it('on Android only focuses a field that has no focus', async () => {
    jest.replaceProperty(Platform, 'OS', 'android');
    await render();
    pressBoxes(required(screen));
    expect(calls).toEqual(['focus']);
  });

  it('on iOS only focuses, even when the field has focus', async () => {
    // A tap while typing must not resign and retake first responder.
    jest.replaceProperty(Platform, 'OS', 'ios');
    await render();
    field.focused = true;
    pressBoxes(required(screen));
    expect(calls).toEqual(['focus']);
  });
});

function required<T>(value: T | undefined): T {
  if (value === undefined) throw new Error('Missing test renderer');
  return value;
}
