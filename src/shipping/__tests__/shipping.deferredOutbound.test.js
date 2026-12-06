import { shippingService } from "../shipping.service.js";
import { contractErrors } from "../../contracts/contract.constants.js";
import { insuranceMaxAmount } from "../shipping.constants.js";
import { memberRepository } from "../../members/member.repository.js";
import { userRepository } from "../../users/user.repository.js";

let mockShipmentsCreate;
let mockTransactionsCreate;
let mockRefundsCreate;

jest.mock("shippo", () => ({
  Shippo: jest.fn().mockImplementation(() => ({
    shipments: { create: (...args) => mockShipmentsCreate(...args) },
    transactions: { create: (...args) => mockTransactionsCreate(...args) },
    refunds: { create: (...args) => mockRefundsCreate(...args) },
  })),
}));

jest.mock("../../config/redis.js", () => ({
  __esModule: true,
  default: { setex: jest.fn(), get: jest.fn().mockResolvedValue(null) },
}));

jest.mock("../../stripe/config.js", () => ({
  stripe: { accounts: { retrieve: jest.fn() } },
}));

jest.mock("../../members/member.repository.js", () => ({
  memberRepository: { findById: jest.fn() },
}));

jest.mock("../../users/user.repository.js", () => ({
  userRepository: { findById: jest.fn() },
}));

const MEMBER = {
  _id: "m1",
  firstName: "Mia",
  lastName: "Restorer",
  addressLineOne: "1 Member St",
  city: "Austin",
  state: "TX",
  zipcode: "78701",
  country: "US",
};

const CLIENT = {
  _id: "u1",
  firstName: "Cara",
  lastName: "Client",
  addressLineOne: "2 Client Ave",
  city: "Denver",
  state: "CO",
  zipcode: "80202",
  country: "US",
};

const contract = (overrides = {}) => ({
  _id: "c1",
  clientId: "u1",
  memberId: "m1",
  declaredMarketValue: 400,
  price: 150,
  shippingPreset: "single",
  outboundServiceToken: "usps_priority",
  outboundRateId: "expired_checkout_rate",
  changeOrders: [],
  ...overrides,
});

const rate = (token, amount, id, insurance = 0) => ({
  objectId: id,
  amount: String(amount),
  provider: "USPS",
  servicelevel: { token, extended_token: token },
  includedInsurancePrice: insurance,
});

beforeEach(() => {
  jest.clearAllMocks();
  mockShipmentsCreate = jest.fn();
  mockTransactionsCreate = jest.fn();
  mockRefundsCreate = jest.fn();
  process.env.SHIPPO_API_KEY = "shippo_test";
  userRepository.findById.mockResolvedValue(CLIENT);
  memberRepository.findById.mockResolvedValue(MEMBER);
  mockTransactionsCreate.mockImplementation(async ({ rate: rateId }) => ({
    status: "SUCCESS",
    objectId: `txn_${rateId}`,
    trackingNumber: "940011",
    labelUrl: "https://label.test/pdf",
    amount: "8.00",
    rate: { provider: "USPS" },
  }));
});

describe("deferred outbound label", () => {
  test("insurance includes paid change orders only, throws at checkout, and clamps deferred outbound at the cap", () => {
    const c = contract({
      declaredMarketValue: insuranceMaxAmount + 100,
      price: 1500,
      changeOrders: [
        { status: "PAID", amount: 500 },
        { status: "PENDING", amount: 9999 },
        { status: "REFUNDED", amount: 9999 },
      ],
    });

    expect(() => shippingService.insuranceAmountFor(c, "outbound")).toThrow(
      contractErrors.INSURANCE_OVER_MAX
    );

    const outbound = shippingService.insuranceAmountFor(c, "outbound", {
      clamp: true,
    });
    expect(outbound.amount).toBe(String(insuranceMaxAmount));

    expect(() => shippingService.insuranceAmountFor(c, "inbound")).toThrow(
      contractErrors.INSURANCE_OVER_MAX
    );
  });

  test("uses returnShipTo override and the frozen member pickup snapshot", async () => {
    const addresses = await shippingService.buildOutboundAddresses(
      contract({
        addressSnapshot: {
          shipTo: {
            street1: "99 Frozen Member Rd",
            city: "Dallas",
            state: "TX",
            zip: "75201",
            country: "US",
          },
        },
        returnShipTo: {
          name: "Admin Return Desk",
          street1: "3 Return Ln",
          city: "Boise",
          state: "ID",
          zip: "83702",
          country: "US",
        },
      })
    );

    expect(addresses.member.street1).toBe("99 Frozen Member Rd");
    expect(addresses.client).toEqual(
      expect.objectContaining({
        name: "Admin Return Desk",
        street1: "3 Return Ln",
        city: "Boise",
        state: "ID",
        zip: "83702",
      })
    );
  });

  test("re-quotes fresh and buys the stored service token, not the checkout rate id", async () => {
    mockShipmentsCreate.mockResolvedValue({
      objectId: "shp_fresh",
      rates: [
        rate("usps_ground_advantage", 6.5, "rate_cheap"),
        rate("usps_priority", 9.25, "rate_matched"),
      ],
    });

    const label = await shippingService.createOutboundLabel(contract());

    expect(mockShipmentsCreate).toHaveBeenCalledTimes(1);
    expect(mockTransactionsCreate).toHaveBeenCalledWith(
      expect.objectContaining({ rate: "rate_matched" })
    );
    expect(label).toEqual(
      expect.objectContaining({
        serviceToken: "usps_priority",
        serviceFallback: false,
        requestedServiceToken: "usps_priority",
      })
    );
  });

  test("falls back to cheapest and flags when the stored service is discontinued", async () => {
    mockShipmentsCreate.mockResolvedValue({
      objectId: "shp_fresh",
      rates: [
        rate("usps_ground_advantage", 6.5, "rate_cheap"),
        rate("ups_ground", 12, "rate_other"),
      ],
    });

    const label = await shippingService.createOutboundLabel(contract());

    expect(mockTransactionsCreate).toHaveBeenCalledWith(
      expect.objectContaining({ rate: "rate_cheap" })
    );
    expect(label.serviceFallback).toBe(true);
    expect(label.serviceToken).toBe("usps_ground_advantage");
  });

  test("persists the actual outbound insurance premium returned by Shippo", async () => {
    mockShipmentsCreate.mockResolvedValue({
      objectId: "shp_fresh",
      rates: [rate("usps_priority", 9.25, "rate_matched", 3.14)],
    });

    const label = await shippingService.createOutboundLabel(contract());

    expect(label.insurancePremium).toBe(3.14);
  });

  test("refundLabel calls Shippo refunds.create with async:true and returns { id, status }", async () => {
    mockRefundsCreate.mockResolvedValue({
      objectId: "ref_shippo_1",
      status: "QUEUED",
    });

    const res = await shippingService.refundLabel("txn_unused_1");
    expect(mockRefundsCreate).toHaveBeenCalledWith({
      transaction: "txn_unused_1",
      async: true,
    });
    expect(res).toEqual({ id: "ref_shippo_1", status: "QUEUED" });
  });
});
