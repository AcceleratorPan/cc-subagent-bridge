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

    answer(questionId, answer) {
      const question = pending.get(questionId)
      if (!question) return { status: 404, reason: 'The question is no longer pending.' }
      const { result, reason } = question.parse(answer)
      if (reason) return { status: 422, reason }
      question.finish(result)
      return { status: 200 }
    },

    cancelAll() {
      for (const question of pending.values()) question.cancel()
    },
  }
}
