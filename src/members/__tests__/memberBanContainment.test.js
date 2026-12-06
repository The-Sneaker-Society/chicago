import { memberService } from "../member.service.js";
import { memberRepository } from "../member.repository.js";

jest.mock("../member.repository.js", () => ({
  memberRepository: {
    findByClerkId: jest.fn(),
    findById: jest.fn(),
    findMembersByIds: jest.fn(),
    addFollowerIds: jest.fn(),
    aggregate: jest.fn(),
  },
}));
jest.mock("../../contracts/contract.repository.js", () => ({ contractRepository: {} }));
jest.mock("../../users/user.repository.js", () => ({ userRepository: {} }));
jest.mock("../../chat/chat.repository.js", () => ({ chatRepository: {} }));
jest.mock("../../products/product.repository.js", () => ({ productRepository: {} }));
jest.mock("../../stripe/stripe.service", () => ({}));
jest.mock("../../utils/redis/stripeSubscritpitonCache", () => ({}));
jest.mock("../../utils/qrGenerator", () => ({ createQRCode: jest.fn() }));

describe("memberService ban containment", () => {
  beforeEach(() => jest.resetAllMocks());

  describe("getDiscoverMembers", () => {
    test("only matches active, non-deleted, non-suspended members", async () => {
      memberRepository.findByClerkId.mockResolvedValue({ _id: "me", following: ["f1"] });
      memberRepository.aggregate.mockResolvedValueOnce([{ total: 0 }]).mockResolvedValueOnce([]);

      await memberService.getDiscoverMembers("clerk_me");

      const pipeline = memberRepository.aggregate.mock.calls[0][0];
      expect(pipeline[0].$match).toEqual(
        expect.objectContaining({ isActive: true, deletedAt: null, suspendedAt: null })
      );
      expect(pipeline[0].$match._id).toEqual({ $nin: ["me", "f1"] });
      const projectStage = pipeline.find((s) => s.$project);
      expect(projectStage.$project).toEqual(expect.objectContaining({ contractsDisabled: 1 }));
    });
  });

  describe("getFollowing / getFollowers projections", () => {
    test("selects contractsDisabled, deletedAt, and suspendedAt for PublicMember derivation", async () => {
      memberRepository.findMembersByIds.mockResolvedValue([]);
      await memberService.getFollowing({ following: ["m2"] });
      await memberService.getFollowers({ followers: ["m3"] });

      expect(memberRepository.findMembersByIds).toHaveBeenNthCalledWith(
        1,
        ["m2"],
        expect.stringMatching(/contractsDisabled.*deletedAt.*suspendedAt/)
      );
      expect(memberRepository.findMembersByIds).toHaveBeenNthCalledWith(
        2,
        ["m3"],
        expect.stringMatching(/contractsDisabled.*deletedAt.*suspendedAt/)
      );
    });
  });

  describe("followMember", () => {
    beforeEach(() => {
      memberRepository.findByClerkId.mockResolvedValue({ _id: "me" });
    });

    test.each([
      ["isActive false", { _id: "t1", isActive: false }],
      ["deletedAt set", { _id: "t1", isActive: true, deletedAt: new Date() }],
      ["suspendedAt set", { _id: "t1", isActive: true, suspendedAt: new Date() }],
    ])("rejects following a banned/inactive target (%s) without leaking ban status", async (_l, target) => {
      memberRepository.findById.mockResolvedValue(target);
      await expect(memberService.followMember("clerk_me", "t1")).rejects.toThrow(
        "TARGET_MEMBER_NOT_FOUND"
      );
      expect(memberRepository.addFollowerIds).not.toHaveBeenCalled();
    });

    test("follows an active target", async () => {
      memberRepository.findById.mockResolvedValue({ _id: "t1", isActive: true });
      await expect(memberService.followMember("clerk_me", "t1")).resolves.toBe(true);
      expect(memberRepository.addFollowerIds).toHaveBeenCalledWith("me", "t1", "follow");
    });

    test("legacy target docs without suspension fields are still followable", async () => {
      memberRepository.findById.mockResolvedValue({ _id: "t1" });
      await expect(memberService.followMember("clerk_me", "t1")).resolves.toBe(true);
    });

    test("still rejects missing targets and self-follow", async () => {
      memberRepository.findById.mockResolvedValue(null);
      await expect(memberService.followMember("clerk_me", "t1")).rejects.toThrow(
        "TARGET_MEMBER_NOT_FOUND"
      );
      await expect(memberService.followMember("clerk_me", "me")).rejects.toThrow(
        "Cannot follow yourself"
      );
    });
  });
});
