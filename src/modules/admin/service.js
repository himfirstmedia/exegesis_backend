import {
  generateRandomPassword,
  serializeBigInt,
} from "../../utils/helpers.js";
import { changedFields } from "../../utils/rowPatch.js";
import { prisma } from "../../config/db.js";
import { validVerseRange, verseEndData } from '../../utils/verseRange.js';
import { cache } from "../../services/cacheService.js";
import { parseLocalDate, utcToday } from "../../utils/dates.js";
import bcrypt from "bcryptjs";
import emailTemplates from "../../utils/emailTemplates.js";
import {
  ACCOUNT_DELETE_SOURCES,
  deleteUserAccount,
} from "../../services/accountDeletion.js";
import { normalizeLanguage } from "../../utils/translator.js";
import { localizeListPreviews } from './listPreview.js';
import { dailyDevotionCardSelect, dailyVerseCardSelect, toDailyDevotionListItem, toDailyVerseListItem } from './listItems.js';
import {
  translateDailyDevotionContent,
  translateDailyExegesisContent,
  translateDailyVerseContent,
} from "../bible/dailyContentTranslation.js";
import { devotionList, devotionStorageFields, shapeDailyDevotion } from "../bible/dailyDevotionShape.js";
import {
  sharedStudyReaders,
  writeDailyContent,
} from "../shared-study/client.js";
import { SharedStudyError } from "../shared-study/repository.js";
import { BIBLE_DOWNLOAD_SETTING_PREFIX } from '../bible-translations/download-settings.js';

const sharedStudy = () => sharedStudyReaders(prisma);

const DAY_MS = 24 * 60 * 60 * 1000;

/** Normalize any date value to UTC midnight of that calendar day. */
const utcDayStart = value => {
  const date = parseLocalDate(value);
  return new Date(
    Date.UTC(date.getUTCFullYear(), date.getUTCMonth(), date.getUTCDate()),
  );
};

/**
 * Find another row (of the same model) scheduled on the same calendar day.
 * `id` is excluded so editing a row without moving its date never conflicts
 * with itself.
 */
const findDateConflict = async (model, displayDate, id) => {
  const start = utcDayStart(displayDate);
  return prisma[model].findFirst({
    where: {
      displayDate: { gte: start, lt: new Date(start.getTime() + DAY_MS) },
      ...(id ? { id: { not: BigInt(id) } } : {}),
    },
    orderBy: { id: "asc" },
  });
};

const dateKey = value => {
  if (!value) return null;
  const date = value instanceof Date ? value : new Date(value);
  return Number.isNaN(date.getTime()) ? null : date.toISOString().slice(0, 10);
};

/** Every cached daily-verse view that depends on this row's identity/date. */
const dailyVerseCacheKeys = row => {
  if (!row) return [];
  return [
    "todays-verse:v2",
    ...["en", "ar", "es", "fr"].map(lang => `todays-verse:v2:${lang}`),
    row.displayDate && `verse-by-date:v2:${dateKey(row.displayDate)}`,
    row.bookName &&
      `daily-verse-ref:${row.bookName}:${row.chapter}:${row.verseNumber}`,
  ].filter(Boolean);
};

/** Every cached devotion view that depends on this row's display date. */
const dailyDevotionCacheKeys = row => {
  if (!row) return [];
  return [
    "todays-devotion",
    ...["en", "ar", "es", "fr"].map(lang => `todays-devotion:${lang}`),
    row.displayDate && `devotion-by-date:${dateKey(row.displayDate)}`,
  ].filter(Boolean);
};

const getAdminTranslationTimeBudget = () => {
  const value = Number.parseInt(
    process.env.ADMIN_TRANSLATION_TIME_BUDGET_MS,
    10,
  );
  return Number.isInteger(value) && value > 0 ? value : 9000;
};

// Cards show a display name while the row only stores a user id. Resolve
// names to ids so list filters can match whoever created or updated a row.
const findUserIdsByDisplayName = async (value) => {
  const query = String(value || "").trim();
  if (!query) return [];
  const tokens = query.toLowerCase().split(/\s+/).filter(Boolean);
  const candidates = await prisma.systemUser.findMany({
    where: {
      OR: tokens.flatMap((token) => [
        { firstName: { contains: token, mode: "insensitive" } },
        { lastName: { contains: token, mode: "insensitive" } },
        { username: { contains: token, mode: "insensitive" } },
      ]),
    },
    select: { id: true, firstName: true, lastName: true, username: true },
  });
  return candidates
    .filter((user) => {
      const name = `${user.firstName || ""} ${user.lastName || ""} ${user.username || ""}`.toLowerCase();
      return tokens.every((token) => name.includes(token));
    })
    .map((user) => user.id);
};

/**
 * Localize admin list rows at display time. The stored rows stay canonical
 * English; only the response is translated, and every row falls back to its
 * source content when the provider misses the request budget.
 *
 * `includeSource` attaches the canonical row next to its translated copy.
 * Admin edit screens receive list rows through route params, so without this
 * they would persist localized prose back into the canonical record.
 */
const localizeAdminContent = async (
  records,
  lang,
  translator,
  includeSource = false,
  { timeBudgetMs = getAdminTranslationTimeBudget(), throwOnFailure = false } = {},
) => {
  const language = normalizeLanguage(lang ?? "en");
  if (
    !Array.isArray(records) ||
    records.length === 0 ||
    language.toLowerCase() === "en"
  ) {
    return records;
  }

  const attachSource = (value, record) =>
    includeSource && value && typeof value === "object"
      ? { ...value, source: record }
      : value;

  const deadline = Date.now() + timeBudgetMs;
  return Promise.all(
    records.map(async (record) => {
      const remaining = Math.max(deadline - Date.now(), 1);
      try {
        return attachSource(
          await translator(record, language, {
            timeBudgetMs: remaining,
            ...(throwOnFailure ? { throwOnFailure: true } : {}),
          }),
          record,
        );
      } catch (error) {
        if (throwOnFailure) throw error;
        return attachSource({ ...record, contentLanguage: "en" }, record);
      }
    }),
  );
};

export const getUsersByAdmin = async (data, adminId) => {
  const { search, userId, page = 1, pageSize = 10, accountView, role, active, verified, includeCounts, listPreview } = data;
  const pageNum = Math.max(1, parseInt(page) || 1);
  const pageSizeNum = Math.max(1, Math.min(parseInt(pageSize) || 10, 100));
  const offset = (pageNum - 1) * pageSizeNum;

  const deletedAccount = { OR: [
    { accountStatus: 'deleted' }, { deletedAt: { not: null } },
    { email: { endsWith: '@exegesis.invalid' } },
  ] };
  const whereClause = accountView === 'deleted' ? { AND: [deletedAccount] } : { NOT: deletedAccount };
  if (userId) {
    whereClause.id = userId;
  } else if (search) {
    whereClause.OR = [
      { username: { contains: search, mode: "insensitive" } },
      { email: { contains: search, mode: "insensitive" } },
      { firstName: { contains: search, mode: "insensitive" } },
      { lastName: { contains: search, mode: "insensitive" } },
    ];
  }
  if (!userId && accountView !== 'deleted') {
    if (role === 1) whereClause.userRole = 1n;
    if (role === 2) whereClause.AND = [{ OR: [{ userRole: 2n }, { userRole: null }] }];
    if (typeof active === 'boolean') whereClause.status = active;
    if (typeof verified === 'boolean') whereClause.emailVerified = verified;
  }

  const currentAccounts = { NOT: deletedAccount };
  const countTabs = includeCounts === true && !userId && accountView !== 'deleted';
  const [users, totalCount, counts] = await Promise.all([
    prisma.systemUser.findMany({
      where: whereClause,
      skip: offset,
      take: pageSizeNum,
      orderBy: [{ createdOn: "desc" }, { id: "desc" }],
      ...(listPreview === true && !userId && { select: {
        id: true, username: true, firstName: true, lastName: true, email: true,
        userRole: true, status: true, emailVerified: true, subscriptionTier: true,
        lastLogin: true, createdOn: true, profilePhotoUrl: true,
        middleName: true, phoneNumber: true, gender: true, maritalStatus: true,
        accountStatus: true, deletedAt: true,
      } }),
    }),
    prisma.systemUser.count({ where: whereClause }),
    countTabs ? Promise.all([
      prisma.systemUser.count({ where: currentAccounts }),
      prisma.systemUser.count({ where: { ...currentAccounts, status: true } }),
      prisma.systemUser.count({ where: { ...currentAccounts, userRole: 1n } }),
    ]) : null,
  ]);

  const usersWithoutPassword = users.map((u) => {
    const { password, ...rest } = u;
    return serializeBigInt({ ...rest, password: null });
  });
  const totalPages = Math.ceil(totalCount / pageSizeNum);

  return {
    status: 200,
    message: "Users fetched successfully",
    data: {
      users: usersWithoutPassword,
      totalCount,
      page: pageNum,
      pageSize: pageSizeNum,
      totalPages,
      ...(counts && { counts: { all: counts[0], active: counts[1], admins: counts[2] } }),
    },
  };
};

export const updateUser = async (data, adminId) => {
  const {
    username,
    firstName,
    lastName,
    middleName,
    gender,
    maritalStatus,
    phoneNumber,
    email,
    roleName,
    roleId,
    status,
  } = data;

  if (!username) {
    return { status: 400, message: "Username is required" };
  }

  const user = await prisma.systemUser.findFirst({ where: { username } });
  if (!user) {
    return { status: 404, message: "User not found" };
  }

  const updateData = {};
  if (firstName) updateData.firstName = firstName.trim();
  if (lastName) updateData.lastName = lastName.trim();
  if (middleName !== undefined)
    updateData.middleName = middleName?.trim() || null;
  if (gender) updateData.gender = gender;
  if (maritalStatus !== undefined) updateData.maritalStatus = maritalStatus;
  if (phoneNumber) updateData.phoneNumber = phoneNumber.trim();
  if (email) {
    const newEmail = email.trim().toLowerCase();
    if (newEmail !== user.email) {
      const existingEmail = await prisma.systemUser.findFirst({
        where: { email: newEmail, id: { not: user.id } },
      });
      if (existingEmail) {
        return {
          status: 400,
          message: "Email is already in use by another account",
        };
      }
      updateData.email = newEmail;
      updateData.emailVerified = false;
    }
  }
  if (roleName) {
    const roleNameLower = roleName.trim().toLowerCase();
    updateData.userRole = roleId
      ? BigInt(roleId)
      : roleNameLower === "admin"
        ? 1n
        : 2n;
  } else if (roleId) {
    updateData.userRole = BigInt(roleId);
  }
  if (status !== undefined) updateData.status = status;

  updateData.updatedOn = new Date();
  updateData.updatedBy = adminId;

  const updatedUser = await prisma.systemUser.update({
    where: { id: user.id },
    data: updateData,
  });

  updatedUser.password = null;
  return {
    status: 200,
    message: "User updated successfully",
    data: serializeBigInt(updatedUser),
  };
};

export const deleteUser = async (data, adminId) => {
  const { username } = data;
  if (!username) {
    return { status: 400, message: "Username is required" };
  }

  const user = await prisma.systemUser.findFirst({ where: { username } });
  if (!user) {
    return { status: 404, message: "User not found" };
  }

  if (user.id === adminId) {
    return { status: 403, message: "You cannot delete your own account" };
  }

  return deleteUserAccount({
    user,
    deletedBy: adminId,
    source: ACCOUNT_DELETE_SOURCES.ADMIN,
  });
};

export const toggleUserStatus = async (data, adminId) => {
  const { username, status } = data;
  if (!username) {
    return { status: 400, message: "Username is required" };
  }

  const user = await prisma.systemUser.findFirst({ where: { username } });
  if (!user) {
    return { status: 404, message: "User not found" };
  }

  if (user.id === adminId) {
    return {
      status: 403,
      message: "You cannot change your own account status",
    };
  }

  const newStatus = status !== undefined ? status : !user.status;
  await prisma.systemUser.update({
    where: { id: user.id },
    data: { status: newStatus, updatedOn: new Date(), updatedBy: adminId },
  });

  const msg = newStatus
    ? "User activated successfully"
    : "User deactivated successfully";
  return { status: 200, message: msg };
};

export const toggleUserVerification = async (data, adminId) => {
  const { username, isVerified } = data;
  if (!username) {
    return { status: 400, message: "Username is required" };
  }

  const user = await prisma.systemUser.findFirst({ where: { username } });
  if (!user) {
    return { status: 404, message: "User not found" };
  }

  const newVerified =
    isVerified !== undefined ? isVerified : !user.emailVerified;
  await prisma.systemUser.update({
    where: { id: user.id },
    data: {
      emailVerified: newVerified,
      updatedOn: new Date(),
      updatedBy: adminId,
    },
  });

  const msg = newVerified
    ? "User email verified successfully"
    : "User email verification revoked";
  return { status: 200, message: msg };
};

export const createUser = async (data, adminId) => {
  const {
    username,
    email,
    firstName,
    lastName,
    phoneNumber,
    gender,
    dateOfBirth,
    userRole,
  } = data;

  if (!username || !email) {
    return { status: 400, message: "Username and email are required" };
  }

  //auto-generate a user password of 8 characters both Big and small letters, numbers and special characters if not provided

  const password = generateRandomPassword(8);

  // Check for existing username
  const existingUsername = await prisma.systemUser.findFirst({
    where: { username },
  });
  if (existingUsername) {
    return { status: 409, message: "Username already exists" };
  }

  // Check for existing email
  const existingEmail = await prisma.systemUser.findFirst({
    where: { email: email.toLowerCase() },
  });
  if (existingEmail) {
    return { status: 409, message: "Email already exists" };
  }

  const hashedPassword = await bcrypt.hash(password, 10);

  const user = await prisma.systemUser.create({
    data: {
      username,
      email: email.toLowerCase(),
      password: hashedPassword,
      firstName: firstName || "",
      lastName: lastName || "",
      phoneNumber: phoneNumber || "",
      gender: gender || "Not specified",
      dateOfBirth: dateOfBirth ? new Date(dateOfBirth) : null,
      userRole: userRole === 1 ? 1n : 2n,
      emailVerified: true, // Admin-created users are auto-verified
      mustChangePassword: true, // Force password change on first login
      status: true, // Admin-created users are active by default
      loginCount: 0,
      subscriptionTier: "free",
      createdBy: adminId,
    },
  });

  if (user) {
    // Resolve the assigned role's display name for the welcome email.
    // Best-effort lookup from the Role table with a safe fallback.
    const roleId = user.userRole || (userRole === 1 ? 1n : 2n);
    let roleName = roleId === 1n ? "Administrator" : "Member";
    try {
      const role = await prisma.role.findUnique({ where: { id: roleId } });
      if (role?.roleName) roleName = role.roleName;
    } catch {
      // Role table unavailable — fallback name already set
    }

    // Queue the credentials email — the scheduler picks up PENDING messages
    const emailTemplate = await emailTemplates.accountCreated({
      firstName: firstName || username,
      username,
      password,
      role: roleName,
    }, data.lang);

    await prisma.message.create({
      data: {
        message: emailTemplate.html,
        textMessage: emailTemplate.text,
        recipient: user.email,
        subject: emailTemplate.subject,
        status: "PENDING",
        sendCount: 0n,
        createdBy: user.id,
      },
    });

  }

  const { password: _, ...userWithoutPassword } = user;
  return {
    status: 201,
    message: "User created successfully",
    data: serializeBigInt({ ...userWithoutPassword, password: null }),
  };
};

export const getAdminDashboardStats = async () => {
  const now = new Date();
  const startOfToday = new Date(now);
  startOfToday.setUTCHours(0, 0, 0, 0);
  const startOfMonth = new Date(startOfToday);
  startOfMonth.setUTCDate(1);
  const dayMs = 24 * 60 * 60 * 1000;
  const startOfTomorrow = new Date(startOfToday.getTime() + dayMs);
  const signupDays = 14;
  const signupStart = new Date(startOfTomorrow.getTime() - signupDays * dayMs);

  const [
    totalUsers,
    activeUsers,
    inactiveUsers,
    verifiedUsers,
    unverifiedUsers,
    adminCount,
    memberCount,
    totalPlans,
    activePlans,
    totalEnrollments,
    completedEnrollments,
    newUsersThisMonth,
    newUsersToday,
    dailyVerses,
    dailyDevotions,
    dailyExegeses,
    activeSubscriptions,
    signupsByDate,
  ] = await Promise.all([
    prisma.systemUser.count(),
    prisma.systemUser.count({ where: { status: true } }),
    prisma.systemUser.count({ where: { status: false } }),
    prisma.systemUser.count({ where: { emailVerified: true } }),
    prisma.systemUser.count({ where: { emailVerified: false } }),
    prisma.systemUser.count({ where: { userRole: 1n } }),
    prisma.systemUser.count({ where: { userRole: 2n } }),
    prisma.readingPlan.count(),
    prisma.readingPlan.count({ where: { isActive: true } }),
    prisma.userPlanProgress.count(),
    prisma.userPlanProgress.count({ where: { isCompleted: true } }),
    prisma.systemUser.count({ where: { createdOn: { gte: startOfMonth, lt: startOfTomorrow } } }),
    prisma.systemUser.count({
      where: { createdOn: { gte: startOfToday, lt: startOfTomorrow } },
    }),
    prisma.dailyVerse.count({ where: { isPublished: true } }),
    prisma.dailyDevotion.count({ where: { isPublished: true } }),
    prisma.dailyExegesis.count({ where: { isPublished: true } }),
    prisma.systemUser.count({ where: {
      accountStatus: "active",
      subscriptionTier: { not: "free" },
      accessExpiresAt: { gt: now },
    } }),
    prisma.$queryRaw`
      SELECT to_char(created_on, 'YYYY-MM-DD') AS date, COUNT(*) AS count
      FROM system_users
      WHERE created_on >= ${signupStart} AND created_on < ${startOfTomorrow}
      GROUP BY 1
    `,
  ]);
  const countsByDate = new Map(signupsByDate.map(({ date, count }) => [date, Number(count)]));
  const dailySignups = Array.from({ length: signupDays }, (_, index) => {
    const date = new Date(signupStart.getTime() + index * dayMs).toISOString().slice(0, 10);
    return { date, count: countsByDate.get(date) ?? 0 };
  });

  return {
    status: 200,
    message: "Dashboard stats retrieved successfully",
    data: serializeBigInt({
      totalUsers,
      activeUsers,
      inactiveUsers,
      verifiedUsers,
      unverifiedUsers,
      adminCount,
      memberCount,
      newUsersThisMonth,
      newUsersToday,
      signupDailyAverage: newUsersThisMonth / startOfToday.getUTCDate(),
      dailySignups,
      publishedDailyContent: dailyVerses + dailyDevotions + dailyExegeses,
      activeSubscriptions,
      totalPlans,
      activePlans,
      totalEnrollments,
      completedEnrollments,
      activeRate:
        totalUsers > 0 ? Math.round((activeUsers / totalUsers) * 1000) / 10 : 0,
      verificationRate:
        totalUsers > 0
          ? Math.round((verifiedUsers / totalUsers) * 1000) / 10
          : 0,
      completionRate:
        totalEnrollments > 0
          ? Math.round((completedEnrollments / totalEnrollments) * 1000) / 10
          : 0,
    }),
  };
};

export const getUserActivity = async (data) => {
  const { username, page = 1, pageSize = 10 } = data;
  if (!username) {
    return { status: 400, message: "Username is required" };
  }

  const user = await prisma.systemUser.findFirst({ where: { username } });
  if (!user) {
    return { status: 404, message: "User not found" };
  }

  const pageNum = parseInt(page) || 1;
  const pageSizeNum = Math.min(parseInt(pageSize) || 10, 50);
  const offset = (pageNum - 1) * pageSizeNum;

  const [activities, totalCount] = await Promise.all([
    prisma.activity.findMany({
      where: { userId: user.id },
      orderBy: { loggedInAt: "desc" },
      skip: offset,
      take: pageSizeNum,
    }),
    prisma.activity.count({ where: { userId: user.id } }),
  ]);

  const totalPages = Math.ceil(totalCount / pageSizeNum);

  return {
    status: 200,
    message: "Activity fetched successfully",
    data: {
      sessions: activities,
      totalCount,
      page: pageNum,
      pageSize: pageSizeNum,
      totalPages,
    },
  };
};

export const getAllActivity = async (data) => {
  const {
    page = 1,
    pageSize = 20,
    username,
    success,
    deviceType,
    onlineOnly,
    endedOnly,
  } = data;
  const pageNum = parseInt(page) || 1;
  const pageSizeNum = Math.min(parseInt(pageSize) || 20, 100);
  const offset = (pageNum - 1) * pageSizeNum;

  const whereClause = {};

  if (username) {
    whereClause.username = { contains: username, mode: "insensitive" };
  }

  if (success !== undefined) {
    whereClause.success = success;
  }

  if (deviceType && deviceType !== "all") {
    whereClause.deviceType = deviceType;
  }

  if (onlineOnly) {
    whereClause.loggedOutAt = null;
    whereClause.success = true;
  }

  if (endedOnly) {
    whereClause.loggedOutAt = { not: null };
  }

  const [activities, totalCount] = await Promise.all([
    prisma.activity.findMany({
      where: whereClause,
      orderBy: { loggedInAt: "desc" },
      skip: offset,
      take: pageSizeNum,
    }),
    prisma.activity.count({ where: whereClause }),
  ]);

  const sessions = serializeBigInt(activities);

  const summary = {
    successCount: await prisma.activity.count({ where: { success: true } }),
    failedCount: await prisma.activity.count({ where: { success: false } }),
    onlineCount: await prisma.activity.count({
      where: { loggedOutAt: null, success: true },
    }),
  };

  const totalPages = Math.ceil(totalCount / pageSizeNum);

  return {
    status: 200,
    message: "Activity fetched successfully",
    data: {
      sessions,
      totalCount,
      page: pageNum,
      pageSize: pageSizeNum,
      totalPages,
      summary,
    },
  };
};

export const deleteActivity = async (data) => {
  const { activityId } = data;
  if (!activityId) {
    return { status: 400, message: "Activity ID is required" };
  }

  await prisma.activity.delete({ where: { id: BigInt(activityId) } });
  return { status: 200, message: "Activity deleted successfully" };
};

export const addDailyVerse = async (data, adminId) => {
  if (!validVerseRange(data.verseNumber, data.verseEnd)) return { status: 400, message: 'Select a valid starting verse and ending verse (end must not precede start).' };
  const {
    id,
    bookName,
    chapter,
    verseNumber,
    bibleVersion,
    displayDate,
    displayTime,
    reflection,
    explanation,
    learnMore,
    application,
    verseIntroduction,
    backgroundAuthor,
    backgroundBook,
    backgroundContext,
    wordStudies,
    practicalApplications,
    keyThemes,
    crossReferences,
    finalThoughts,
    takeaways,
    published,
  } = data;

  if (!bookName || !chapter || !verseNumber || !displayDate) {
    return {
      status: 400,
      message: "bookName, chapter, verseNumber, and displayDate are required",
    };
  }

  const previous = id
    ? await prisma.dailyVerse.findUnique({ where: { id: BigInt(id) } })
    : null;

  // Only guard when the verse is new or moved to a different day. Edits that
  // keep their date must not be blocked by a legacy duplicate on that day.
  const dateChanged =
    !previous || dateKey(previous.displayDate) !== dateKey(utcDayStart(displayDate));
  if (dateChanged) {
    const dateConflict = await findDateConflict("dailyVerse", displayDate, id);
    if (dateConflict) {
      return {
        status: 409,
        message: "A daily verse already exists for this date",
        data: {
          conflicts: [{ type: "date", existing: serializeBigInt(dateConflict) }],
        },
      };
    }
  }

  const legacyData = {
    bookName,
    chapter: BigInt(chapter),
    verseNumber: BigInt(verseNumber),
    ...verseEndData(data.verseEnd),
    bibleVersion: bibleVersion || "KJV",
    displayDate: parseLocalDate(displayDate),
    displayTime: displayTime ? new Date(displayTime) : null,
    reflection,
    explanation,
    learnMore,
    application,
    verseIntroduction,
    backgroundAuthor,
    backgroundBook,
    backgroundContext,
    wordStudies,
    practicalApplications,
    keyThemes,
    crossReferences,
    finalThoughts,
    takeaways,
    isPublished: published ?? true,
    ...(id ? { updatedBy: adminId } : { createdBy: adminId }),
  };

  const { updatedBy, ...fields } = legacyData;
  const patch = changedFields(previous, fields);
  const unchanged = previous && !Object.keys(patch).length;
  const dailyVerse = id
    ? (unchanged ? previous : await prisma.dailyVerse.update({ where: { id: BigInt(id) }, data: { ...patch, updatedBy } }))
    : await prisma.dailyVerse.create({ data: legacyData });
  const msg = id
    ? "Daily verse updated successfully"
    : "Daily verse added successfully";
  if (unchanged) return { status: 200, message: msg, data: serializeBigInt(dailyVerse) };

  // Admin changes must be visible immediately rather than waiting for the
  // 30-minute daily-verse cache to expire. Clear both the old and new date/
  // reference views because an edit can move the row.
  await Promise.all(
    [
      ...new Set([
        ...dailyVerseCacheKeys(previous),
        ...dailyVerseCacheKeys(dailyVerse),
      ]),
    ].map(key => cache.del("bible", key)),
  );
  await cache.del("landing", `daily-verse:${dateKey(utcToday())}`);

  return { status: 200, message: msg, data: serializeBigInt(dailyVerse) };
};

/**
 * Lightweight preflight used by the editor to warn as soon as a date is picked.
 * The save path performs the same check authoritatively.
 */
export const checkDailyVerseDate = async (data) => {
  const { date, excludeId } = data || {};
  if (!date) {
    return { status: 400, message: "date is required" };
  }

  const existing = await findDateConflict("dailyVerse", date, excludeId);
  return {
    status: 200,
    message: existing
      ? "A daily verse already exists for this date"
      : "Date is available",
    data: { existing: existing ? serializeBigInt(existing) : null },
  };
};

export const getAllDailyVerses = async (data) => {
  const {
    page = 0,
    size = 12,
    startDate,
    endDate,
    smartDefault,
    futureDays = 2,
    bookName,
    exactBookName,
    chapter,
    verseNumber,
    search,
    creatorName,
    lang,
    includeSource = false,
  } = data || {};
  const pageNum = parseInt(page) || 0;
  const pageSize = Math.min(parseInt(size) || 12, 50);
  const offset = pageNum * pageSize;

  const whereClause = {};
  if (data?.id != null) {
    const { id } = data;
    const validId = typeof id === "number"
      ? Number.isSafeInteger(id) && id > 0
      : typeof id === "string" && /^[1-9]\d{0,18}$/.test(id);
    if (!validId || BigInt(id) > 9223372036854775807n) {
      return { status: 400, message: "Invalid daily verse ID" };
    }
    whereClause.id = BigInt(id);
  }

  if (startDate || endDate) {
    whereClause.displayDate = {};
    if (startDate) {
      whereClause.displayDate.gte = parseLocalDate(startDate);
    }
    if (endDate) {
      whereClause.displayDate.lte = parseLocalDate(endDate);
    }
  }

  // The admin combobox sends an exact book; keep the older partial filter for
  // callers that still search by a book fragment.
  if (exactBookName) {
    whereClause.bookName = exactBookName;
  } else if (bookName) {
    whereClause.bookName = { contains: bookName, mode: "insensitive" };
  }

  if (chapter) {
    whereClause.chapter = BigInt(chapter);
  }

  if (verseNumber) {
    whereClause.verseNumber = BigInt(verseNumber);
  }

  const q = search && String(search).trim();
  if (q || (creatorName && String(creatorName).trim())) {
    // The generic search also matches the names shown on the cards.
    const searchUserIds = q ? await findUserIdsByDisplayName(q) : [];
    const reference = q && q.match(/^(.+?)\s+(\d+):(\d+)(?:[-–](\d+))?$/);
    const searchOr = [
      ...(q
        ? [
            { bookName: { contains: q, mode: "insensitive" } },
            { bibleVersion: { contains: q, mode: "insensitive" } },
            { explanation: { contains: q, mode: "insensitive" } },
            { application: { contains: q, mode: "insensitive" } },
            { verseIntroduction: { contains: q, mode: "insensitive" } },
            { backgroundAuthor: { contains: q, mode: "insensitive" } },
            { backgroundBook: { contains: q, mode: "insensitive" } },
            { backgroundContext: { contains: q, mode: "insensitive" } },
            { wordStudies: { contains: q, mode: "insensitive" } },
            { practicalApplications: { contains: q, mode: "insensitive" } },
            { keyThemes: { contains: q, mode: "insensitive" } },
            { crossReferences: { contains: q, mode: "insensitive" } },
            { finalThoughts: { contains: q, mode: "insensitive" } },
            { takeaways: { contains: q, mode: "insensitive" } },
            { reflection: { contains: q, mode: "insensitive" } },
            { learnMore: { contains: q, mode: "insensitive" } },
          ]
        : []),
      ...(searchUserIds.length
        ? [
            { createdBy: { in: searchUserIds } },
            { updatedBy: { in: searchUserIds } },
          ]
        : []),
      ...(reference ? [{
        bookName: { contains: reference[1], mode: "insensitive" },
        chapter: BigInt(reference[2]),
        verseNumber: BigInt(reference[3]),
        ...(reference[4] ? { verseEnd: BigInt(reference[4]) } : {}),
      }] : []),
    ];
    if (searchOr.length) whereClause.OR = searchOr;

    // A dedicated name filter narrows the results further.
    if (creatorName && String(creatorName).trim()) {
      const ids = await findUserIdsByDisplayName(creatorName);
      whereClause.AND = [
        { OR: [{ createdBy: { in: ids } }, { updatedBy: { in: ids } }] },
      ];
    }
  }

  if (smartDefault) {
    const today = utcToday();
    const futureDate = utcToday(parseInt(futureDays));

    whereClause.displayDate = { gte: today, lte: futureDate };
  }

  const [dailyVerses, totalElements] = await Promise.all([
    prisma.dailyVerse.findMany({
      where: whereClause,
      orderBy: [{ updatedOn: "desc" }, { createdOn: "desc" }, { id: "desc" }],
      skip: offset,
      take: pageSize,
      ...(data?.listPreview === true && !includeSource ? { select: dailyVerseCardSelect } : { include: {
        user: {
          select: {
            firstName: true,
            lastName: true,
            username: true,
          },
        },
      } }),
    }),
    prisma.dailyVerse.count({ where: whereClause }),
  ]);

  const totalPages = Math.ceil(totalElements / pageSize);
  const rawContent = dailyVerses.map((dv) => {
    const { user, ...rest } = dv;
    return {
      ...rest,
      creatorName: user
        ? `${user.firstName || ""} ${user.lastName || ""}`.trim() ||
          user.username
        : "System",
    };
  });
  if (data?.listPreview === true) {
    try {
      const previews = await localizeListPreviews(rawContent, lang, 'verse');
      return {
        status: 200,
        message: "Daily verses fetched successfully",
        data: {
          content: serializeBigInt(previews.map(row => toDailyVerseListItem(row, includeSource))),
          currentPage: pageNum, pageSize, totalElements, totalPages,
          hasNext: pageNum < totalPages - 1, hasPrevious: pageNum > 0,
          isFirst: pageNum === 0, isLast: pageNum >= totalPages - 1,
        },
      };
    } catch {
      return { status: 503, message: 'Daily verse preview translation is temporarily unavailable. Please retry.' };
    }
  }

  // Rich admin records can require many upstream translations on a cold
  // cache. The reader's nine-second English fallback is not appropriate here:
  // admins explicitly requested translated data. Match the client's longer
  // admin-only timeout and fail visibly rather than silently serving English.
  const configuredBudget = Number.parseInt(
    process.env.ADMIN_DAILY_VERSE_TRANSLATION_TIME_BUDGET_MS,
    10,
  );
  let content;
  try {
    content = serializeBigInt(
      await localizeAdminContent(
        rawContent,
        lang,
        translateDailyVerseContent,
        includeSource,
        {
          timeBudgetMs:
            configuredBudget > 0 ? Math.min(configuredBudget, 120000) : 120000,
          throwOnFailure: true,
        },
      ),
    );
  } catch (error) {
    console.warn("[admin-daily-verse] Translation unavailable:", error.message);
    return {
      status: 503,
      message: "Daily verse translation is temporarily unavailable. Please retry.",
    };
  }

  return {
    status: 200,
    message: "Daily verses fetched successfully",
    data: {
      content,
      currentPage: pageNum,
      pageSize,
      totalElements,
      totalPages,
      hasNext: pageNum < totalPages - 1,
      hasPrevious: pageNum > 0,
      isFirst: pageNum === 0,
      isLast: pageNum >= totalPages - 1,
    },
  };
};

export const deleteDailyVerse = async (data) => {
  const { verseId, id } = data;
  const targetId = verseId || id;
  if (!targetId) {
    return { status: 400, message: "Verse ID is required" };
  }

  await prisma.dailyVerse.delete({ where: { id: BigInt(targetId) } });
  return { status: 200, message: "Daily verse deleted successfully" };
};

// ── Daily Devotion CRUD ─────────────────────────────────────────────────────────

export const addDailyDevotion = async (data, adminId) => {
  const {
    id,
    title,
    content,
    bookName,
    chapter,
    verseNumber,
    bibleVersion,
    displayDate,
    displayTime,
    reflection,
    reflectionQuestions,
    explanation,
    learnMore,
    prayer,
    application,
    verseIntroduction,
    backgroundAuthor,
    backgroundBook,
    backgroundContext,
    wordStudies,
    practicalApplications,
    keyThemes,
    crossReferences,
    finalThoughts,
    takeaways,
    learningPoints,
    published,
  } = data;

  const devotionalExplanation = explanation || content;
  const devotionalQuestions = reflectionQuestions || reflection;
  const devotionalPrayer = prayer || learnMore;
  const devotionalLearningPoints = learningPoints || takeaways;
  const questions = devotionList(devotionalQuestions);
  const applications = devotionList(practicalApplications);
  const lessons = devotionList(devotionalLearningPoints);

  const hasAnyReference = Boolean(bookName || chapter || verseNumber);
  if (hasAnyReference && (!bookName || !chapter || !verseNumber)) {
    return { status: 400, message: "bookName, chapter, and verseNumber must be provided together" };
  }

  if (!title || !devotionalExplanation || !displayDate || !questions.length || !devotionalPrayer || !applications.length) {
    return {
      status: 400,
      message: "title, explanation, reflectionQuestions, prayer, practicalApplications, and displayDate are required",
    };
  }
  if (lessons.length !== 3) return { status: 400, message: "learningPoints must contain exactly three items" };

  // A Bible reference is optional, but once started it must identify a
  // complete verse. Testament is deliberately not part of the API contract;
  // the selected book is sufficient to identify it.
  const previous = id
    ? await prisma.dailyDevotion.findUnique({ where: { id: BigInt(id) } })
    : null;

  // Only guard when the devotion is new or moved to a different day.
  const dateChanged =
    !previous || dateKey(previous.displayDate) !== dateKey(utcDayStart(displayDate));
  if (dateChanged) {
    const dateConflict = await findDateConflict("dailyDevotion", displayDate, id);
    if (dateConflict) {
      return {
        status: 409,
        message: "A daily devotion already exists for this date",
        data: {
          conflicts: [{ type: "date", existing: serializeBigInt(dateConflict) }],
        },
      };
    }
  }

  const richContent = {
    bibleVersion: bibleVersion || null,
    ...devotionStorageFields({
      explanation: devotionalExplanation,
      reflectionQuestions: questions,
      prayer: devotionalPrayer,
      practicalApplications: applications,
      learningPoints: lessons,
    }),
    application: application || null,
    verseIntroduction: verseIntroduction || null,
    backgroundAuthor: backgroundAuthor || null,
    backgroundBook: backgroundBook || null,
    backgroundContext: backgroundContext || null,
    wordStudies: wordStudies || null,
    keyThemes: keyThemes || null,
    crossReferences: crossReferences || null,
    finalThoughts: finalThoughts || null,
  };

  const legacyData = {
    title,
    content: devotionalExplanation,
    bookName: bookName || null,
    chapter: chapter ? BigInt(chapter) : null,
    verseNumber: verseNumber ? BigInt(verseNumber) : null,
    displayDate: parseLocalDate(displayDate),
    displayTime: displayTime ? new Date(displayTime) : null,
    isPublished: published ?? true,
    ...richContent,
    ...(id ? { updatedBy: adminId } : { createdBy: adminId }),
  };

  let dailyDevotion;
  try {
    dailyDevotion = await writeDailyContent(prisma, "dailyDevotion", {
      id,
      data: legacyData,
      expectedVersion: data.sharedStudyVersion ?? data.expectedVersion,
    });
  } catch (error) {
    if (error instanceof SharedStudyError) {
      return {
        status: error.status,
        message: error.message,
        data: { issues: error.issues },
      };
    }
    throw error;
  }

  const msg = id
    ? "Daily devotion updated successfully"
    : "Daily devotion added successfully";

  // Admin changes must be visible immediately rather than waiting for the
  // daily-devotion cache to expire. Clear both the old and new date views
  // because an edit can move the row.
  await Promise.all(
    [
      ...new Set([
        ...dailyDevotionCacheKeys(previous),
        ...dailyDevotionCacheKeys(dailyDevotion),
      ]),
    ].map(key => cache.del("bible", key)),
  );

  return { status: 200, message: msg, data: serializeBigInt(shapeDailyDevotion(dailyDevotion)) };
};

export const getAllDailyDevotions = async (data) => {
  const {
    page = 0,
    size = 12,
    startDate,
    endDate,
    smartDefault,
    futureDays = 2,
    search,
    lang,
    includeSource = false,
  } = data || {};
  const pageNum = parseInt(page) || 0;
  const pageSize = Math.min(parseInt(size) || 12, 50);

  const whereClause = {};
  if (data?.id) whereClause.id = BigInt(data.id);

  if (smartDefault) {
    const today = utcToday();
    const futureDate = utcToday(futureDays || 2);

    whereClause.OR = [
      { displayDate: { gte: today, lte: futureDate }, isPublished: true },
      { displayDate: { lt: today }, isPublished: true },
    ];
  } else {
    if (startDate) {
      whereClause.displayDate = {
        ...whereClause.displayDate,
        gte: parseLocalDate(startDate),
      };
    }
    if (endDate) {
      whereClause.displayDate = {
        ...whereClause.displayDate,
        lte: parseLocalDate(endDate),
      };
    }
  }

  // The single search box matches the title, book and the display name shown
  // on the card. AND keeps it compatible with the smart default date window.
  const query = search && String(search).trim();
  if (query) {
    const userIds = await findUserIdsByDisplayName(query);
    whereClause.AND = [
      {
        OR: [
          { title: { contains: query, mode: "insensitive" } },
          { bookName: { contains: query, mode: "insensitive" } },
          ...(userIds.length
            ? [{ createdBy: { in: userIds } }, { updatedBy: { in: userIds } }]
            : []),
        ],
      },
    ];
  }

  const totalElements = await prisma.dailyDevotion.count({
    where: whereClause,
  });
  const totalPages = Math.ceil(totalElements / pageSize);

  const rawContent = await sharedStudy().dailyDevotion.findMany({
    where: whereClause,
    orderBy: { displayDate: "desc" },
    skip: pageNum * pageSize,
    take: pageSize,
    ...(data?.listPreview === true && !includeSource
      ? { select: dailyDevotionCardSelect }
      : { include: { user: { select: { firstName: true, lastName: true, username: true } } } }),
  });

  const shapedContent = rawContent.map(({ user, ...record }) => ({
    ...shapeDailyDevotion(record),
    creatorName: user
      ? `${user.firstName || ""} ${user.lastName || ""}`.trim() || user.username
      : "System",
  }));
  const content = serializeBigInt(
    data?.listPreview === true
      ? (await localizeListPreviews(shapedContent, lang, 'devotion'))
          .map(row => toDailyDevotionListItem(row, includeSource))
      : await localizeAdminContent(shapedContent, lang, translateDailyDevotionContent, includeSource),
  );

  return {
    status: 200,
    message: "Daily devotions fetched successfully",
    data: {
      content,
      currentPage: pageNum,
      pageSize,
      totalElements,
      totalPages,
      hasNext: pageNum < totalPages - 1,
      hasPrevious: pageNum > 0,
      isFirst: pageNum === 0,
      isLast: pageNum >= totalPages - 1,
    },
  };
};

// ── Site Settings ─────────────────────────────────────────────────────────────

export const getSiteSetting = async (data) => {
  const { key } = data;
  if (!key) {
    return { status: 400, message: "Setting key is required" };
  }
  const setting = await prisma.siteSetting.findUnique({ where: { key } });
  return {
    status: 200,
    message: "Setting retrieved successfully",
    data: setting ? serializeBigInt(setting) : null,
  };
};

export const setSiteSetting = async (data, adminId) => {
  const { key, value } = data;
  if (!key || value === undefined) {
    return { status: 400, message: "Key and value are required" };
  }
  if (typeof key === 'string' && key.startsWith(BIBLE_DOWNLOAD_SETTING_PREFIX)) {
    return { status: 400, message: 'Use Bible Downloads to change this setting' };
  }
  const setting = await prisma.siteSetting.upsert({
    where: { key },
    update: { value: String(value), updatedBy: adminId },
    create: { key, value: String(value), updatedBy: adminId },
  });
  return {
    status: 200,
    message: "Setting saved successfully",
    data: serializeBigInt(setting),
  };
};

export const deleteDailyDevotion = async (data) => {
  const { devotionId, id } = data;
  const targetId = devotionId || id;
  if (!targetId) {
    return { status: 400, message: "Devotion ID is required" };
  }

  await prisma.dailyDevotion.delete({ where: { id: BigInt(targetId) } });
  return { status: 200, message: "Daily devotion deleted successfully" };
};

// ── Lordsbook Daily Exegesis CRUD ─────────────────────────────────────────────

export const addDailyExegesis = async (data, adminId) => {
  const {
    id,
    title,
    passageReference,
    introduction,
    contextSummary,
    teachingBody,
    application,
    prayer,
    tags,
    displayDate,
    displayTime,
    published,
  } = data;

  if (!title || !passageReference || !teachingBody || !displayDate) {
    return {
      status: 400,
      message:
        "title, passageReference, teachingBody, and displayDate are required",
    };
  }

  const payload = {
    title,
    passageReference,
    introduction: introduction || null,
    contextSummary: contextSummary || null,
    teachingBody,
    application: application || null,
    prayer: prayer || null,
    tags: tags || null,
    displayDate: parseLocalDate(displayDate),
    displayTime: displayTime ? new Date(displayTime) : null,
    isPublished: published ?? true,
  };

  let dailyExegesis;
  if (id) {
    const where = { id: BigInt(id) };
    const previous = await prisma.dailyExegesis.findUnique({ where });
    if (!previous) return { status: 404, message: "Daily exegesis not found" };
    const patch = changedFields(previous, payload);
    dailyExegesis = Object.keys(patch).length
      ? await prisma.dailyExegesis.update({ where, data: { ...patch, updatedBy: adminId } })
      : previous;
  } else {
    dailyExegesis = await prisma.dailyExegesis.create({ data: { ...payload, createdBy: adminId } });
  }

  const msg = id
    ? "Daily exegesis updated successfully"
    : "Daily exegesis added successfully";
  return { status: 200, message: msg, data: serializeBigInt(dailyExegesis) };
};

export const getAllDailyExegesis = async (data) => {
  const {
    page = 0,
    size = 12,
    startDate,
    endDate,
    smartDefault,
    futureDays = 2,
    lang,
    includeSource = false,
  } = data || {};
  const pageNum = parseInt(page) || 0;
  const pageSize = Math.min(parseInt(size) || 12, 50);

  const whereClause = {};

  if (smartDefault) {
    const today = utcToday();
    const futureDate = utcToday(futureDays || 2);

    whereClause.OR = [
      { displayDate: { gte: today, lte: futureDate }, isPublished: true },
      { displayDate: { lt: today }, isPublished: true },
    ];
  } else {
    if (startDate)
      whereClause.displayDate = {
        ...whereClause.displayDate,
        gte: parseLocalDate(startDate),
      };
    if (endDate)
      whereClause.displayDate = {
        ...whereClause.displayDate,
        lte: parseLocalDate(endDate),
      };
  }

  const totalElements = await prisma.dailyExegesis.count({
    where: whereClause,
  });
  const totalPages = Math.ceil(totalElements / pageSize);

  const rawContent = await prisma.dailyExegesis.findMany({
    where: whereClause,
    orderBy: { displayDate: "desc" },
    skip: pageNum * pageSize,
    take: pageSize,
  });

  return {
    status: 200,
    message: "Daily exegesis fetched successfully",
    data: {
      content: serializeBigInt(
        data?.listPreview === true
          ? await localizeListPreviews(rawContent, lang, 'exegesis')
          : await localizeAdminContent(
          rawContent,
          lang,
          translateDailyExegesisContent,
          includeSource,
        ),
      ),
      currentPage: pageNum,
      pageSize,
      totalElements,
      totalPages,
      hasNext: pageNum < totalPages - 1,
      hasPrevious: pageNum > 0,
      isFirst: pageNum === 0,
      isLast: pageNum >= totalPages - 1,
    },
  };
};

export const deleteDailyExegesis = async (data) => {
  const { exegesisId, id } = data;
  const targetId = exegesisId || id;
  if (!targetId) {
    return { status: 400, message: "Daily exegesis ID is required" };
  }

  await prisma.dailyExegesis.delete({ where: { id: BigInt(targetId) } });
  return { status: 200, message: "Daily exegesis deleted successfully" };
};
