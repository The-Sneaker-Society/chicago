import path from "path";
import {
  contractStatus,
  contractEvent,
  payoutStatus,
} from "../contracts/contract.constants.js";
import { contractRepository } from "../contracts/contract.repository.js";
import { memberRepository } from "../members/member.repository.js";
import { sendEmail } from "../utils/sendEmail.js";
import { shippingRepository } from "./shipping.repository.js";
import { shippingService } from "./shipping.service.js";
import { trackingState } from "./shipping.constants.js";

const SUPPORT_EMAIL = () =>
  process.env.EMAIL_FROM || "support@thesneakersociety.com";

const CANCELED_LABEL_ALERT_TEMPLATE = path.resolve(
  __dirname,
  "../emails/canceled_label_alert.html"
);

/**
 * POST /webhook/shippo — Shippo sends JSON (no HMAC; route security is the
 * unguessable URL + Clerk bypass in server.js). Always answers 200 after
 * processing so Shippo doesn't retry-storm. Unknown ids are logged, never
 * thrown. See plan-shipping.md §2.7.
 */

const transition = async (contract, toStatus, event) => {
  if (
    !contract ||
    contract.status === contractStatus.canceled ||
    contract.status === contractStatus.completed ||
    contract.status === toStatus
  ) {
    return; // idempotent — duplicate deliveries, canceled and completed contracts are no-ops
  }
  if (
    contract.status === contractStatus.underManualReview ||
    contract.status === contractStatus.awaitingReturnForRefund
  ) {
    // The contract is frozen for an admin ruling / return-for-refund: carrier scans must never
    // overwrite the frozen status. Record the scan for the audit
    // trail only (once per event, so redeliveries don't spam the timeline).
    const timeline = contract.timeline || [];
    const last = timeline[timeline.length - 1];
    console.log(
      `[SHIPPING_HOOK] ${event} scan on ${contract.orderRef || contract._id} ignored for status (${contract.status})`
    );
    if (!last || last.event !== event) {
      await contractRepository.updateById(contract._id, {
        $push: {
          timeline: {
            event,
            date: new Date(),
            reason:
              contract.status === contractStatus.awaitingReturnForRefund
                ? "Carrier scan recorded while awaiting return for refund"
                : "Carrier scan recorded while under manual review",
          },
        },
      });
    }
    return;
  }
  if (contract.disputeResolutionInProgress) {
    return;
  }
  await contractRepository.updateIfStatusUnlocked(contract._id, contract.status, {
    status: toStatus,
    $push: { timeline: { event, date: new Date() } },
  });
};

const applyTrackUpdate = async (contract, leg, rawStatus, trackingNumber = null) => {
  if (!contract) {
    return;
  }
  const state = shippingService.normalizeTrackingStatus(rawStatus);
  if (contract.status === contractStatus.canceled) {
    if (state === trackingState.inTransit || state === trackingState.delivered) {
      const now = new Date();
      const recorded =
        typeof contractRepository.recordCanceledLabelScan === "function"
          ? await contractRepository.recordCanceledLabelScan(contract._id, {
              leg,
              scanState: state,
              trackingNumber,
              now,
            })
          : null;
      if (recorded) {
        try {
          await sendEmail(
            `[Alert] Canceled label scanned (${contract.orderRef || contract._id})`,
            SUPPORT_EMAIL(),
            {
              orderRef: contract.orderRef || "",
              contractId: String(contract._id),
              leg: leg || "unknown",
              trackingNumber: trackingNumber || "unknown",
              scanState: state,
              scannedAt: now.toISOString(),
            },
            CANCELED_LABEL_ALERT_TEMPLATE
          );
        } catch (emailErr) {
          console.error(
            `[SHIPPING_HOOK] failed to send canceled label alert for contract ${contract._id}:`,
            emailErr?.message || emailErr
          );
        }
      }
    }
    return;
  }
  if (leg === "inbound") {
    if (state === trackingState.inTransit) {
      await transition(contract, contractStatus.inboundShipped, contractEvent.inboundShipped);
    } else if (state === trackingState.delivered) {
      await transition(contract, contractStatus.arrivedAtMember, contractEvent.inboundDelivered);
    }
  } else {
    if (state === trackingState.inTransit || state === trackingState.preTransit) {
      await transition(contract, contractStatus.returnShipped, contractEvent.returnShipped);
    } else if (state === trackingState.delivered) {
      // Outbound delivered opens the 72h review window
      // (plan-escrow-dispute.md §3). Fully idempotent: only RETURN_SHIPPED
      // may advance here — a redelivery arriving after COMPLETED, CANCELED,
      // or UNDER_MANUAL_REVIEW is a no-op (never regress status out of a
      // terminal/frozen queue), and payoutEligibleAt is only ever set when
      // absent so retries can never reset the 72h clock.
      if (contract.status === contractStatus.completed) {
        return;
      }
      if (contract.status === contractStatus.awaitingReturnForRefund) {
        // Return-for-refund delivery: mark returnDeliveredAt and log once.
        // Never auto-change status or trigger Stripe from the webhook.
        const alreadyRecorded =
          Boolean(contract.pendingResolution?.returnDeliveredAt) ||
          (contract.timeline || []).some(
            (t) => t.event === contractEvent.returnForRefundDelivered
          );
        if (alreadyRecorded) {
          return;
        }
        const now = new Date();
        await contractRepository.updateIfStatus(
          contract._id,
          contractStatus.awaitingReturnForRefund,
          {
            "pendingResolution.returnDeliveredAt": now,
            $push: {
              timeline: {
                event: contractEvent.returnForRefundDelivered,
                date: now,
                reason: "Return shipment delivered — ready to complete refund",
              },
            },
          }
        );
        return;
      }
      if (contract.status === contractStatus.underManualReview) {
        // Frozen for review: never open the 72h window or touch status /
        // payoutEligibleAt. Just note the carrier delivery once.
        const alreadyNoted = (contract.timeline || []).some(
          (t) => t.event === contractEvent.returnDelivered
        );
        if (contract.payoutEligibleAt || alreadyNoted) {
          return;
        }
        await contractRepository.updateById(contract._id, {
          $push: {
            timeline: {
              event: contractEvent.returnDelivered,
              date: new Date(),
              reason: "Carrier delivery recorded while under manual review",
            },
          },
        });
        return;
      }
      if (contract.status !== contractStatus.returnShipped) {
        return;
      }
      const member = contract.memberId
        ? await memberRepository.findById(contract.memberId)
        : null;
      const memberBanned = Boolean(
        member && (member.isActive === false || member.suspendedAt || member.deletedAt)
      );
      const update = {
        status: contractStatus.deliveredToUser,
        $push: {
          timeline: {
            $each: [
              { event: contractEvent.returnDelivered, date: new Date() },
              { event: contractEvent.reviewWindowOpened, date: new Date() },
            ],
          },
        },
      };
      if (memberBanned) {
        update.payoutStatus = payoutStatus.frozen;
      } else if (!contract.payoutEligibleAt) {
        update.payoutEligibleAt = new Date(Date.now() + 72 * 60 * 60 * 1000);
      }
      await contractRepository.updateIfStatus(contract._id, contract.status, update);
    }
  }
};

export async function handleShippoWebhook(req, res, next) {
  try {
    let event;
    let data;
    try {
      ({ event, data } = shippingService.verifyShippoEvent(req.body));
    } catch (e) {
      return res.status(400).send(e.message);
    }

    if (event === "transaction_created" || event === "transaction_updated") {
      const found = await shippingRepository.findByShippoId(data.object_id);
      if (!found) {
        console.log(`[SHIPPING_HOOK] unknown transaction ${data.object_id}`);
        return res.sendStatus(200);
      }
      if (found.status === contractStatus.canceled) {
        return res.sendStatus(200);
      }
      // Backfill tracking/label if the purchase-time save missed them.
      const shipmentMatch =
        data.shipment === found.inboundShipmentId
          ? "inbound"
          : data.shipment === found.outboundShipmentId
            ? "outbound"
            : null;
      if (shipmentMatch && data.tracking_number) {
        const tracked = found[`${shipmentMatch}Tracking`] || {};
        if (!tracked.trackingNumber) {
          await shippingRepository.saveLabels(found._id, shipmentMatch, {
            shipmentId: data.shipment,
            transactionId: data.object_id,
            trackingNumber: data.tracking_number,
            carrier: data.rate?.provider || tracked.carrier || null,
            labelUrl: data.label_url || found[`${shipmentMatch}LabelUrl`] || null,
          });
        }
      }
      return res.sendStatus(200);
    }

    if (event === "track_updated") {
      const trackingNumber =
        data.tracking_number || data.trackingNumber || null;
      const found = await shippingRepository.findByTrackingNumber(trackingNumber);
      if (!found) {
        console.log(`[SHIPPING_HOOK] unknown tracking ${trackingNumber}`);
        return res.sendStatus(200);
      }
      await applyTrackUpdate(
        found.contract,
        found.leg,
        data.tracking_status?.status || data.tracking_status || data.status,
        trackingNumber
      );
      return res.sendStatus(200);
    }

    return res.sendStatus(200);
  } catch (error) {
    console.error("Error handling Shippo webhook:", error);
    next(error);
  }
}
