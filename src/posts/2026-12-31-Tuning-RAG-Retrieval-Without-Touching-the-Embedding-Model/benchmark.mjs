// Run from the directory with config.yaml and the indexed Eris database.
// Usage: node benchmark.mjs [config.yaml] > results.md
// Requires Eris on PATH and the configured embedding server running.
import { execFile } from 'node:child_process'
import { promisify } from 'node:util'

const run = promisify(execFile)
const config = process.argv[2] ?? 'config.yaml'
const pairs = [
  ["--candidate-k", "How can I widen the shortlist before the two rankings are combined?"],
  ["--max-per-page", "How do I stop one document dominating my search results?"],
  ["--expand", "Can I read the paragraphs on either side of a search hit?"],
  ["--source-weight", "How do I make results from one repository count more than others?"],
  ["--skip-embeddings", "How can I build a text only index without computing vectors?"],
  ["--only", "How can I refresh a single configured source without deleting the others?"],
  ["--rebuild-discard", "How do I abandon a partially built replacement database?"],
  ["--fail-if-stale", "Can I make my CI job fail when the crawl is newer than the index?"],
  ["--facets", "Can I get a breakdown of matching documents by author?"],
  ["--alpha", "How do I give keyword matches more influence than semantic similarity?"],
  ["--group", "How do I return only the best passage from each file?"],
  ["--rebuild-publish", "How do I switch over to the finished staged index?"],
]

const settings = [
  ['Keyword', 'lexical'],
  ['Vector', 'vector'],
  ...['0.7', '0.5', '0.3'].map(alpha => [
    'Weighted, α = ' + alpha + (alpha === '0.7' ? ' (default)' : ''),
    'hybrid', '--fusion', 'weighted', '--alpha', alpha
  ]),
  ['RRF, k = 60', 'hybrid', '--fusion', 'rrf', '--rrf-k', '60']
]

async function firstMatch(query, option, args) {
  const { stdout } = await run('eris', [
    'query', '--config', config, '--q', query, '--mode', ...args,
    '--candidate-k', '50', '--top-k', '5', '--explain', '--json'
  ], { windowsHide: true, timeout: 120000 })
  const { results } = JSON.parse(stdout)
  if (!Array.isArray(results) || results.some(r => typeof r.chunkText !== 'string')) {
    throw new Error('Unexpected Eris response for ' + query)
  }
  // The benchmark options contain only hyphens and letters.
  const pattern = new RegExp('(?<![a-zA-Z0-9_-])' + option + '(?![a-zA-Z0-9_-])')
  return results.find(hit => pattern.test(hit.chunkText))?.rank ?? 0
}

async function benchmark(column, title) {
  const rows = [
    '### ' + title, '',
    '| Search configuration | Hits in the top five | Hits in first place | MRR@5 |',
    '| --- | ---: | ---: | ---: |'
  ]
  for (const [label, ...args] of settings) {
    console.error(title + ' / ' + label)
    const ranks = []
    for (const pair of pairs) {
      ranks.push(await firstMatch(pair[column], pair[0], args))
    }
    const hits = ranks.filter(rank => rank > 0).length
    const first = ranks.filter(rank => rank === 1).length
    const mrr = ranks.reduce((sum, rank) => sum + (rank ? 1 / rank : 0), 0) / ranks.length
    rows.push('| ' + [label, hits + '/' + ranks.length, first + '/' + ranks.length,
      mrr.toFixed(3)].join(' | ') + ' |')
  }
  return rows.join('\n')
}

try {
  const questions = await benchmark(1, 'Searching in plain English')
  const flags = await benchmark(0, 'Searching by option name')
  console.log(questions + '\n\n' + flags)
} catch (error) {
  console.error(error.message)
  process.exitCode = 1
}
