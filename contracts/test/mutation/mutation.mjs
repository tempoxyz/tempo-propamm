#!/usr/bin/env node

import { execFile } from 'node:child_process'
import {
  closeSync, cpSync, existsSync, mkdirSync, mkdtempSync, openSync, readFileSync, readdirSync, renameSync, rmSync,
  writeFileSync,
} from 'node:fs'
import { availableParallelism, tmpdir } from 'node:os'
import { basename, dirname, join, posix } from 'node:path'
import { fileURLToPath } from 'node:url'
import { parseArgs, promisify } from 'node:util'
import { applyMutant, generateMutants } from './operators.mjs'

const exec = promisify(execFile)
const root = fileURLToPath(new URL('../../../', import.meta.url))
const solarCompiler = join(root, 'bin/solar-solc')
const astVersion = '0.8.30'
const baselinePath = join(root, 'contracts/test/mutation/survivors.json')
const ladderSuites = 'contracts/test/v2/LadderMath*.t.sol'
const targets = {
  HotWord: ['contracts/src/v2/libraries/HotWord.sol', ladderSuites],
  LadderMath: ['contracts/src/v2/libraries/LadderMath.sol', ladderSuites],
  PushPriceOracle: ['contracts/src/PushPriceOracle.sol', 'contracts/test/PushPriceOracle.t.sol'],
  ShapeWord: ['contracts/src/v2/libraries/ShapeWord.sol', ladderSuites],
}
const publicLibraries = ['lib/forge-std', 'lib/openzeppelin-contracts']
const campaign = {
  // Use the scratch configuration and committed vectors even from a shell running other profiles.
  ...Object.fromEntries(Object.entries(process.env)
    .filter(([name]) => !/^(?:FOUNDRY_|FORGE_|DAPP_)/.test(name) && name !== 'PROPAMM_VECTORS')),
  FOUNDRY_PROFILE: 'default',
  FOUNDRY_FUZZ_RUNS: '64',
  FOUNDRY_INVARIANT_RUNS: '8',
  FOUNDRY_INVARIANT_DEPTH: '16',
  FOUNDRY_DISABLE_NIGHTLY_WARNING: '1',
}
const operators = ['guard', 'rounding', 'comparison', 'logical']
const testSeed = '1'

async function git(...args) {
  const { stdout } = await exec('git', args, { cwd: root, maxBuffer: 8 * 1024 * 1024 })
  return stdout
}

function entries(directory) {
  return readdirSync(directory, { recursive: true, withFileTypes: true })
    .filter((entry) => entry.isFile())
    .map((entry) => join(entry.parentPath, entry.name))
}

function graph(files) {
  const known = new Set(files)
  const dependencies = new Map()
  for (const file of files) {
    if (!file.endsWith('.sol')) continue
    const text = readFileSync(join(root, file), 'utf8')
      .replace(/("(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*')|\/\*[\s\S]*?\*\/|\/\/[^\n]*/g, (_, literal) => literal ?? ' ')
    const imports = [...text.matchAll(/^\s*import\s+(?:[^;'"]*?\bfrom\s+)?['"]([^'"]+)['"]\s*;/gm)]
      .map(([, path]) => path.startsWith('.') ? posix.normalize(posix.join(posix.dirname(file), path)) : path)
      .filter((path) => known.has(path))
    dependencies.set(file, imports)
  }
  return dependencies
}

function closure(files, dependencies) {
  const paths = new Set(files)
  for (const file of paths) {
    for (const path of dependencies.get(file) ?? []) paths.add(path)
  }
  return paths
}

function campaignFiles(name, files, dependencies) {
  const [source, glob] = targets[name]
  const production = files.filter((file) => file.startsWith('contracts/src/') &&
    dependencies.has(file) && closure([file], dependencies).has(source))
  const suites = files.filter((file) => posix.matchesGlob(file, glob))
  if (!production.length || !suites.length) throw new Error(`${name}: no production sources or tests found`)
  return { production, inputs: closure([...production, ...suites], dependencies) }
}

function globallyRelevant(path) {
  return path === 'foundry.toml' || path === '.gitmodules' || path === '.github/workflows/nightly.yml' ||
    path === 'solar.lock' || path === 'bin/solar-solc' || path === 'bin/install-solar' ||
    publicLibraries.some((lib) => path === lib || path.startsWith(`${lib}/`)) ||
    path.startsWith('contracts/test/mutation/') || path.startsWith('contracts/test/vectors/')
}

function readBaseline(needsReasons) {
  const data = JSON.parse(readFileSync(baselinePath, 'utf8'))
  if (!Array.isArray(data.contracts) || !Array.isArray(data.survivors) ||
      data.contracts.some((name) => !Object.hasOwn(targets, name)) ||
      new Set(data.contracts).size !== data.contracts.length) {
    throw new Error('Invalid mutation baseline contracts or survivors')
  }
  const seen = new Set()
  for (const { contract, id, reason } of data.survivors) {
    const key = `${contract}\0${id}`
    if (!data.contracts.includes(contract) || typeof id !== 'string' || !id.trim() ||
        typeof reason !== 'string' || (needsReasons && !reason.trim()) || seen.has(key)) {
      throw new Error(`Invalid or unreasoned survivor for ${contract}: ${id}`)
    }
    seen.add(key)
  }
  return data
}

function select(mutants, maximum, seed) {
  if (maximum === 0 || maximum >= mutants.length) return mutants
  let state = BigInt(seed)
  // SplitMix64 keeps sampling stable across Node versions and accepts the full decimal seed.
  function random() {
    state = BigInt.asUintN(64, state + 0x9e3779b97f4a7c15n)
    let value = BigInt.asUintN(64, (state ^ (state >> 30n)) * 0xbf58476d1ce4e5b9n)
    value = BigInt.asUintN(64, (value ^ (value >> 27n)) * 0x94d049bb133111ebn)
    return value ^ (value >> 31n)
  }
  const chosen = []
  for (const operator of operators) {
    const group = mutants.filter((mutant) => mutant.operator === operator)
    for (let i = group.length - 1; i > 0; i--) {
      const j = Number(random() % BigInt(i + 1))
      const mutant = group[i]
      group[i] = group[j]
      group[j] = mutant
    }
    chosen.push(...group)
  }
  return chosen.slice(0, maximum)
}

function scratchCopy(sourceRoot, destination, files) {
  cpSync(join(sourceRoot, 'foundry.toml'), join(destination, 'foundry.toml'))
  for (const file of files) {
    const path = join(destination, file)
    mkdirSync(dirname(path), { recursive: true })
    cpSync(join(sourceRoot, file), path)
  }
  for (const path of publicLibraries) {
    cpSync(join(sourceRoot, path), join(destination, path), {
      recursive: true,
      filter: (file) => basename(file) !== '.git',
    })
  }
}

async function forge(cwd, args) {
  try {
    const { stdout, stderr } = await exec('forge', args, {
      cwd, env: campaign, timeout: 180_000, maxBuffer: 32 * 1024 * 1024,
    })
    return { code: 0, stdout, stderr }
  } catch (error) {
    if (typeof error.code !== 'number' || error.killed || error.signal) {
      throw new Error(`Could not run forge ${args[0]}: ${error.message}`)
    }
    return { code: error.code, stdout: error.stdout, stderr: error.stderr }
  }
}

function forgeError(action, result) {
  return new Error(`${action} exited ${result.code}\n${result.stderr}\n${result.stdout.slice(0, 3_000)}`)
}

async function build(cwd, production) {
  return forge(cwd, [
    'build', ...production, '--root', cwd, '--use', solarCompiler, '--force', '--no-lint', '--no-metadata',
    '--out', 'build-out', '--cache-path', 'build-cache',
  ])
}

async function sourceAst(cwd, source, name) {
  // Solar does not emit a Solidity AST. Use solc only for the edit locations.
  const result = await forge(cwd, [
    'build', source, '--root', cwd, '--use', astVersion, '--no-lint', '--ast',
    '--out', 'ast-out', '--cache-path', 'ast-cache',
  ])
  if (result.code !== 0) throw forgeError(`${name} source AST`, result)
  const path = join(cwd, 'ast-out', basename(source), `${name}.json`)
  return JSON.parse(readFileSync(path, 'utf8')).ast
}

function bytecodes(cwd) {
  const output = join(cwd, 'build-out')
  return JSON.stringify(entries(output)
    .filter((path) => path.endsWith('.json') && !path.includes('/build-info/'))
    .sort()
    .map((path) => {
      const artifact = JSON.parse(readFileSync(path, 'utf8'))
      return [path.slice(output.length), artifact.bytecode.object, artifact.deployedBytecode.object]
    }))
}

async function test(cwd, glob) {
  rmSync(join(cwd, 'cache'), { recursive: true, force: true })
  const result = await forge(cwd, [
    'test', '--root', cwd, '--use', solarCompiler, '--force', '--json', '--fail-fast', '--no-metadata',
    '--no-dynamic-test-linking',
    '--out', 'test-out', '--cache-path', 'cache', '--threads', '1', '--fuzz-seed', testSeed, '--match-path', glob,
  ])
  let suites
  try {
    suites = JSON.parse(result.stdout)
  } catch {
    throw forgeError('Forge tests', result)
  }
  const tests = Object.values(suites).flatMap((suite) => Object.values(suite.test_results ?? {}))
  if (!tests.length) throw new Error(`No Forge tests matched ${glob}`)
  const failed = tests.filter(({ status }) => status === 'Failure')
  const passed = tests.filter(({ status }) => status === 'Success').length
  if ((result.code !== 0) !== (failed.length !== 0)) throw forgeError('Forge tests', result)
  return { failed, passed }
}

async function run(name, files, dependencies, { maxMutants, jobs, seed, listOnly }) {
  const [relativeSource, glob] = targets[name]
  const { production, inputs } = campaignFiles(name, files, dependencies)
  const directory = mkdtempSync(join(tmpdir(), 'propamm-mutation-'))
  const original = join(directory, 'original')
  mkdirSync(original)
  try {
    const campaignSources = files.filter((file) => inputs.has(file) || file.startsWith('contracts/test/vectors/'))
    scratchCopy(root, original, campaignSources)
    // Keep manifests, user notes, and previous build output out of the scratch tree.
    const source = readFileSync(join(original, relativeSource))
    const ast = await sourceAst(original, relativeSource, name)
    const generated = generateMutants(source, ast, name)
    if (!generated.length) throw new Error(`${name}: no mutants generated`)
    const selected = select(generated, maxMutants, seed)
    console.log(`${name}: ${selected.length} of ${generated.length} mutants (seed ${seed})`)
    if (listOnly) {
      for (const { id, line } of selected) console.log(`  ${relativeSource}:${line} ${id}`)
      return { generated, selected, survivors: [] }
    }

    const baseline = await build(original, production)
    if (baseline.code !== 0) throw forgeError(`${name} baseline build`, baseline)
    const originalBytecode = bytecodes(original)
    const control = await test(original, glob)
    if (control.failed.length || !control.passed) throw new Error(`${name}: unmutated test suite did not pass`)
    const results = new Map()
    let next = 0
    let stopped = false
    const workers = Array.from({ length: Math.min(jobs, selected.length) }, async (_, worker) => {
      const cwd = join(directory, `worker-${worker}`)
      mkdirSync(cwd)
      scratchCopy(original, cwd, campaignSources)
      try {
        while (!stopped && next < selected.length) {
          const mutant = selected[next++]
          writeFileSync(join(cwd, relativeSource), applyMutant(source, mutant))
          const compiled = await build(cwd, production)
          let status
          if (compiled.code !== 0) {
            const diagnostics = compiled.stderr + compiled.stdout
            if (!/^Error \(\d+\):/m.test(diagnostics) || !diagnostics.includes(`--> ${relativeSource}:`)) {
              throw forgeError(`Building ${mutant.id}`, compiled)
            }
            status = 'invalid'
          } else if (bytecodes(cwd) === originalBytecode) {
            status = 'equivalent'
          } else {
            const result = await test(cwd, glob)
            if (!result.failed.length && result.passed !== control.passed) {
              throw new Error(`${mutant.id}: mutant ran a different number of tests than the control`)
            }
            status = result.failed.length ? 'killed' : 'survived'
          }
          results.set(mutant, status)
          console.log(`  ${status} ${relativeSource}:${mutant.line} ${mutant.id}`)
        }
      } catch (error) {
        stopped = true
        throw error
      }
    })
    const settled = await Promise.allSettled(workers)
    const failure = settled.find(({ status }) => status === 'rejected')
    if (failure) throw failure.reason
    console.log(['killed', 'survived', 'equivalent', 'invalid']
      .map((status) => `${status}=${[...results.values()].filter((value) => value === status).length}`)
      .join(' '))
    return { generated, selected, survivors: selected.filter((mutant) => results.get(mutant) === 'survived') }
  } finally {
    rmSync(directory, { recursive: true, force: true })
  }
}

function decimal(value, name, digits = 20) {
  if (!/^(0|[1-9][0-9]*)$/.test(value) || value.length > digits) {
    throw new Error(`${name} must be a decimal integer without leading zeros (up to ${digits} digits)`)
  }
  return value
}

async function main() {
  const { values, positionals } = parseArgs({
    allowPositionals: true,
    options: {
      contract: { type: 'string' },
      contracts: { type: 'string' },
      'changed-from': { type: 'string' },
      'max-mutants': { type: 'string' },
      jobs: { type: 'string' },
      seed: { type: 'string' },
    },
  })
  const [command] = positionals
  const flags = {
    plan: ['contracts', 'changed-from'],
    list: ['contract', 'max-mutants', 'seed'],
    check: ['contract', 'max-mutants', 'jobs', 'seed'],
    update: ['contract', 'jobs', 'seed'],
  }
  if (positionals.length !== 1 || !Object.hasOwn(flags, command) ||
      Object.keys(values).some((key) => !flags[command].includes(key))) {
    throw new Error('Usage: mutation.mjs plan [--changed-from COMMIT | --contracts JSON] | list|check|update --contract NAME')
  }
  const listed = await git('ls-files', '-z', '--cached', '--others', '--exclude-standard', '--',
    'contracts/src', 'contracts/test', 'contracts/script')
  const files = [...new Set(listed.split('\0'))].filter((path) => /\.(sol|json)$/.test(path) && existsSync(join(root, path)))
  const dependencies = graph(files)
  const accepted = readBaseline(command !== 'update' && command !== 'list')
  if (command === 'plan') {
    if (values.contracts !== undefined && values['changed-from'] !== undefined) {
      throw new Error('Use either --contracts or --changed-from')
    }
    let contracts = accepted.contracts
    if (values.contracts !== undefined) {
      contracts = JSON.parse(values.contracts)
      if (!Array.isArray(contracts) || !contracts.every((name) => accepted.contracts.includes(name))) {
        throw new Error(`--contracts must be a JSON array of seeded contracts: ${accepted.contracts.join(', ')}`)
      }
    }
    if (values['changed-from'] !== undefined) {
      const commit = (await git('rev-parse', '--verify', '--end-of-options', `${values['changed-from']}^{commit}`)).trim()
      // Include deletions and both sides of renames.
      const changed = (await git('diff', '--name-only', '--no-renames', '-z', commit, 'HEAD', '--')).split('\0')
      // An absent Solidity file cannot be traversed in the current graph. Conservatively
      // recheck every target when a Solidity source has been removed.
      if (!changed.some((path) => globallyRelevant(path) ||
        (/^contracts\/(?:src|script|test)\/.*\.sol$/.test(path) && !dependencies.has(path)))) {
        contracts = contracts.filter((name) => {
          const { inputs } = campaignFiles(name, files, dependencies)
          const [, glob] = targets[name]
          return changed.some((path) => inputs.has(path) || posix.matchesGlob(path, glob))
        })
      }
    }
    console.log(JSON.stringify([...new Set(contracts)].sort()))
    return
  }

  const name = values.contract
  if (!Object.hasOwn(targets, name)) throw new Error(`Choose --contract from ${Object.keys(targets).join(', ')}`)
  if (command === 'check' && !accepted.contracts.includes(name)) {
    throw new Error(`${name} is unseeded. Run mutation.mjs update --contract ${name} and review its survivors.`)
  }
  const seed = decimal(values.seed ?? testSeed, '--seed')
  const maxMutants = Number(decimal(values['max-mutants'] ?? '0', '--max-mutants', 6))
  const jobs = Number(decimal(values.jobs ?? String(Math.min(4, availableParallelism())), '--jobs', 2))
  if (jobs < 1 || jobs > 8) throw new Error('--jobs must be between 1 and 8')
  const runResult = await run(name, files, dependencies, { maxMutants, jobs, seed, listOnly: command === 'list' })
  if (command === 'list') return

  if (command === 'update') {
    const lockPath = `${baselinePath}.lock`
    const lock = openSync(lockPath, 'wx')
    const temporary = `${baselinePath}.${process.pid}.tmp`
    try {
      const current = readBaseline(false)
      const prior = new Map(current.survivors.filter(({ contract }) => contract === name)
        .map(({ id, reason }) => [id, reason]))
      const survivors = current.survivors.filter(({ contract }) => contract !== name)
      survivors.push(...runResult.survivors.map(({ id }) => ({ contract: name, id, reason: prior.get(id) ?? '' })))
      const contracts = [...new Set([...current.contracts, name])].sort()
      survivors.sort((a, b) => a.contract.localeCompare(b.contract, 'en') || a.id.localeCompare(b.id, 'en'))
      writeFileSync(temporary, `${JSON.stringify({ contracts, survivors }, null, 2)}\n`)
      renameSync(temporary, baselinePath)
    } finally {
      closeSync(lock)
      rmSync(lockPath)
      rmSync(temporary, { force: true })
    }
    console.log('Review every new survivor and fill in its reason before running check.')
    return
  }

  const prior = new Set(accepted.survivors.filter(({ contract }) => contract === name).map(({ id }) => id))
  const generated = new Set(runResult.generated.map(({ id }) => id))
  const selected = new Set(runResult.selected.map(({ id }) => id))
  const survived = new Set(runResult.survivors.map(({ id }) => id))
  for (const id of prior) {
    if (!generated.has(id)) console.warn(`Stale survivor, no longer generated: ${id}`)
    else if (selected.has(id) && !survived.has(id)) console.warn(`Stale survivor, no longer surviving: ${id}`)
  }
  for (const { id, line } of runResult.survivors) {
    if (prior.has(id)) continue
    console.error(`New survivor at ${targets[name][0]}:${line}: ${id}`)
    process.exitCode = 1
  }
}

main().catch((error) => {
  console.error(error.message)
  process.exitCode = 1
})
