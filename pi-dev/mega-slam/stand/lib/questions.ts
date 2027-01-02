// A module of its own: a scenario runs in plain Node, which cannot load the provider, as
// only Pi resolves the imports of its modules.
export const QUESTIONS = {
  questions: [
    {
      id: 'q1',
      question: 'Какой путь выбрать?',
      options: [{ value: 'a', label: 'Путь А' }, { value: 'b', label: 'Путь Б' }]
    },
    { id: 'q2', question: 'Что ещё учесть?' }
  ]
}
