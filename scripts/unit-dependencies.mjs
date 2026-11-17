import assert from 'node:assert/strict';
import { checkDependencies } from '../dist/utils/dependencies.js';

const warnings = [];
const warn = console.warn;
console.warn = message => warnings.push(message);
try {
  for (let timedOut = 0; timedOut < 3; timedOut++) {
    let index = 0;
    const tools = checkDependencies((_executable, _args, options) => {
      assert.equal(options.timeout, 60_000);
      if (index++ === timedOut) throw Object.assign(new Error('slow version check'), { code: 'ETIMEDOUT' });
      return 'version 1\r\nextra output';
    });
    assert.equal(tools.length, 3);
    assert.equal(tools[timedOut].version, 'unknown (timed out)');
    assert.equal(tools[(timedOut + 1) % 3].version, 'version 1');
    assert.equal(warnings.length, timedOut + 1);
    assert.match(warnings[timedOut], /^\[Boot\] Dependency check timed out /);
    assert.ok(warnings[timedOut].includes(JSON.stringify(tools[timedOut].executable)));
    assert.ok(!warnings[timedOut].includes('\n'));
  }
} finally {
  console.warn = warn;
}

for (const error of [Object.assign(new Error('missing binary'), { code: 'ENOENT' }), Object.assign(new Error('exit 1'), { status: 1 })]) {
  assert.throws(() => checkDependencies(() => { throw error; }), thrown => thrown === error);
}

const nodeVersion = Object.getOwnPropertyDescriptor(process.versions, 'node');
try {
  Object.defineProperty(process.versions, 'node', { value: '22.11.0', configurable: true });
  assert.throws(() => checkDependencies(() => assert.fail('must reject old Node before running tools')), { message: 'Node >=22.12 required' });
} finally {
  Object.defineProperty(process.versions, 'node', nodeVersion);
}

console.log('unit-dependencies: OK (timeouts, missing binary, non-zero exit, old Node)');
