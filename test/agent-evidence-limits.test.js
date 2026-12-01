import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import {
  commandToolObservations, MAX_EVIDENCE_ASSERTIONS, MAX_EVIDENCE_FILE_BYTES, observationsFromFile, observationsFromText,
} from '../src/agent-evidence.js'

function evidenceOutput(count) {
  return Array.from({ length: count }, (_, index) => `FEISHU_AGENT_OBSERVATION ${JSON.stringify({
    commit: 'commit-a', step: index + 1, observed: `观察 ${index + 1}`,
  })}`).join('\n')
}

test('inline and streamed evidence retain at most 64 records while hashing the complete input', async t => {
  const output = evidenceOutput(MAX_EVIDENCE_ASSERTIONS + 3)
  const expectedHash = createHash('sha256').update(output).digest('hex')
  const inline = observationsFromText('tool-inline', output)
  assert.equal(inline.length, MAX_EVIDENCE_ASSERTIONS)
  assert.equal(inline[0].sha256, expectedHash)

  const directory = await mkdtemp(join(tmpdir(), 'agent-evidence-limits-'))
  t.after(() => rm(directory, { recursive: true, force: true }))
  const path = join(directory, 'output.log')
  await writeFile(path, output)
  const streamed = await observationsFromFile('tool-file', path)
  assert.equal(streamed.length, MAX_EVIDENCE_ASSERTIONS)
  assert.equal(streamed[0].sha256, expectedHash)
  assert.deepEqual(streamed.map(item => item.line), inline.map(item => item.line))
})

test('oversized evidence files are rejected without promoting partial observations', async t => {
  const directory = await mkdtemp(join(tmpdir(), 'agent-evidence-limits-'))
  t.after(() => rm(directory, { recursive: true, force: true }))
  const path = join(directory, 'oversized.log')
  const prefix = `FEISHU_AGENT_OBSERVATION ${JSON.stringify({ commit: 'commit-a', step: 1, observed: '完整观察' })}\n`
  await writeFile(path, Buffer.concat([Buffer.from(prefix), Buffer.alloc(MAX_EVIDENCE_FILE_BYTES)]))
  await assert.rejects(observationsFromFile('tool-file', path), /超过.*字节上限/)
  assert.deepEqual(await commandToolObservations({
    id: 'tool-file', kind: 'command', content: '', result: { persistedOutputPath: path },
  }), [])
})
