#!/usr/bin/env node
// Release tooling shared by the Pigeons repos. The packages to release are listed under "releasePackages" in the
// root package.json. Every package in a repo shares one version, and a release is the git tag `v<version>`.
//
//   pnpm release <patch|minor|major|x.y.z> [--dry-run]   check, bump, write CHANGELOG.md, commit, tag, push, follow CI
//   pnpm release:status                                 versions locally, on GitHub, npm and PyPI, and any drift
//   pnpm release:retry                                  re-run CI for the current version (never bumps)
//   pnpm release:bootstrap                              one-time placeholder publish, so npm trusted publishing can be set up
//
// Publishing only happens in CI (.github/workflows/release.yml, which calls `verify-tag`, `publish-npm` and `notes`),
// through npm and PyPI trusted publishing. A version already on the registry is skipped, so a re-run is always safe.

import { execFileSync, spawnSync } from 'node:child_process'
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createInterface } from 'node:readline/promises'
import { fileURLToPath } from 'node:url'

process.chdir(fileURLToPath(new URL('..', import.meta.url)))

const config = readJson('package.json').releasePackages ?? {}
const PLACEHOLDER = '0.0.1-bootstrap.0'
const CHANGELOG_SECTIONS = [
  ['feat', 'Features'],
  ['fix', 'Fixes'],
  ['security', 'Security'],
  ['perf', 'Performance'],
  ['docs', 'Documentation'],
]

// ─── Helpers ─────────────────────────────────────────────────────────────────

function readJson(file) {
  return JSON.parse(readFileSync(file, 'utf8'))
}

function writeJson(file, value) {
  writeFileSync(file, JSON.stringify(value, null, 2) + '\n')
}

function run(cmd, args, opts = {}) {
  return execFileSync(cmd, args, { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], ...opts }).trim()
}

function tryRun(cmd, args) {
  try {
    return run(cmd, args)
  } catch {
    return null
  }
}

function git(...args) {
  return run('git', args)
}

// Runs a command with its output shown, and stops the release if it fails
function exec(cmd, args, opts = {}) {
  const result = spawnSync(cmd, args, { stdio: 'inherit', ...opts })
  if (result.status !== 0) fail(`\`${[cmd, ...args].join(' ')}\` failed.`)
}

function fail(message) {
  console.error(`\n✗ ${message}`)
  process.exit(1)
}

function step(message) {
  console.log(`\n▸ ${message}`)
}

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))

function repoSlug() {
  if (process.env.GITHUB_REPOSITORY) return process.env.GITHUB_REPOSITORY
  const url = tryRun('git', ['remote', 'get-url', 'origin']) ?? ''
  return url.replace(/^.*github\.com[:/]/, '').replace(/\.git$/, '')
}

function hasGh() {
  return tryRun('gh', ['--version']) !== null
}

// ─── Versions ────────────────────────────────────────────────────────────────

const VERSION_LINE = /^(\s*(?:__version__|version)\s*=\s*")([^"]+)(")/m

function packages() {
  const list = (config.npm ?? []).map((dir) => {
    const pkg = readJson(join(dir, 'package.json'))
    return { registry: 'npm', dir, name: pkg.name, version: pkg.version }
  })
  if (config.python) {
    const { dir, name, versionFiles } = config.python
    const match = readFileSync(join(dir, versionFiles[0]), 'utf8').match(VERSION_LINE)
    if (!match) fail(`No version line found in ${join(dir, versionFiles[0])}.`)
    list.push({ registry: 'pypi', dir, name, version: match[2] })
  }
  return list
}

function currentVersion() {
  const list = packages()
  const versions = new Set(list.map((p) => p.version))
  if (versions.size !== 1) {
    fail(`Package versions differ, but they must match:\n${list.map((p) => `  ${p.name} ${p.version}`).join('\n')}`)
  }
  return list[0].version
}

function parseVersion(version) {
  const match = version.match(/^(\d+)\.(\d+)\.(\d+)$/)
  return match ? match.slice(1).map(Number) : null
}

function compareVersions(a, b) {
  const [x, y] = [parseVersion(a), parseVersion(b)]
  for (let i = 0; i < 3; i++) if (x[i] !== y[i]) return x[i] - y[i]
  return 0
}

function nextVersion(current, bump) {
  if (parseVersion(bump)) return bump
  const parts = parseVersion(current)
  if (!parts) fail(`The current version ${current} is not x.y.z, so pass the new version explicitly.`)
  const [major, minor, patch] = parts
  if (bump === 'major') return `${major + 1}.0.0`
  if (bump === 'minor') return `${major}.${minor + 1}.0`
  if (bump === 'patch') return `${major}.${minor}.${patch + 1}`
  fail('Usage: pnpm release <patch|minor|major|x.y.z> [--dry-run]')
}

function setVersion(version) {
  const files = []
  for (const dir of config.npm ?? []) {
    const file = join(dir, 'package.json')
    const pkg = readJson(file)
    pkg.version = version
    writeJson(file, pkg)
    files.push(file)
  }
  if (config.python) {
    for (const name of config.python.versionFiles) {
      const file = join(config.python.dir, name)
      writeFileSync(file, readFileSync(file, 'utf8').replace(VERSION_LINE, `$1${version}$3`))
      files.push(file)
    }
  }
  return files
}

// ─── Registries ──────────────────────────────────────────────────────────────

async function registryInfo(pkg) {
  const url =
    pkg.registry === 'npm'
      ? `https://registry.npmjs.org/${pkg.name.replace('/', '%2F')}`
      : `https://pypi.org/pypi/${pkg.name}/json`
  const res = await fetch(url)
  if (res.status === 404) return null
  if (!res.ok) fail(`${url} answered ${res.status}.`)
  const body = await res.json()
  if (pkg.registry === 'npm') {
    return {
      latest: body['dist-tags']?.latest ?? null,
      has: (v) => Boolean(body.versions?.[v]),
      provenance: (v) => Boolean(body.versions?.[v]?.dist?.attestations?.provenance),
    }
  }
  return {
    latest: body.info?.version ?? null,
    has: (v) => Boolean(body.releases?.[v]?.length),
    provenance: () => null,
  }
}

function registryUrl(pkg, version) {
  return pkg.registry === 'npm'
    ? `https://www.npmjs.com/package/${pkg.name}/v/${version}`
    : `https://pypi.org/project/${pkg.name}/${version}/`
}

// ─── Git ─────────────────────────────────────────────────────────────────────

function lastTag() {
  return tryRun('git', ['describe', '--tags', '--match', 'v[0-9]*', '--abbrev=0'])
}

function localTagExists(tag) {
  return tryRun('git', ['rev-parse', '-q', '--verify', `refs/tags/${tag}`]) !== null
}

function remoteTagExists(tag) {
  return Boolean(tryRun('git', ['ls-remote', '--tags', 'origin', `refs/tags/${tag}`]))
}

// ─── Changelog ───────────────────────────────────────────────────────────────

function changelogSection(version, since) {
  const subjects = git('log', since ? `${since}..HEAD` : 'HEAD', '--no-merges', '--format=%s')
    .split('\n')
    .filter(Boolean)
  const groups = new Map(CHANGELOG_SECTIONS.map(([type]) => [type, []]))
  for (const subject of subjects) {
    const match = subject.match(/^(\w+)(?:\([^)]*\))?(!)?:\s*(.+)$/)
    const entries = match && groups.get(match[1])
    if (entries) entries.push(match[2] ? `**Breaking:** ${match[3]}` : match[3])
  }
  let section = `## ${version} (${new Date().toISOString().slice(0, 10)})\n`
  for (const [type, title] of CHANGELOG_SECTIONS) {
    const entries = groups.get(type)
    if (entries.length) section += `\n### ${title}\n\n${entries.map((e) => `- ${e}`).join('\n')}\n`
  }
  if (!CHANGELOG_SECTIONS.some(([type]) => groups.get(type).length)) section += '\nMaintenance release.\n'
  return section
}

function writeChangelog(section) {
  const header = '# Changelog\n'
  const existing = existsSync('CHANGELOG.md') ? readFileSync('CHANGELOG.md', 'utf8') : header
  const body = existing.startsWith(header) ? existing.slice(header.length).replace(/^\n+/, '') : existing
  writeFileSync('CHANGELOG.md', `${header}\n${section}${body ? `\n${body}` : ''}`)
}

function changelogNotes(version) {
  if (!existsSync('CHANGELOG.md')) return ''
  const text = readFileSync('CHANGELOG.md', 'utf8')
  const start = text.indexOf(`## ${version} `)
  if (start === -1) return ''
  const body = text.slice(text.indexOf('\n', start) + 1)
  const end = body.search(/^## /m)
  return (end === -1 ? body : body.slice(0, end)).trim()
}

// ─── CI ──────────────────────────────────────────────────────────────────────

function latestRun(tag) {
  const out = tryRun('gh', [
    'run', 'list', '--workflow', 'release.yml', '--branch', tag, '--limit', '1',
    '--json', 'databaseId,status,conclusion,url',
  ])
  return out ? (JSON.parse(out)[0] ?? null) : null
}

// Waits for a release run of `tag` newer than `afterId` to appear, then follows it to the end
async function followRun(tag, afterId = null) {
  let found = null
  for (let i = 0; i < 30; i++) {
    const latest = latestRun(tag)
    if (latest && latest.databaseId !== afterId) {
      found = latest
      break
    }
    await sleep(2000)
  }
  if (!found) fail(`The release workflow has not started for ${tag}. Run pnpm release:retry.`)
  await watchRun(found)
}

async function watchRun(found) {
  console.log(`  ${found.url}`)
  const result = spawnSync('gh', ['run', 'watch', String(found.databaseId), '--exit-status', '--interval', '10'], {
    stdio: 'inherit',
  })
  if (result.status !== 0) {
    fail('The release workflow failed. Fix the cause, then run pnpm release:retry. Never bump the version to retry.')
  }
}

// ─── Commands ────────────────────────────────────────────────────────────────

async function release(args) {
  const dryRun = args.includes('--dry-run')
  const bump = args.find((a) => !a.startsWith('--'))
  if (!bump) fail('Usage: pnpm release <patch|minor|major|x.y.z> [--dry-run]')

  step('Checking the repository')
  const branch = git('branch', '--show-current')
  if (branch !== 'main') fail(`Releases are cut from main, and you are on ${branch}.`)
  if (git('status', '--porcelain')) fail('Commit or stash your changes first.')
  git('fetch', '--quiet', '--tags', 'origin', 'main')
  const behind = Number(git('rev-list', '--count', 'HEAD..origin/main'))
  if (behind) fail(`main is ${behind} commit(s) behind origin/main. Run git pull first.`)

  const current = currentVersion()
  const version = nextVersion(current, bump)
  const tag = `v${version}`
  if (compareVersions(version, current) < 0) fail(`${version} is lower than the current version ${current}.`)
  if (localTagExists(tag) || remoteTagExists(tag)) {
    fail(`${tag} already exists. To finish a release that failed, run pnpm release:retry.`)
  }
  for (const pkg of packages()) {
    if ((await registryInfo(pkg))?.has(version)) fail(`${pkg.name}@${version} is already on ${pkg.registry}.`)
  }
  console.log(`  ${current} → ${version} (${tag})`)

  step('Running checks')
  for (const check of config.checks ?? []) {
    if (dryRun) console.log(`  Would run: ${check}`)
    else exec(check, [], { shell: true })
  }

  step('Writing versions and CHANGELOG.md')
  const section = changelogSection(version, lastTag())
  console.log(section.replace(/^/gm, '  '))
  if (dryRun) {
    console.log('Dry run: nothing was written, committed or pushed.')
    return
  }
  const files = [...setVersion(version), 'CHANGELOG.md']
  writeChangelog(section)
  git('add', ...files)
  git('commit', '--quiet', '-m', `chore: release ${tag}`)
  git('tag', '-a', tag, '-m', tag)

  step(`Pushing main and ${tag}`)
  try {
    git('push', '--atomic', 'origin', 'main', tag)
  } catch (err) {
    git('tag', '-d', tag)
    git('reset', '--keep', 'HEAD~1')
    fail(`The push failed, so the release commit and tag were undone locally.\n${err.stderr ?? err.message}`)
  }

  if (!hasGh()) {
    console.log(`\nPushed. Follow the release at https://github.com/${repoSlug()}/actions (install gh to follow it here).`)
    return
  }
  step('Following the release workflow')
  await followRun(tag)
  await printReleased(version)
}

async function printReleased(version) {
  console.log(`\n✓ Released v${version}`)
  for (const pkg of packages()) console.log(`  ${registryUrl(pkg, version)}`)
  console.log(`  https://github.com/${repoSlug()}/releases/tag/v${version}`)
}

async function status() {
  tryRun('git', ['fetch', '--quiet', '--tags', 'origin', 'main'])
  const list = packages()
  const versions = [...new Set(list.map((p) => p.version))]
  const version = versions.length === 1 ? versions[0] : null
  const tag = version && `v${version}`
  const problems = []

  console.log(`${repoSlug()} on ${git('branch', '--show-current')}`)
  const ahead = tryRun('git', ['rev-list', '--count', 'origin/main..HEAD'])
  const behind = tryRun('git', ['rev-list', '--count', 'HEAD..origin/main'])
  if (ahead !== null) console.log(`  ${ahead} commit(s) ahead of origin/main, ${behind} behind`)
  console.log('')

  const rows = [['package', 'local', 'registry latest', tag ? `${tag} published` : 'published', 'provenance']]
  let publishedCount = 0
  for (const pkg of list) {
    const info = await registryInfo(pkg)
    const has = Boolean(info?.has(pkg.version))
    if (has) publishedCount++
    const provenance = has ? info.provenance(pkg.version) : null
    rows.push([
      pkg.name,
      pkg.version,
      info ? `${info.latest ?? '-'} (${pkg.registry})` : `not on ${pkg.registry}`,
      has ? 'yes' : 'no',
      provenance === null ? '-' : provenance ? 'yes' : 'NO',
    ])
    if (has && provenance === false && pkg.version !== PLACEHOLDER) {
      problems.push(`${pkg.name}@${pkg.version} has no provenance, so it was published outside CI.`)
    }
  }
  const widths = rows[0].map((_, i) => Math.max(...rows.map((r) => r[i].length)))
  for (const row of rows) console.log(`  ${row.map((cell, i) => cell.padEnd(widths[i])).join('   ')}`)

  if (!version) {
    problems.push(`Package versions differ (${versions.join(', ')}). Set them back to one version.`)
  } else {
    const local = localTagExists(tag)
    const remote = remoteTagExists(tag)
    const ghRelease = hasGh() && tryRun('gh', ['release', 'view', tag, '--json', 'tagName']) !== null
    console.log(`\n  git tag ${tag}: ${local ? 'local' : 'not local'}, ${remote ? 'on GitHub' : 'not on GitHub'}`)
    console.log(`  GitHub release ${tag}: ${ghRelease ? 'yes' : 'no'}`)
    const allPublished = publishedCount === list.length
    if (local && !remote) problems.push(`${tag} exists only locally. Push it: git push origin ${tag}`)
    if (remote && (!allPublished || !ghRelease)) {
      problems.push(`${tag} is on GitHub but not fully released. Run pnpm release:retry.`)
    }
    if (!remote && publishedCount > 0) {
      problems.push(`${version} is on a registry but ${tag} is not on GitHub, so it was published outside the release flow.`)
    }
    if (!remote && publishedCount === 0) console.log(`\n  ${version} is not released yet. Release it with: pnpm release ${version}`)
  }

  if (problems.length) {
    console.log(`\n✗ Out of sync:\n${problems.map((p) => `  - ${p}`).join('\n')}`)
    process.exitCode = 1
  } else {
    console.log('\n✓ Local, GitHub and the registries agree.')
  }
}

async function retry() {
  const version = currentVersion()
  const tag = `v${version}`
  if (!hasGh()) fail('pnpm release:retry needs the GitHub CLI (gh).')
  git('fetch', '--quiet', '--tags', 'origin')
  if (!remoteTagExists(tag)) fail(`${tag} is not on GitHub, so there is nothing to retry. Cut a release with pnpm release <bump>.`)

  const run = latestRun(tag)
  if (run && run.status !== 'completed') {
    step(`The release workflow for ${tag} is still running`)
    await watchRun(run)
  } else if (run && run.conclusion !== 'success') {
    step(`Re-running the failed jobs for ${tag}`)
    exec('gh', ['run', 'rerun', String(run.databaseId), '--failed'])
    await sleep(3000)
    await watchRun(latestRun(tag))
  } else {
    step(`Starting the release workflow for ${tag}`)
    exec('gh', ['workflow', 'run', 'release.yml', '--ref', tag])
    await followRun(tag, run?.databaseId ?? null)
  }
  await printReleased(version)
}

async function bootstrap() {
  const npmPackages = packages().filter((p) => p.registry === 'npm')
  const account = tryRun('npm', ['whoami'])
  if (!account) fail('Log in to npm first with the dedicated Pigeons account: npm login')

  const missing = []
  for (const pkg of npmPackages) if (!(await registryInfo(pkg))) missing.push(pkg)

  if (missing.length) {
    console.log(`npm account: ${account}`)
    console.log(`Not on npm yet: ${missing.map((p) => p.name).join(', ')}`)
    const rl = createInterface({ input: process.stdin, output: process.stdout })
    const answer = await rl.question(`Publish a ${PLACEHOLDER} placeholder for each of them as ${account}? [y/N] `)
    rl.close()
    if (!/^y(es)?$/i.test(answer.trim())) fail('Nothing was published.')

    for (const pkg of missing) {
      step(`Publishing the ${pkg.name} placeholder`)
      // The placeholder is built in an empty temp directory, so nothing from the working tree can be published
      const dir = mkdtempSync(join(tmpdir(), 'pigeons-bootstrap-'))
      try {
        const source = readJson(join(pkg.dir, 'package.json'))
        writeJson(join(dir, 'package.json'), {
          name: pkg.name,
          version: PLACEHOLDER,
          description: `Placeholder that reserves ${pkg.name}. Real releases are published from CI.`,
          license: source.license,
          repository: source.repository,
        })
        writeFileSync(join(dir, 'README.md'), `# ${pkg.name}\n\nPlaceholder. Install the latest version instead.\n`)
        exec('npm', ['publish', '--access', 'public', '--tag', 'stage'], { cwd: dir })
        exec('npm', ['deprecate', `${pkg.name}@${PLACEHOLDER}`, 'Placeholder, not a release. Install the latest version.'])
      } finally {
        rmSync(dir, { recursive: true, force: true })
      }
    }
  } else {
    console.log('Every npm package already exists, so nothing needs a placeholder.')
  }

  const [owner, repo] = repoSlug().split('/')
  console.log(`
Next, link each npm package to GitHub. On npmjs.com open the package, then Settings → Trusted Publisher → GitHub Actions:
  Organization or user  ${owner}
  Repository            ${repo}
  Workflow filename     release.yml
  Environment name      npm
  Allowed actions       tick "npm publish"
${npmPackages.map((p) => `  https://www.npmjs.com/package/${p.name}/access`).join('\n')}`)
  if (config.python) {
    console.log(`
And add a pending publisher on PyPI (https://pypi.org/manage/account/publishing/ → GitHub):
  PyPI project name     ${config.python.name}
  Owner                 ${owner}
  Repository name       ${repo}
  Workflow name         release.yml
  Environment name      pypi`)
  }
  console.log(`
The npm links expire if unused, so cut the first release within 48 hours: pnpm release ${currentVersion()}`)
}

// CI: the pushed tag must match every package's version
function verifyTag(tag) {
  const wanted = (tag ?? '').replace(/^v/, '')
  const wrong = packages().filter((p) => p.version !== wanted)
  if (!tag?.startsWith('v') || wrong.length) {
    fail(`Tag ${tag} does not match ${wrong.map((p) => `${p.name} ${p.version}`).join(', ') || 'the expected v<version> form'}.`)
  }
  console.log(`${tag} matches every package.`)
}

// CI: publish each npm package whose version is not on npm yet
async function publishNpm() {
  for (const pkg of packages().filter((p) => p.registry === 'npm')) {
    if ((await registryInfo(pkg))?.has(pkg.version)) {
      console.log(`${pkg.name}@${pkg.version} is already on npm, skipping.`)
      continue
    }
    exec('npm', ['publish', '--access', 'public'], { cwd: pkg.dir })
  }
}

const [command, ...args] = process.argv.slice(2)
const commands = {
  release: () => release(args),
  status,
  retry,
  bootstrap,
  'verify-tag': () => verifyTag(args[0]),
  'publish-npm': publishNpm,
  notes: () => console.log(changelogNotes(args[0]) || `Release ${args[0]}.`),
}
if (!commands[command]) fail(`Unknown command "${command ?? ''}". Use one of: ${Object.keys(commands).join(', ')}.`)
await commands[command]()
