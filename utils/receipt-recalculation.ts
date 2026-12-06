import { z } from 'zod';
import { apiHeaders, apiRequest, type ApiAnswer } from '@/utils/api';
import {
  allocationRequest,
  allocationSchema,
  type ReceiptAdjustment,
  type ReceiptAllocation,
  type ReceiptData,
} from '@/utils/receipt';

export type Recalculation = { allocation: ReceiptAllocation } | { error: string };

const rejectionSchema = z.object({ detail: z.string() });
// The backend recalculates by itself, with no one else to wait on, so an answer
// that has not arrived in full after this long is not coming.
const timeout = 15_000;

// Asks the backend to split the receipt again with the deductions as a person
// corrected them. The money math stays on the server; this only carries the
// receipt there and back. Never throws: failures come back as a message, which the
// review shows beside its Try again, so a message says what failed and leaves the
// action to that label.
export async function recalculateReceipt(
  apiBaseUrl: string,
  receipt: ReceiptData,
  adjustments: ReceiptAdjustment[],
): Promise<Recalculation> {
  let answer: ApiAnswer;
  try {
    answer = await apiRequest(
      `${apiBaseUrl}/api/v1/receipts/allocations/`,
      {
        method: 'POST',
        headers: apiHeaders({ 'Content-Type': 'application/json' }),
        body: JSON.stringify(allocationRequest(receipt, adjustments)),
      },
      timeout,
    );
  } catch {
    return { error: 'Couldn’t reach the server. Check your connection.' };
  }
  if (answer.status === 422) {
    const rejection = rejectionSchema.safeParse(answer.body);
    return {
      error: rejection.success
        ? rejection.data.detail
        : 'These discounts can’t be applied to the items chosen.',
    };
  }
  const parsed = allocationSchema.safeParse(answer.body);
  if (!answer.ok || !parsed.success) {
    return { error: 'Couldn’t recalculate the receipt.' };
  }
  return { allocation: parsed.data };
}
