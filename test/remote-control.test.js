const test = require('node:test');
const assert = require('node:assert/strict');
const { applyRemoteControl, isValidRemoteControl, nativeKey } = require('../src/remote-control');

test('remote-control input accepts bounded pointer, mouse, and keyboard events only', () => {
  assert.equal(isValidRemoteControl({ type: 'pointer', x: 0.5, y: 1 }), true);
  assert.equal(isValidRemoteControl({ type: 'pointer', x: 1.1, y: 0 }), false);
  assert.equal(isValidRemoteControl({ type: 'button', button: 'left', down: true }), true);
  assert.equal(isValidRemoteControl({ type: 'button', button: 'other', down: true }), false);
  assert.equal(isValidRemoteControl({ type: 'scroll', deltaY: 6 }), false);
  assert.equal(isValidRemoteControl({ type: 'key', code: 'KeyA', modifiers: ['control'] }), true);
  assert.equal(isValidRemoteControl({ type: 'key', code: 'F24', modifiers: [] }), false);
  assert.equal(isValidRemoteControl({ type: 'key', code: 'KeyA', modifiers: ['unexpected'] }), false);
  assert.equal(nativeKey('ArrowLeft'), 'left');
  assert.equal(nativeKey('KeyQ'), 'q');
});

test('remote-control events map to native operations using normalized screen coordinates', () => {
  const calls = [];
  const nativeInput = {
    getScreenSize: () => ({ width: 1920, height: 1080 }),
    moveMouse: (...args) => calls.push(['move', ...args]),
    mouseClick: (...args) => calls.push(['click', ...args]),
    mouseToggle: (...args) => calls.push(['toggle', ...args]),
    scrollMouse: (...args) => calls.push(['scroll', ...args]),
    keyTap: (...args) => calls.push(['key', ...args])
  };
  applyRemoteControl({ type: 'pointer', x: 1, y: 0.5 }, nativeInput);
  applyRemoteControl({ type: 'button', button: 'left', down: true }, nativeInput);
  applyRemoteControl({ type: 'scroll', deltaY: -2 }, nativeInput);
  applyRemoteControl({ type: 'key', code: 'KeyA', modifiers: ['shift'] }, nativeInput);
  assert.deepEqual(calls, [
    ['move', 1919, 540],
    ['toggle', 'down', 'left'],
    ['scroll', 0, 2],
    ['key', 'a', ['shift']]
  ]);
  assert.throws(() => applyRemoteControl({ type: 'key', code: 'KeyA' }, nativeInput), /invalid/);
});
