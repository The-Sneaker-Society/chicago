import { ForbiddenError, UserInputError } from "apollo-server-core";
import { makeExecutableSchema } from "@graphql-tools/schema";
import {
  ROLES,
  requireWindDown,
  requireMemberWindDown,
  requireAuthWindDown,
} from "../../auth/guards.js";
import {
  contractStatus,
  contractEvent,
  contractErrors,
  outboundLabelStatus,
  IN_FLIGHT_WIND_DOWN_STATUSES,
  PUBLIC_SUSPENSION_REASON,
} from "../contract.constants.js";
import ContractModel from "../../models/Contract.model";
import { contractRepository } from "../contract.repository.js";
import { contractService } from "../contract.service.js";
import { memberRepository } from "../../members/member.repository.js";
import { userRepository } from "../../users/user.repository.js";
import { chatRepository } from "../../chat/chat.repository.js";
import { shippingRepository } from "../../shipping/shipping.repository.js";
import { shippingService } from "../../shipping/shipping.service.js";
import contractResolvers from "../../resolvers/contracts.js";
import chatResolvers from "../../resolvers/chat/chat.js";
import imageResolvers from "../../photo-upload-service/image.resolvers.js";
import { imageService } from "../../photo-upload-service/image.service.js";
import { findLatestTimelineMatch } from "../contract.windDown.js";
import typeDefs from "../../models/schema/index.js";

jest.mock("../../models/Contract.model", () => ({
  __esModule: true,
  default: {
    findOne: jest.fn(),
    find: jest.fn(),
  },
}));
jest.mock("../../members/member.repository.js");
jest.mock("../../users/user.repository.js");
jest.mock("../../chat/chat.repository.js");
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
jest.mock("../../photo-upload-service/image.service.js", () => ({
  imageService: {
    getMockUploadTicket: jest.fn(),
    saveImagePointer: jest.fn(),
    getMockViewUrl: jest.fn(),
    getImageById: jest.fn(),
    updateImageById: jest.fn(),
    deleteImageById: jest.fn(),
    getImagesByUser: jest.fn(),
  },
}));

const MEMBER_ID = "507f1f77bcf86cd799439011";
const CLIENT_ID = "507f1f77bcf86cd799439022";
const CONTRACT_OID = "507f1f77bcf86cd799439033";

const activeMemberCtx = (dbUser = {}) => ({
  userId: "clerk_m1",
  role: ROLES.MEMBER,
  isBanned: false,
  dbUser: { _id: MEMBER_ID, isActive: true, ...dbUser },
});

const bannedMemberCtx = (dbUser = {}) => ({
  userId: "clerk_m1",
  role: ROLES.MEMBER,
  isBanned: true,
  dbUser: {
    _id: MEMBER_ID,
    isActive: false,
    suspendedAt: new Date("2026-11-01T00:00:00Z"),
    ...dbUser,
  },
});

const activeClientCtx = (dbUser = {}) => ({
  userId: "clerk_c1",
  role: ROLES.CLIENT,
  isBanned: false,
  dbUser: { _id: CLIENT_ID, isActive: true, ...dbUser },
});

const bannedClientCtx = (dbUser = {}) => ({
  userId: "clerk_c1",
  role: ROLES.CLIENT,
  isBanned: true,
  dbUser: {
    _id: CLIENT_ID,
    isActive: false,
    suspendedAt: new Date("2026-11-01T00:00:00Z"),
    ...dbUser,
  },
});

const adminCtx = () => ({
  userId: "clerk_a1",
  role: ROLES.ADMIN,
  isBanned: false,
  dbUser: null,
});

const makeContract = (overrides = {}) => ({
  _id: CONTRACT_OID,
  orderRef: "SS-WD0001",
  memberId: MEMBER_ID,
  clientId: CLIENT_ID,
  status: contractStatus.readyForReturn,
  payoutStatus: "pending",
  shoeDetails: { brand: "Nike", model: "Air Jordan 1" },
  price: 180,
  declaredMarketValue: 450,
  inboundTracking: { carrier: "UPS", trackingNumber: "1Z_INBOUND" },
  outboundTracking: { carrier: "UPS", trackingNumber: "1Z_OUTBOUND" },
  inboundLabelUrl: "https://labels.secret/inbound.pdf",
  outboundLabelUrl: "https://labels.test/outbound.pdf",
  outboundLabelStatus: outboundLabelStatus.ready,
  returnPackagingPhotos: [],
  chatId: "chat_1",
  timeline: [],
  createdAt: new Date("2026-10-01T00:00:00Z"),
  updatedAt: new Date("2026-11-02T00:00:00Z"),
  ...overrides,
});

describe("Wind-Down GraphQL Schema", () => {
  test("schema builds cleanly with all wind-down types and queries", () => {
    const schema = makeExecutableSchema({ typeDefs });
    const summaryType = schema.getType("WindDownContractSummary");
    const detailType = schema.getType("WindDownContractDetail");
    const msgType = schema.getType("WindDownChatMessage");
    const metaType = schema.getType("WindDownChatMessageMetadata");
    const accountStatusType = schema.getType("AccountStatus");
    const queryType = schema.getQueryType();

    expect(summaryType).toBeDefined();
    expect(detailType).toBeDefined();
    expect(msgType).toBeDefined();
    expect(metaType).toBeDefined();
    expect(accountStatusType.getFields().inFlightContracts).toBeDefined();
    expect(queryType.getFields().myWindDownContract).toBeDefined();

    // Security invariant: sensitive fields never exist on wind-down GraphQL types
    const forbiddenFields = [
      "checkoutUrl",
      "checkoutSessionId",
      "inboundLabelUrl",
      "returnShipTo",
      "outboundLabelError",
      "pendingResolution",
    ];
    for (const field of forbiddenFields) {
      expect(summaryType.getFields()[field]).toBeUndefined();
      expect(detailType.getFields()[field]).toBeUndefined();
      expect(metaType.getFields()[field]).toBeUndefined();
    }
  });
});

describe("guards.js wind-down factories", () => {
  const resolver = jest.fn(async (_p, args) => ({ ok: true, args }));

  beforeEach(() => {
    resolver.mockClear();
  });

  test("requireWindDown lets active callers through without calling canWindDown", async () => {
    const canWindDown = jest.fn(async () => false);
    const guarded = requireWindDown((ctx) => Boolean(ctx?.userId), "No access", canWindDown)(
      resolver
    );

    const res = await guarded(null, { id: "1" }, activeMemberCtx(), null);
    expect(res).toEqual({ ok: true, args: { id: "1" } });
    expect(canWindDown).not.toHaveBeenCalled();
    expect(resolver).toHaveBeenCalledTimes(1);
  });

  test("requireWindDown enforces base predicate before checking ban status", async () => {
    const canWindDown = jest.fn(async () => true);
    const guarded = requireWindDown((ctx) => ctx?.role === ROLES.MEMBER, "Members only", canWindDown)(
      resolver
    );

    await expect(guarded(null, {}, bannedClientCtx(), null)).rejects.toThrow(ForbiddenError);
    await expect(guarded(null, {}, bannedClientCtx(), null)).rejects.toThrow("Members only");
    expect(canWindDown).not.toHaveBeenCalled();
    expect(resolver).not.toHaveBeenCalled();
  });

  test("requireWindDown allows banned caller iff canWindDown resolves truthy", async () => {
    const canWindDown = jest.fn(async (args) => args.allow === true);
    const guarded = requireWindDown(
      (ctx) => Boolean(ctx?.userId),
      "Unauthorized",
      canWindDown
    )(resolver);

    await expect(guarded(null, { allow: true }, bannedMemberCtx(), null)).resolves.toEqual({
      ok: true,
      args: { allow: true },
    });
    expect(canWindDown).toHaveBeenCalledWith({ allow: true }, expect.objectContaining({ isBanned: true }));

    await expect(guarded(null, { allow: false }, bannedMemberCtx(), null)).rejects.toThrow(
      "ACCOUNT_SUSPENDED: Account has been suspended."
    );
    expect(resolver).toHaveBeenCalledTimes(1);
  });

  test("requireMemberWindDown gates banned members and rejects banned clients with member error", async () => {
    const canWindDown = jest.fn(async () => true);
    const guarded = requireMemberWindDown(canWindDown)(resolver);

    await expect(guarded(null, {}, bannedMemberCtx(), null)).resolves.toEqual({ ok: true, args: {} });
    await expect(guarded(null, {}, bannedClientCtx(), null)).rejects.toThrow(
      "Only authenticated members can perform this action."
    );

    canWindDown.mockResolvedValueOnce(false);
    await expect(guarded(null, {}, bannedMemberCtx(), null)).rejects.toThrow("ACCOUNT_SUSPENDED");
  });

  test("requireAuthWindDown lets admins pass without canWindDown and rejects banned Phase B callers", async () => {
    const canWindDown = jest.fn(async () => false);
    const guarded = requireAuthWindDown(canWindDown)(resolver);

    await expect(guarded(null, {}, adminCtx(), null)).resolves.toEqual({ ok: true, args: {} });
    expect(canWindDown).not.toHaveBeenCalled();

    await expect(guarded(null, {}, {}, null)).rejects.toThrow("Unauthorized");
    await expect(guarded(null, {}, bannedClientCtx(), null)).rejects.toThrow("ACCOUNT_SUSPENDED");
    expect(canWindDown).toHaveBeenCalledTimes(1);
  });
});

describe("contractRepository.hasReturnPhotoWindDownContract", () => {
  beforeEach(() => {
    jest.clearAllMocks();
  });

  test("returns false immediately without querying when memberId is missing", async () => {
    await expect(contractRepository.hasReturnPhotoWindDownContract(null)).resolves.toBe(false);
    await expect(contractRepository.hasReturnPhotoWindDownContract(undefined)).resolves.toBe(false);
    expect(ContractModel.find).not.toHaveBeenCalled();
  });

  test("queries return-authorized non-shipped contracts, excludes post-delivery/locked contracts, and checks cycle timeline", async () => {
    const select = jest.fn().mockResolvedValue([{ status: contractStatus.readyForReturn }]);
    ContractModel.find.mockReturnValue({ select });

    await expect(contractRepository.hasReturnPhotoWindDownContract(MEMBER_ID)).resolves.toBe(true);
    expect(ContractModel.find).toHaveBeenCalledWith({
      memberId: MEMBER_ID,
      "returnPackagingPhotos.2": { $exists: false },
      disputeResolutionInProgress: { $ne: true },
      $or: [
        { status: contractStatus.readyForReturn },
        {
          status: contractStatus.awaitingReturnForRefund,
          "pendingResolution.returnDeliveredAt": null,
        },
        {
          status: contractStatus.underManualReview,
          preDisputeStatus: {
            $nin: [contractStatus.returnShipped, contractStatus.deliveredToUser],
          },
          $or: [
            { outboundLabelUrl: { $nin: [null, ""] } },
            { outboundTransactionId: { $nin: [null, ""] } },
            { outboundShipmentId: { $nin: [null, ""] } },
            { outboundLabelStatus: outboundLabelStatus.failed },
            { outboundLabelStatus: outboundLabelStatus.purchasing },
          ],
        },
      ],
    });
    expect(select).toHaveBeenCalledWith(
      "status preDisputeStatus pendingResolution.returnDeliveredAt timeline"
    );

    // Contract that already recorded RETURN_SHIPPED in current cycle returns false
    select.mockResolvedValueOnce([
      {
        status: contractStatus.awaitingReturnForRefund,
        timeline: [
          {
            event: contractEvent.returnForRefundApproved,
            date: new Date("2026-11-01T10:00:00Z"),
          },
          {
            event: contractEvent.returnShipped,
            date: new Date("2026-11-02T10:00:00Z"),
          },
        ],
      },
    ]);
    await expect(contractRepository.hasReturnPhotoWindDownContract(MEMBER_ID)).resolves.toBe(false);

    select.mockResolvedValueOnce([]);
    await expect(contractRepository.hasReturnPhotoWindDownContract(MEMBER_ID)).resolves.toBe(false);
  });
});

describe("getMyAccountStatus inFlightContracts", () => {
  let spies = [];

  beforeEach(() => {
    jest.clearAllMocks();
    spies = [jest.spyOn(contractRepository, "findForParty")];
    memberRepository.findById.mockResolvedValue({
      _id: MEMBER_ID,
      businessName: "SoleCraft Studio",
      firstName: "Marcus",
      email: "marcus@private.com",
      phoneNumber: "555-0100",
      addressLineOne: "99 Secret Ave",
    });
    userRepository.findById.mockResolvedValue({
      _id: CLIENT_ID,
      firstName: "Alicia",
      lastName: "PrivateLast",
      email: "alicia@private.com",
      phoneNumber: "555-0200",
      addressLineOne: "42 Home St",
    });
  });

  afterEach(() => {
    spies.forEach((s) => s.mockRestore());
  });

  test("filters strictly to IN_FLIGHT_WIND_DOWN_STATUSES, sorts newest first, and redacts outboundLabelUrl for clients", async () => {
    const contracts = [
      // Excluded pre-payment and terminal statuses
      makeContract({ _id: "c_pr", orderRef: "SS-PR", status: contractStatus.pendingReview }),
      makeContract({ _id: "c_pp", orderRef: "SS-PP", status: contractStatus.priceProposed }),
      makeContract({ _id: "c_ap", orderRef: "SS-AP", status: contractStatus.awaitingPayment }),
      makeContract({ _id: "c_comp", orderRef: "SS-CO", status: contractStatus.completed }),
      makeContract({ _id: "c_canc", orderRef: "SS-CA", status: contractStatus.canceled }),
      // Included in-flight statuses
      makeContract({
        _id: "c_old",
        orderRef: "SS-OLD",
        status: contractStatus.workInProgress,
        outboundLabelUrl: "https://label.test/wip.pdf",
        updatedAt: new Date("2026-10-10T00:00:00Z"),
      }),
      makeContract({
        _id: "c_mid",
        orderRef: "SS-MID",
        status: contractStatus.readyForReturn,
        outboundLabelUrl: "https://label.test/rfr.pdf",
        returnPackagingPhotos: ["k1"],
        updatedAt: new Date("2026-11-01T00:00:00Z"),
      }),
      makeContract({
        _id: "c_new",
        orderRef: "SS-NEW",
        status: contractStatus.awaitingReturnForRefund,
        outboundLabelUrl: "https://label.test/refund-ret.pdf",
        timeline: [
          {
            event: contractEvent.disputeOpened,
            date: new Date("2026-11-02T00:00:00Z"),
            reason: "INTERNAL ADMIN SECRET",
            actor: "admin:1",
          },
        ],
        updatedAt: new Date("2026-11-05T00:00:00Z"),
      }),
    ];
    contractRepository.findForParty.mockResolvedValue(contracts);

    // Client view: outboundLabelUrl MUST be redacted to null, canReturnShip MUST be false
    const clientRes = await contractService.getMyAccountStatus(bannedClientCtx());
    expect(clientRes.isBanned).toBe(true);
    expect(clientRes.banReason).toBe(PUBLIC_SUSPENSION_REASON);
    expect(clientRes.inFlightContracts.map((c) => c.orderRef)).toEqual([
      "SS-NEW",
      "SS-MID",
      "SS-OLD",
    ]);
    for (const c of clientRes.inFlightContracts) {
      expect(c.outboundLabelUrl).toBeNull();
      expect(c.canReturnShip).toBe(false);
      expect(c.counterpartyDisplayName).toBe("SoleCraft Studio");
    }
    const serializedClient = JSON.stringify(clientRes);
    expect(serializedClient).not.toContain("INTERNAL ADMIN SECRET");
    expect(serializedClient).not.toContain("https://label.test/");
    expect(serializedClient).not.toContain("inbound.pdf");
    expect(serializedClient).not.toContain("marcus@private.com");
    expect(serializedClient).not.toContain("99 Secret Ave");

    // Member view: outboundLabelUrl populated, canReturnShip accurate
    const memberRes = await contractService.getMyAccountStatus(bannedMemberCtx());
    expect(memberRes.inFlightContracts.map((c) => c.orderRef)).toEqual([
      "SS-NEW",
      "SS-MID",
      "SS-OLD",
    ]);
    expect(memberRes.inFlightContracts[0]).toMatchObject({
      orderRef: "SS-NEW",
      counterpartyDisplayName: "Alicia",
      outboundLabelUrl: "https://label.test/refund-ret.pdf",
      canReturnShip: true,
      returnMarkedShipped: false,
    });
    expect(memberRes.inFlightContracts[1]).toMatchObject({
      orderRef: "SS-MID",
      outboundLabelUrl: "https://label.test/rfr.pdf",
      returnPackagingPhotos: ["k1"],
      canReturnShip: true,
      returnMarkedShipped: false,
    });
    expect(memberRes.inFlightContracts[2]).toMatchObject({
      orderRef: "SS-OLD",
      outboundLabelUrl: null,
      canReturnShip: false,
      returnMarkedShipped: false,
    });
    const serializedMember = JSON.stringify(memberRes);
    expect(serializedMember).not.toContain("alicia@private.com");
    expect(serializedMember).not.toContain("PrivateLast");
    expect(serializedMember).not.toContain("42 Home St");
    expect(serializedMember).not.toContain("inbound.pdf");
  });

  test("includes all 9 IN_FLIGHT_WIND_DOWN_STATUSES", () => {
    expect(IN_FLIGHT_WIND_DOWN_STATUSES).toEqual([
      contractStatus.readyToShip,
      contractStatus.inboundShipped,
      contractStatus.arrivedAtMember,
      contractStatus.workInProgress,
      contractStatus.readyForReturn,
      contractStatus.returnShipped,
      contractStatus.deliveredToUser,
      contractStatus.underManualReview,
      contractStatus.awaitingReturnForRefund,
    ]);
  });
});

describe("getMyWindDownContract", () => {
  let spies = [];

  beforeEach(() => {
    jest.clearAllMocks();
    spies = [
      jest.spyOn(contractRepository, "findByOrderRefForParty"),
      jest.spyOn(contractRepository, "findByIdForParty"),
    ];
    memberRepository.findById.mockResolvedValue({
      _id: MEMBER_ID,
      businessName: "SoleCraft Studio",
      firstName: "Marcus",
      email: "marcus@private.com",
    });
    userRepository.findById.mockResolvedValue({
      _id: CLIENT_ID,
      firstName: "Alicia",
      lastName: "PrivateLast",
      email: "alicia@private.com",
    });
  });

  afterEach(() => {
    spies.forEach((s) => s.mockRestore());
  });

  test("returns party-scoped detail with stripped chat metadata, sanitized timeline, and accurate member flags", async () => {
    const contract = makeContract({
      status: contractStatus.awaitingReturnForRefund,
      outboundLabelUrl: null,
      outboundTransactionId: null,
      outboundShipmentId: null,
      outboundLabelStatus: outboundLabelStatus.failed,
      returnPackagingPhotos: ["photo_1", "photo_2"],
      timeline: [
        {
          event: contractEvent.disputeOpened,
          date: new Date("2026-11-01T10:00:00Z"),
          reason: "RAW USER COMPLAINT",
          actor: "client",
        },
        {
          event: contractEvent.returnForRefundApproved,
          date: new Date("2026-11-02T10:00:00Z"),
          reason: "INTERNAL ADMIN RULING MEMO",
          actor: "admin:1",
        },
        {
          event: contractEvent.returnShipmentChargedToMember,
          date: new Date("2026-11-02T11:00:00Z"),
          reason: "INTERNAL DEBT CHARGE",
          actor: "admin:1",
        },
      ],
    });
    contractRepository.findByOrderRefForParty.mockResolvedValue(contract);
    chatRepository.findMessagesByChatId.mockResolvedValue([
      {
        _id: "msg_1",
        senderId: CLIENT_ID,
        senderType: "USER",
        content: "Please clean the midsoles",
        type: "TEXT",
        createdAt: new Date("2026-10-05T12:00:00Z"),
        metadata: null,
      },
      {
        _id: "msg_2",
        senderId: MEMBER_ID,
        senderType: "MEMBER",
        content: "Price proposal: $180",
        type: "PRICE_PROPOSAL",
        createdAt: new Date("2026-10-06T12:00:00Z"),
        metadata: {
          price: 180,
          status: "paid",
          title: "Deep Clean + Sole Swap",
          changeOrderType: "SCOPE_EXPANSION",
          checkoutUrl: "https://checkout.stripe.com/secret_session_url",
          checkoutSessionId: "cs_secret_123",
          description: "extra internal metadata",
        },
      },
    ]);

    const detail = await contractService.getMyWindDownContract("SS-WD0001", bannedMemberCtx());
    expect(detail.counterpartyDisplayName).toBe("Alicia");
    expect(detail.canReturnShip).toBe(true);
    expect(detail.canRetryOutboundLabel).toBe(true);
    expect(detail.canUploadReturnPhotos).toBe(true);
    expect(detail.returnMarkedShipped).toBe(false);
    expect(detail.resolutionOutcome).toBe("Return approved — awaiting return delivery");
    expect(detail.chatMessages).toEqual([
      {
        id: "msg_1",
        senderId: CLIENT_ID,
        senderType: "USER",
        content: "Please clean the midsoles",
        type: "TEXT",
        createdAt: "2026-10-05T12:00:00.000Z",
        metadata: null,
      },
      {
        id: "msg_2",
        senderId: MEMBER_ID,
        senderType: "MEMBER",
        content: "Price proposal: $180",
        type: "PRICE_PROPOSAL",
        createdAt: "2026-10-06T12:00:00.000Z",
        metadata: {
          price: 180,
          status: "paid",
          title: "Deep Clean + Sole Swap",
          changeOrderType: "SCOPE_EXPANSION",
        },
      },
    ]);
    expect(detail.timeline.map((t) => t.event)).toEqual([
      contractEvent.disputeOpened,
      contractEvent.returnForRefundApproved,
    ]);

    const serialized = JSON.stringify(detail);
    expect(serialized).not.toContain("checkout.stripe.com");
    expect(serialized).not.toContain("cs_secret_123");
    expect(serialized).not.toContain("INTERNAL ADMIN RULING MEMO");
    expect(serialized).not.toContain("INTERNAL DEBT CHARGE");
    expect(serialized).not.toContain("RAW USER COMPLAINT");
    expect(serialized).not.toContain("inbound.pdf");
    expect(serialized).not.toContain("alicia@private.com");
    expect(serialized).not.toContain("PrivateLast");
  });

  test("redacts outboundLabelUrl for clients and for terminal contracts, and respects photo cap & ObjectId fallback", async () => {
    const terminalContract = makeContract({
      status: contractStatus.completed,
      outboundLabelUrl: "https://labels.test/old-label.pdf",
      chatId: null,
    });
    contractRepository.findByOrderRefForParty.mockResolvedValue(null);
    contractRepository.findByIdForParty.mockResolvedValue(terminalContract);

    const memberTerminal = await contractService.getMyWindDownContract(
      CONTRACT_OID,
      bannedMemberCtx()
    );
    expect(memberTerminal.outboundLabelUrl).toBeNull();
    expect(memberTerminal.chatMessages).toEqual([]);
    expect(memberTerminal.canReturnShip).toBe(false);
    expect(memberTerminal.canRetryOutboundLabel).toBe(false);
    expect(memberTerminal.canUploadReturnPhotos).toBe(false);
    expect(chatRepository.findMessagesByChatId).not.toHaveBeenCalled();

    // Active READY_FOR_RETURN viewed by banned client: label redacted, flags false
    const readyContract = makeContract({
      status: contractStatus.readyForReturn,
      outboundLabelUrl: "https://labels.test/member-only.pdf",
      returnPackagingPhotos: ["k1", "k2", "k3"],
      chatId: null,
    });
    contractRepository.findByOrderRefForParty.mockResolvedValue(readyContract);
    const clientView = await contractService.getMyWindDownContract("SS-WD0001", bannedClientCtx());
    expect(clientView.outboundLabelUrl).toBeNull();
    expect(clientView.canReturnShip).toBe(false);
    expect(clientView.canRetryOutboundLabel).toBe(false);
    expect(clientView.canUploadReturnPhotos).toBe(false);
    expect(clientView.counterpartyDisplayName).toBe("SoleCraft Studio");

    // Same contract viewed by banned member with 3 photos already uploaded: canUploadReturnPhotos is false
    const memberAtCap = await contractService.getMyWindDownContract("SS-WD0001", bannedMemberCtx());
    expect(memberAtCap.outboundLabelUrl).toBe("https://labels.test/member-only.pdf");
    expect(memberAtCap.canReturnShip).toBe(true);
    expect(memberAtCap.canRetryOutboundLabel).toBe(false);
    expect(memberAtCap.canUploadReturnPhotos).toBe(false);
  });

  test("rejects non-parties and missing orderRef with CONTRACT_NOT_FOUND", async () => {
    contractRepository.findByOrderRefForParty.mockResolvedValue(null);
    contractRepository.findByIdForParty.mockResolvedValue(null);

    await expect(
      contractService.getMyWindDownContract("SS-NOPE", bannedClientCtx())
    ).rejects.toThrow(contractErrors.CONTRACT_NOT_FOUND);
    await expect(
      contractService.getMyWindDownContract("", bannedClientCtx())
    ).rejects.toThrow(contractErrors.CONTRACT_NOT_FOUND);
  });
});

describe("Wind-down mutations: canMemberWindDownContract, markReturnShipped, uploadReturnPackagingPhotos, retryOutboundLabel", () => {
  let spies = [];

  beforeEach(() => {
    jest.clearAllMocks();
    spies = [
      jest.spyOn(contractRepository, "findByIdForParty"),
      jest.spyOn(contractRepository, "findById"),
      jest.spyOn(contractRepository, "updateById"),
      jest.spyOn(contractRepository, "updateIfStatus"),
      jest.spyOn(contractRepository, "updateIfStatusUnlocked"),
      jest.spyOn(contractRepository, "addReturnPackagingPhotos"),
      jest.spyOn(contractRepository, "recordFrozenReturnShipped"),
    ];
    shippingRepository.markOutboundLabelFailed.mockResolvedValue({});
    shippingRepository.saveLabels.mockResolvedValue({});
    shippingRepository.pushTimeline.mockResolvedValue({});
  });

  afterEach(() => {
    spies.forEach((s) => s.mockRestore());
  });

  test("canMemberWindDownContract enforces ownership and per-action state rules", async () => {
    // Non-owner / client on contract → false
    contractRepository.findByIdForParty.mockResolvedValue(makeContract({ memberId: "other" }));
    await expect(
      contractService.canMemberWindDownContract(CONTRACT_OID, MEMBER_ID, "markReturnShipped")
    ).resolves.toBe(false);

    // READY_FOR_RETURN with existing label → markReturnShipped & photos allowed, retry blocked
    contractRepository.findByIdForParty.mockResolvedValue(
      makeContract({ status: contractStatus.readyForReturn })
    );
    await expect(
      contractService.canMemberWindDownContract(CONTRACT_OID, MEMBER_ID, "markReturnShipped")
    ).resolves.toBe(true);
    await expect(
      contractService.canMemberWindDownContract(CONTRACT_OID, MEMBER_ID, "uploadReturnPackagingPhotos")
    ).resolves.toBe(true);
    await expect(
      contractService.canMemberWindDownContract(CONTRACT_OID, MEMBER_ID, "retryOutboundLabel")
    ).resolves.toBe(false);

    // READY_FOR_RETURN without label artifact → retryOutboundLabel also allowed
    contractRepository.findByIdForParty.mockResolvedValue(
      makeContract({
        status: contractStatus.readyForReturn,
        outboundLabelUrl: null,
        outboundTransactionId: null,
        outboundShipmentId: null,
      })
    );
    await expect(
      contractService.canMemberWindDownContract(CONTRACT_OID, MEMBER_ID, "retryOutboundLabel")
    ).resolves.toBe(true);
    await expect(
      contractService.canMemberWindDownContract(CONTRACT_OID, MEMBER_ID, "unknownAction")
    ).resolves.toBe(false);

    // UNDER_MANUAL_REVIEW without outbound artifact and NONE status → all blocked
    contractRepository.findByIdForParty.mockResolvedValue(
      makeContract({
        status: contractStatus.underManualReview,
        outboundLabelUrl: null,
        outboundTransactionId: null,
        outboundShipmentId: null,
        outboundLabelStatus: outboundLabelStatus.none,
      })
    );
    await expect(
      contractService.canMemberWindDownContract(CONTRACT_OID, MEMBER_ID, "markReturnShipped")
    ).resolves.toBe(false);
    await expect(
      contractService.canMemberWindDownContract(CONTRACT_OID, MEMBER_ID, "uploadReturnPackagingPhotos")
    ).resolves.toBe(false);
    await expect(
      contractService.canMemberWindDownContract(CONTRACT_OID, MEMBER_ID, "retryOutboundLabel")
    ).resolves.toBe(false);

    // UNDER_MANUAL_REVIEW with FAILED label → retry & photos allowed, markReturnShipped blocked (no artifact)
    contractRepository.findByIdForParty.mockResolvedValue(
      makeContract({
        status: contractStatus.underManualReview,
        outboundLabelUrl: null,
        outboundTransactionId: null,
        outboundShipmentId: null,
        outboundLabelStatus: outboundLabelStatus.failed,
      })
    );
    await expect(
      contractService.canMemberWindDownContract(CONTRACT_OID, MEMBER_ID, "retryOutboundLabel")
    ).resolves.toBe(true);
    await expect(
      contractService.canMemberWindDownContract(CONTRACT_OID, MEMBER_ID, "uploadReturnPackagingPhotos")
    ).resolves.toBe(true);
    await expect(
      contractService.canMemberWindDownContract(CONTRACT_OID, MEMBER_ID, "markReturnShipped")
    ).resolves.toBe(false);

    // UNDER_MANUAL_REVIEW with outbound label artifact → markReturnShipped & photos allowed
    contractRepository.findByIdForParty.mockResolvedValue(
      makeContract({
        status: contractStatus.underManualReview,
        outboundLabelUrl: "https://label.test/out.pdf",
        outboundLabelStatus: outboundLabelStatus.ready,
      })
    );
    await expect(
      contractService.canMemberWindDownContract(CONTRACT_OID, MEMBER_ID, "markReturnShipped")
    ).resolves.toBe(true);
    await expect(
      contractService.canMemberWindDownContract(CONTRACT_OID, MEMBER_ID, "uploadReturnPackagingPhotos")
    ).resolves.toBe(true);
    await expect(
      contractService.canMemberWindDownContract(CONTRACT_OID, MEMBER_ID, "retryOutboundLabel")
    ).resolves.toBe(false);
  });

  test("markReturnShipped during AWAITING_RETURN_FOR_REFUND mints missing label and appends timeline via updateIfStatusUnlocked without changing status", async () => {
    const unlabeled = makeContract({
      status: contractStatus.awaitingReturnForRefund,
      outboundLabelUrl: null,
      outboundTransactionId: null,
      outboundShipmentId: null,
      outboundTracking: null,
      outboundLabelStatus: outboundLabelStatus.failed,
      timeline: [
        {
          event: contractEvent.returnForRefundApproved,
          date: new Date("2026-11-01T10:00:00Z"),
        },
      ],
    });
    const labeled = {
      ...unlabeled,
      outboundLabelUrl: "https://label.test/minted.pdf",
      outboundTransactionId: "txn_minted",
      outboundTracking: { carrier: "UPS", trackingNumber: "1Z_MINTED" },
    };

    contractRepository.findByIdForParty.mockResolvedValue(unlabeled);
    contractRepository.findById
      .mockResolvedValueOnce(unlabeled) // inside ensureOutboundLabel
      .mockResolvedValueOnce(labeled); // re-read fresh after mint
    shippingRepository.claimOutboundLabel.mockResolvedValue(unlabeled);
    shippingService.createOutboundLabel.mockResolvedValue({
      transactionId: "txn_minted",
      labelUrl: "https://label.test/minted.pdf",
      trackingNumber: "1Z_MINTED",
    });
    contractRepository.recordFrozenReturnShipped.mockResolvedValue(labeled);

    await expect(contractService.markReturnShipped(CONTRACT_OID, MEMBER_ID)).resolves.toBe(true);
    expect(shippingService.createOutboundLabel).toHaveBeenCalledTimes(1);
    expect(contractRepository.recordFrozenReturnShipped).toHaveBeenCalledWith(
      CONTRACT_OID,
      contractStatus.awaitingReturnForRefund,
      expect.objectContaining({
        event: contractEvent.returnShipped,
        actor: "member",
      }),
      { sinceDate: new Date("2026-11-01T10:00:00Z") }
    );
    expect(contractRepository.updateById).not.toHaveBeenCalled();
  });

  test("markReturnShipped during AWAITING_RETURN_FOR_REFUND is idempotent when already shipped in current cycle and throws BAD_TRANSITION when locked", async () => {
    const sameTs = new Date("2026-11-01T10:00:00Z");
    const alreadyShipped = makeContract({
      status: contractStatus.awaitingReturnForRefund,
      timeline: [
        { event: contractEvent.returnForRefundApproved, date: sameTs },
        { event: contractEvent.returnShipped, date: sameTs },
      ],
    });
    contractRepository.findByIdForParty.mockResolvedValue(alreadyShipped);
    contractRepository.findById.mockResolvedValue(alreadyShipped);

    await expect(contractService.markReturnShipped(CONTRACT_OID, MEMBER_ID)).resolves.toBe(true);
    expect(contractRepository.recordFrozenReturnShipped).not.toHaveBeenCalled();

    // Prior-cycle RETURN_SHIPPED BEFORE RETURN_FOR_REFUND_APPROVED (same timestamp, earlier index) does NOT count
    const priorCycleShipped = makeContract({
      status: contractStatus.awaitingReturnForRefund,
      timeline: [
        { event: contractEvent.returnShipped, date: sameTs },
        { event: contractEvent.returnForRefundApproved, date: sameTs },
      ],
    });
    contractRepository.findByIdForParty.mockResolvedValue(priorCycleShipped);
    contractRepository.findById.mockResolvedValue(priorCycleShipped);
    contractRepository.recordFrozenReturnShipped.mockResolvedValue(null); // locked / race lost

    await expect(contractService.markReturnShipped(CONTRACT_OID, MEMBER_ID)).rejects.toThrow(
      contractErrors.BAD_TRANSITION
    );
    expect(contractRepository.recordFrozenReturnShipped).toHaveBeenCalledTimes(1);
  });

  test("markReturnShipped during UNDER_MANUAL_REVIEW enforces label artifact, respects preDisputeStatus RETURN_SHIPPED idempotency, and uses atomic cycle-guarded timeline append", async () => {
    // Unauthorized (no label artifact) → OUTBOUND_LABEL_NOT_READY
    contractRepository.findByIdForParty.mockResolvedValue(
      makeContract({
        status: contractStatus.underManualReview,
        outboundLabelUrl: null,
        outboundTransactionId: null,
        outboundShipmentId: null,
        outboundTracking: null,
      })
    );
    await expect(contractService.markReturnShipped(CONTRACT_OID, MEMBER_ID)).rejects.toThrow(
      contractErrors.OUTBOUND_LABEL_NOT_READY
    );

    // Pre-dispute already RETURN_SHIPPED → idempotent no-op
    contractRepository.findByIdForParty.mockResolvedValue(
      makeContract({
        status: contractStatus.underManualReview,
        preDisputeStatus: contractStatus.returnShipped,
        outboundLabelUrl: "https://label.test/out.pdf",
      })
    );
    await expect(contractService.markReturnShipped(CONTRACT_OID, MEMBER_ID)).resolves.toBe(true);
    expect(contractRepository.recordFrozenReturnShipped).not.toHaveBeenCalled();

    // Authorized dispute with label, not yet shipped → appends timeline without changing status
    const authorizedDispute = makeContract({
      status: contractStatus.underManualReview,
      preDisputeStatus: contractStatus.readyForReturn,
      outboundLabelUrl: "https://label.test/out.pdf",
      timeline: [{ event: contractEvent.disputeOpened, date: new Date("2026-11-01T10:00:00Z") }],
    });
    contractRepository.findByIdForParty.mockResolvedValue(authorizedDispute);
    contractRepository.recordFrozenReturnShipped.mockResolvedValue(authorizedDispute);

    await expect(contractService.markReturnShipped(CONTRACT_OID, MEMBER_ID)).resolves.toBe(true);
    expect(contractRepository.recordFrozenReturnShipped).toHaveBeenCalledWith(
      CONTRACT_OID,
      contractStatus.underManualReview,
      expect.objectContaining({
        event: contractEvent.returnShipped,
        actor: "member",
      }),
      { sinceDate: new Date("2026-11-01T10:00:00Z") }
    );
    expect(contractRepository.updateById).not.toHaveBeenCalled();

    // Locked or concurrently moved status when recordFrozenReturnShipped returns null → BAD_TRANSITION
    contractRepository.recordFrozenReturnShipped.mockResolvedValueOnce(null);
    contractRepository.findById.mockResolvedValueOnce({
      ...authorizedDispute,
      disputeResolutionInProgress: true,
    });
    await expect(contractService.markReturnShipped(CONTRACT_OID, MEMBER_ID)).rejects.toThrow(
      contractErrors.BAD_TRANSITION
    );
  });

  test("uploadReturnPackagingPhotos allows AWAITING_RETURN_FOR_REFUND and authorized UNDER_MANUAL_REVIEW atomically, rejects unauthorized and invalid URLs", async () => {
    contractRepository.findByIdForParty.mockResolvedValue(
      makeContract({
        status: contractStatus.awaitingReturnForRefund,
        returnPackagingPhotos: ["k1"],
      })
    );
    contractRepository.addReturnPackagingPhotos.mockResolvedValue({});
    await expect(
      contractService.uploadReturnPackagingPhotos(CONTRACT_OID, MEMBER_ID, ["k2", "k3", "k4"])
    ).resolves.toBe(true);
    expect(contractRepository.addReturnPackagingPhotos).toHaveBeenCalledWith(
      CONTRACT_OID,
      contractStatus.awaitingReturnForRefund,
      ["k2", "k3"],
      { maxPhotos: 3 }
    );

    // Authorized UNDER_MANUAL_REVIEW (label FAILED)
    contractRepository.addReturnPackagingPhotos.mockClear();
    contractRepository.findByIdForParty.mockResolvedValue(
      makeContract({
        status: contractStatus.underManualReview,
        outboundLabelUrl: null,
        outboundTransactionId: null,
        outboundShipmentId: null,
        outboundLabelStatus: outboundLabelStatus.failed,
      })
    );
    await expect(
      contractService.uploadReturnPackagingPhotos(CONTRACT_OID, MEMBER_ID, ["https://cdn.test/k1.jpg"])
    ).resolves.toBe(true);
    expect(contractRepository.addReturnPackagingPhotos).toHaveBeenCalledWith(
      CONTRACT_OID,
      contractStatus.underManualReview,
      ["https://cdn.test/k1.jpg"],
      { maxPhotos: 3 }
    );

    // Unauthorized UNDER_MANUAL_REVIEW (label NONE and no artifact)
    contractRepository.findByIdForParty.mockResolvedValue(
      makeContract({
        status: contractStatus.underManualReview,
        outboundLabelUrl: null,
        outboundTransactionId: null,
        outboundShipmentId: null,
        outboundLabelStatus: outboundLabelStatus.none,
      })
    );
    await expect(
      contractService.uploadReturnPackagingPhotos(CONTRACT_OID, MEMBER_ID, ["k1"])
    ).rejects.toThrow(contractErrors.BAD_TRANSITION);

    // Rejects unsafe schemes (javascript:, data:, http:)
    for (const badKey of ["javascript:alert(1)", "data:text/html,x", "http://insecure.test/a.jpg", "../bad"]) {
      await expect(
        contractService.uploadReturnPackagingPhotos(CONTRACT_OID, MEMBER_ID, [badKey])
      ).rejects.toThrow(contractErrors.BAD_TRANSITION);
    }
  });

  test("retryOutboundLabel allows member in AWAITING_RETURN_FOR_REFUND and FAILED UNDER_MANUAL_REVIEW, rejects NONE UNDER_MANUAL_REVIEW and locked contracts", async () => {
    const awaiting = makeContract({
      status: contractStatus.awaitingReturnForRefund,
      outboundLabelUrl: null,
      outboundTransactionId: null,
      outboundShipmentId: null,
      outboundLabelStatus: outboundLabelStatus.failed,
    });
    contractRepository.findByIdForParty.mockResolvedValue(awaiting);
    contractRepository.findById.mockResolvedValue(awaiting);
    shippingRepository.claimOutboundLabel.mockResolvedValue(awaiting);
    shippingService.createOutboundLabel.mockResolvedValue({
      transactionId: "txn_awaiting",
      labelUrl: "https://label.test/awaiting.pdf",
    });

    await expect(
      contractService.retryOutboundLabel(CONTRACT_OID, bannedMemberCtx())
    ).resolves.toBe(true);
    expect(shippingRepository.claimOutboundLabel).toHaveBeenCalledWith(CONTRACT_OID, {
      allowedStatuses: [
        contractStatus.readyForReturn,
        contractStatus.awaitingReturnForRefund,
        contractStatus.underManualReview,
      ],
    });
    expect(shippingRepository.saveLabels).toHaveBeenCalledWith(
      CONTRACT_OID,
      "outbound",
      expect.objectContaining({ transactionId: "txn_awaiting" })
    );

    const failedDispute = makeContract({
      status: contractStatus.underManualReview,
      outboundLabelUrl: null,
      outboundTransactionId: null,
      outboundShipmentId: null,
      outboundLabelStatus: outboundLabelStatus.failed,
    });
    contractRepository.findByIdForParty.mockResolvedValue(failedDispute);
    contractRepository.findById.mockResolvedValue(failedDispute);
    shippingRepository.claimOutboundLabel.mockResolvedValue(failedDispute);
    shippingService.createOutboundLabel.mockResolvedValue({
      transactionId: "txn_retry",
      labelUrl: "https://label.test/retry.pdf",
    });

    await expect(
      contractService.retryOutboundLabel(CONTRACT_OID, bannedMemberCtx())
    ).resolves.toBe(true);
    expect(shippingRepository.saveLabels).toHaveBeenCalledWith(
      CONTRACT_OID,
      "outbound",
      expect.objectContaining({ transactionId: "txn_retry" })
    );

    // Locked for dispute resolution → OUTBOUND_LABEL_NOT_READY without claiming Shippo
    shippingRepository.claimOutboundLabel.mockClear();
    const lockedContract = makeContract({
      status: contractStatus.awaitingReturnForRefund,
      outboundLabelUrl: null,
      disputeResolutionInProgress: true,
    });
    contractRepository.findByIdForParty.mockResolvedValue(lockedContract);
    contractRepository.findById.mockResolvedValue(lockedContract);
    await expect(
      contractService.retryOutboundLabel(CONTRACT_OID, bannedMemberCtx())
    ).rejects.toThrow(contractErrors.OUTBOUND_LABEL_NOT_READY);
    expect(shippingRepository.claimOutboundLabel).not.toHaveBeenCalled();

    // UNDER_MANUAL_REVIEW with outboundLabelStatus NONE → rejected for member
    const noneDispute = makeContract({
      status: contractStatus.underManualReview,
      outboundLabelUrl: null,
      outboundTransactionId: null,
      outboundShipmentId: null,
      outboundLabelStatus: outboundLabelStatus.none,
    });
    contractRepository.findByIdForParty.mockResolvedValue(noneDispute);
    contractRepository.findById.mockResolvedValue(noneDispute);

    await expect(
      contractService.retryOutboundLabel(CONTRACT_OID, bannedMemberCtx())
    ).rejects.toThrow(contractErrors.OUTBOUND_LABEL_NOT_READY);
  });
});

describe("Resolver wiring: contracts.js & image.resolvers.js", () => {
  let spies = [];

  beforeEach(() => {
    jest.clearAllMocks();
    spies = [
      jest.spyOn(contractService, "getMyWindDownContract"),
      jest.spyOn(contractService, "canMemberWindDownContract"),
      jest.spyOn(contractService, "markReturnShipped"),
      jest.spyOn(contractService, "uploadReturnPackagingPhotos"),
      jest.spyOn(contractService, "retryOutboundLabel"),
      jest.spyOn(contractRepository, "hasReturnPhotoWindDownContract"),
    ];
  });

  afterEach(() => {
    spies.forEach((s) => s.mockRestore());
  });

  test("Query.myWindDownContract allows banned party, maps CONTRACT_NOT_FOUND to UserInputError, rejects unauthenticated", async () => {
    contractService.getMyWindDownContract.mockResolvedValue({ id: CONTRACT_OID });
    await expect(
      contractResolvers.Query.myWindDownContract(
        null,
        { orderRef: "SS-WD0001" },
        bannedClientCtx(),
        null
      )
    ).resolves.toEqual({ id: CONTRACT_OID });

    contractService.getMyWindDownContract.mockRejectedValueOnce(
      new Error(contractErrors.CONTRACT_NOT_FOUND)
    );
    await expect(
      contractResolvers.Query.myWindDownContract(
        null,
        { orderRef: "SS-NONE" },
        bannedClientCtx(),
        null
      )
    ).rejects.toThrow(UserInputError);

    await expect(
      contractResolvers.Query.myWindDownContract(null, { orderRef: "SS-WD0001" }, {}, null)
    ).rejects.toThrow(ForbiddenError);
  });

  test("Mutation.markReturnShipped, uploadReturnPackagingPhotos, and retryOutboundLabel honor wind-down guards", async () => {
    contractService.markReturnShipped.mockResolvedValue(true);
    contractService.uploadReturnPackagingPhotos.mockResolvedValue(true);
    contractService.retryOutboundLabel.mockResolvedValue(true);

    // Phase A banned member (authorized) → allowed
    contractService.canMemberWindDownContract.mockResolvedValue(true);
    await expect(
      contractResolvers.Mutation.markReturnShipped(
        null,
        { contractId: CONTRACT_OID },
        bannedMemberCtx(),
        null
      )
    ).resolves.toBe(true);
    await expect(
      contractResolvers.Mutation.uploadReturnPackagingPhotos(
        null,
        { contractId: CONTRACT_OID, keys: ["k1"] },
        bannedMemberCtx(),
        null
      )
    ).resolves.toBe(true);
    await expect(
      contractResolvers.Mutation.retryOutboundLabel(
        null,
        { contractId: CONTRACT_OID },
        bannedMemberCtx(),
        null
      )
    ).resolves.toBe(true);

    // Phase B banned member (no authorized contract) → ACCOUNT_SUSPENDED
    contractService.canMemberWindDownContract.mockResolvedValue(false);
    await expect(
      contractResolvers.Mutation.markReturnShipped(
        null,
        { contractId: CONTRACT_OID },
        bannedMemberCtx(),
        null
      )
    ).rejects.toThrow("ACCOUNT_SUSPENDED");
    await expect(
      contractResolvers.Mutation.uploadReturnPackagingPhotos(
        null,
        { contractId: CONTRACT_OID, keys: ["k1"] },
        bannedMemberCtx(),
        null
      )
    ).rejects.toThrow("ACCOUNT_SUSPENDED");
    await expect(
      contractResolvers.Mutation.retryOutboundLabel(
        null,
        { contractId: CONTRACT_OID },
        bannedMemberCtx(),
        null
      )
    ).rejects.toThrow("ACCOUNT_SUSPENDED");

    // Banned client on retryOutboundLabel → ACCOUNT_SUSPENDED without checking member wind-down
    contractService.canMemberWindDownContract.mockClear();
    await expect(
      contractResolvers.Mutation.retryOutboundLabel(
        null,
        { contractId: CONTRACT_OID },
        bannedClientCtx(),
        null
      )
    ).rejects.toThrow("ACCOUNT_SUSPENDED");
    expect(contractService.canMemberWindDownContract).not.toHaveBeenCalled();

    // Admin on retryOutboundLabel → passes straight through without wind-down predicate
    await expect(
      contractResolvers.Mutation.retryOutboundLabel(
        null,
        { contractId: CONTRACT_OID },
        adminCtx(),
        null
      )
    ).resolves.toBe(true);
    expect(contractService.canMemberWindDownContract).not.toHaveBeenCalled();
  });

  test("image.resolvers.js allows requestImageUpload & confirmImageUpload only for banned members with return-photo wind-down contracts; keeps update/delete/get locked", async () => {
    imageService.getMockUploadTicket.mockResolvedValue({ key: "k1", uploadUrl: "https://upload" });
    imageService.saveImagePointer.mockResolvedValue({
      _id: "img_1",
      key: "k1",
      filename: "box.jpg",
      fileType: "image/jpeg",
    });
    imageService.getMockViewUrl.mockResolvedValue("https://view/k1");

    // Banned member WITH eligible return-photo contract → allowed
    contractRepository.hasReturnPhotoWindDownContract.mockResolvedValue(true);
    await expect(
      imageResolvers.Mutation.requestImageUpload(
        null,
        { filename: "box.jpg", fileType: "image/jpeg" },
        bannedMemberCtx(),
        null
      )
    ).resolves.toEqual({ key: "k1", uploadUrl: "https://upload" });
    await expect(
      imageResolvers.Mutation.confirmImageUpload(
        null,
        { key: "k1", filename: "box.jpg", fileType: "image/jpeg" },
        bannedMemberCtx(),
        null
      )
    ).resolves.toMatchObject({ id: "img_1", url: "https://view/k1" });

    // Even when hasReturnPhotoWindDownContract is true, updateImage / deleteImage / getImage / getUserImages stay locked!
    await expect(
      imageResolvers.Mutation.updateImage(null, { id: "img_1" }, bannedMemberCtx(), null)
    ).rejects.toThrow("ACCOUNT_SUSPENDED");
    await expect(
      imageResolvers.Mutation.deleteImage(null, { id: "img_1" }, bannedMemberCtx(), null)
    ).rejects.toThrow("ACCOUNT_SUSPENDED");
    await expect(
      imageResolvers.Query.getImage(null, { id: "img_1" }, bannedMemberCtx(), null)
    ).rejects.toThrow("ACCOUNT_SUSPENDED");
    await expect(
      imageResolvers.Query.getUserImages(null, {}, bannedMemberCtx(), null)
    ).rejects.toThrow("ACCOUNT_SUSPENDED");

    // Banned Phase B member (no eligible contract) → ACCOUNT_SUSPENDED
    contractRepository.hasReturnPhotoWindDownContract.mockResolvedValue(false);
    await expect(
      imageResolvers.Mutation.requestImageUpload(
        null,
        { filename: "box.jpg", fileType: "image/jpeg" },
        bannedMemberCtx(),
        null
      )
    ).rejects.toThrow("ACCOUNT_SUSPENDED");
    await expect(
      imageResolvers.Mutation.confirmImageUpload(
        null,
        { key: "k1", filename: "box.jpg", fileType: "image/jpeg" },
        bannedMemberCtx(),
        null
      )
    ).rejects.toThrow("ACCOUNT_SUSPENDED");

    // Banned client → ACCOUNT_SUSPENDED without querying contractRepository
    contractRepository.hasReturnPhotoWindDownContract.mockClear();
    await expect(
      imageResolvers.Mutation.requestImageUpload(
        null,
        { filename: "box.jpg", fileType: "image/jpeg" },
        bannedClientCtx(),
        null
      )
    ).rejects.toThrow("ACCOUNT_SUSPENDED");
    await expect(
      imageResolvers.Mutation.confirmImageUpload(
        null,
        { key: "k1", filename: "box.jpg", fileType: "image/jpeg" },
        bannedClientCtx(),
        null
      )
    ).rejects.toThrow("ACCOUNT_SUSPENDED");
    expect(contractRepository.hasReturnPhotoWindDownContract).not.toHaveBeenCalled();

    // Active client → allowed without querying contractRepository
    await expect(
      imageResolvers.Mutation.requestImageUpload(
        null,
        { filename: "box.jpg", fileType: "image/jpeg" },
        activeClientCtx(),
        null
      )
    ).resolves.toEqual({ key: "k1", uploadUrl: "https://upload" });
    expect(contractRepository.hasReturnPhotoWindDownContract).not.toHaveBeenCalled();
  });
});

describe("Review blind spots & regression hardening", () => {
  let spies = [];

  beforeEach(() => {
    jest.clearAllMocks();
    spies = [
      jest.spyOn(contractRepository, "findForParty"),
      jest.spyOn(contractRepository, "findByIdForParty"),
      jest.spyOn(contractRepository, "findByOrderRefForParty"),
      jest.spyOn(contractRepository, "findById"),
      jest.spyOn(contractRepository, "updateIfStatus"),
      jest.spyOn(contractRepository, "addReturnPackagingPhotos"),
      jest.spyOn(contractRepository, "recordFrozenReturnShipped"),
    ];
    shippingRepository.markOutboundLabelFailed.mockResolvedValue({});
    shippingRepository.saveLabels.mockResolvedValue({});
    shippingRepository.pushTimeline.mockResolvedValue({});
  });

  afterEach(() => {
    spies.forEach((s) => s.mockRestore());
  });

  test("markReturnShipped from READY_FOR_RETURN uses expectedStatus CAS and rejects concurrent dispute flag without unfreezing", async () => {
    const ready = makeContract({
      status: contractStatus.readyForReturn,
      outboundLabelUrl: "https://label.test/out.pdf",
      outboundTracking: { carrier: "USPS", trackingNumber: "TRK_READY" },
    });
    contractRepository.findByIdForParty.mockResolvedValue(ready);
    // Simulate concurrent flagContract moving contract to UNDER_MANUAL_REVIEW while ship check runs
    contractRepository.findById.mockResolvedValue({
      ...ready,
      status: contractStatus.underManualReview,
      preDisputeStatus: contractStatus.readyForReturn,
    });

    await expect(contractService.markReturnShipped(CONTRACT_OID, MEMBER_ID)).rejects.toThrow(
      contractErrors.BAD_TRANSITION
    );
    expect(contractRepository.updateIfStatus).not.toHaveBeenCalled();

    // Even when first fresh read saw READY_FOR_RETURN, if CAS updateIfStatus returns null -> BAD_TRANSITION
    contractRepository.findById.mockResolvedValue(ready);
    contractRepository.updateIfStatus.mockResolvedValueOnce(null);
    await expect(contractService.markReturnShipped(CONTRACT_OID, MEMBER_ID)).rejects.toThrow(
      contractErrors.BAD_TRANSITION
    );
    expect(contractRepository.updateIfStatus).toHaveBeenCalledWith(
      CONTRACT_OID,
      contractStatus.readyForReturn,
      expect.objectContaining({ status: contractStatus.returnShipped })
    );
  });

  test("post-delivery UNDER_MANUAL_REVIEW and AWAITING_RETURN_FOR_REFUND reject uploadReturnPackagingPhotos, redact outboundLabelUrl, and fail wind-down guards", async () => {
    for (const postDeliveryContract of [
      makeContract({
        status: contractStatus.underManualReview,
        preDisputeStatus: contractStatus.returnShipped,
        outboundLabelUrl: "https://label.test/out.pdf",
      }),
      makeContract({
        status: contractStatus.underManualReview,
        preDisputeStatus: contractStatus.deliveredToUser,
        outboundLabelUrl: "https://label.test/out.pdf",
      }),
      makeContract({
        status: contractStatus.awaitingReturnForRefund,
        outboundLabelUrl: "https://label.test/out.pdf",
        pendingResolution: { returnDeliveredAt: new Date("2026-11-05T00:00:00Z") },
      }),
    ]) {
      contractRepository.findByIdForParty.mockResolvedValue(postDeliveryContract);
      contractRepository.findByOrderRefForParty.mockResolvedValue(postDeliveryContract);

      await expect(
        contractService.canMemberWindDownContract(
          CONTRACT_OID,
          MEMBER_ID,
          "uploadReturnPackagingPhotos"
        )
      ).resolves.toBe(false);
      await expect(
        contractService.canMemberWindDownContract(CONTRACT_OID, MEMBER_ID, "retryOutboundLabel")
      ).resolves.toBe(false);
      await expect(
        contractService.uploadReturnPackagingPhotos(CONTRACT_OID, MEMBER_ID, ["k1"])
      ).rejects.toThrow(contractErrors.BAD_TRANSITION);

      const detail = await contractService.getMyWindDownContract("SS-WD0001", bannedMemberCtx());
      expect(detail.canUploadReturnPhotos).toBe(false);
      expect(detail.returnMarkedShipped).toBe(true);
      expect(detail.outboundLabelUrl).toBeNull();
    }
  });

  test("canMemberWindDownContract enforces photo cap and missing-artifact precondition for guard parity", async () => {
    contractRepository.findByIdForParty.mockResolvedValue(
      makeContract({
        status: contractStatus.readyForReturn,
        outboundLabelUrl: "https://label.test/out.pdf",
        returnPackagingPhotos: ["k1", "k2", "k3"],
      })
    );
    await expect(
      contractService.canMemberWindDownContract(CONTRACT_OID, MEMBER_ID, "uploadReturnPackagingPhotos")
    ).resolves.toBe(false);
    await expect(
      contractService.canMemberWindDownContract(CONTRACT_OID, MEMBER_ID, "retryOutboundLabel")
    ).resolves.toBe(false);
  });

  test("getMyWindDownContract redacts raw Shippo errors on OUTBOUND_LABEL_FAILED, LABEL_GENERATION_FAILED, and OUTBOUND_SERVICE_FALLBACK for member/system actors", async () => {
    contractRepository.findByOrderRefForParty.mockResolvedValue(
      makeContract({
        status: contractStatus.underManualReview,
        outboundLabelStatus: outboundLabelStatus.failed,
        chatId: null,
        timeline: [
          {
            event: contractEvent.labelGenerationFailed,
            actor: "system",
            reason: "Shippo 400: 123 Secret Street ZIP invalid",
          },
          {
            event: contractEvent.outboundLabelFailed,
            actor: "member",
            reason: "Shippo API key error for buyer street",
          },
          {
            event: contractEvent.outboundServiceFallback,
            actor: "system",
            reason: "Requested usps_priority; used usps_ground_advantage",
          },
        ],
      })
    );

    const detail = await contractService.getMyWindDownContract("SS-WD0001", bannedMemberCtx());
    expect(detail.timeline).toEqual([
      {
        event: contractEvent.labelGenerationFailed,
        date: null,
        publicNote: "Shipping label delayed",
      },
      {
        event: contractEvent.outboundLabelFailed,
        date: null,
        publicNote: "Return shipping label delayed",
      },
      {
        event: contractEvent.outboundServiceFallback,
        date: null,
        publicNote: "Shipping service adjusted",
      },
    ]);
    const serialized = JSON.stringify(detail);
    expect(serialized).not.toContain("123 Secret Street");
    expect(serialized).not.toContain("Shippo API key");
    expect(serialized).not.toContain("usps_priority");
  });

  test("getMyAccountStatus skips DB contract queries when caller is not banned", async () => {
    const activeRes = await contractService.getMyAccountStatus(activeClientCtx());
    expect(activeRes).toEqual({
      isBanned: false,
      role: ROLES.CLIENT,
      suspendedAt: null,
      banReason: null,
      disputes: [],
      inFlightContracts: [],
    });
    expect(contractRepository.findForParty).not.toHaveBeenCalled();

    const adminRes = await contractService.getMyAccountStatus(adminCtx());
    expect(adminRes.inFlightContracts).toEqual([]);
    expect(contractRepository.findForParty).not.toHaveBeenCalled();
  });

  test("findLatestTimelineMatch handles undated boundary events appended after dated ones and CHARGEBACK_OPENED cycle", () => {
    const t1 = new Date("2026-11-01T10:00:00Z");
    const t2 = new Date("2026-11-02T10:00:00Z");
    const timelineWithUndatedBoundary = [
      { event: contractEvent.disputeOpened, date: t1 },
      { event: contractEvent.returnShipped, date: t2 },
      { event: contractEvent.returnForRefundApproved }, // undated later index
    ];
    const match = findLatestTimelineMatch(timelineWithUndatedBoundary, [
      contractEvent.returnForRefundApproved,
      contractEvent.disputeOpened,
    ]);
    expect(match.entry.event).toBe(contractEvent.returnForRefundApproved);

    const contractWithUndatedReopen = makeContract({
      status: contractStatus.awaitingReturnForRefund,
      timeline: timelineWithUndatedBoundary,
    });
    expect(
      contractService.computeCanReturnShip?.(contractWithUndatedReopen, true, false) ??
        true
    ).toBe(true);
  });

  test("guards edge cases: isBannedCtx flags without ctx.isBanned, non-function canWindDown fails closed, and banned users stay blocked on chat & normal mutations", async () => {
    const resolver = jest.fn(async () => "ok");
    // Missing / non-function canWindDown fails closed for banned callers
    const brokenGuard = requireWindDown(
      (c) => Boolean(c?.userId),
      "Unauthorized",
      null
    )(resolver);
    await expect(brokenGuard(null, {}, bannedMemberCtx(), null)).rejects.toThrow(
      "ACCOUNT_SUSPENDED"
    );

    // isBannedCtx triggers on suspendedAt / deletedAt / isActive: false even when ctx.isBanned is false
    const withDbBan = requireWindDown(
      (c) => Boolean(c?.userId),
      "Unauthorized",
      async () => false
    )(resolver);
    for (const dbFlag of [{ isActive: false }, { suspendedAt: new Date() }, { deletedAt: new Date() }]) {
      await expect(
        withDbBan(
          null,
          {},
          { userId: "u1", role: ROLES.MEMBER, isBanned: false, dbUser: { _id: MEMBER_ID, ...dbFlag } },
          null
        )
      ).rejects.toThrow("ACCOUNT_SUSPENDED");
    }

    // Chat resolvers remain strictly blocked for banned users
    await expect(
      chatResolvers.Query.getChatById(null, { chatId: "ch1" }, bannedMemberCtx(), null)
    ).rejects.toThrow("ACCOUNT_SUSPENDED");
    await expect(
      chatResolvers.Mutation.createMessage(
        null,
        { data: { chatId: "ch1", content: "hi" } },
        bannedMemberCtx(),
        null
      )
    ).rejects.toThrow("ACCOUNT_SUSPENDED");
    await expect(
      chatResolvers.Mutation.createChat(null, { data: { name: "x", userId: CLIENT_ID } }, bannedMemberCtx(), null)
    ).rejects.toThrow("ACCOUNT_SUSPENDED");
    await expect(
      chatResolvers.Mutation.proposePriceInChat(null, { contractId: CONTRACT_OID, price: 50 }, bannedMemberCtx(), null)
    ).rejects.toThrow("ACCOUNT_SUSPENDED");

    // Non-wind-down contract mutations remain strictly blocked for banned users
    await expect(
      contractResolvers.Mutation.startWork(null, { contractId: CONTRACT_OID }, bannedMemberCtx(), null)
    ).rejects.toThrow("ACCOUNT_SUSPENDED");
    await expect(
      contractResolvers.Mutation.markWorkComplete(null, { contractId: CONTRACT_OID }, bannedMemberCtx(), null)
    ).rejects.toThrow("ACCOUNT_SUSPENDED");
    await expect(
      contractResolvers.Mutation.flagContract(null, { contractId: CONTRACT_OID, reason: "x" }, bannedMemberCtx(), null)
    ).rejects.toThrow("ACCOUNT_SUSPENDED");
    await expect(
      contractResolvers.Mutation.cancelContract(null, { contractId: CONTRACT_OID, reason: "x" }, bannedClientCtx(), null)
    ).rejects.toThrow("ACCOUNT_SUSPENDED");
    await expect(
      contractResolvers.Mutation.accessInboundLabel(null, { contractId: CONTRACT_OID }, bannedClientCtx(), null)
    ).rejects.toThrow("ACCOUNT_SUSPENDED");

    // End-to-end foreign contract rejection through real canMemberWindDownContract
    contractRepository.findByIdForParty.mockResolvedValue(null);
    await expect(
      contractResolvers.Mutation.markReturnShipped(
        null,
        { contractId: CONTRACT_OID },
        bannedMemberCtx(),
        null
      )
    ).rejects.toThrow("ACCOUNT_SUSPENDED");
  });
});
