const SECTIONS = [
  { title: 'Nouveautés', types: ['feat'] },
  { title: 'Corrections', types: ['fix'] },
  { title: 'Performance', types: ['perf'] },
  { title: 'Refactorisation', types: ['refactor', 'revert'] },
  { title: 'Documentation', types: ['docs'] },
  { title: 'Tests', types: ['test'] },
  { title: 'CI et maintenance', types: ['ci', 'chore', 'build', 'style'] },
]

const MINOR_TYPES = new Set(['feat'])
const PATCH_TYPES = new Set(['fix', 'perf', 'refactor', 'revert'])
const SUBJECT = /^([a-z]+)(?:\(([^)]+)\))?(!)?:\s*(.+)$/

export function parseSubject(subject, body = '') {
  const match = SUBJECT.exec(subject.trim())
  const breaking = /^BREAKING[ -]CHANGE:/m.test(body)
  if (!match) {
    return { type: null, scope: null, breaking, description: subject.trim() }
  }
  return {
    type: match[1],
    scope: match[2] ?? null,
    breaking: Boolean(match[3]) || breaking,
    description: match[4],
  }
}

export function bumpOf(commits) {
  let bump = null
  for (const commit of commits) {
    if (commit.breaking) {
      return 'major'
    }
    if (MINOR_TYPES.has(commit.type)) {
      bump = 'minor'
    } else if (PATCH_TYPES.has(commit.type) && bump === null) {
      bump = 'patch'
    }
  }
  return bump
}

export function nextVersion(version, bump) {
  const [major, minor, patch] = version.split('.').map(Number)
  if (bump === 'major') {
    return `${major + 1}.0.0`
  }
  if (bump === 'minor') {
    return `${major}.${minor + 1}.0`
  }
  return `${major}.${minor}.${patch + 1}`
}

function line(commit, repoUrl) {
  const scope = commit.scope ? `**${commit.scope}** : ` : ''
  const ref =
    commit.pr && repoUrl
      ? ` ([#${commit.pr}](${repoUrl}/pull/${commit.pr}))`
      : ` (\`${commit.hash}\`)`
  return `- ${scope}${commit.description}${ref}`
}

function renderSections(commits, repoUrl) {
  const known = new Set(SECTIONS.flatMap((section) => section.types))
  const groups = SECTIONS.map((section) => ({
    title: section.title,
    items: commits.filter((commit) => section.types.includes(commit.type)),
  }))
  groups.push({ title: 'Autres', items: commits.filter((commit) => !known.has(commit.type)) })
  return groups
    .filter((group) => group.items.length > 0)
    .map((group) => `### ${group.title}\n\n${group.items.map((c) => line(c, repoUrl)).join('\n')}`)
    .join('\n\n')
}

export function renderRelease({ version, date, commits, compareUrl, repoUrl }) {
  const title = compareUrl ? `[${version}](${compareUrl})` : `[${version}]`
  const body = renderSections(commits, repoUrl)
  return `## ${title} - ${date}${body ? `\n\n${body}` : ''}`
}
