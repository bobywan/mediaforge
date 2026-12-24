#!/usr/bin/env node
// Versions et notes de release à partir de l'historique de main (Conventional Commits).
//
// Usage : node scripts/release.js [--repo <dossier>] [--ref <ref>]
//           (sans option)    simule : liste les tags qui seraient posés
//           --tag            pose les tags manquants (annotés, à la date du commit)
//           --push           avec --tag : pousse les tags posés vers origin
//           --notes <tag>    affiche les notes d'un tag (pour une release GitHub)
//
// Une fusion sur main reçoit un tag si les commits qu'elle apporte (depuis le tag précédent)
// contiennent un feat (mineur), un fix, perf, refactor ou revert (correctif) ou un changement
// cassant (majeur). Docs, tests, CI, chore, style et build seuls n'en créent pas : ils sont
// publiés avec le tag suivant. Rejouer la commande ne pose que les tags manquants.
import { execFileSync } from 'node:child_process'
import path from 'node:path'
import { bumpOf, nextVersion, parseSubject, renderRelease } from './lib/release.js'

const SEMVER_TAG = /^v(\d+)\.(\d+)\.(\d+)$/
const FLAGS = ['--tag', '--push']

function parseArgs(argv) {
  const options = { repo: process.cwd(), ref: 'HEAD', flags: new Set(), notes: null }
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i]
    if (arg === '--repo') {
      options.repo = path.resolve(argv[++i])
    } else if (arg === '--ref') {
      options.ref = argv[++i]
    } else if (arg === '--notes') {
      options.notes = argv[++i]
    } else if (FLAGS.includes(arg)) {
      options.flags.add(arg)
    } else {
      console.error(`Option inconnue : ${arg}`)
      process.exit(2)
    }
  }
  return options
}

const options = parseArgs(process.argv.slice(2))

function git(args, env = {}) {
  return execFileSync('git', args, {
    cwd: options.repo,
    encoding: 'utf8',
    env: { ...process.env, ...env },
    maxBuffer: 64 * 1024 * 1024,
  }).trim()
}

function isAncestor(commit, of) {
  try {
    execFileSync('git', ['merge-base', '--is-ancestor', commit, of], {
      cwd: options.repo,
      stdio: 'ignore',
    })
    return true
  } catch {
    return false
  }
}

function repoUrl() {
  let url = ''
  try {
    url = git(['remote', 'get-url', 'origin'])
  } catch {
    return ''
  }
  const match = /github\.com[:/]([^/]+\/[^/]+?)(?:\.git)?$/.exec(url)
  return match ? `https://github.com/${match[1]}` : ''
}

function semverTags(ref) {
  return git(['tag', '-l', 'v*'])
    .split('\n')
    .filter((tag) => SEMVER_TAG.test(tag) && isAncestor(`${tag}^{commit}`, ref))
    .sort((a, b) => {
      const [x, y] = [a, b].map((tag) => SEMVER_TAG.exec(tag).slice(1).map(Number))
      return x[0] - y[0] || x[1] - y[1] || x[2] - y[2]
    })
}

function prByCommit() {
  const map = new Map()
  const merges = git(['rev-list', '--merges', '--first-parent', options.ref])
    .split('\n')
    .filter(Boolean)
  for (const merge of merges) {
    const pr = /^Merge pull request #(\d+)/.exec(git(['log', '-1', '--format=%s', merge]))
    if (!pr) {
      continue
    }
    const range = git(['rev-list', '--no-merges', `${merge}^2`, `^${merge}^1`])
    for (const hash of range.split('\n').filter(Boolean)) {
      map.set(hash, Number(pr[1]))
    }
  }
  return map
}

const prs = prByCommit()

function commitsBetween(from, to) {
  const args = ['log', '--no-merges', '--reverse', '--format=%H%x1f%h%x1f%s%x1f%b%x1e']
  args.push(...(from ? [`^${from}`] : []), to)
  return git(args)
    .split('\x1e')
    .map((record) => record.trim())
    .filter(Boolean)
    .map((record) => {
      const [full, hash, subject, body] = record.split('\x1f')
      return { ...parseSubject(subject, body ?? ''), hash, pr: prs.get(full) ?? null }
    })
}

function missingTags() {
  const tags = semverTags(options.ref)
  let since = tags.at(-1) ?? null
  let version = since ? since.slice(1) : '0.0.0'
  const missing = []
  const entries = git(['rev-list', '--first-parent', '--reverse', options.ref])
    .split('\n')
    .filter(Boolean)
  for (const commit of entries) {
    if (since && isAncestor(commit, since)) {
      continue
    }
    const bump = bumpOf(commitsBetween(since, commit))
    if (!bump) {
      continue
    }
    version = nextVersion(version, bump)
    missing.push({ tag: `v${version}`, commit, bump })
    since = commit
  }
  return missing
}

function tagDate(tag) {
  return git(['log', '-1', '--format=%cs', `${tag}^{commit}`])
}

function notesFor(tag) {
  const tags = semverTags(options.ref)
  const index = tags.indexOf(tag)
  if (index === -1) {
    console.error(`Tag inconnu : ${tag}`)
    process.exit(1)
  }
  const previous = tags[index - 1] ?? null
  const url = repoUrl()
  return renderRelease({
    version: tag.slice(1),
    date: tagDate(tag),
    commits: commitsBetween(previous, `${tag}^{commit}`),
    compareUrl: url && previous ? `${url}/compare/${previous}...${tag}` : '',
    repoUrl: url,
  })
}

if (options.notes) {
  console.log(notesFor(options.notes))
  process.exit(0)
}

const missing = missingTags()
const apply = options.flags.has('--tag')

for (const { tag, commit, bump } of missing) {
  if (!apply) {
    console.log(`${tag} (${bump}) -> ${commit.slice(0, 7)}`)
    continue
  }
  const date = git(['log', '-1', '--format=%cI', commit])
  git(['tag', '-a', tag, commit, '-m', tag], { GIT_COMMITTER_DATE: date })
  console.log(`tag ${tag} -> ${commit.slice(0, 7)}`)
}

if (!apply && missing.length === 0) {
  console.log('Aucun tag à poser.')
}

if (apply && options.flags.has('--push') && missing.length > 0) {
  git(['push', 'origin', ...missing.map(({ tag }) => `refs/tags/${tag}`)])
}
