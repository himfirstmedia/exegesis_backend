import { getTransporter, buildMailOptions } from "../config/email.js";
import { prisma } from "../config/db.js";
import { isTransientDbError, withDbRetry } from "../utils/dbRetry.js";
const MAX_RETRIES = 3;
const BATCH_SIZE = 5;
const STALE_SEND_MS = 10 * 60 * 1000;

export const sendEmail = async (to, subject, htmlContent, textContent) => {
  const transporter = getTransporter();

  const mailOptions = buildMailOptions({
    to,
    subject,
    html: htmlContent,
    text: textContent,
  });

  return transporter.sendMail(mailOptions);
};

export const processPendingMessages = async () => {
  let pendingMessages;

  try {
    pendingMessages = await prisma.message.findMany({
      where: {
        sentOn: null,
        OR: [
          { status: "PENDING", failCount: { lt: MAX_RETRIES } },
          { status: "SENDING", updatedOn: { lt: new Date(Date.now() - STALE_SEND_MS) } },
        ],
      },
      take: BATCH_SIZE,
      orderBy: { createdOn: "asc" },
    });
  } catch (dbError) {
    console.error("[EmailScheduler] DB query failed:", dbError.message);
    // Let the scheduler apply backoff when the database itself is down,
    // instead of silently retrying every tick against a dead pool.
    if (isTransientDbError(dbError)) throw dbError;
    return;
  }

  if (!pendingMessages || pendingMessages.length === 0) {
    return { processed: 0, sent: 0, failed: 0 };
  }

  let sent = 0;
  let failed = 0;

  for (const msg of pendingMessages) {
    const where = { id: msg.id, status: msg.status, sendCount: msg.sendCount, sentOn: null };
    // After a crash we cannot tell if SMTP accepted the message. Flag it for
    // review instead of automatically replaying a potentially delivered email.
    if (msg.status === "SENDING" || !msg.recipient?.includes("@")) {
      const lastError = msg.status === "SENDING"
        ? "Delivery unknown: worker stopped before recording the SMTP result"
        : "Invalid recipient address";
      const { count } = await prisma.message.updateMany({
        where, data: { status: "FAILED", lastError, updatedOn: new Date() },
      });
      failed += count;
      if (count) console.error(`[EmailScheduler] Message ${msg.id}: ${lastError}`);
      continue;
    }

    // Redis locks may be local to different deployments. Only the worker
    // that wins this database update may submit this attempt to SMTP.
    const claim = await prisma.message.updateMany({
      where,
      data: { status: "SENDING", sendCount: { increment: 1 }, updatedOn: new Date() },
    });
    if (!claim.count) continue;
    const finish = data => withDbRetry(() => prisma.message.updateMany({
      where: { ...where, status: "SENDING", sendCount: msg.sendCount + 1n },
      data: { ...data, updatedOn: new Date() },
    }));

    try {
      await sendEmail(msg.recipient, msg.subject || "Exegesis Project Notification", msg.message, msg.textMessage);
    } catch (error) {
      failed += 1;
      const failCount = msg.failCount + 1;
      const maxRetries = msg.maxRetries > 0 ? Math.min(msg.maxRetries, MAX_RETRIES) : MAX_RETRIES;
      await finish({
        failCount, lastError: error.message?.slice(0, 500),
        status: failCount >= maxRetries ? "FAILED" : "PENDING",
      });
      console.error(`[EmailScheduler] Message ${msg.id} SMTP failure:`, error.message);
      continue;
    }

    // Retrying a failed database write must never trigger another SMTP send.
    await finish({ status: "SENT", sentOn: new Date(), lastError: null });
    sent += 1;
    console.log(`[EmailScheduler] Message ${msg.id} accepted by SMTP`);
  }

  return { processed: sent + failed, sent, failed };
};
