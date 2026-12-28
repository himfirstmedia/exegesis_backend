import { prisma } from '../../../config/db.js';
import { submitQuizAnswer } from '../service.js';

jest.mock('../../../config/db.js', () => ({ prisma: {
  quizQuestion: { findUnique: jest.fn() },
  userQuizAnswer: { upsert: jest.fn() },
} }));
jest.mock('../../../services/cacheService.js', () => ({ cache: {} }));
jest.mock('../../../utils/translator.js', () => ({}));

test('only grades a valid option from the requested plan and day, preserving large question IDs', async () => {
  const input = { planId: 'JOHN', dayNumber: '2', questionId: '9007199254740993', userAnswer: 0 };
  expect((await submitQuizAnswer({ ...input, dayNumber: '2oops' }, 'reader')).status).toBe(400);
  expect((await submitQuizAnswer(input, 'reader')).status).toBe(404);
  expect(prisma.quizQuestion.findUnique).toHaveBeenCalledWith({
    where: { planId: 'JOHN', dayNumber: 2, id: 9007199254740993n },
  });
  prisma.quizQuestion.findUnique.mockResolvedValue({ optionsJson: '["a","b"]', correctAnswer: 1 });
  expect((await submitQuizAnswer({ ...input, userAnswer: 2 }, 'reader')).status).toBe(400);
  expect(prisma.userQuizAnswer.upsert).not.toHaveBeenCalled();
  prisma.userQuizAnswer.upsert.mockResolvedValue({ numberAttempt: 1 });
  expect((await submitQuizAnswer(input, 'reader')).data).toMatchObject({ isCorrect: false, correctAnswer: 1 });
});
