import { productService } from "../product.service.js";
import { productRepository } from "../product.repository.js";
import {
  archiveStripeProduct,
  createPaymentSessionLink,
} from "../../stripe/stripe.service";

jest.mock("../product.repository.js", () => ({
  productRepository: {
    findById: jest.fn(),
    deleteById: jest.fn(),
    findAll: jest.fn(),
    create: jest.fn(),
    findByMemberId: jest.fn(),
  },
}));

jest.mock("../../stripe/stripe.service", () => ({
  createStripeProduct: jest.fn(),
  archiveStripeProduct: jest.fn(),
  createPaymentSessionLink: jest.fn(),
}));

describe("productService ownership & Connect checks", () => {
  beforeEach(() => jest.resetAllMocks());

  test("deleteProductById blocks cross-member deletion with PRODUCT_NOT_FOUND", async () => {
    productRepository.findById.mockResolvedValue({
      _id: "p1",
      member: "m_owner",
      stripeProductId: "prod_1",
    });

    await expect(productService.deleteProductById("p1", "m_other")).rejects.toThrow(
      "PRODUCT_NOT_FOUND"
    );
    expect(archiveStripeProduct).not.toHaveBeenCalled();
    expect(productRepository.deleteById).not.toHaveBeenCalled();
  });

  test("deleteProductById allows the owning member to delete", async () => {
    productRepository.findById.mockResolvedValue({
      _id: "p1",
      member: "m_owner",
      stripeProductId: "prod_1",
    });
    archiveStripeProduct.mockResolvedValue({});
    productRepository.deleteById.mockResolvedValue({});

    await expect(productService.deleteProductById("p1", "m_owner")).resolves.toBe(true);
    expect(archiveStripeProduct).toHaveBeenCalledWith("prod_1");
    expect(productRepository.deleteById).toHaveBeenCalledWith("p1");
  });

  test("createPaymentLink blocks cross-member access and missing Connect account", async () => {
    await expect(productService.createPaymentLink("p1", "", "m_other")).rejects.toThrow(
      "MEMBER_STRIPE_NOT_CONNECTED"
    );
    expect(productRepository.findById).not.toHaveBeenCalled();

    productRepository.findById.mockResolvedValue({
      _id: "p1",
      member: "m_owner",
      stripePriceId: "price_1",
    });

    await expect(productService.createPaymentLink("p1", "acct_other", "m_other")).rejects.toThrow(
      "PRODUCT_NOT_FOUND"
    );
    expect(createPaymentSessionLink).not.toHaveBeenCalled();
  });

  test("createPaymentLink succeeds for the owning member with Connect account", async () => {
    productRepository.findById.mockResolvedValue({
      _id: "p1",
      member: "m_owner",
      stripePriceId: "price_1",
    });
    createPaymentSessionLink.mockResolvedValue("https://checkout.stripe.com/link");

    await expect(productService.createPaymentLink("p1", "acct_owner", "m_owner")).resolves.toBe(
      "https://checkout.stripe.com/link"
    );
    expect(createPaymentSessionLink).toHaveBeenCalledWith("price_1", "acct_owner");
  });
});
