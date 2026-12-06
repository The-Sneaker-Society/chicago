import { UserInputError } from "apollo-server-core";

import { chatService } from "../../chat/chat.service.js";
import { chatErrors } from "../../chat/chat.constants.js";
import { contractErrors } from "../../contracts/contract.constants.js";
import { requireAdmin, requireAuth, requireMember } from "../../auth/guards.js";

import pubsub from "../../pubsub";

const publish = (trigger, payload) => pubsub.publish(trigger, payload);

const Query = {
  // Global transcript dump — admin-only pending delete decision (plan.md Wave 3)
  messages: requireAdmin(async (parent, args, ctx, info) => {
    try {
      return await chatService.getMessages();
    } catch (e) {
      throw e;
    }
  }),
  getChatById: requireAuth(async (parent, args, ctx, info) => {
    try {
      const { chatId } = args;
      return await chatService.getChatById(chatId, ctx.dbUser?._id);
    } catch (e) {
      if (e.message === chatErrors.CHAT_NOT_FOUND) {
        throw new UserInputError(" Chat does not exist");
      }
      throw e;
    }
  }),
};

const Mutation = {
  createChat: requireMember(async (parent, args, ctx, info) => {
    try {
      const { _id } = ctx.dbUser;
      await chatService.createChat(_id, args.data);
      return true;
    } catch (e) {
      throw e;
    }
  }),
  createMessage: requireAuth(async (parent, args, ctx, info) => {
    try {
      return await chatService.createMessage(
        { dbId: ctx.dbUser?._id, role: ctx.role },
        args.data,
        publish
      );
    } catch (e) {
      if (e.message === chatErrors.CHAT_NOT_FOUND) {
        throw new UserInputError(" Chat does not exist");
      }
      if (e.message === chatErrors.CHAT_CLOSED) {
        throw new UserInputError("This order has been canceled and its chat is closed");
      }
      throw e;
    }
  }),
  proposePriceInChat: requireMember(async (parent, args, ctx, info) => {
    try {
      const { contractId, price } = args;
      const memberId = ctx.dbUser._id;

      const stripeConnectAccountId = ctx.dbUser?.stripeConnectAccountId;
      if (!stripeConnectAccountId) {
        throw new Error("Stripe account not connected");
      }

      return await chatService.proposePriceInChat(
        memberId,
        stripeConnectAccountId,
        contractId,
        price,
        publish
      );
    } catch (e) {
      if (e.message === "CONTRACT_NOT_FOUND") {
        throw new Error("Contract not found");
      }
      if (e.message === "UNAUTHORIZED_CONTRACT") {
        throw new Error("Unauthorized: Contract does not belong to this member");
      }
      if (e.message === "NO_CHAT_FOR_CONTRACT") {
        throw new Error("No chat exists for this contract");
      }
      if (e.message === contractErrors.INVALID_TRANSITION) {
        throw new UserInputError("Cannot propose price on a closed contract");
      }
      throw new Error(e);
    }
  }),
};

const Chat = {
  async messages(parent, args, ctx, info) {
    try {
      const { id: chatId } = parent;
      return await chatService.getMessagesForChat(chatId, ctx.dbUser?._id);
    } catch (error) {
      console.error("Error fetching messages:", error);
      throw error;
    }
  },
  async user(parent, args, ctx, info) {
    try {
      return await chatService.getUserForChat(parent.userId);
    } catch (e) {
      throw new Error(e);
    }
  },

  async member(parent, args, ctx, info) {
    try {
      return await chatService.getMemberForChat(parent.memberId);
    } catch (e) {
      throw new Error(e);
    }
  },
  async contract(parent, args, ctx, info) {
    try {
      // Scoped: a chat's contract is visible to its participants or an admin.
      // NOT_FOUND-not-FORBIDDEN for everyone else (matches createMessage).
      if (ctx?.role !== "admin") {
        const requesterId = ctx?.dbUser?._id?.toString();
        const isParticipant =
          requesterId &&
          (parent?.memberId?.toString() === requesterId ||
            parent?.userId?.toString() === requesterId);
        if (!isParticipant) {
          throw new Error("CONTRACT_NOT_FOUND");
        }
      }
      return await chatService.getChatContract(parent.contractId);
    } catch (e) {
      throw new Error(e);
    }
  },
};

// Subscriptions are long-lived, so authorization happens when the stream is
// opened: authenticated + not suspended (requireAuth) AND a participant of the
// chat. A chat that isn't yours is indistinguishable from one that doesn't exist.
const subscribeToChatTrigger = (trigger) =>
  requireAuth(async (parent, args, ctx) => {
    const chatId = args?.data?.chatId;
    if (!chatId) {
      throw new UserInputError("chatId is required");
    }
    try {
      await chatService.getChatById(chatId, ctx.dbUser?._id);
    } catch (e) {
      if (e.message === chatErrors.CHAT_NOT_FOUND) {
        throw new UserInputError(" Chat does not exist");
      }
      throw e;
    }
    return pubsub.asyncIterator([`${trigger} ${chatId}`]);
  });

const Subscription = {
  subscribeToChat: {
    subscribe: subscribeToChatTrigger("MESSAGE_CREATED"),
  },
  messageUpdated: {
    subscribe: subscribeToChatTrigger("MESSAGE_UPDATED"),
  },
};

export default { Query, Mutation, Chat, Subscription };
