import { handleShippoWebhook } from "../shipping.webhook.js";
import { shippingService } from "../shipping.service.js";
import { shippingRepository } from "../shipping.repository.js";
import { contractRepository } from "../../contracts/contract.repository.js";
import { memberRepository } from "../../members/member.repository.js";
import { sendEmail } from "../../utils/sendEmail.js";
import { contractStatus, contractEvent, payoutStatus } from "../../contracts/contract.constants.js";

jest.mock("../shipping.service.js");
jest.mock("../shipping.repository.js");
jest.mock("../../contracts/contract.repository.js");
jest.mock("../../members/member.repository.js", () => ({
  memberRepository: { findById: jest.fn() },
}));
jest.mock("../../utils/sendEmail.js", () => ({ sendEmail: jest.fn() }));

describe("handleShippoWebhook cancellation guards", () => {
  let req;
  let res;

  beforeEach(() => {
    jest.clearAllMocks();
    res = {
      status: jest.fn().mockReturnThis(),
      send: jest.fn(),
      sendStatus: jest.fn(),
    };
  });

  it("ignores transaction_created/updated if contract is CANCELED", async () => {
    shippingService.verifyShippoEvent.mockReturnValue({
      event: "transaction_created",
      data: {
        object_id: "tx_123",
        shipment: "shp_123",
        tracking_number: "TRK123",
      },
    });

    shippingRepository.findByShippoId.mockResolvedValue({
      _id: "c_canceled",
      status: contractStatus.canceled,
      inboundShipmentId: "shp_123",
    });

    req = { body: {} };

    await handleShippoWebhook(req, res);

    expect(res.sendStatus).toHaveBeenCalledWith(200);
    expect(shippingRepository.saveLabels).not.toHaveBeenCalled();
  });

  it("ignores pre_transit track_updated if contract is CANCELED", async () => {
    shippingService.verifyShippoEvent.mockReturnValue({
      event: "track_updated",
      data: {
        tracking_number: "TRK999",
        tracking_status: { status: "PRE_TRANSIT" },
      },
    });

    shippingRepository.findByTrackingNumber.mockResolvedValue({
      contract: {
        _id: "c_canceled",
        status: contractStatus.canceled,
      },
      leg: "inbound",
    });

    shippingService.normalizeTrackingStatus.mockReturnValue("pre_transit");

    req = { body: {} };

    await handleShippoWebhook(req, res);

    expect(res.sendStatus).toHaveBeenCalledWith(200);
    expect(contractRepository.updateById).not.toHaveBeenCalled();
    expect(contractRepository.recordCanceledLabelScan).not.toHaveBeenCalled();
    expect(sendEmail).not.toHaveBeenCalled();
  });

  it("alerts support and flags canceledLabelAlert when a CANCELED label is scanned in_transit or delivered", async () => {
    shippingService.verifyShippoEvent.mockReturnValue({
      event: "track_updated",
      data: {
        tracking_number: "TRK_CANCELED_1",
        tracking_status: { status: "TRANSIT" },
      },
    });
    shippingRepository.findByTrackingNumber.mockResolvedValue({
      contract: {
        _id: "c_canceled_alert",
        orderRef: "SS-CAN123",
        status: contractStatus.canceled,
      },
      leg: "inbound",
    });
    shippingService.normalizeTrackingStatus.mockReturnValue("in_transit");
    contractRepository.recordCanceledLabelScan.mockResolvedValue({
      _id: "c_canceled_alert",
      canceledLabelAlert: true,
    });
    sendEmail.mockResolvedValue({ sent: true });

    await handleShippoWebhook({ body: {} }, res);

    expect(res.sendStatus).toHaveBeenCalledWith(200);
    expect(contractRepository.updateIfStatus).not.toHaveBeenCalled();
    expect(contractRepository.recordCanceledLabelScan).toHaveBeenCalledWith(
      "c_canceled_alert",
      expect.objectContaining({
        leg: "inbound",
        scanState: "in_transit",
        trackingNumber: "TRK_CANCELED_1",
        now: expect.any(Date),
      })
    );
    expect(sendEmail).toHaveBeenCalledWith(
      expect.stringContaining("SS-CAN123"),
      process.env.EMAIL_FROM || "support@thesneakersociety.com",
      expect.objectContaining({
        contractId: "c_canceled_alert",
        trackingNumber: "TRK_CANCELED_1",
        scanState: "in_transit",
      }),
      expect.stringMatching(/canceled_label_alert\.html$/)
    );
  });

  it("does not re-email support on duplicate CANCELED label scan when recordCanceledLabelScan returns null", async () => {
    shippingService.verifyShippoEvent.mockReturnValue({
      event: "track_updated",
      data: {
        tracking_number: "TRK_CANCELED_1",
        tracking_status: { status: "DELIVERED" },
      },
    });
    shippingRepository.findByTrackingNumber.mockResolvedValue({
      contract: { _id: "c_canceled_dup", status: contractStatus.canceled },
      leg: "inbound",
    });
    shippingService.normalizeTrackingStatus.mockReturnValue("delivered");
    contractRepository.recordCanceledLabelScan.mockResolvedValue(null);

    await handleShippoWebhook({ body: {} }, res);

    expect(res.sendStatus).toHaveBeenCalledWith(200);
    expect(sendEmail).not.toHaveBeenCalled();
  });

  it("freezes payoutStatus and omits payoutEligibleAt on outbound delivery when member is banned", async () => {
    shippingService.verifyShippoEvent.mockReturnValue({
      event: "track_updated",
      data: {
        tracking_number: "TRK_BAN_RET",
        tracking_status: { status: "DELIVERED" },
      },
    });
    shippingRepository.findByTrackingNumber.mockResolvedValue({
      contract: {
        _id: "c_ret_banned",
        memberId: "m_banned",
        status: contractStatus.returnShipped,
      },
      leg: "outbound",
    });
    shippingService.normalizeTrackingStatus.mockReturnValue("delivered");
    memberRepository.findById.mockResolvedValue({
      _id: "m_banned",
      isActive: false,
      suspendedAt: new Date(),
    });
    contractRepository.updateIfStatus.mockResolvedValue({});

    await handleShippoWebhook({ body: {} }, res);

    expect(res.sendStatus).toHaveBeenCalledWith(200);
    expect(contractRepository.updateIfStatus).toHaveBeenCalledWith(
      "c_ret_banned",
      contractStatus.returnShipped,
      expect.objectContaining({
        status: contractStatus.deliveredToUser,
        payoutStatus: payoutStatus.frozen,
      })
    );
    const updateArg = contractRepository.updateIfStatus.mock.calls[0][2];
    expect(updateArg).not.toHaveProperty("payoutEligibleAt");
  });

  it("does not regress UNDER_MANUAL_REVIEW on outbound redelivery", async () => {
    shippingService.verifyShippoEvent.mockReturnValue({
      event: "track_updated",
      data: {
        tracking_number: "TRK456",
        tracking_status: { status: "DELIVERED" },
      },
    });

    shippingRepository.findByTrackingNumber.mockResolvedValue({
      contract: {
        _id: "c_frozen",
        status: contractStatus.underManualReview,
        payoutEligibleAt: new Date(),
      },
      leg: "outbound",
    });

    shippingService.normalizeTrackingStatus.mockReturnValue("delivered");

    req = { body: {} };

    await handleShippoWebhook(req, res);

    expect(res.sendStatus).toHaveBeenCalledWith(200);
    expect(contractRepository.updateById).not.toHaveBeenCalled();
  });

  it("advances RETURN_SHIPPED to DELIVERED_TO_USER on outbound delivery", async () => {
    shippingService.verifyShippoEvent.mockReturnValue({
      event: "track_updated",
      data: {
        tracking_number: "TRK789",
        tracking_status: { status: "DELIVERED" },
      },
    });

    shippingRepository.findByTrackingNumber.mockResolvedValue({
      contract: {
        _id: "c_return",
        status: contractStatus.returnShipped,
      },
      leg: "outbound",
    });

    shippingService.normalizeTrackingStatus.mockReturnValue("delivered");
    contractRepository.updateIfStatus.mockResolvedValue({});

    req = { body: {} };

    await handleShippoWebhook(req, res);

    expect(res.sendStatus).toHaveBeenCalledWith(200);
    expect(contractRepository.updateIfStatus).toHaveBeenCalledWith(
      "c_return",
      contractStatus.returnShipped,
      expect.objectContaining({ status: contractStatus.deliveredToUser })
    );
  });
});

describe("handleShippoWebhook manual-review / completed guards", () => {
  let res;
  let logSpy;

  beforeEach(() => {
    jest.clearAllMocks();
    contractRepository.updateById.mockResolvedValue({});
    contractRepository.updateIfStatus.mockResolvedValue({});
    contractRepository.updateIfStatusUnlocked.mockResolvedValue({});
    res = { status: jest.fn().mockReturnThis(), send: jest.fn(), sendStatus: jest.fn() };
    logSpy = jest.spyOn(console, "log").mockImplementation(() => {});
  });
  afterEach(() => logSpy.mockRestore());

  const track = async (contract, leg, normalized) => {
    shippingService.verifyShippoEvent.mockReturnValue({
      event: "track_updated",
      data: { tracking_number: "TRK", tracking_status: { status: "X" } },
    });
    shippingRepository.findByTrackingNumber.mockResolvedValue({ contract, leg });
    shippingService.normalizeTrackingStatus.mockReturnValue(normalized);
    await handleShippoWebhook({ body: {} }, res);
    expect(res.sendStatus).toHaveBeenCalledWith(200);
  };

  describe("transition(): inbound/return transit scans", () => {
    it("never overwrites UNDER_MANUAL_REVIEW status; records the scan on the timeline once", async () => {
      await track(
        { _id: "c1", status: contractStatus.underManualReview, timeline: [] },
        "inbound",
        "in_transit"
      );
      expect(contractRepository.updateById).toHaveBeenCalledTimes(1);
      const [id, update] = contractRepository.updateById.mock.calls[0];
      expect(id).toBe("c1");
      expect(update).not.toHaveProperty("status");
      expect(update).not.toHaveProperty("payoutEligibleAt");
      expect(update.$push.timeline).toEqual({
        event: contractEvent.inboundShipped,
        date: expect.any(Date),
        reason: "Carrier scan recorded while under manual review",
      });
    });

    it("covers inbound delivered and return shipped while frozen", async () => {
      await track({ _id: "c1", status: contractStatus.underManualReview, timeline: [] }, "inbound", "delivered");
      expect(contractRepository.updateById.mock.calls[0][1].$push.timeline.event).toBe(
        contractEvent.inboundDelivered
      );
      contractRepository.updateById.mockClear();
      await track({ _id: "c1", status: contractStatus.underManualReview, timeline: [] }, "outbound", "pre_transit");
      const update = contractRepository.updateById.mock.calls[0][1];
      expect(update).not.toHaveProperty("status");
      expect(update.$push.timeline.event).toBe(contractEvent.returnShipped);
    });

    it("does not duplicate the timeline entry when the last entry is already that event", async () => {
      await track(
        {
          _id: "c1",
          status: contractStatus.underManualReview,
          timeline: [{ event: contractEvent.disputeOpened }, { event: contractEvent.inboundShipped }],
        },
        "inbound",
        "in_transit"
      );
      expect(contractRepository.updateById).not.toHaveBeenCalled();
    });

    it("records again when the same event is not the LAST timeline entry", async () => {
      await track(
        {
          _id: "c1",
          status: contractStatus.underManualReview,
          timeline: [{ event: contractEvent.inboundShipped }, { event: contractEvent.disputeOpened }],
        },
        "inbound",
        "in_transit"
      );
      expect(contractRepository.updateById).toHaveBeenCalledTimes(1);
    });

    it.each([
      ["inbound", "in_transit"],
      ["inbound", "delivered"],
      ["outbound", "in_transit"],
      ["outbound", "pre_transit"],
      ["outbound", "delivered"],
    ])("COMPLETED contracts are a full no-op (%s %s)", async (leg, state) => {
      await track({ _id: "c1", status: contractStatus.completed, timeline: [] }, leg, state);
      expect(contractRepository.updateById).not.toHaveBeenCalled();
    });

    it("still advances normal in-flight contracts", async () => {
      await track({ _id: "c1", status: contractStatus.readyToShip, timeline: [] }, "inbound", "in_transit");
      expect(contractRepository.updateIfStatusUnlocked).toHaveBeenCalledWith(
        "c1",
        contractStatus.readyToShip,
        expect.objectContaining({ status: contractStatus.inboundShipped })
      );
    });

    it("is a no-op when contract.disputeResolutionInProgress is true", async () => {
      await track(
        {
          _id: "c1",
          status: contractStatus.readyToShip,
          disputeResolutionInProgress: true,
          timeline: [],
        },
        "inbound",
        "in_transit"
      );
      expect(contractRepository.updateIfStatusUnlocked).not.toHaveBeenCalled();
      expect(contractRepository.updateIfStatus).not.toHaveBeenCalled();
    });
  });

  describe("outbound delivered", () => {
    it("UNDER_MANUAL_REVIEW without a prior delivery records RETURN_DELIVERED only (no status / payoutEligibleAt)", async () => {
      await track(
        { _id: "c1", status: contractStatus.underManualReview, timeline: [{ event: contractEvent.disputeOpened }] },
        "outbound",
        "delivered"
      );
      expect(contractRepository.updateById).toHaveBeenCalledTimes(1);
      const update = contractRepository.updateById.mock.calls[0][1];
      expect(update).not.toHaveProperty("status");
      expect(update).not.toHaveProperty("payoutEligibleAt");
      expect(update.$push.timeline).toEqual({
        event: contractEvent.returnDelivered,
        date: expect.any(Date),
        reason: "Carrier delivery recorded while under manual review",
      });
    });

    it("is a no-op when payoutEligibleAt is already set", async () => {
      await track(
        { _id: "c1", status: contractStatus.underManualReview, payoutEligibleAt: new Date(), timeline: [] },
        "outbound",
        "delivered"
      );
      expect(contractRepository.updateById).not.toHaveBeenCalled();
    });

    it("is a no-op when RETURN_DELIVERED is already on the timeline (redelivery)", async () => {
      await track(
        {
          _id: "c1",
          status: contractStatus.underManualReview,
          timeline: [{ event: contractEvent.returnDelivered }],
        },
        "outbound",
        "delivered"
      );
      expect(contractRepository.updateById).not.toHaveBeenCalled();
    });

    it("tolerates a missing timeline on a frozen contract", async () => {
      await track({ _id: "c1", status: contractStatus.underManualReview }, "outbound", "delivered");
      expect(contractRepository.updateById).toHaveBeenCalledTimes(1);
    });

    it("COMPLETED is a no-op even without payoutEligibleAt", async () => {
      await track({ _id: "c1", status: contractStatus.completed }, "outbound", "delivered");
      expect(contractRepository.updateById).not.toHaveBeenCalled();
    });

    it("RETURN_SHIPPED still opens the 72h window exactly once", async () => {
      await track({ _id: "c1", status: contractStatus.returnShipped }, "outbound", "delivered");
      expect(contractRepository.updateIfStatus).toHaveBeenCalledWith(
        "c1",
        contractStatus.returnShipped,
        expect.any(Object)
      );
      const update = contractRepository.updateIfStatus.mock.calls[0][2];
      expect(update.status).toBe(contractStatus.deliveredToUser);
      expect(update.payoutEligibleAt).toBeInstanceOf(Date);
      expect(update.$push.timeline.$each.map((e) => e.event)).toEqual([
        contractEvent.returnDelivered,
        contractEvent.reviewWindowOpened,
      ]);
    });

    it("other statuses (e.g. DELIVERED_TO_USER) remain no-ops", async () => {
      await track({ _id: "c1", status: contractStatus.deliveredToUser }, "outbound", "delivered");
      expect(contractRepository.updateById).not.toHaveBeenCalled();
      expect(contractRepository.updateIfStatus).not.toHaveBeenCalled();
    });

    it("AWAITING_RETURN_FOR_REFUND sets pendingResolution.returnDeliveredAt and logs RETURN_FOR_REFUND_DELIVERED without changing status", async () => {
      await track(
        {
          _id: "c_ret",
          status: contractStatus.awaitingReturnForRefund,
          pendingResolution: { refundCents: 10000, returnDeliveredAt: null },
          timeline: [{ event: contractEvent.returnForRefundApproved }],
        },
        "outbound",
        "delivered"
      );

      expect(contractRepository.updateIfStatus).toHaveBeenCalledTimes(1);
      const [id, expectedStatus, update] = contractRepository.updateIfStatus.mock.calls[0];
      expect(id).toBe("c_ret");
      expect(expectedStatus).toBe(contractStatus.awaitingReturnForRefund);
      expect(update).not.toHaveProperty("status");
      expect(update["pendingResolution.returnDeliveredAt"]).toBeInstanceOf(Date);
      expect(update.$push.timeline).toEqual({
        event: contractEvent.returnForRefundDelivered,
        date: expect.any(Date),
        reason: "Return shipment delivered — ready to complete refund",
      });
    });

    it("AWAITING_RETURN_FOR_REFUND delivery is idempotent when returnDeliveredAt is already set", async () => {
      await track(
        {
          _id: "c_ret",
          status: contractStatus.awaitingReturnForRefund,
          pendingResolution: { refundCents: 10000, returnDeliveredAt: new Date() },
          timeline: [],
        },
        "outbound",
        "delivered"
      );
      expect(contractRepository.updateIfStatus).not.toHaveBeenCalled();
      expect(contractRepository.updateById).not.toHaveBeenCalled();
    });

    it("AWAITING_RETURN_FOR_REFUND delivery is idempotent when RETURN_FOR_REFUND_DELIVERED is already on timeline", async () => {
      await track(
        {
          _id: "c_ret",
          status: contractStatus.awaitingReturnForRefund,
          pendingResolution: { refundCents: 10000, returnDeliveredAt: null },
          timeline: [{ event: contractEvent.returnForRefundDelivered }],
        },
        "outbound",
        "delivered"
      );
      expect(contractRepository.updateIfStatus).not.toHaveBeenCalled();
      expect(contractRepository.updateById).not.toHaveBeenCalled();
    });

    it("transit scan on AWAITING_RETURN_FOR_REFUND never overwrites status", async () => {
      await track(
        {
          _id: "c_ret",
          status: contractStatus.awaitingReturnForRefund,
          timeline: [],
        },
        "outbound",
        "in_transit"
      );
      expect(contractRepository.updateIfStatus).not.toHaveBeenCalled();
      expect(contractRepository.updateById).toHaveBeenCalledTimes(1);
      const update = contractRepository.updateById.mock.calls[0][1];
      expect(update).not.toHaveProperty("status");
      expect(update.$push.timeline.event).toBe(contractEvent.returnShipped);
    });
  });
});
