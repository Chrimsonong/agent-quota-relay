import test from 'node:test';
import assert from 'node:assert/strict';

import { computePopoverBounds, positionFits } from '../src/main/placement.mjs';

const SIZE = { width: 400, height: 600 };

function assertInside(bounds, workArea) {
  assert.ok(Number.isInteger(bounds.x), `x is not an integer: ${bounds.x}`);
  assert.ok(Number.isInteger(bounds.y), `y is not an integer: ${bounds.y}`);
  assert.ok(Number.isInteger(bounds.width), `width is not an integer: ${bounds.width}`);
  assert.ok(Number.isInteger(bounds.height), `height is not an integer: ${bounds.height}`);
  assert.ok(bounds.x >= workArea.x, 'left edge outside work area');
  assert.ok(bounds.y >= workArea.y, 'top edge outside work area');
  assert.ok(bounds.x + bounds.width <= workArea.x + workArea.width, 'right edge outside work area');
  assert.ok(bounds.y + bounds.height <= workArea.y + workArea.height, 'bottom edge outside work area');
}

test('places the panel above a bottom taskbar', () => {
  const display = { workArea: { x: 0, y: 0, width: 1920, height: 1040 } };
  const tray = { x: 1700, y: 1040, width: 24, height: 24 };

  const bounds = computePopoverBounds({ tray, display, size: SIZE });

  assert.deepEqual(bounds, { x: 1512, y: 432, width: 400, height: 600 });
  assertInside(bounds, display.workArea);
});

test('places the panel below a top taskbar', () => {
  const display = { workArea: { x: 0, y: 40, width: 1920, height: 1040 } };
  const tray = { x: 1700, y: 8, width: 24, height: 24 };

  const bounds = computePopoverBounds({ tray, display, size: SIZE });

  assert.deepEqual(bounds, { x: 1512, y: 40, width: 400, height: 600 });
  assertInside(bounds, display.workArea);
});

test('places the panel to the right of a left taskbar', () => {
  const display = { workArea: { x: 48, y: 0, width: 1872, height: 1080 } };
  const tray = { x: 12, y: 500, width: 24, height: 24 };

  const bounds = computePopoverBounds({ tray, display, size: SIZE });

  assert.deepEqual(bounds, { x: 48, y: 212, width: 400, height: 600 });
  assertInside(bounds, display.workArea);
});

test('places the panel to the left of a right taskbar', () => {
  const display = { workArea: { x: 0, y: 0, width: 1872, height: 1080 } };
  const tray = { x: 1878, y: 500, width: 24, height: 24 };

  const bounds = computePopoverBounds({ tray, display, size: SIZE });

  assert.deepEqual(bounds, { x: 1470, y: 212, width: 400, height: 600 });
  assertInside(bounds, display.workArea);
});

test('keeps the panel inside a secondary display with negative coordinates', () => {
  const display = { workArea: { x: -1920, y: -1080, width: 1920, height: 1040 } };
  const tray = { x: -100, y: -40, width: 24, height: 24 };

  const bounds = computePopoverBounds({ tray, display, size: SIZE });

  assert.deepEqual(bounds, { x: -400, y: -648, width: 400, height: 600 });
  assertInside(bounds, display.workArea);
});

test('falls back to the cursor when the tray icon is in the overflow area', () => {
  const display = { workArea: { x: 0, y: 0, width: 1920, height: 1040 } };
  const point = { x: 1500, y: 1040 };

  for (const tray of [null, undefined, { x: 0, y: 0, width: 0, height: 0 }]) {
    const bounds = computePopoverBounds({ tray, point, display, size: SIZE });
    assert.deepEqual(bounds, { x: 1300, y: 432, width: 400, height: 600 });
    assertInside(bounds, display.workArea);
  }
});

test('falls back to the bottom-right corner when neither tray nor cursor is known', () => {
  const display = { workArea: { x: 0, y: 0, width: 1920, height: 1040 } };

  const bounds = computePopoverBounds({ tray: null, display, size: SIZE });

  assert.deepEqual(bounds, { x: 1320, y: 432, width: 400, height: 600 });
  assertInside(bounds, display.workArea);
});

test('shrinks the panel to the work area when the requested size does not fit', () => {
  const display = { workArea: { x: 100, y: 50, width: 800, height: 600 } };
  const tray = { x: 850, y: 650, width: 24, height: 24 };

  const bounds = computePopoverBounds({ tray, display, size: { width: 1000, height: 900 } });

  assert.deepEqual(bounds, { x: 100, y: 50, width: 800, height: 600 });
  assertInside(bounds, display.workArea);
});

test('always returns integers inside the work area for fractional inputs', () => {
  const cases = [
    {
      display: { workArea: { x: 0, y: 0, width: 1920, height: 1040 } },
      tray: { x: 1000.4, y: 1039.6, width: 23.3, height: 23.2 },
      point: { x: 0, y: 0 },
    },
    {
      display: { workArea: { x: -1280, y: -200, width: 1280, height: 984 } },
      tray: { x: -100.7, y: 784.2, width: 23.4, height: 23.1 },
      point: { x: -640, y: -150 },
    },
    {
      display: { workArea: { x: 0, y: 0, width: 1920, height: 1040 } },
      tray: null,
      point: { x: 1500.5, y: 1039.5 },
    },
    {
      display: { workArea: { x: 100, y: 50, width: 800, height: 600 } },
      tray: { x: 850, y: 650, width: 24, height: 24 },
      size: { width: 1000, height: 900 },
    },
  ];

  for (const { display, tray, point, size = SIZE } of cases) {
    const bounds = computePopoverBounds({ tray, point, display, size });
    assertInside(bounds, display.workArea);
  }
});

test('accepts a remembered position that still fits a work area', () => {
  const displays = [{ workArea: { x: 0, y: 0, width: 1920, height: 1040 } }];
  assert.equal(positionFits({ x: 1512, y: 432, size: SIZE, displays }), true);
});

test('rejects remembered positions off screen or hanging over an edge', () => {
  const displays = [
    { workArea: { x: 0, y: 0, width: 1920, height: 1040 } },
    { workArea: { x: -1920, y: -1080, width: 1920, height: 1040 } },
  ];

  // The monitor that used to hold the panel is gone.
  assert.equal(positionFits({ x: 5000, y: 300, size: SIZE, displays }), false);
  assert.equal(positionFits({ x: -3000, y: -900, size: SIZE, displays }), false);
  assert.equal(positionFits({ x: 1521, y: 440, size: SIZE, displays: [displays[0]] }), false);
  assert.equal(positionFits({ x: 1512, y: 441, size: SIZE, displays: [displays[0]] }), false);
  assert.equal(positionFits({ x: -1, y: 0, size: SIZE, displays: [displays[0]] }), false);

  // An exact fit on the secondary display with negative coordinates is fine.
  assert.equal(positionFits({ x: -400, y: -648, size: SIZE, displays }), true);
});
