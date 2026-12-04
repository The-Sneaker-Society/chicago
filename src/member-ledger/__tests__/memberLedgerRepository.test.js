jest.mock("../../models/MemberLedgerEntry.model", () => ({
  __esModule: true,
  default: { findOneAndUpdate: jest.fn(), findByIdAndUpdate: jest.fn() },
}));

import Model from "../../models/MemberLedgerEntry.model";
import { memberLedgerRepository } from "../member-ledger.repository.js";
import { ledgerEntryStatus, ledgerErrors } from "../member-ledger.constants.js";

describe("memberLedgerRepository conditional writes only touch OUTSTANDING entries", () => {
  beforeEach(() => {
    jest.clearAllMocks();
    Model.findOneAndUpdate.mockResolvedValue({ _id: "e1" });
  });

  test("ENTRY_NOT_OUTSTANDING error code exists", () => {
    expect(ledgerErrors.ENTRY_NOT_OUTSTANDING).toBe("ENTRY_NOT_OUTSTANDING");
  });

  test("settleIfExpected filters on status OUTSTANDING + expected settledCents", async () => {
    await memberLedgerRepository.settleIfExpected("e1", 100, 500);
    expect(Model.findOneAndUpdate).toHaveBeenCalledWith(
      { _id: "e1", status: ledgerEntryStatus.outstanding, settledCents: 100 },
      { settledCents: 500, status: ledgerEntryStatus.settled },
      { new: true }
    );
  });

  test("partialIfExpected filters on status OUTSTANDING + expected settledCents", async () => {
    await memberLedgerRepository.partialIfExpected("e1", 0, 200);
    expect(Model.findOneAndUpdate).toHaveBeenCalledWith(
      { _id: "e1", status: "OUTSTANDING", settledCents: 0 },
      { settledCents: 200, status: ledgerEntryStatus.outstanding },
      { new: true }
    );
  });

  test("writeOff is a conditional findOneAndUpdate guarded by OUTSTANDING", async () => {
    await memberLedgerRepository.writeOff("e1");
    expect(Model.findOneAndUpdate).toHaveBeenCalledWith(
      { _id: "e1", status: "OUTSTANDING" },
      { status: ledgerEntryStatus.writtenOff },
      { new: true, runValidators: true }
    );
    expect(Model.findByIdAndUpdate).not.toHaveBeenCalled();
  });

  test("writeOff returns null when the entry is no longer outstanding", async () => {
    Model.findOneAndUpdate.mockResolvedValue(null);
    await expect(memberLedgerRepository.writeOff("e1")).resolves.toBeNull();
  });
});
