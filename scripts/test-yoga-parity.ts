/**
 * Layout parity fixtures for the native layout engine
 * (lib/hollow/yoga). Expected coordinates were captured from the
 * previous external engine before it was removed, on the same
 * builder code, so these pin the semantics hollow depends on:
 * border-box sizing, stretch/grow/shrink/wrap, percent against
 * definite and indefinite parents, reverse directions,
 * align-content distribution, absolute positioning, baseline,
 * and integer pixel-grid rounding.
 *
 * Differential testing before removal (Dec 27, 2026), native vs
 * previous engine on randomized trees: single-feature families
 * 95-100% exact node coordinates; adversarial all-features trees
 * ~50% exact / ~64% within 5px, with remaining deviations in
 * min/max freeze redistribution, wrap align-content spacing, and
 * one grow/shrink interaction quirk.
 *
 * Run: npm run test:yoga-parity
 */

import assert from 'node:assert/strict';
import Yoga from '../lib/hollow/yoga/index';

type Build = (Y: any) => any;
const cases: Record<string, Build> = {
  'column stretch': (Y) => { const r=Y.Node.create(); r.setWidth(200); const a=Y.Node.create(); a.setHeight(10); r.insertChild(a,0); return r; },
  'row grow': (Y) => { const r=Y.Node.create(); r.setWidth(300); r.setFlexDirection(Y.FLEX_DIRECTION_ROW); const a=Y.Node.create(); a.setFlexGrow(1); a.setHeight(10); r.insertChild(a,0); const b=Y.Node.create(); b.setWidth(50); b.setHeight(10); r.insertChild(b,1); return r; },
  'row wrap': (Y) => { const r=Y.Node.create(); r.setWidth(100); r.setFlexDirection(Y.FLEX_DIRECTION_ROW); r.setFlexWrap(Y.WRAP_WRAP); for(let i=0;i<4;i++){const a=Y.Node.create();a.setWidth(60);a.setHeight(10);r.insertChild(a,i);} return r; },
  'column auto height children percent': (Y) => { const r=Y.Node.create(); r.setWidth(200); const a=Y.Node.create(); a.setWidthPercent(50); a.setHeight(10); r.insertChild(a,0); return r; },
  'nested row in column': (Y) => { const r=Y.Node.create(); r.setWidth(400); const a=Y.Node.create(); a.setFlexDirection(Y.FLEX_DIRECTION_ROW); for(let i=0;i<3;i++){const c=Y.Node.create();c.setWidth(50);c.setHeight(10);a.insertChild(c,i);} r.insertChild(a,0); return r; },
  'row item auto width nested column': (Y) => { const r=Y.Node.create(); r.setWidth(400); r.setFlexDirection(Y.FLEX_DIRECTION_ROW); const a=Y.Node.create(); for(let i=0;i<2;i++){const c=Y.Node.create();c.setWidth(70);c.setHeight(10);a.insertChild(c,i);} r.insertChild(a,0); const b=Y.Node.create(); b.setWidth(30); b.setHeight(10); r.insertChild(b,1); return r; },
  'column-reverse justify space-between': (Y) => { const r=Y.Node.create(); r.setWidth(200); r.setHeight(100); r.setFlexDirection(Y.FLEX_DIRECTION_COLUMN_REVERSE); r.setJustifyContent(Y.JUSTIFY_SPACE_BETWEEN); const a=Y.Node.create(); a.setHeight(10); r.insertChild(a,0); const b=Y.Node.create(); b.setHeight(20); r.insertChild(b,1); return r; },
  'row-reverse wrap': (Y) => { const r=Y.Node.create(); r.setWidth(100); r.setFlexDirection(Y.FLEX_DIRECTION_ROW_REVERSE); r.setFlexWrap(Y.WRAP_WRAP); for(let i=0;i<4;i++){const a=Y.Node.create();a.setWidth(60);a.setHeight(10);r.insertChild(a,i);} return r; },
  'alignContent center wrap definite': (Y) => { const r=Y.Node.create(); r.setWidth(100); r.setHeight(100); r.setFlexDirection(Y.FLEX_DIRECTION_ROW); r.setFlexWrap(Y.WRAP_WRAP); r.setAlignContent(Y.ALIGN_CENTER); for(let i=0;i<4;i++){const a=Y.Node.create();a.setWidth(60);a.setHeight(10);r.insertChild(a,i);} return r; },
  'shrink basis auto content': (Y) => { const r=Y.Node.create(); r.setWidth(100); r.setFlexDirection(Y.FLEX_DIRECTION_ROW); const a=Y.Node.create(); a.setFlexShrink(1); const c=Y.Node.create(); c.setWidth(160); c.setHeight(10); a.insertChild(c,0); r.insertChild(a,0); return r; },
  'maxWidth smaller than minWidth': (Y) => { const r=Y.Node.create(); r.setWidth(200); const a=Y.Node.create(); a.setWidth(100); a.setMinWidth(80); a.setMaxWidth(50); a.setHeight(10); r.insertChild(a,0); return r; },
  'percent margin? n/a padding percent height child': (Y) => { const r=Y.Node.create(); r.setWidth(200); r.setHeight(100); const a=Y.Node.create(); a.setHeightPercent(50); r.insertChild(a,0); return r; },
  'flex item cross percent': (Y) => { const r=Y.Node.create(); r.setWidth(200); r.setHeight(100); r.setFlexDirection(Y.FLEX_DIRECTION_ROW); const a=Y.Node.create(); a.setWidth(50); a.setHeightPercent(50); r.insertChild(a,0); return r; },
  'column item main percent height definite': (Y) => { const r=Y.Node.create(); r.setWidth(200); r.setHeight(100); const a=Y.Node.create(); a.setHeightPercent(50); r.insertChild(a,0); const b=Y.Node.create(); b.setHeight(10); r.insertChild(b,1); return r; },
  'absolute percent left n/a abs auto size content': (Y) => { const r=Y.Node.create(); r.setWidth(200); r.setHeight(100); const a=Y.Node.create(); a.setPositionType(Y.POSITION_TYPE_ABSOLUTE); a.setPosition(Y.EDGE_LEFT,10); a.setPosition(Y.EDGE_TOP,10); const c=Y.Node.create(); c.setWidth(40); c.setHeight(15); a.insertChild(c,0); r.insertChild(a,0); return r; },
  'wrap-reverse alignContent flex-end': (Y) => { const r=Y.Node.create(); r.setWidth(100); r.setHeight(100); r.setFlexDirection(Y.FLEX_DIRECTION_ROW); r.setFlexWrap(Y.WRAP_WRAP_REVERSE); r.setAlignContent(Y.ALIGN_FLEX_END); for(let i=0;i<4;i++){const a=Y.Node.create();a.setWidth(60);a.setHeight(10);r.insertChild(a,i);} return r; },
  'column wrap': (Y) => { const r=Y.Node.create(); r.setWidth(200); r.setHeight(50); r.setFlexWrap(Y.WRAP_WRAP); for(let i=0;i<4;i++){const a=Y.Node.create();a.setWidth(60);a.setHeight(30);r.insertChild(a,i);} return r; },
  'row align baseline definite cross': (Y) => { const r=Y.Node.create(); r.setWidth(200); r.setHeight(100); r.setFlexDirection(Y.FLEX_DIRECTION_ROW); r.setAlignItems(Y.ALIGN_BASELINE); const a=Y.Node.create(); a.setWidth(50); a.setHeight(10); r.insertChild(a,0); const b=Y.Node.create(); b.setWidth(50); b.setHeight(30); r.insertChild(b,1); return r; },
};

const expected: Record<string, number[][]> = {
  "column stretch": [
    [
      0,
      0,
      200,
      10
    ],
    [
      0,
      0,
      200,
      10
    ]
  ],
  "row grow": [
    [
      0,
      0,
      300,
      10
    ],
    [
      0,
      0,
      250,
      10
    ],
    [
      250,
      0,
      50,
      10
    ]
  ],
  "row wrap": [
    [
      0,
      0,
      100,
      40
    ],
    [
      0,
      0,
      60,
      10
    ],
    [
      0,
      10,
      60,
      10
    ],
    [
      0,
      20,
      60,
      10
    ],
    [
      0,
      30,
      60,
      10
    ]
  ],
  "column auto height children percent": [
    [
      0,
      0,
      200,
      10
    ],
    [
      0,
      0,
      100,
      10
    ]
  ],
  "nested row in column": [
    [
      0,
      0,
      400,
      10
    ],
    [
      0,
      0,
      400,
      10
    ],
    [
      0,
      0,
      50,
      10
    ],
    [
      50,
      0,
      50,
      10
    ],
    [
      100,
      0,
      50,
      10
    ]
  ],
  "row item auto width nested column": [
    [
      0,
      0,
      400,
      20
    ],
    [
      0,
      0,
      70,
      20
    ],
    [
      0,
      0,
      70,
      10
    ],
    [
      0,
      10,
      70,
      10
    ],
    [
      70,
      0,
      30,
      10
    ]
  ],
  "column-reverse justify space-between": [
    [
      0,
      0,
      200,
      100
    ],
    [
      0,
      90,
      200,
      10
    ],
    [
      0,
      0,
      200,
      20
    ]
  ],
  "row-reverse wrap": [
    [
      0,
      0,
      100,
      40
    ],
    [
      40,
      0,
      60,
      10
    ],
    [
      40,
      10,
      60,
      10
    ],
    [
      40,
      20,
      60,
      10
    ],
    [
      40,
      30,
      60,
      10
    ]
  ],
  "alignContent center wrap definite": [
    [
      0,
      0,
      100,
      100
    ],
    [
      0,
      30,
      60,
      10
    ],
    [
      0,
      40,
      60,
      10
    ],
    [
      0,
      50,
      60,
      10
    ],
    [
      0,
      60,
      60,
      10
    ]
  ],
  "shrink basis auto content": [
    [
      0,
      0,
      100,
      10
    ],
    [
      0,
      0,
      100,
      10
    ],
    [
      0,
      0,
      160,
      10
    ]
  ],
  "maxWidth smaller than minWidth": [
    [
      0,
      0,
      200,
      10
    ],
    [
      0,
      0,
      80,
      10
    ]
  ],
  "percent margin? n/a padding percent height child": [
    [
      0,
      0,
      200,
      100
    ],
    [
      0,
      0,
      200,
      50
    ]
  ],
  "flex item cross percent": [
    [
      0,
      0,
      200,
      100
    ],
    [
      0,
      0,
      50,
      50
    ]
  ],
  "column item main percent height definite": [
    [
      0,
      0,
      200,
      100
    ],
    [
      0,
      0,
      200,
      50
    ],
    [
      0,
      50,
      200,
      10
    ]
  ],
  "absolute percent left n/a abs auto size content": [
    [
      0,
      0,
      200,
      100
    ],
    [
      10,
      10,
      40,
      15
    ],
    [
      0,
      0,
      40,
      15
    ]
  ],
  "wrap-reverse alignContent flex-end": [
    [
      0,
      0,
      100,
      100
    ],
    [
      0,
      30,
      60,
      10
    ],
    [
      0,
      20,
      60,
      10
    ],
    [
      0,
      10,
      60,
      10
    ],
    [
      0,
      0,
      60,
      10
    ]
  ],
  "column wrap": [
    [
      0,
      0,
      200,
      50
    ],
    [
      0,
      0,
      60,
      30
    ],
    [
      60,
      0,
      60,
      30
    ],
    [
      120,
      0,
      60,
      30
    ],
    [
      180,
      0,
      60,
      30
    ]
  ],
  "row align baseline definite cross": [
    [
      0,
      0,
      200,
      100
    ],
    [
      0,
      20,
      50,
      10
    ],
    [
      50,
      0,
      50,
      30
    ]
  ]
};

function collect(node: any, out: number[][] = []): number[][] {
  const l = node.getComputedLayout();
  out.push([l.left, l.top, l.width, l.height]);
  for (let i = 0; i < node.getChildCount(); i++) collect(node.getChild(i), out);
  return out;
}

let passed = 0;
for (const [name, build] of Object.entries(cases)) {
  const root = build(Yoga);
  root.calculateLayout(undefined, undefined, Yoga.DIRECTION_LTR);
  assert.deepEqual(collect(root), expected[name], name);
  root.free();
  passed++;
  console.log(`ok - ${name}`);
}
console.log(`\n${passed} layout parity fixtures passed`);
