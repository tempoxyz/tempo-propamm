import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { after, test } from 'node:test'
import { applyMutant, generateMutants } from './operators.mjs'

const root = mkdtempSync(join(tmpdir(), 'propamm-mutation-operators-'))
after(() => rmSync(root, { force: true, recursive: true }))
mkdirSync(join(root, 'src'))

function compile(...sources) {
  execFileSync('forge', ['build', '--use', '0.8.30', '--ast', '--out', 'out', '--quiet', ...sources], {
    cwd: root,
    stdio: 'pipe',
  })
}

const source = Buffer.from(`
// SPDX-License-Identifier: MIT
pragma solidity 0.8.30;

library Math {
    enum Rounding { Floor, Ceil }
    function mulDiv(uint x, uint y, uint d) internal pure returns (uint) { return x * y / d; }
    function mulDiv(uint x, uint y, uint d, Rounding r) internal pure returns (uint) {
        return r == Rounding.Ceil ? ceilDiv(x * y, d) : mulDiv(x, y, d);
    }
    function ceilDiv(uint x, uint d) internal pure returns (uint) { return (x + d - 1) / d; }
}

contract Probe {
    error E();
    constructor(uint n) { require(n != 0); }
    modifier checked(uint n) {
        if (n == 0) { revert E(); }
        _;
    }
    function classify(uint n, uint d, bool a, bool b, bool c) external pure returns (bool) {
        // Unicode before the edit: Ω.
        if (n /* confusing < 🚲 */ < /* use >=? */ d) revert E() /* manual > */ ;
        if (n != 2) revert E();
        else n = 3;
        if (n == 9) revert();
        require(n != 0, "comparison <= &&");
        for (require(n != 0); n < d; require(d != 0)) break;
        assembly { if lt(n, d) { revert(0, 0) } }
        return a && b && c;
    }
    function repeated(uint n, uint d) external pure returns (bool) {
        return n == d && n==d;
    }
    function floor(uint n, uint d) external pure returns (uint) { return n / d; }
    function ceil(uint n, uint d) external pure returns (uint) { return (n + d - 1) / d; }
    function signedDiv(int n, int d) external pure returns (int) { return n / d; }
    function sideEffect(uint n, uint d) external pure returns (uint) { return n++ / d; }
    function roundedMath(uint n, uint d) external pure returns (uint) {
        return Math.mulDiv(n, 2, d) + Math.mulDiv(n, 2, d, Math.Rounding.Ceil)
            + Math.mulDiv(n, 2, d, Math.Rounding.Floor) + Math.ceilDiv(n, d);
    }
    function _specPrivate(uint n) internal pure returns (bool) { return n > 0; }
}
`)

function ast(file) {
  return JSON.parse(readFileSync(join(root, 'out', file, 'Probe.json'))).ast
}

writeFileSync(join(root, 'src/Probe.sol'), source)
compile('src/Probe.sol')
const mutations = generateMutants(source, ast('Probe.sol'), 'Probe')
const ids = mutations.map(({ id }) => id)
const changed = (mutant) => applyMutant(source, mutant).toString()

test('removes only revert guards with no else and standalone builtin require statements', () => {
  const guards = mutations.filter(({ operator }) => operator === 'guard')
  assert.equal(guards.length, 5)
  assert.ok(guards.some(({ id }) => id.startsWith('constructor(')))
  assert.ok(guards.some(({ id }) => id.startsWith('checked(')))
  assert.ok(guards.some(({ id }) => id.includes('if ( n == 9 ) revert')))
  const commented = guards.find(({ id }) => id.includes('if ( n < d )'))
  assert.match(changed(commented), /\n        \{\}\n        if \(n != 2\)/)
  assert.ok(!ids.some((id) => id.startsWith('_specPrivate(')))
  assert.ok(!ids.some((id) => id.startsWith('mulDiv(')))
})

test('finds the operator between comments using byte offsets and keeps logical grouping', () => {
  const comparison = mutations.find(({ id }) => id.endsWith('< -> <=: n < d'))
  assert.equal(comparison.line, 23)
  assert.match(changed(comparison), /n \/\* confusing < 🚲 \*\/ <= \/\* use >=\? \*\/ d/)
  const logical = mutations.find(({ id }) => id.endsWith('&& -> ||: a && b'))
  assert.match(changed(logical), /return \(\(a\) \|\| \(b\)\) && c;/)
  assert.ok(ids.some((id) => id.endsWith('== -> !=: n == d (#2)')))
  assert.equal(new Set(ids).size, ids.length)
})

test('flips native and Math rounding while skipping signed or side-effecting divides', () => {
  const rounding = mutations.filter(({ operator }) => operator === 'rounding')
  assert.equal(rounding.length, 6)
  assert.match(changed(rounding[0]), /return \(\(n\) \/ \(d\) \+ \(\(n\) % \(d\) == 0 \? 0 : 1\)\);/)
  assert.match(changed(rounding[1]), /return \(\(n\) \/ \(d\)\);/)
  assert.ok(rounding.some(({ id, replacement }) => id.includes('Math . mulDiv ( n , 2 , d )') &&
    replacement === ', Math.Rounding.Ceil'))
  assert.ok(rounding.some(({ id, replacement }) => id.includes('Math . Rounding . Ceil') && replacement === 'Floor'))
  assert.ok(rounding.some(({ id, replacement }) => id.includes('Math . Rounding . Floor') && replacement === 'Ceil'))
  assert.ok(rounding.some(({ id, replacement }) => id.includes('Math . ceilDiv') && replacement === '((n) / (d))'))
})

test('keeps mutation identities when lines, comments, and whitespace change', () => {
  const moved = Buffer.from(`\n\n${source.toString().replace('n==d', 'n /* comment */ == d')}`)
  writeFileSync(join(root, 'src/Moved.sol'), moved)
  compile('src/Moved.sol')
  const afterMove = generateMutants(moved, ast('Moved.sol'), 'Probe')
  assert.deepEqual(afterMove.map(({ id, line }) => [id, line - 2]), mutations.map(({ id, line }) => [id, line]))
})

test('individual edits all compile with Solidity', () => {
  const paths = mutations.map((mutant, index) => {
    const path = `src/Mutant${index}.sol`
    writeFileSync(join(root, path), applyMutant(source, mutant))
    return path
  })
  compile(...paths)
})
