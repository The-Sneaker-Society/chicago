import { refundContractPayment } from "./stripe.service";
import { changeOrderStatus } from "../contracts/contract.constants.js";

/**
 * Returns captured cents for a single change order subdocument.
 * Falls back to `Math.round(((co.amount || 0) + (co.taxFee || 0)) * 100)` when
 * `capturedCents` was not recorded.
 */
export function getChangeOrderCapturedCents(co) {
  if (!co) return 0;
  if (co.capturedCents != null && Number.isFinite(Number(co.capturedCents))) {
    return Math.round(Number(co.capturedCents));
  }
  const amount = Number(co.amount || 0);
  const taxFee = Number(co.taxFee || 0);
  if (!Number.isFinite(amount) || !Number.isFinite(taxFee)) {
    return NaN;
  }
  return Math.round((amount + taxFee) * 100);
}

/**
 * Computes base payment captured cents without double-counting change order tax.
 * Uses persisted `contract.baseCapturedCents` when present; otherwise derives
 * base captured cents from base price + shipping + insurance + base-only tax.
 */
export function getBaseCapturedCents(contract) {
  if (!contract) return 0;
  if (
    contract.baseCapturedCents != null &&
    Number.isFinite(Number(contract.baseCapturedCents))
  ) {
    return Math.round(Number(contract.baseCapturedCents));
  }
  const basePrice = Number(contract.price ?? contract.proposedPrice ?? 0);
  const shippingFee = Number(contract.shippingFee || 0);
  const insuranceFee = Number(contract.insuranceFee || 0);
  const totalTaxFee = Number(contract.taxFee || 0);
  if (
    !Number.isFinite(basePrice) ||
    !Number.isFinite(shippingFee) ||
    !Number.isFinite(insuranceFee) ||
    !Number.isFinite(totalTaxFee)
  ) {
    return NaN;
  }
  const coTaxSum = (contract.changeOrders || [])
    .filter(
      (co) =>
        co?.status === changeOrderStatus.paid ||
        co?.status === changeOrderStatus.refunded
    )
    .reduce((acc, co) => acc + (Number(co.taxFee) || 0), 0);
  const baseTaxFee = Math.max(0, totalTaxFee - coTaxSum);
  return Math.round((basePrice + shippingFee + insuranceFee + baseTaxFee) * 100);
}

/**
 * Computes total captured cents across the base payment and all PAID/REFUNDED
 * supplemental change orders without double-counting change order tax.
 */
export function computeContractCapturedCents(contract) {
  const baseCents = getBaseCapturedCents(contract);
  if (!Number.isFinite(baseCents)) return NaN;
  const coCents = (contract?.changeOrders || [])
    .filter(
      (co) =>
        co?.status === changeOrderStatus.paid ||
        co?.status === changeOrderStatus.refunded
    )
    .reduce((sum, co) => sum + getChangeOrderCapturedCents(co), 0);
  if (!Number.isFinite(coCents)) return NaN;
  return baseCents + coCents;
}

/**
 * Computes remaining refundable cents across all PAID change orders and the
 * base payment.
 */
export function computeRemainingRefundableCents(contract) {
  const baseCaptured = getBaseCapturedCents(contract);
  if (!Number.isFinite(baseCaptured)) return NaN;
  const baseRefunded = Math.max(0, Math.round(Number(contract?.baseRefundedCents) || 0));
  const baseRemaining = Math.max(0, baseCaptured - baseRefunded);

  let coRemaining = 0;
  for (const co of contract?.changeOrders || []) {
    if (co?.status !== changeOrderStatus.paid) continue;
    const captured = getChangeOrderCapturedCents(co);
    if (!Number.isFinite(captured)) return NaN;
    const refunded = Math.max(0, Math.round(Number(co.refundedCents) || 0));
    coRemaining += Math.max(0, captured - refunded);
  }
  return baseRemaining + coRemaining;
}

/**
 * LIFO multi-PI refund helper across all PAID change orders (newest first by
 * `respondedAt || proposedAt`, tie-breaking by reverse array index) followed by
 * the base contract payment intent (`contract.stripePaymentIntentId`).
 *
 * Calls `onPiRefunded(target, sliceCents, refund)` immediately after each
 * Stripe refund succeeds so partial failures persist prior refunds before
 * rethrowing.
 */
export async function refundAcrossContractPayments({
  contract,
  amountCents = null,
  reason = "requested_by_customer",
  idempotencyPrefix,
  metadata = {},
  onPiRefunded = null,
  refundFn = refundContractPayment,
}) {
  if (!contract) {
    return { totalRefundedCents: 0, refunds: [], unrefundedCents: amountCents || 0 };
  }

  const isFullRefund = amountCents === null || amountCents === undefined;
  if (!isFullRefund && amountCents <= 0) {
    return { totalRefundedCents: 0, refunds: [], unrefundedCents: 0 };
  }

  // 1. Collect PAID change orders sorted LIFO (newest respondedAt || proposedAt,
  //    tie-breaking by reverse array index).
  const paidChangeOrders = (contract.changeOrders || [])
    .map((co, idx) => {
      const ts = co?.respondedAt || co?.proposedAt;
      const ms = ts ? new Date(ts).getTime() : 0;
      return {
        co,
        idx,
        sortTime: Number.isFinite(ms) ? ms : 0,
      };
    })
    .filter(
      ({ co }) =>
        co?.status === changeOrderStatus.paid && Boolean(co?.stripePaymentIntentId)
    )
    .sort((a, b) => {
      if (b.sortTime !== a.sortTime) return b.sortTime - a.sortTime;
      return b.idx - a.idx;
    });

  const targets = [];

  for (const { co } of paidChangeOrders) {
    const coId = co._id != null ? String(co._id) : String(co.id);
    const capturedCents = getChangeOrderCapturedCents(co);
    const safeCaptured = Number.isFinite(capturedCents) ? Math.max(0, capturedCents) : 0;
    const refundedCents = Math.max(0, Math.round(Number(co.refundedCents) || 0));
    const remainingCents = Math.max(0, safeCaptured - refundedCents);
    if (remainingCents > 0 || (isFullRefund && refundedCents === 0 && safeCaptured === 0)) {
      targets.push({
        kind: "change_order",
        changeOrderId: coId,
        paymentIntentId: co.stripePaymentIntentId,
        capturedCents: safeCaptured,
        refundedCents,
        remainingCents,
        changeOrder: co,
      });
    }
  }

  // 2. Append base contract payment intent last (LIFO).
  if (contract.stripePaymentIntentId) {
    const baseCaptured = getBaseCapturedCents(contract);
    const safeBaseCaptured = Number.isFinite(baseCaptured) ? Math.max(0, baseCaptured) : 0;
    const baseRefunded = Math.max(0, Math.round(Number(contract.baseRefundedCents) || 0));
    const baseRemaining = Math.max(0, safeBaseCaptured - baseRefunded);
    if (baseRemaining > 0 || (isFullRefund && baseRefunded === 0)) {
      targets.push({
        kind: "base",
        paymentIntentId: contract.stripePaymentIntentId,
        capturedCents: safeBaseCaptured,
        refundedCents: baseRefunded,
        remainingCents: baseRemaining,
      });
    }
  }

  const prefix = idempotencyPrefix || `refund_contract_${contract._id}`;
  let remainingToRefund = isFullRefund ? Infinity : amountCents;
  let totalRefundedCents = 0;
  const refunds = [];

  for (const target of targets) {
    if (!isFullRefund && remainingToRefund <= 0) break;

    const sliceCents = isFullRefund
      ? target.remainingCents
      : Math.min(remainingToRefund, target.remainingCents);

    if (!isFullRefund && sliceCents <= 0) continue;
    if (isFullRefund && sliceCents <= 0 && target.refundedCents > 0) continue;

    const idempotencyKey =
      target.kind === "change_order"
        ? `${prefix}_co_${target.changeOrderId}`
        : `${prefix}_base_${target.paymentIntentId}`;

    const piMetadata =
      target.kind === "change_order"
        ? { ...(metadata || {}), changeOrderId: target.changeOrderId }
        : { ...(metadata || {}) };

    const refundParams = {
      paymentIntentId: target.paymentIntentId,
      reason,
      metadata: piMetadata,
      contractId: contract._id,
      idempotencyKey,
    };

    // For a full refund on an untouched PI, omit amountCents so Stripe refunds
    // the full remaining charge amount; otherwise pass the exact sliceCents.
    if (!isFullRefund || target.refundedCents > 0) {
      refundParams.amountCents = sliceCents;
    }

    const refund = await refundFn(refundParams);
    const effectiveSlice =
      sliceCents > 0 ? sliceCents : Math.max(0, Math.round(Number(refund?.amount) || 0));

    if (onPiRefunded) {
      await onPiRefunded(target, effectiveSlice, refund);
    }

    refunds.push({
      target,
      amountCents: effectiveSlice,
      refund,
    });
    totalRefundedCents += effectiveSlice;
    if (!isFullRefund) {
      remainingToRefund -= sliceCents;
    }
  }

  return {
    totalRefundedCents,
    refunds,
    unrefundedCents: isFullRefund ? 0 : Math.max(0, remainingToRefund),
  };
}
