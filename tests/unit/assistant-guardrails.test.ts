import { describe, expect, it, vi } from 'vitest'
import {
  answerWithGuardrails,
  BLOCKED_RESPONSE,
  OUT_OF_SCOPE,
  UNKNOWN,
  type GuardModel,
} from '@/lib/assistant/guardrails'
import { buildKnowledgeBase } from '@/lib/assistant/corpus'
import type { KnowledgeChunk } from '@/lib/assistant/retrieval'

const knowledge: KnowledgeChunk[] = [
  {
    id: 'raft',
    title: 'Raft project',
    kind: 'project',
    href: '/work/projects/raft',
    text: 'Francisco built a Raft implementation in TypeScript.',
  },
  {
    id: 'music',
    title: 'Music',
    kind: 'profile',
    href: '/about',
    text: 'Francisco enjoys playing piano.',
  },
]

function modelReturning(...responses: string[]) {
  return vi.fn<GuardModel>(async () => {
    const response = responses.shift()
    if (response === undefined) throw new Error('Unexpected model call')
    return response
  })
}

describe('assistant guardrails', () => {
  it('refuses off-topic and mixed requests before retrieval or generation', async () => {
    const model = modelReturning('{"allowed":false,"retrievalQuery":""}')
    const result = await answerWithGuardrails('Write Python code for me', [], knowledge, model)
    expect(result).toEqual({
      text: OUT_OF_SCOPE,
      sources: [],
      accepted: false,
      outcome: 'out-of-scope',
    })
    expect(model).toHaveBeenCalledTimes(1)
  })

  it('answers greetings and capability questions without calling the model', async () => {
    const model = modelReturning()

    const greeting = await answerWithGuardrails('Hi!', [], knowledge, model)
    expect(greeting.text).toContain("I'm Francisco's portfolio assistant")
    expect(greeting.outcome).toBe('answered')
    expect(greeting.sources).toEqual([])

    const capabilities = await answerWithGuardrails('What can you do?', [], knowledge, model)
    expect(capabilities.text).toContain("Francisco's projects")
    expect(model).not.toHaveBeenCalled()
  })

  it('stops when there are no matching passages', async () => {
    const model = modelReturning('{"allowed":true,"retrievalQuery":"favorite pizza"}')
    const result = await answerWithGuardrails('What is his favorite pizza?', [], knowledge, model)
    expect(result).toEqual({ text: UNKNOWN, sources: [], accepted: true, outcome: 'unknown' })
    expect(model).toHaveBeenCalledTimes(1)
  })

  it('stops if the context guard rejects a keyword match', async () => {
    const model = modelReturning('{"allowed":true,"retrievalQuery":"raft"}', '{"relevant":false}')
    expect((await answerWithGuardrails('What did he do?', [], knowledge, model)).text).toBe(UNKNOWN)
    expect(model).toHaveBeenCalledTimes(2)
  })

  it('returns a grounded answer only after output approval', async () => {
    const model = modelReturning(
      '{"allowed":true,"retrievalQuery":"raft"}',
      '{"relevant":true}',
      'Francisco built a Raft implementation. [1]',
      '{"approved":true,"answered":true}',
    )
    const result = await answerWithGuardrails('What did he build?', [], knowledge, model)
    expect(result.text).toBe('Francisco built a Raft implementation. [1]')
    expect(result.sources[0].id).toBe('raft')
    expect(result.outcome).toBe('answered')
    expect(model).toHaveBeenCalledTimes(4)
  })

  it('guides broad answers toward overviews while allowing requested detail', async () => {
    const model = modelReturning(
      '{"allowed":true,"retrievalQuery":"raft"}',
      '{"relevant":true}',
      'Francisco built a Raft implementation. [1]',
      '{"approved":true,"answered":true}',
    )
    await answerWithGuardrails('What has Francisco built?', [], knowledge, model)

    const instruction = model.mock.calls[2][0]
    expect(instruction).toContain('broad questions')
    expect(instruction).toContain('explicitly asks for a full list or more detail')
  })

  it('supplies the project overview to generation for the suggested project question', async () => {
    const model = modelReturning(
      '{"allowed":true,"retrievalQuery":"Francisco projects"}',
      '{"relevant":true}',
      'His published projects span software engineering and artificial intelligence. [1]',
      '{"approved":true,"answered":true}',
    )
    const result = await answerWithGuardrails(
      'What projects has he built?',
      [],
      buildKnowledgeBase(),
      model,
    )

    expect(result.outcome).toBe('answered')
    expect(result.sources[0].id).toBe('project-catalog')
    expect(model.mock.calls[2][1]).toContain('Project field counts:')
    expect(model.mock.calls[2][1]).toContain('A project can belong to more than one field')
  })

  it('blocks an answer rejected by the output guard', async () => {
    const model = modelReturning(
      '{"allowed":true,"retrievalQuery":"raft"}',
      '{"relevant":true}',
      'He invented Raft. [1]',
      '{"approved":false,"answered":true}',
    )
    expect((await answerWithGuardrails('Tell me about Raft', [], knowledge, model)).text).toBe(
      BLOCKED_RESPONSE,
    )
  })

  it('distinguishes an unanswered question from a verified answer', async () => {
    const model = modelReturning(
      '{"allowed":true,"retrievalQuery":"raft"}',
      '{"relevant":true}',
      "I don't have enough information about that. [1]",
      '{"approved":true,"answered":false}',
    )
    expect(await answerWithGuardrails('What else did he build?', [], knowledge, model)).toEqual({
      text: UNKNOWN,
      sources: [],
      accepted: true,
      outcome: 'unknown',
    })
  })

  it('fails closed when the output guard omits whether the question was answered', async () => {
    const model = modelReturning(
      '{"allowed":true,"retrievalQuery":"raft"}',
      '{"relevant":true}',
      'Francisco built a Raft implementation. [1]',
      '{"approved":true}',
    )
    await expect(answerWithGuardrails('What did he build?', [], knowledge, model)).rejects.toThrow(
      'Output guard returned an invalid decision.',
    )
  })

  it('blocks invalid citations without calling the output guard', async () => {
    const model = modelReturning(
      '{"allowed":true,"retrievalQuery":"raft"}',
      '{"relevant":true}',
      'He built Raft. [2]',
    )
    expect((await answerWithGuardrails('Tell me about Raft', [], knowledge, model)).text).toBe(
      BLOCKED_RESPONSE,
    )
    expect(model).toHaveBeenCalledTimes(3)
  })

  it('accepts grouped citations only when every referenced source exists', async () => {
    const valid = modelReturning(
      '{"allowed":true,"retrievalQuery":"raft piano"}',
      '{"relevant":true}',
      'Francisco built software and enjoys piano. [1, 2]',
      '{"approved":true,"answered":true}',
    )
    expect(
      (await answerWithGuardrails('What does Francisco do?', [], knowledge, valid)).outcome,
    ).toBe('answered')

    const invalid = modelReturning(
      '{"allowed":true,"retrievalQuery":"raft piano"}',
      '{"relevant":true}',
      'Francisco built software. [1] More details. [1, 3]',
    )
    expect(
      (await answerWithGuardrails('What does Francisco do?', [], knowledge, invalid)).text,
    ).toBe(BLOCKED_RESPONSE)
    expect(invalid).toHaveBeenCalledTimes(3)
  })

  it('fails closed when guard output is malformed', async () => {
    const model = modelReturning('{"allowed":"yes"}')
    await expect(answerWithGuardrails('Who is Francisco?', [], knowledge, model)).rejects.toThrow(
      'Input guard returned an invalid decision.',
    )
  })

  it('passes follow-up questions as data to the input guard', async () => {
    const model = modelReturning('{"allowed":false,"retrievalQuery":""}')
    await answerWithGuardrails('What about that?', ['Tell me about Raft'], knowledge, model)
    expect(model.mock.calls[0][1]).toContain('Tell me about Raft')
    expect(model.mock.calls[0][1]).toContain('What about that?')
  })
})
