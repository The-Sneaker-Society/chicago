import { contractService } from "../contract.service.js";
import { contractRepository } from "../contract.repository.js";
import { shippingRepository } from "../../shipping/shipping.repository.js";
import { shippingService } from "../../shipping/shipping.service.js";
import { contractStatus, contractEvent, contractErrors } from "../contract.constants.js";

jest.mock("../contract.repository.js");
jest.mock("../../shipping/shipping.repository.js", () => ({
  shippingRepository: {
    claimOutboundLabel: jest.fn(),
    markOutboundLabelFailed: jest.fn(),
    saveLabels: jest.fn(),
    pushTimeline: jest.fn(),
    saveReturnShipTo: jest.fn(),
  },
}));
jest.mock("../../shipping/shipping.service.js", () => ({
  shippingService: {
    createOutboundLabel: jest.fn(),
  },
}));
jest.mock("../../stripe/stripe.service.js");
jest.mock("../../member-ledger/member-ledger.repository.js");
jest.mock("../../members/member.repository.js");
jest.mock("../../users/user.repository.js");
jest.mock("../../chat/chat.repository.js");

const MEMBER_ID = "507f1f77bcf86cd799439011";
const baseContract = (overrides = {}) => ({
  _id: "c1",
  clientId: "u1",
  memberId: MEMBER_ID,
  status: contractStatus.readyForReturn,
  insuranceFee: 4,
  insurancePremiumActual: 0,
  ...overrides,
});

describe("deferred outbound label lifecycle", () => {
  beforeEach(() => {
    jest.resetAllMocks();
    shippingRepository.markOutboundLabelFailed.mockResolvedValue({});
    shippingRepository.saveLabels.mockResolvedValue({});
    shippingRepository.pushTimeline.mockResolvedValue({});
    contractRepository.updateById.mockResolvedValue({});
  });

  test("mints once, stores the label, and adds only the outbound premium delta", async () => {
    const contract = baseContract();
    contractRepository.findById
      .mockResolvedValueOnce(contract)
      .mockResolvedValueOnce(contract);
    shippingRepository.claimOutboundLabel.mockResolvedValue(contract);
    shippingService.createOutboundLabel.mockResolvedValue({
      shipmentId: "shp_1",
      transactionId: "txn_1",
      labelUrl: "https://label.test/return.pdf",
      insurancePremium: 3.5,
    });

    await expect(
      contractService.ensureOutboundLabel("c1", { actor: "member", throwOnError: true })
    ).resolves.toBe(true);

    expect(shippingRepository.claimOutboundLabel).toHaveBeenCalledWith("c1");
    expect(shippingRepository.saveLabels).toHaveBeenCalledWith(
      "c1",
      "outbound",
      expect.objectContaining({ transactionId: "txn_1" })
    );
    expect(contractRepository.updateById).toHaveBeenCalledWith("c1", {
      insurancePremiumActual: 7.5,
    });
  });

  test("does not purchase when the label already exists", async () => {
    contractRepository.findById.mockResolvedValue(
      baseContract({ outboundLabelUrl: "https://label.test/existing.pdf" })
    );

    await expect(contractService.ensureOutboundLabel("c1")).resolves.toBe(true);
    expect(shippingRepository.claimOutboundLabel).not.toHaveBeenCalled();
    expect(shippingService.createOutboundLabel).not.toHaveBeenCalled();
  });

  test("marks FAILED and records a timeline reason when Shippo purchase fails", async () => {
    const contract = baseContract();
    contractRepository.findById.mockResolvedValue(contract);
    shippingRepository.claimOutboundLabel.mockResolvedValue(contract);
    shippingService.createOutboundLabel.mockRejectedValue(new Error("carrier down"));

    await expect(
      contractService.ensureOutboundLabel("c1", { actor: "member" })
    ).rejects.toThrow("carrier down");

    expect(shippingRepository.markOutboundLabelFailed).toHaveBeenCalledWith(
      "c1",
      "carrier down"
    );
    expect(shippingRepository.pushTimeline).toHaveBeenCalledWith(
      "c1",
      contractEvent.outboundLabelFailed,
      { reason: "carrier down", actor: "member" }
    );
    expect(shippingRepository.saveLabels).not.toHaveBeenCalled();
  });

  test("markWorkComplete transitions even when the best-effort mint fails", async () => {
    const wip = baseContract({ status: contractStatus.workInProgress });
    contractRepository.findByIdForParty.mockResolvedValue(wip);
    contractRepository.findById
      .mockResolvedValueOnce(wip)
      .mockResolvedValue({ ...wip, status: contractStatus.readyForReturn });
    contractRepository.updateById.mockResolvedValue({
      ...wip,
      status: contractStatus.readyForReturn,
    });
    shippingRepository.claimOutboundLabel.mockResolvedValue({
      ...wip,
      status: contractStatus.readyForReturn,
    });
    shippingService.createOutboundLabel.mockRejectedValue(new Error("shippo down"));

    await expect(contractService.markWorkComplete("c1", MEMBER_ID)).resolves.toBe(true);
    expect(contractRepository.updateById).toHaveBeenCalledWith(
      "c1",
      expect.objectContaining({ status: contractStatus.readyForReturn }),
      expect.any(Object)
    );
  });

  test("member retry is scoped to their own contract; admins can repair RETURN_SHIPPED", async () => {
    contractRepository.findByIdForParty.mockResolvedValue(null);
    await expect(
      contractService.retryOutboundLabel("c1", {
        role: "member",
        dbUser: { _id: "other-member" },
      })
    ).rejects.toThrow(contractErrors.CONTRACT_NOT_FOUND);

    const ready = baseContract();
    contractRepository.findById.mockResolvedValue(ready);
    shippingRepository.claimOutboundLabel.mockResolvedValue(ready);
    shippingService.createOutboundLabel.mockResolvedValue({
      transactionId: "txn_repair",
      labelUrl: "https://label.test/repair.pdf",
    });

    await expect(
      contractService.retryOutboundLabel("c1", { role: "admin", userId: "admin_1" })
    ).resolves.toBe(true);
  });

  test("return address is editable before mint and locked once a label exists", async () => {
    contractRepository.findById.mockResolvedValue(baseContract());
    shippingRepository.saveReturnShipTo.mockResolvedValue({});

    await expect(
      contractService.updateReturnShipTo(
        "c1",
        { street1: "1 Return Rd", city: "Austin", state: "TX", zip: "78701" },
        "admin:1"
      )
    ).resolves.toBe(true);
    expect(shippingRepository.saveReturnShipTo).toHaveBeenCalledWith(
      "c1",
      expect.objectContaining({ street1: "1 Return Rd", country: "US" }),
      "admin:1"
    );

    contractRepository.findById.mockResolvedValue(
      baseContract({ outboundLabelUrl: "https://label.test/existing.pdf" })
    );
    await expect(
      contractService.updateReturnShipTo(
        "c1",
        { street1: "2 Return Rd", city: "Austin", state: "TX", zip: "78701" },
        "admin:1"
      )
    ).rejects.toThrow(contractErrors.RETURN_ADDRESS_LOCKED);
  });
});
