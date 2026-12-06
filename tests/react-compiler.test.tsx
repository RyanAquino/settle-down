import { render } from '@testing-library/react-native';
import { Text } from 'react-native';
import { expo } from '@/app.json';
import { PressableScale } from '@/components/motion';

// What a compiled component calls for the cache of what it last rendered.
const runtime = jest.requireActual<{ c: (size: number) => unknown[] }>('react/compiler-runtime');

test('components run compiled by the React Compiler whenever a device bundle compiles them', async () => {
  const memoCache = jest.spyOn(runtime, 'c');
  await render(
    <PressableScale>
      <Text>Scan</Text>
    </PressableScale>,
  );
  // PressableScale has default props, which the compiler skips once coverage has
  // instrumented them, so this also fails if coverage ever reads a file before it.
  expect(memoCache.mock.calls.length > 0).toBe(expo.experiments.reactCompiler);
});
