// What is known of each receipt's submission to Settle Up, by draft: `sending` while its
// transaction is being posted, `sent` once Settle Up took it. Nothing stops a second
// transaction from being created, and a receipt can have a second details screen while
// the first still posts: the first cannot leave the history until it has its answer, and
// a notification tap can cover it, after which the receipt opens again from the inbox or
// its reminder. So this is kept here, for every screen of the receipt, not in the screen.
type Submission = 'sending' | 'sent';

const submissions = new Map<string, Submission>();
const listeners = new Set<() => void>();

function changed() {
  for (const listener of [...listeners]) listener();
}

export const submissionOf = (draftId: string) => submissions.get(draftId);

export function subscribeToSubmissions(listener: () => void) {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

// Starts sending a receipt, unless it is being sent or was sent already.
export function startSubmission(draftId: string) {
  if (submissions.has(draftId)) return false;
  submissions.set(draftId, 'sending');
  changed();
  return true;
}

// Settle Up took the transaction. The receipt stays sent for as long as the app runs,
// also when its draft could not be removed and still opens from the inbox.
export function confirmSubmission(draftId: string) {
  submissions.set(draftId, 'sent');
  changed();
}

// The transaction was refused, or nothing says whether it was created, so the receipt
// can be sent again. One that was confirmed stays sent.
export function releaseSubmission(draftId: string) {
  if (submissions.get(draftId) !== 'sending') return;
  submissions.delete(draftId);
  changed();
}
