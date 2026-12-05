import {
  confirmSubmission,
  releaseSubmission,
  startSubmission,
  submissionOf,
  subscribeToSubmissions,
} from '@/utils/receipt-submissions';

test('a receipt is sent by one screen at a time, and again only after a try that was not confirmed', () => {
  const changed = jest.fn();
  const unsubscribe = subscribeToSubmissions(changed);
  expect(submissionOf('a')).toBeUndefined();
  expect(startSubmission('a')).toBe(true);
  expect(submissionOf('a')).toBe('sending');
  // A second screen of the same receipt, while the first still posts.
  expect(startSubmission('a')).toBe(false);
  // Another receipt is not held up.
  expect(startSubmission('b')).toBe(true);
  expect(changed).toHaveBeenCalledTimes(2);

  // Refused, or unconfirmed: it can be sent again.
  releaseSubmission('a');
  expect(submissionOf('a')).toBeUndefined();
  expect(startSubmission('a')).toBe(true);
  confirmSubmission('a');
  expect(submissionOf('a')).toBe('sent');
  expect(changed).toHaveBeenCalledTimes(5);

  // Sent for good: nothing starts it again, and a failure after the answer does not release it.
  expect(startSubmission('a')).toBe(false);
  releaseSubmission('a');
  expect(submissionOf('a')).toBe('sent');
  expect(changed).toHaveBeenCalledTimes(5);

  unsubscribe();
  releaseSubmission('b');
  expect(submissionOf('b')).toBeUndefined();
  expect(changed).toHaveBeenCalledTimes(5);
});
