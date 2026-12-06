import mongoose from "mongoose";

const UserSchema = new mongoose.Schema(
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
    members: [
      {
        type: mongoose.Schema.Types.ObjectId,
        ref: "Members",
      },
    ],
    contracts: [
      {
        type: mongoose.Schema.Types.ObjectId,
        ref: "Contracts",
      },
    ],
    userType: {
      type: String,
      default: "USER",
    },
    isNewUser: {
      type: Boolean,
      default: true,
    },
    deletedAt: {
      type: Date, // Use Date type to store the timestamp of deletion
      default: null, // Set to null for active members, or a date value for deleted members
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
  },
  {
    collection: "users",
    timestamps: true,
  }
);

module.exports = mongoose.model("user", UserSchema);
