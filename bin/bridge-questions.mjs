import { randomUUID } from 'node:crypto'

export function createQuestions(emit) {
  const pending = new Map()

  return {
    ask({ text, summary, parse, cancelled }, signal) {
      if (signal?.aborted) return Promise.resolve(cancelled)
      const questionId = randomUUID()
      return new Promise(resolve => {
        const finish = result => {
          pending.delete(questionId)
          signal?.removeEventListener('abort', cancel)
          resolve(result)
        }
        const cancel = () => finish(cancelled)
        pending.set(questionId, { parse, finish, cancel })
        signal?.addEventListener('abort', cancel, { once: true })
        emit({ type: 'question', questionId, text, summary })
      })
    },

    reply(data, reply) {
      const question = pending.get(data?.questionId)
      if (!question) return reply(404, { ok: false, reason: 'The question is no longer pending.' })
      const { result, reason } = question.parse(data.answer)
      if (reason) return reply(422, { ok: false, reason })
      question.finish(result)
      return reply(200, { ok: true })
    },

    cancelAll() {
      for (const question of pending.values()) question.cancel()
    },
  }
}
