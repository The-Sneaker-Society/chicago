import mongoose from "mongoose";

const MemberSchema = new mongoose.Schema(
  {
    email: {
      type: String,
      required: true,
      unique: true,
    },
    clerkId: {
      type: String,
      required: true,
      unique: true,
    },
    contractsDisabled: {
      type: Boolean,
      required: true,
      default: false,
    },
    businessName: {
      type: String,
    },
    firstName: {
      type: String,
    },
    lastName: {
      type: String,
    },
    isActive: {
      type: Boolean,
      required: true,
    },
    phoneNumber: {
      type: String,
    },
    addressLineOne: {
      type: String,
    },
    addressLineTwo: {
      type: String,
    },
    city: {
      type: String,
    },
    country: {
      type: String,
      default: "US",
    },
    zipcode: {
      type: String,
    },
    state: {
      type: String,
    },
    clients: [
      {
        type: mongoose.Schema.Types.ObjectId,
        ref: "Users",
      },
    ],
    contracts: [
      {
        type: mongoose.Schema.Types.ObjectId,
        ref: "Contracts",
      },
    ],
    stripeCustomerId: {
      type: String,
      default: null,
    },
    subscriptionStatus: {
      type: String,
      enum: ["inactive", "pending", "active", "past_due", "canceled"],
      default: "inactive",
    },
    stripeConnectAccountId: {
      type: String,
      default: "",
    },
    isNewUser: {
      type: Boolean,
      default: true,
    },
    deletedAt: {
      type: Date,
      default: null,
    },
    debtCapOverrideCents: {
      type: Number,
      default: null,
    },
    banReason: {
      type: String,
      default: null,
    },
    suspendedAt: {
      type: Date,
      default: null,
    },
    bannedBy: {
      type: String,
      default: null,
    },
    moderationHistory: [
      {
        action: { type: String },
        at: { type: Date },
        by: { type: String },
        internalReason: { type: String },
        publicReason: { type: String },
      },
    ],
    following: [
      {
        type: mongoose.Schema.Types.ObjectId,
        ref: "Member",
      },
    ],
    followers: [
      {
        type: mongoose.Schema.Types.ObjectId,
        ref: "Member",
      },
    ],
    serviceMenu: {
      type: [
        {
          id: {
            type: String,
            default: () => new mongoose.Types.ObjectId().toString(),
          },
          name: { type: String, required: true, maxlength: 60 },
          price: { type: Number, required: true, min: 1, max: 500 },
          description: { type: String, maxlength: 200 },
          isActive: { type: Boolean, default: true },
          sortOrder: { type: Number, default: 0 },
        },
      ],
      default: [],
    },
  },
  {
    collection: "members",
    timestamps: true,
  }
);

module.exports = mongoose.model("Member", MemberSchema);
