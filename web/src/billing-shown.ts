import type { RuntimeBilling, RuntimeModelCatalog } from '../../shared/protocol.ts';

/**
 * The billing the model fields show for the chosen model (the default model on "follow"): the model list's, else the
 * same fallback the fields group it by (the member's or the runtime's billing). Sent with a save as what the user saw
 * (#23714, #23816).
 */
export function billingShownFor(catalog: RuntimeModelCatalog | null | undefined, model: string | null | undefined, fallback: RuntimeBilling | null | undefined): RuntimeBilling | null {
  const id = model || catalog?.nativeDefault?.model || null;
  const listed = id ? catalog?.models.find((m) => m.id === id)?.billing : null;
  const billing = listed ?? fallback ?? null;
  return billing === 'subscription' || billing === 'metered_api' ? billing : null;
}
