import nodemailer from "nodemailer";
import path from "path";
import { sendEmail } from "../sendEmail.js";

jest.mock("nodemailer", () => ({ createTransport: jest.fn() }));

const TEMPLATE = path.resolve(__dirname, "../../emails/account_suspended.html");

describe("sendEmail hardening", () => {
  const saved = { ...process.env };
  let sendMail;
  let warnSpy;
  let logSpy;
  let errSpy;

  beforeEach(() => {
    jest.resetAllMocks();
    process.env = { ...saved };
    delete process.env.EMAIL_FROM;
    sendMail = jest.fn().mockResolvedValue({ response: "250 OK" });
    nodemailer.createTransport.mockReturnValue({ sendMail });
    warnSpy = jest.spyOn(console, "warn").mockImplementation(() => {});
    logSpy = jest.spyOn(console, "log").mockImplementation(() => {});
    errSpy = jest.spyOn(console, "error").mockImplementation(() => {});
  });
  afterEach(() => {
    process.env = saved;
    warnSpy.mockRestore();
    logSpy.mockRestore();
    errSpy.mockRestore();
  });

  test("skips with a warning (never throws) when EMAIL_USER / EMAIL_PASS are unset", async () => {
    delete process.env.EMAIL_USER;
    delete process.env.EMAIL_PASS;
    await expect(sendEmail("s", "a@b.com", {}, TEMPLATE)).resolves.toEqual({
      sent: false,
      skipped: true,
    });
    expect(warnSpy).toHaveBeenCalled();
    expect(nodemailer.createTransport).not.toHaveBeenCalled();

    process.env.EMAIL_USER = "u";
    await expect(sendEmail("s", "a@b.com", {}, TEMPLATE)).resolves.toEqual(
      expect.objectContaining({ skipped: true })
    );
  });

  test("renders the template, awaits sendMail, and defaults the from address", async () => {
    process.env.EMAIL_USER = "u";
    process.env.EMAIL_PASS = "p";

    const res = await sendEmail("Subject", "a@b.com", { firstName: "Mo", supportEmail: "help@x.com" }, TEMPLATE);

    expect(res.sent).toBe(true);
    const opts = sendMail.mock.calls[0][0];
    expect(opts.from).toBe("support@thesneakersociety.com");
    expect(opts.to).toBe("a@b.com");
    expect(opts.subject).toBe("Subject");
    expect(opts.html).toContain("Hi Mo,");
    expect(opts.html).toContain("help@x.com");
    // Neutral copy: no dispute / fraud language.
    expect(opts.html.toLowerCase()).not.toMatch(/dispute|fraud|chargeback/);
  });

  test("honors EMAIL_FROM and resolves cwd-relative template paths", async () => {
    process.env.EMAIL_USER = "u";
    process.env.EMAIL_PASS = "p";
    process.env.EMAIL_FROM = "noreply@custom.com";

    await sendEmail("S", "a@b.com", {}, "src/emails/account_suspended.html");
    expect(sendMail.mock.calls[0][0].from).toBe("noreply@custom.com");
  });

  test("resolves src/emails/... relative paths from sibling directory when cwd is outside repo root", async () => {
    process.env.EMAIL_USER = "u";
    process.env.EMAIL_PASS = "p";
    const cwdSpy = jest.spyOn(process, "cwd").mockReturnValue("/tmp");
    try {
      await sendEmail("S", "a@b.com", { firstName: "Mo" }, "src/emails/account_suspended.html");
      expect(sendMail.mock.calls[0][0].html).toContain("Hi Mo,");
    } finally {
      cwdSpy.mockRestore();
    }
  });

  test("order_canceled_neutral template renders", async () => {
    process.env.EMAIL_USER = "u";
    process.env.EMAIL_PASS = "p";
    await sendEmail("S", "a@b.com", { orderRef: "SS-ABC123" }, path.resolve(__dirname, "../../emails/order_canceled_neutral.html"));
    const html = sendMail.mock.calls[0][0].html;
    expect(html).toContain("SS-ABC123");
    expect(html.toLowerCase()).not.toMatch(/dispute|fraud|chargeback|banned/);
  });

  test("transport failures reject (and are logged) so callers can fail-safe", async () => {
    process.env.EMAIL_USER = "u";
    process.env.EMAIL_PASS = "p";
    sendMail.mockRejectedValue(new Error("smtp down"));
    await expect(sendEmail("S", "a@b.com", {}, TEMPLATE)).rejects.toThrow("smtp down");
    expect(errSpy).toHaveBeenCalled();
  });
});
