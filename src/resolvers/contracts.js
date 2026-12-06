import { ForbiddenError, UserInputError } from "apollo-server-core";
import { contractService, sanitizeTimelineForDisplay } from "../contracts/contract.service.js";
import { contractErrors, contractStatus } from "../contracts/contract.constants.js";
import { ledgerErrors } from "../member-ledger/member-ledger.constants.js";
import { moderationService } from "../moderation/moderation.service.js";
import { moderationErrors } from "../moderation/moderation.constants.js";
import {
  ROLES,
  requireAuth,
  requireAuthAllowBanned,
  requireAuthWindDown,
  requireClient,
  requireMember,
  requireMemberWindDown,
  requireAdmin,
} from "../auth/guards.js";

import pubsub from "../pubsub";

const publish = (trigger, payload) => pubsub.publish(trigger, payload);

const Query = {
  contracts: requireAuth(async (parent, args, ctx, info) => {
    try {
      return await contractService.getContractsForContext(ctx.dbUser, ctx.role);
    } catch (e) {
      throw new Error(e);
    }
  }),
  contractById: requireAuth(async (parent, args, ctx, info) => {
    try {
      const isAdmin = ctx?.role === "admin";
      return await contractService.getContractById(
        args.id.toString(),
        ctx.dbUser?._id,
        isAdmin
      );
    } catch (e) {
      if (e.message === contractErrors.CONTRACT_NOT_FOUND) {
        throw new Error("contract not found");
      }
      throw new Error(e);
    }
  }),
  contractByOrderRef: requireAuth(async (parent, args, ctx, info) => {
    try {
      const isAdmin = ctx?.role === "admin";
      return await contractService.getContractByOrderRef(
        args.orderRef,
        ctx.dbUser?._id,
        isAdmin
      );
    } catch (e) {
      if (e.message === contractErrors.CONTRACT_NOT_FOUND) {
        throw new Error("contract not found");
      }
      throw new Error(e);
    }
  }),
  memberContractStatus: requireAuth(async (parent, args, ctx, info) => {
    try {
      // Unprovisioned/admin contexts have dbUser: null — fail with a clear
      // error instead of TypeError on destructure.
      if (!ctx.dbUser) {
        throw new Error("Account provisioning incomplete.");
      }
      const { id } = ctx.dbUser;
      return await contractService.getMemberContractStatus(id);
    } catch (e) {
      console.error("Error in memberContractStatus resolver:", e.message);
      throw new Error(
        "Failed to fetch member contract status. Please try again."
      );
    }
  }),
  getContractList: requireAuth(async (parent, args, ctx, info) => {
    try {
      // Unprovisioned/admin contexts have dbUser: null — empty list, never crash.
      return await contractService.getContractList(ctx.dbUser?.contracts ?? []);
    } catch (e) {
      throw new Error(e);
    }
  }),
  shippingRateOptions: requireAuth(async (parent, args, ctx, info) => {
    try {
      const { orderRef, preset, withInsurance, withSignature } = args;
      return await contractService.quoteShipping(ctx.dbUser?._id, orderRef, {
        preset,
        withInsurance,
        withSignature,
      });
    } catch (e) {
      if (e.message === contractErrors.CONTRACT_NOT_FOUND) {
        throw new Error("Contract not found");
      }
      if (
        e.message === contractErrors.INVALID_SHIPPING_PRESET ||
        e.message === contractErrors.MISSING_SHIPPING_ADDRESS
      ) {
        throw new UserInputError(e.message);
      }
      throw new Error(e);
    }
  }),
  adminDisputeQueue: requireAdmin(async (parent, args, ctx) => {
    try {
      return await contractService.getDisputeQueue({
        limit: args.limit,
        offset: args.offset,
      });
    } catch (e) {
      throw new Error(e.message || e);
    }
  }),
  adminDisputeDetail: requireAdmin(async (parent, args, ctx) => {
    try {
      return await contractService.getDisputeDetail(args.orderRef);
    } catch (e) {
      if (e.message === contractErrors.CONTRACT_NOT_FOUND) {
        throw new UserInputError("Dispute contract not found");
      }
      throw new Error(e.message || e);
    }
  }),
  adminContracts: requireAdmin(async (parent, args, ctx) => {
    try {
      return await contractService.getAdminContracts({
        status: args.status,
        search: args.search,
        timeframe: args.timeframe,
        limit: args.limit,
        offset: args.offset,
      });
    } catch (e) {
      throw new Error(e.message || e);
    }
  }),
  memberOutstandingDebt: requireAdmin(async (parent, args, ctx) => {
    try {
      const cents = await contractService.memberOutstandingDebt(args.memberId);
      return (cents || 0) / 100;
    } catch (e) {
      throw new Error(e.message || e);
    }
  }),
  memberLedgerEntries: requireAdmin(async (parent, args, ctx) => {
    try {
      return await contractService.memberLedgerEntries(args.memberId);
    } catch (e) {
      throw new Error(e.message || e);
    }
  }),
  memberDebtStatus: requireAdmin(async (parent, args, ctx) => {
    try {
      return await contractService.getMemberDebtStatus(args.memberId);
    } catch (e) {
      if (e.message === contractErrors.MEMBER_NOT_FOUND) {
        throw new UserInputError("Member not found");
      }
      throw new Error(e.message || e);
    }
  }),
  myAccountStatus: requireAuthAllowBanned(async (parent, args, ctx) => {
    try {
      return await contractService.getMyAccountStatus(ctx);
    } catch (e) {
      throw new Error(e.message || e);
    }
  }),
  myDisputeView: requireAuthAllowBanned(async (parent, args, ctx) => {
    try {
      return await contractService.getMyDisputeView(args.orderRef, ctx);
    } catch (e) {
      if (e.message === contractErrors.CONTRACT_NOT_FOUND) {
        throw new UserInputError("Contract not found");
      }
      throw new Error(e.message || e);
    }
  }),
  myWindDownContract: requireAuthAllowBanned(async (parent, args, ctx) => {
    try {
      return await contractService.getMyWindDownContract(args.orderRef, ctx);
    } catch (e) {
      if (e.message === contractErrors.CONTRACT_NOT_FOUND) {
        throw new UserInputError("Contract not found");
      }
      throw new Error(e.message || e);
    }
  }),
};

const Mutation = {
  createContract: requireAuth(async (parent, args, ctx, info) => {
    try {
      // Client-side intake (user/new-contract/:memberId): the clientId is
      // always the requester — never taken from input. Members cannot
      // create contracts through this path.
      return await contractService.createContract(
        { dbId: ctx.dbUser?._id, role: ctx.role },
        args.data
      );
    } catch (e) {
      if (e.message === contractErrors.UNAUTHORIZED) {
        throw new Error("Only clients can create contracts");
      }
      if (e.message === contractErrors.INVALID_MEMBER_ID) {
        throw new UserInputError("Invalid member ID");
      }
      if (e.message === contractErrors.MEMBER_NOT_FOUND) {
        throw new Error("member not found");
      }
      if (e.message === contractErrors.SERVICE_MENU_ITEM_NOT_FOUND) {
        throw new UserInputError("Service menu item not found");
      }
      if (e.message === contractErrors.SERVICE_MENU_ITEM_INACTIVE) {
        throw new UserInputError("Service menu item is inactive");
      }
      if (e.message === contractErrors.MEMBER_INACTIVE) {
        throw new UserInputError("Restorer account is currently inactive");
      }
      if (e.message === contractErrors.ACCOUNT_SUSPENDED) {
        throw new ForbiddenError("Account has been suspended");
      }
      if (e.message === contractErrors.HIGH_VALUE_PHOTOS_REQUIRED) {
        throw new UserInputError(
          "High-value orders ($300+) require a size tag photo (and box label photo when box is included)"
        );
      }
      if (e.message === contractErrors.MEMBER_DEBT_CAP_EXCEEDED) {
        throw new UserInputError(
          "This restorer cannot accept new orders until their outstanding account balance is resolved"
        );
      }
      throw new Error(e);
    }
  }),
  createContractPrice: requireMember(async (parent, args, ctx, info) => {
    try {
      const { contractId, price } = args.data;
      const { stripeConnectAccountId } = ctx.dbUser;

      return await contractService.proposePrice(
        stripeConnectAccountId,
        contractId,
        price
      );
    } catch (e) {
      if (e.message === contractErrors.INVALID_TRANSITION) {
        throw new UserInputError("Cannot propose price on a closed contract");
      }
      throw new Error(e);
    }
  }),
  updateContract: requireMember(async (parent, args, ctx, info) => {
    try {
      const { id, data } = args;
      const memberId = ctx.dbUser?._id?.toString();
      return await contractService.updateContract(memberId, id, data);
    } catch (e) {
      if (e.message === contractErrors.CONTRACT_NOT_FOUND) {
        throw new Error("Contract not found");
      }
      if (e.message === contractErrors.UNAUTHORIZED) {
        throw new Error(
          "Unauthorized: Contract does not belong to this member"
        );
      }
      throw new Error(e);
    }
  }),
  updateShipping: requireAuth(async (parent, args, ctx, info) => {
    try {
      const { id, data } = args;
      return await contractService.updateShipping(ctx.dbUser?._id, id, data);
    } catch (e) {
      if (e.message === contractErrors.CONTRACT_NOT_FOUND) {
        throw new Error("Contract not found");
      }
      if (e.message === contractErrors.INVALID_SHIPPING_PRESET) {
        throw new UserInputError("Invalid shipping preset");
      }
      if (e.message === contractErrors.INVALID_SHIPPING_SPEED) {
        throw new UserInputError("Invalid shipping speed");
      }
      throw new Error(e);
    }
  }),
  createContractCheckout: requireClient(async (parent, args, ctx, info) => {
    try {
      const { contractId, shippingPreset, shippingSpeed, insuranceDeclined, signatureRequired, inboundRateId, outboundRateId } = args.data;
      return await contractService.createContractCheckout(
        ctx.dbUser?._id,
        contractId,
        { shippingPreset, shippingSpeed, insuranceDeclined, signatureRequired, inboundRateId, outboundRateId },
        publish
      );
    } catch (e) {
      if (e.message === contractErrors.CONTRACT_NOT_FOUND) {
        throw new Error("Contract not found");
      }
      if (e.message === contractErrors.CHECKOUT_NOT_ALLOWED) {
        throw new UserInputError("Contract is not ready for checkout");
      }
      if (e.message === contractErrors.MEMBER_STRIPE_NOT_CONNECTED) {
        throw new Error("Member is not connected to Stripe");
      }
      if (e.message === contractErrors.MEMBER_INACTIVE) {
        throw new UserInputError("Restorer account is currently inactive");
      }
      if (e.message === contractErrors.ACCOUNT_SUSPENDED) {
        throw new ForbiddenError("Account has been suspended");
      }
      if (
        e.message === contractErrors.INVALID_SHIPPING_PRESET ||
        e.message === contractErrors.INVALID_SHIPPING_SPEED
      ) {
        throw new UserInputError("Invalid shipping selection");
      }
      if (e.message === contractErrors.INVALID_SHIPPING_RATE) {
        throw new UserInputError(
          "Shipping options expired — please choose a shipping option again"
        );
      }
      throw new Error(e);
    }
  }),
  initiateContractChat: requireMember(async (parent, args, ctx, info) => {
    try {
      const { contractId } = args;
      const memberId = ctx.dbUser._id;

      return await contractService.initiateContractChat(memberId, contractId);
    } catch (e) {
      if (e.message === contractErrors.CONTRACT_NOT_FOUND) {
        throw new Error("Contract not found");
      }
      if (e.message === contractErrors.UNAUTHORIZED) {
        throw new Error(
          "Unauthorized: Contract does not belong to this member"
        );
      }
      throw new Error(e);
    }
  }),
  releasePayout: requireMember(async (parent, args, ctx, info) => {
    try {
      const { contractId } = args;
      return await contractService.releasePayout(contractId);
    } catch (e) {
      if (e.message === contractErrors.CONTRACT_NOT_FOUND) {
        throw new Error("Contract not found");
      }
      if (e.message === contractErrors.NO_PENDING_PAYOUT) {
        throw new Error("No pending payout for this contract");
      }
      if (e.message === contractErrors.INVALID_PAYOUT_AMOUNT) {
        throw new UserInputError("Nothing payable on this contract");
      }
      if (e.message === contractErrors.MEMBER_STRIPE_NOT_CONNECTED) {
        throw new Error("Member is not connected to Stripe");
      }
      if (e.message === contractErrors.MEMBER_INACTIVE) {
        throw new UserInputError("Restorer account is currently inactive");
      }
      if (e.message === contractErrors.ACCOUNT_SUSPENDED) {
        throw new ForbiddenError("Account has been suspended");
      }
      if (
        e.message === contractErrors.PAYOUT_SETTLEMENT_FAILED ||
        e.message === contractErrors.LEDGER_CONCURRENT_MODIFICATION
      ) {
        // Already human-actionable (carries transfer id + recovery instruction)
        throw new Error(e.message);
      }
      throw new Error(e);
    }
  }),
  cancelContract: requireAuth(async (parent, args, ctx, info) => {
    try {
      const { contractId, reason } = args;
      return await contractService.cancelContract(contractId, reason, ctx, publish);
    } catch (e) {
      if (e.message === contractErrors.CONTRACT_NOT_FOUND) {
        throw new UserInputError("Contract not found");
      }
      if (e.message === contractErrors.ALREADY_CANCELED) {
        throw new UserInputError("Contract is already canceled or completed");
      }
      if (e.message === contractErrors.CANCEL_NOT_ALLOWED) {
        throw new UserInputError("Contract cannot be canceled at this stage");
      }
      if (e.message === contractErrors.INVALID_TRANSITION) {
        throw new UserInputError(e.message);
      }
      if (e.message === contractErrors.UNAUTHORIZED) {
        throw new Error("Unauthorized");
      }
      throw new Error(e.message || e);
    }
  }),
  startWork: requireMember(async (parent, args, ctx, info) => {
    try {
      const { contractId } = args;
      return await contractService.startWork(contractId, ctx.dbUser?._id);
    } catch (e) {
      if (e.message === contractErrors.CONTRACT_NOT_FOUND) {
        throw new Error("Contract not found");
      }
      if (e.message === contractErrors.UNAUTHORIZED) {
        throw new Error(
          "Unauthorized: Contract does not belong to this member"
        );
      }
      if (
        e.message === contractErrors.UNBOXING_PHOTOS_REQUIRED ||
        e.message === contractErrors.BAD_TRANSITION
      ) {
        throw new UserInputError(e.message);
      }
      throw new Error(e);
    }
  }),
  markWorkComplete: requireMember(async (parent, args, ctx, info) => {
    try {
      const { contractId } = args;
      return await contractService.markWorkComplete(contractId, ctx.dbUser?._id, publish);
    } catch (e) {
      if (e.message === contractErrors.CONTRACT_NOT_FOUND) {
        throw new Error("Contract not found");
      }
      if (e.message === contractErrors.UNAUTHORIZED) {
        throw new Error(
          "Unauthorized: Contract does not belong to this member"
        );
      }
      if (
        e.message === contractErrors.BAD_TRANSITION ||
        e.message === contractErrors.PENDING_CHANGE_ORDER_BLOCKS_COMPLETION
      ) {
        throw new UserInputError(e.message);
      }
      throw new Error(e);
    }
  }),
  markReturnShipped: requireMemberWindDown((args, ctx) =>
    contractService.canMemberWindDownContract(
      args.contractId,
      ctx.dbUser?._id,
      "markReturnShipped"
    )
  )(async (parent, args, ctx, info) => {
    try {
      const { contractId } = args;
      return await contractService.markReturnShipped(contractId, ctx.dbUser?._id);
    } catch (e) {
      if (e.message === contractErrors.CONTRACT_NOT_FOUND) {
        throw new Error("Contract not found");
      }
      if (e.message === contractErrors.UNAUTHORIZED) {
        throw new Error(
          "Unauthorized: Contract does not belong to this member"
        );
      }
      if (
        e.message === contractErrors.BAD_TRANSITION ||
        e.message === contractErrors.OUTBOUND_LABEL_NOT_READY ||
        e.message === contractErrors.MISSING_SHIPPING_ADDRESS
      ) {
        throw new UserInputError(
          e.message === contractErrors.OUTBOUND_LABEL_NOT_READY
            ? "Return label is not ready yet — retry label generation first"
            : e.message
        );
      }
      throw new Error(e);
    }
  }),
  retryOutboundLabel: requireAuthWindDown((args, ctx) =>
    ctx?.role === ROLES.MEMBER &&
    contractService.canMemberWindDownContract(
      args.contractId,
      ctx.dbUser?._id,
      "retryOutboundLabel"
    )
  )(async (parent, args, ctx, info) => {
    try {
      return await contractService.retryOutboundLabel(args.contractId, ctx);
    } catch (e) {
      if (e.message === contractErrors.CONTRACT_NOT_FOUND) {
        throw new UserInputError("Contract not found");
      }
      if (e.message === contractErrors.UNAUTHORIZED) {
        throw new ForbiddenError(
          "Unauthorized: Contract does not belong to this member"
        );
      }
      if (
        e.message === contractErrors.OUTBOUND_LABEL_NOT_READY ||
        e.message === contractErrors.OUTBOUND_LABEL_IN_PROGRESS ||
        e.message === contractErrors.MISSING_SHIPPING_ADDRESS
      ) {
        throw new UserInputError(e.message);
      }
      throw new Error(e.message || e);
    }
  }),
  updateContractReturnAddress: requireAdmin(async (parent, args, ctx, info) => {
    try {
      const adminActor = `admin:${ctx.userId || "unknown"}`;
      return await contractService.updateReturnShipTo(
        args.contractId,
        args.data,
        adminActor
      );
    } catch (e) {
      if (e.message === contractErrors.CONTRACT_NOT_FOUND) {
        throw new UserInputError("Contract not found");
      }
      if (
        e.message === contractErrors.RETURN_ADDRESS_LOCKED ||
        e.message === contractErrors.INVALID_RETURN_ADDRESS
      ) {
        throw new UserInputError(e.message);
      }
      throw new Error(e.message || e);
    }
  }),
  uploadReturnPackagingPhotos: requireMemberWindDown((args, ctx) =>
    contractService.canMemberWindDownContract(
      args.contractId,
      ctx.dbUser?._id,
      "uploadReturnPackagingPhotos"
    )
  )(async (parent, args, ctx, info) => {
    try {
      const { contractId, keys } = args;
      return await contractService.uploadReturnPackagingPhotos(
        contractId,
        ctx.dbUser?._id,
        keys || []
      );
    } catch (e) {
      if (e.message === contractErrors.CONTRACT_NOT_FOUND) {
        throw new Error("Contract not found");
      }
      if (e.message === contractErrors.UNAUTHORIZED) {
        throw new Error(
          "Unauthorized: Contract does not belong to this member"
        );
      }
      if (e.message === contractErrors.BAD_TRANSITION) {
        throw new UserInputError(e.message);
      }
      throw new Error(e);
    }
  }),
  uploadUnboxingPhotos: requireMember(async (parent, args, ctx, info) => {
    try {
      const { contractId, keys } = args;
      return await contractService.uploadUnboxingPhotos(
        contractId,
        ctx.dbUser?._id,
        keys || []
      );
    } catch (e) {
      if (e.message === contractErrors.CONTRACT_NOT_FOUND) {
        throw new Error("Contract not found");
      }
      if (e.message === contractErrors.UNAUTHORIZED) {
        throw new Error(
          "Unauthorized: Contract does not belong to this member"
        );
      }
      if (e.message === contractErrors.BAD_TRANSITION) {
        throw new UserInputError(e.message);
      }
      throw new Error(e);
    }
  }),
  uploadPackagingPhotos: requireClient(async (parent, args, ctx, info) => {
    try {
      const { contractId, keys } = args;
      return await contractService.uploadPackagingPhotos(
        contractId,
        ctx.dbUser?._id,
        keys || []
      );
    } catch (e) {
      if (e.message === contractErrors.CONTRACT_NOT_FOUND) {
        throw new Error("Contract not found");
      }
      if (e.message === contractErrors.UNAUTHORIZED) {
        throw new Error(
          "Unauthorized: Contract does not belong to this client"
        );
      }
      if (e.message === contractErrors.BAD_TRANSITION) {
        throw new UserInputError(e.message);
      }
      throw new Error(e);
    }
  }),
  flagContract: requireAuth(async (parent, args, ctx, info) => {
    try {
      const { contractId, reason } = args;
      // Freezing a payout demands an accountability trail — blank reasons
      // are rejected here (resolvers validate input per AGENTS.md).
      if (!reason || !reason.trim()) {
        throw new UserInputError("A reason is required to flag a contract");
      }
      return await contractService.flagContract(
        contractId,
        ctx.dbUser?._id,
        reason.trim(),
        publish
      );
    } catch (e) {
      if (e.message === contractErrors.CONTRACT_NOT_FOUND) {
        throw new UserInputError("Contract not found");
      }
      if (e.message === contractErrors.BAD_TRANSITION) {
        throw new UserInputError("Contract cannot be flagged at this stage");
      }
      throw new Error(e.message || e);
    }
  }),
  confirmReceipt: requireClient(async (parent, args, ctx, info) => {
    try {
      const { contractId } = args;
      return await contractService.confirmReceipt(contractId, ctx.dbUser?._id);
    } catch (e) {
      if (e.message === contractErrors.CONTRACT_NOT_FOUND) {
        throw new Error("Contract not found");
      }
      if (e.message === contractErrors.UNAUTHORIZED) {
        throw new Error(
          "Unauthorized: Contract does not belong to this client"
        );
      }
      if (e.message === contractErrors.BAD_TRANSITION) {
        throw new UserInputError("Contract is not ready for acceptance");
      }
      if (e.message === contractErrors.NO_PENDING_PAYOUT) {
        throw new Error("No pending payout for this contract");
      }
      if (e.message === contractErrors.MEMBER_STRIPE_NOT_CONNECTED) {
        throw new Error("Member is not connected to Stripe");
      }
      if (e.message === contractErrors.MEMBER_INACTIVE) {
        throw new UserInputError("Restorer account is currently inactive");
      }
      if (e.message === contractErrors.ACCOUNT_SUSPENDED) {
        throw new ForbiddenError("Account has been suspended");
      }
      throw new Error(e);
    }
  }),
  resolveDisputeForUser: requireAdmin(async (parent, args, ctx) => {
    try {
      const adminActor = `admin:${ctx.userId}`;
      return await contractService.resolveDisputeForUser(args.contractId, {
        banMember: args.banMember,
        banUser: args.banUser,
        reason: args.reason,
        adminActor,
        publish,
      });
    } catch (e) {
      if (e.message === contractErrors.CONTRACT_NOT_FOUND) {
        throw new UserInputError("Contract not found");
      }
      if (e.message === contractErrors.DISPUTE_NOT_OPEN) {
        throw new UserInputError("Contract is not under manual review");
      }
      throw new Error(e.message || e);
    }
  }),
  resolveDisputeForMember: requireAdmin(async (parent, args, ctx) => {
    try {
      const adminActor = `admin:${ctx.userId}`;
      return await contractService.resolveDisputeForMember(args.contractId, {
        banUser: args.banUser,
        banMember: args.banMember,
        reason: args.reason,
        adminActor,
        publish,
      });
    } catch (e) {
      if (e.message === contractErrors.CONTRACT_NOT_FOUND) {
        throw new UserInputError("Contract not found");
      }
      if (e.message === contractErrors.DISPUTE_NOT_OPEN) {
        throw new UserInputError("Contract is not under manual review");
      }
      if (e.message === contractErrors.MEMBER_STRIPE_NOT_CONNECTED) {
        throw new Error("Member has not connected Stripe");
      }
      if (e.message === contractErrors.INVALID_PAYOUT_AMOUNT) {
        throw new UserInputError("Nothing payable on this contract");
      }
      if (
        e.message === contractErrors.PAYOUT_SETTLEMENT_FAILED ||
        e.message === contractErrors.LEDGER_CONCURRENT_MODIFICATION
      ) {
        throw new Error(e.message);
      }
      throw new Error(e.message || e);
    }
  }),
  resolveDisputeInconclusive: requireAdmin(async (parent, args, ctx) => {
    try {
      const adminActor = `admin:${ctx.userId}`;
      return await contractService.resolveDisputeInconclusive(args.contractId, {
        refundCents: args.refundCents,
        payoutCents: args.payoutCents,
        banBoth: args.banBoth,
        banUser: args.banUser,
        banMember: args.banMember,
        reason: args.reason,
        adminActor,
        publish,
      });
    } catch (e) {
      if (e.message === contractErrors.CONTRACT_NOT_FOUND) {
        throw new UserInputError("Contract not found");
      }
      if (e.message === contractErrors.DISPUTE_NOT_OPEN) {
        throw new UserInputError("Contract is not under manual review");
      }
      if (e.message === contractErrors.INVALID_SPLIT_AMOUNT) {
        throw new UserInputError("Invalid split amounts: total exceeds captured amount or negative");
      }
      if (e.message === contractErrors.MEMBER_STRIPE_NOT_CONNECTED) {
        throw new Error("Member has not connected Stripe");
      }
      if (
        e.message === contractErrors.PAYOUT_SETTLEMENT_FAILED ||
        e.message === contractErrors.LEDGER_CONCURRENT_MODIFICATION
      ) {
        throw new Error(e.message);
      }
      throw new Error(e.message || e);
    }
  }),
  chargeMemberDebt: requireAdmin(async (parent, args, ctx) => {
    try {
      const adminActor = `admin:${ctx.userId}`;
      return await contractService.chargeMemberDebt({
        memberId: args.memberId,
        contractId: args.contractId,
        type: args.type,
        amountCents: args.amountCents,
        reason: args.reason,
        adminActor,
      });
    } catch (e) {
      throw new UserInputError(e.message || e);
    }
  }),
  writeOffMemberDebt: requireAdmin(async (parent, args, ctx) => {
    try {
      const adminActor = `admin:${ctx.userId}`;
      return await contractService.writeOffMemberDebt(args.entryId, {
        reason: args.reason,
        adminActor,
      });
    } catch (e) {
      throw new UserInputError(e.message || e);
    }
  }),
  dismissDispute: requireAdmin(async (parent, args, ctx) => {
    try {
      const adminActor = `admin:${ctx.userId}`;
      return await contractService.dismissDispute(args.contractId, {
        resumeStatus: args.resumeStatus,
        banUser: args.banUser,
        banMember: args.banMember,
        reason: args.reason,
        adminActor,
        publish,
      });
    } catch (e) {
      if (e.message === contractErrors.CONTRACT_NOT_FOUND) {
        throw new UserInputError("Contract not found");
      }
      if (e.message === contractErrors.DISPUTE_NOT_OPEN) {
        throw new UserInputError("Contract is not under manual review");
      }
      if (e.message === contractErrors.RESUME_STATUS_UNKNOWN) {
        throw new UserInputError("No restorable status known — pick where the contract resumes");
      }
      throw new Error(e.message || e);
    }
  }),
  approveReturnForRefund: requireAdmin(async (parent, args, ctx) => {
    try {
      const adminActor = `admin:${ctx.userId}`;
      return await contractService.approveReturnForRefund(args.contractId, {
        refundCents: args.refundCents,
        payoutCents: args.payoutCents,
        banUser: args.banUser,
        banMember: args.banMember,
        reason: args.reason,
        adminActor,
        publish,
      });
    } catch (e) {
      if (e.message === contractErrors.CONTRACT_NOT_FOUND) {
        throw new UserInputError("Contract not found");
      }
      if (e.message === contractErrors.DISPUTE_NOT_OPEN) {
        throw new UserInputError("Contract is not under manual review");
      }
      if (e.message === contractErrors.INVALID_SPLIT_AMOUNT) {
        throw new UserInputError(
          "Invalid split amounts: total exceeds captured amount or negative"
        );
      }
      if (e.message === contractErrors.MEMBER_STRIPE_NOT_CONNECTED) {
        throw new Error("Member has not connected Stripe");
      }
      throw new Error(e.message || e);
    }
  }),
  completeReturnForRefund: requireAdmin(async (parent, args, ctx) => {
    try {
      const adminActor = `admin:${ctx.userId}`;
      return await contractService.completeReturnForRefund(args.contractId, {
        adminActor,
        publish,
      });
    } catch (e) {
      if (e.message === contractErrors.CONTRACT_NOT_FOUND) {
        throw new UserInputError("Contract not found");
      }
      if (e.message === contractErrors.RETURN_NOT_AWAITING) {
        throw new UserInputError("Contract is not awaiting return for refund");
      }
      if (e.message === contractErrors.INVALID_SPLIT_AMOUNT) {
        throw new UserInputError(
          "Invalid split amounts: total exceeds captured amount or negative"
        );
      }
      if (e.message === contractErrors.MEMBER_STRIPE_NOT_CONNECTED) {
        throw new Error("Member has not connected Stripe");
      }
      if (
        e.message === contractErrors.PAYOUT_SETTLEMENT_FAILED ||
        e.message === contractErrors.LEDGER_CONCURRENT_MODIFICATION
      ) {
        throw new Error(e.message);
      }
      throw new Error(e.message || e);
    }
  }),
  setMemberDebtCapOverride: requireAdmin(async (parent, args, ctx) => {
    try {
      return await contractService.setMemberDebtCapOverride(
        args.memberId,
        args.capCents
      );
    } catch (e) {
      if (e.message === contractErrors.MEMBER_NOT_FOUND) {
        throw new UserInputError("Member not found");
      }
      if (e.message === ledgerErrors.INVALID_AMOUNT) {
        throw new UserInputError("Invalid debt cap amount");
      }
      throw new Error(e.message || e);
    }
  }),
  // Lifts a suspension applied by banAccount (or a legacy dispute ban).
  // Idempotent: unbanning an active account is a successful no-op.
  adminUnbanAccount: requireAdmin(async (parent, args, ctx) => {
    try {
      if (!/^[a-f\d]{24}$/i.test(String(args.partyId))) {
        throw new UserInputError("Invalid account id");
      }
      await moderationService.unbanAccount({
        partyId: args.partyId,
        partyRole: args.partyRole,
        adminActor: `admin:${ctx.userId}`,
        internalReason: args.reason,
      });
      return true;
    } catch (e) {
      if (e instanceof UserInputError) throw e;
      if (e.message === moderationErrors.ACCOUNT_NOT_FOUND) {
        throw new UserInputError("Account not found");
      }
      if (e.message === moderationErrors.INVALID_PARTY_ROLE) {
        throw new UserInputError("partyRole must be 'member' or 'client'");
      }
      throw new Error(e.message || e);
    }
  }),
  proposeChangeOrder: requireMember(async (parent, args, ctx) => {
    try {
      return await contractService.proposeChangeOrder(
        ctx.dbUser._id,
        args.input,
        publish
      );
    } catch (e) {
      if (e.message === contractErrors.CONTRACT_NOT_FOUND) {
        throw new UserInputError("Contract not found");
      }
      if (e.message === contractErrors.UNAUTHORIZED) {
        throw new ForbiddenError("Unauthorized: Contract does not belong to this member");
      }
      if (e.message === contractErrors.MEMBER_NOT_FOUND) {
        throw new UserInputError("Member not found");
      }
      if (e.message === contractErrors.MEMBER_INACTIVE) {
        throw new UserInputError("Restorer account is currently inactive");
      }
      if (e.message === contractErrors.MEMBER_STRIPE_NOT_CONNECTED) {
        throw new UserInputError("Member is not connected to Stripe");
      }
      if (
        e.message === contractErrors.CHANGE_ORDER_INVALID_STATE ||
        e.message === contractErrors.CHANGE_ORDER_ALREADY_PENDING ||
        e.message === contractErrors.CHANGE_ORDER_TOO_SMALL ||
        e.message === contractErrors.CHANGE_ORDER_DETAILS_REQUIRED ||
        e.message === contractErrors.CHANGE_ORDER_UNBOXING_REQUIRED
      ) {
        throw new UserInputError(e.message);
      }
      throw new Error(e.message || e);
    }
  }),
  declineChangeOrder: requireClient(async (parent, args, ctx) => {
    try {
      return await contractService.declineChangeOrder(
        args.contractId,
        args.changeOrderId,
        ctx.dbUser._id,
        args.reason,
        publish
      );
    } catch (e) {
      if (e.message === contractErrors.CONTRACT_NOT_FOUND) {
        throw new UserInputError("Contract not found");
      }
      if (e.message === contractErrors.UNAUTHORIZED) {
        throw new ForbiddenError("Unauthorized: Contract does not belong to this client");
      }
      if (
        e.message === contractErrors.CHANGE_ORDER_NOT_FOUND ||
        e.message === contractErrors.CHANGE_ORDER_ALREADY_SETTLED
      ) {
        throw new UserInputError(e.message);
      }
      throw new Error(e.message || e);
    }
  }),
  cancelChangeOrder: requireMember(async (parent, args, ctx) => {
    try {
      return await contractService.cancelChangeOrder(
        args.contractId,
        args.changeOrderId,
        ctx.dbUser._id,
        publish
      );
    } catch (e) {
      if (e.message === contractErrors.CONTRACT_NOT_FOUND) {
        throw new UserInputError("Contract not found");
      }
      if (e.message === contractErrors.UNAUTHORIZED) {
        throw new ForbiddenError("Unauthorized: Contract does not belong to this member");
      }
      if (
        e.message === contractErrors.CHANGE_ORDER_NOT_FOUND ||
        e.message === contractErrors.CHANGE_ORDER_ALREADY_SETTLED
      ) {
        throw new UserInputError(e.message);
      }
      throw new Error(e.message || e);
    }
  }),
  accessInboundLabel: requireClient(async (parent, args, ctx) => {
    try {
      return await contractService.accessInboundLabel(args.contractId, ctx);
    } catch (e) {
      if (e.message === contractErrors.CONTRACT_NOT_FOUND) {
        throw new UserInputError("Contract not found");
      }
      if (e.message === contractErrors.INBOUND_LABEL_UNAVAILABLE) {
        throw new UserInputError("Inbound shipping label is unavailable");
      }
      throw new Error(e.message || e);
    }
  }),
};

const toIsoOrNull = (val) => (val ? new Date(val).toISOString() : null);

const ChangeOrder = {
  id: (co) => co?._id?.toString() || co?.id || "",
  evidencePhotos: (co) => co?.evidencePhotos || [],
  stripeRefundIds: (co) => co?.stripeRefundIds || [],
  messageId: (co) => (co?.messageId ? co.messageId.toString() : null),
  proposedBy: (co) => (co?.proposedBy ? co.proposedBy.toString() : null),
  proposedAt: (co) => toIsoOrNull(co?.proposedAt),
  expiresAt: (co) => toIsoOrNull(co?.expiresAt),
  respondedAt: (co) => toIsoOrNull(co?.respondedAt),
};

const Contract = {
  // Full audit trail is admin-only; parties get the redacted view.
  timeline(parent, args, ctx) {
    if (ctx?.role === "admin") return parent?.timeline || [];
    return sanitizeTimelineForDisplay(parent?.timeline);
  },
  hasInboundLabel(parent) {
    return Boolean(
      parent?.inboundLabelUrl ||
        parent?.inboundTransactionId ||
        parent?.inboundShipmentId
    );
  },
  async inboundLabelUrl(parent, args, ctx) {
    if (!parent?.inboundLabelUrl) return null;
    if (ctx?.role === "admin") {
      return parent.inboundLabelUrl;
    }
    const isOwningClient =
      ctx?.role === "client" &&
      ctx?.dbUser?._id != null &&
      parent?.clientId != null &&
      String(ctx.dbUser._id) === String(parent.clientId);
    if (!isOwningClient) {
      return null;
    }
    const redactedStatuses = [
      contractStatus.canceled,
      contractStatus.underManualReview,
      contractStatus.awaitingReturnForRefund,
    ];
    if (redactedStatuses.includes(parent.status)) {
      return null;
    }
    const [member, client] = await Promise.all([
      parent.memberId ? contractService.getContractMember(parent.memberId) : null,
      parent.clientId ? contractService.getContractClient(parent.clientId) : null,
    ]);
    const isBanned = (doc) =>
      Boolean(doc && (doc.isActive === false || doc.suspendedAt || doc.deletedAt));
    if (isBanned(member) || isBanned(client)) {
      return null;
    }
    return parent.inboundLabelUrl;
  },
  inboundLabelAccessedAt(parent, args, ctx) {
    if (ctx?.role !== "admin") return null;
    return toIsoOrNull(parent?.inboundLabelAccessedAt);
  },
  inboundLabelAccessCount(parent, args, ctx) {
    if (ctx?.role !== "admin") return null;
    return parent?.inboundLabelAccessCount ?? 0;
  },
  canceledLabelAlert(parent, args, ctx) {
    if (ctx?.role !== "admin") return null;
    return Boolean(parent?.canceledLabelAlert);
  },
  canceledLabelScannedAt(parent, args, ctx) {
    if (ctx?.role !== "admin") return null;
    return toIsoOrNull(parent?.canceledLabelScannedAt);
  },
  changeOrders(parent) {
    return parent?.changeOrders || [];
  },
  supplementalServiceTotal(parent) {
    return parent?.supplementalServiceTotal ?? 0;
  },
  baseCapturedCents(parent) {
    return parent?.baseCapturedCents ?? null;
  },
  baseRefundedCents(parent) {
    return parent?.baseRefundedCents ?? 0;
  },
  // Platform P&L (margins, Stripe fees, payout math) is admin-only data —
  // parties on a contract must never see what the platform earns.
  pnl(parent, args, ctx) {
    if (ctx?.role !== "admin") return null;
    return contractService.computeContractPnL(parent);
  },
  // Return destination override contains client street address, phone, and
  // email — redact from counterparty members just like Contract.client.
  returnShipTo(parent, args, ctx) {
    if (!parent?.returnShipTo) return null;
    const isAdmin = ctx?.role === "admin";
    const isOwningClient =
      ctx?.role === "client" &&
      Boolean(ctx?.dbUser?._id && parent?.clientId) &&
      String(ctx.dbUser._id) === String(parent.clientId);
    if (isAdmin || isOwningClient) {
      return parent.returnShipTo;
    }
    return null;
  },
  // Pending return-for-refund ruling contains admin memos & ban flags — admin-only.
  pendingResolution(parent, args, ctx) {
    if (ctx?.role !== "admin") return null;
    const pr = parent?.pendingResolution;
    if (!pr) return null;
    return {
      refundCents: pr.refundCents ?? null,
      payoutCents: pr.payoutCents ?? null,
      banUser: pr.banUser ?? null,
      banMember: pr.banMember ?? null,
      reason: pr.reason ?? null,
      approvedBy: pr.approvedBy ?? null,
      approvedAt: pr.approvedAt ? new Date(pr.approvedAt).toISOString() : null,
      returnDeliveredAt: pr.returnDeliveredAt
        ? new Date(pr.returnDeliveredAt).toISOString()
        : null,
    };
  },
  async member(parent, args, ctx, info) {
    try {
      const member = await contractService.getContractMember(parent.memberId);
      if (!member) return null;

      const isAdmin = ctx?.role === "admin";
      const isSameId = (a, b) => Boolean(a && b && String(a) === String(b));

      const isSelf =
        ctx?.role === "member" &&
        isSameId(ctx?.dbUser?._id, parent.memberId);

      if (isAdmin || isSelf) {
        return member;
      }

      const isClientParty =
        ctx?.role === "client" &&
        isSameId(ctx?.dbUser?._id, parent.clientId);

      if (!isClientParty) {
        throw new ForbiddenError("Not authorized to view contract member details");
      }

      // Counterparty client viewing member: strip member sensitive PII
      const memberObj = member.toObject ? member.toObject() : { ...member };
      return {
        ...memberObj,
        addressLineOne: null,
        addressLineTwo: null,
        city: null,
        zipcode: null,
        phoneNumber: null,
        stripeCustomerId: null,
        stripeConnectAccountId: null,
        email: null,
      };
    } catch (e) {
      if (e instanceof ForbiddenError) {
        throw e;
      }
      throw new Error(e);
    }
  },
  async client(parent, args, ctx, info) {
    try {
      const client = await contractService.getContractClient(parent.clientId);
      if (!client) return null;

      const isAdmin = ctx?.role === "admin";
      const isSameId = (a, b) => Boolean(a && b && String(a) === String(b));

      const isSelf =
        ctx?.role === "client" &&
        isSameId(ctx?.dbUser?._id, parent.clientId);

      if (isAdmin || isSelf) {
        return client;
      }

      const isMemberParty =
        ctx?.role === "member" &&
        isSameId(ctx?.dbUser?._id, parent.memberId);

      if (!isMemberParty) {
        throw new ForbiddenError("Not authorized to view contract client details");
      }

      // Counterparty member viewing client: strip client private address, phone, and firebaseId
      const clientObj = client.toObject ? client.toObject() : { ...client };
      return {
        ...clientObj,
        addressLineOne: null,
        addressLineTwo: null,
        city: null,
        state: null,
        country: null,
        zipcode: null,
        phoneNumber: null,
        firebaseId: null,
      };
    } catch (e) {
      if (e instanceof ForbiddenError) {
        throw e;
      }
      throw new Error(e);
    }
  },
};

export default { Query, Contract, ChangeOrder, Mutation };
