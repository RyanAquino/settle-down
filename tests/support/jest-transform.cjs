// Jest's transformer for this project's own files: jest-expo's, plus the React
// Compiler whenever app.json has device bundles built with it.
//
// Expo CLI passes `experiments.reactCompiler` to babel-preset-expo, which then
// compiles every file outside node_modules. A compiled component keeps what it
// rendered until a prop, state or context it reads changes, so a screen that reads
// anything else goes stale on a phone, while its uncompiled source renders again and
// passes its tests. jest-expo leaves the compiler out; with it, the suite runs the
// code that ships.
//
// The compiler is a plugin of each file here, not the preset's own
// `supportsReactCompiler` caller flag: Babel runs a file's plugins before any
// preset's, and babel-jest adds coverage as one. With the flag, coverage instruments
// a file first and the compiler then skips most components (it cannot take an
// instrumented default prop or `useCallback`), so `--coverage`, which CI runs, would
// test other code than a plain run. Listed first, the compiler reads the source as a
// device build does. It is the copy babel-preset-expo itself depends on, left at its
// defaults: what the preset passes for a production bundle adds only an opt-out
// directive for Expo widgets, and this app has none.
const { dirname } = require('node:path');
const { transform } = require('jest-expo/jest-preset');
const { expo } = require('../../app.json');

const [babelJest, options] = transform['\\.[jt]sx?$'];
const dependencyOf = (file, name) => require.resolve(name, { paths: [dirname(file)] });
const reactCompiler = dependencyOf(
  dependencyOf(options.presets[0], 'babel-preset-expo'),
  'babel-plugin-react-compiler',
);

module.exports = require(babelJest).createTransformer({
  ...options,
  plugins: expo.experiments?.reactCompiler ? [reactCompiler] : [],
});
