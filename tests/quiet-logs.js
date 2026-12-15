// Loaded by `npm test` (-r) before each test file. The app prints a lot of progress lines while it
// starts; in a test file that output shares stdout with Node's test runner protocol, and heavy
// output has intermittently garbled it ("Unable to deserialize cloned data..."). Silence the
// app's console.log / info / debug / warn during tests; console.error still prints.
// Set TEST_VERBOSE=1 to see everything.
if (!process.env.TEST_VERBOSE) {
  const noop = () => {};
  console.log = noop;
  console.info = noop;
  console.debug = noop;
  console.warn = noop;
}
