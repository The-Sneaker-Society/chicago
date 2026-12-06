import nodemailer from "nodemailer";
import fs from "fs";
import path from "path";
import Handlebars from "handlebars";

const DEFAULT_FROM = "support@thesneakersociety.com";

// Template paths are historically passed relative to the process cwd
// ("src/emails/test.html"). Resolve absolute paths as-is, then cwd, then the
// sibling compiled directory (build/emails/... when running compiled code
// without src/), then the package root.
const resolveTemplatePath = (pathToEmailFile) => {
  if (path.isAbsolute(pathToEmailFile)) return pathToEmailFile;
  const fromCwd = path.resolve(process.cwd(), pathToEmailFile);
  if (fs.existsSync(fromCwd)) return fromCwd;
  const strippedSrc = pathToEmailFile.replace(/^src[\\/]/, "");
  const fromBuildSibling = path.resolve(__dirname, "..", strippedSrc);
  if (fs.existsSync(fromBuildSibling)) return fromBuildSibling;
  return path.resolve(__dirname, "..", "..", pathToEmailFile);
};

/**
 * Renders a Handlebars template and emails it.
 *
 * Returns `{ sent: true, info }` on success or `{ sent: false, skipped: true }`
 * when EMAIL_USER / EMAIL_PASS are not configured (local/test runs must never
 * throw because of missing SMTP credentials). Template/transport failures
 * throw so callers can decide whether they are fatal.
 */
export const sendEmail = async (
  subject,
  recipiant,
  replacements,
  pathToEmailFile
) => {
  if (!process.env.EMAIL_USER || !process.env.EMAIL_PASS) {
    console.warn(
      "[sendEmail] EMAIL_USER/EMAIL_PASS not set — skipping email:",
      subject
    );
    return { sent: false, skipped: true };
  }

  const source = fs
    .readFileSync(resolveTemplatePath(pathToEmailFile), "utf-8")
    .toString();
  const template = Handlebars.compile(source);
  const htmlToSend = template(replacements || {});

  const transporter = nodemailer.createTransport({
    service: process.env.EMAIL_SERVICE,
    auth: {
      user: process.env.EMAIL_USER,
      pass: process.env.EMAIL_PASS,
    },
  });

  const mailOptions = {
    from: process.env.EMAIL_FROM || DEFAULT_FROM,
    to: recipiant,
    subject,
    html: htmlToSend,
  };

  try {
    const info = await transporter.sendMail(mailOptions);
    console.log("Email sent: " + (info?.response || info?.messageId || "ok"));
    return { sent: true, info };
  } catch (error) {
    console.error("[sendEmail] failed to send email:", error?.message || error);
    throw error;
  }
};
