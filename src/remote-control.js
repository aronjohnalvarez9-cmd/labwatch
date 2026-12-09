const KEY_NAMES = new Map([
  ['Enter', 'enter'],
  ['NumpadEnter', 'enter'],
  ['Backspace', 'backspace'],
  ['Tab', 'tab'],
  ['Escape', 'escape'],
  ['Space', 'space'],
  ['Delete', 'delete'],
  ['ArrowLeft', 'left'],
  ['ArrowRight', 'right'],
  ['ArrowUp', 'up'],
  ['ArrowDown', 'down'],
  ['Home', 'home'],
  ['End', 'end'],
  ['PageUp', 'pageup'],
  ['PageDown', 'pagedown'],
  ['Minus', '-'],
  ['Equal', '='],
  ['BracketLeft', '['],
  ['BracketRight', ']'],
  ['Backslash', '\\'],
  ['Semicolon', ';'],
  ['Quote', "'"],
  ['Backquote', '`'],
  ['Comma', ','],
  ['Period', '.'],
  ['Slash', '/']
]);
const pressedButtons = new Set();
let cachedNativeInput;

function nativeKey(code) {
  if (KEY_NAMES.has(code)) return KEY_NAMES.get(code);
  if (/^Key[A-Z]$/.test(code)) return code.slice(3).toLowerCase();
  if (/^Digit[0-9]$/.test(code)) return code.slice(5);
  if (/^Numpad[0-9]$/.test(code)) return `numpad_${code.slice(6)}`;
  if (/^F(?:[1-9]|1[0-2])$/.test(code)) return code.toLowerCase();
  return null;
}

function isValidRemoteControl(input) {
  if (!input || typeof input !== 'object') return false;
  if (input.type === 'pointer') {
    return Number.isFinite(input.x) && input.x >= 0 && input.x <= 1 &&
      Number.isFinite(input.y) && input.y >= 0 && input.y <= 1;
  }
  if (input.type === 'click') return ['left', 'middle', 'right'].includes(input.button);
  if (input.type === 'button') return ['left', 'middle', 'right'].includes(input.button) && typeof input.down === 'boolean';
  if (input.type === 'scroll') return Number.isInteger(input.deltaY) && Math.abs(input.deltaY) <= 5;
  if (input.type === 'key') {
    return typeof input.code === 'string' && nativeKey(input.code) !== null &&
      Array.isArray(input.modifiers) && input.modifiers.length <= 4 &&
      input.modifiers.every((modifier) => ['shift', 'control', 'alt', 'meta'].includes(modifier));
  }
  return false;
}

function loadNativeInput(platform = process.platform) {
  if (platform !== 'win32' && platform !== 'darwin') {
    throw new Error('Remote keyboard and mouse control is supported on Windows and macOS only.');
  }
  if (!cachedNativeInput) cachedNativeInput = require(`@nut-tree-fork/libnut-${platform}`);
  return cachedNativeInput;
}

function applyRemoteControl(input, nativeInput) {
  if (!isValidRemoteControl(input)) throw new Error('Remote control input is invalid.');
  const controller = nativeInput || loadNativeInput();
  if (input.type === 'pointer') {
    const size = controller.getScreenSize();
    controller.moveMouse(
      Math.min(size.width - 1, Math.round(input.x * size.width)),
      Math.min(size.height - 1, Math.round(input.y * size.height))
    );
    return;
  }
  if (input.type === 'click') {
    controller.mouseClick(input.button);
    return;
  }
  if (input.type === 'button') {
    controller.mouseToggle(input.down ? 'down' : 'up', input.button);
    if (!nativeInput) {
      if (input.down) pressedButtons.add(input.button);
      else pressedButtons.delete(input.button);
    }
    return;
  }
  if (input.type === 'scroll') {
    controller.scrollMouse(0, -input.deltaY);
    return;
  }
  controller.keyTap(nativeKey(input.code), input.modifiers);
}

function releaseRemoteButtons() {
  if (!cachedNativeInput) return;
  for (const button of pressedButtons) cachedNativeInput.mouseToggle('up', button);
  pressedButtons.clear();
}

module.exports = { applyRemoteControl, isValidRemoteControl, nativeKey, releaseRemoteButtons };
