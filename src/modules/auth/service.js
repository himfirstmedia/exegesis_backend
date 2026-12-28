import { prisma } from "../../config/db.js";
import { withDbRetry } from "../../utils/dbRetry.js";
import bcrypt from "bcryptjs";
import Stripe from "stripe";
import crypto from "crypto";
import {
  generateToken,
  verifyToken,
  generateGoogleRegistrationProof,
  verifyGoogleRegistrationProof,
  generatePasswordSetProof,
  verifyPasswordSetProof,
  generateSixDigitCode,
  serializeBigInt,
} from "../../utils/helpers.js";
import {
  hashCode,
  codeMatches,
  EMAIL_VERIFICATION_TTL_MS,
  PASSWORD_RESET_TTL_MS,
} from "../../utils/codes.js";
import { validatePassword, PASSWORD_REQUIREMENTS_MESSAGE } from "../../utils/passwordPolicy.js";
import { emailTemplates } from "../../utils/emailTemplates.js";
import { OAuth2Client } from "google-auth-library";
import { decodeImageUpload } from "./imageUpload.js";
import {
  uploadObject,
  deleteObject,
  deleteStoredMedia,
  contentTypeForExtension,
} from "../../services/objectStorage.js";
import {
  ACCOUNT_DELETE_SOURCES,
  deleteUserAccount,
} from "../../services/accountDeletion.js";



const stripe = new Stripe(process.env.STRIPE_SECRET_KEY);
const googleOAuthClient = new OAuth2Client();

// Role ids from the `role` table seeded by prisma/seed.js:
//   1 = ADMIN, 2 = USER. Self-registration may only ever create a USER.
const ADMIN_ROLE_ID = 1n;
const DEFAULT_REGISTRATION_ROLE = 2n;

const getGoogleOAuthAudiences = () => {
  const configured = [
    process.env.GOOGLE_OAUTH_CLIENT_IDS,
    process.env.GOOGLE_CLIENT_ID,
    process.env.GOOGLE_WEB_CLIENT_ID,
  ];
  return [...new Set(
    configured
      .flatMap((value) => String(value || "").split(","))
      .map((value) => value.trim())
      .filter(Boolean),
  )];
};

export const googleLogin = async (data, deviceInfo = null) => {
  const { idToken } = data;
  if (!idToken) return { status: 400, message: "Google ID token is required" };

  const audiences = getGoogleOAuthAudiences();
  if (!audiences.length) {
    console.error("[Auth] Google OAuth has no configured client ID audience");
    return { status: 500, message: "Google login is not configured" };
  }

  let payload;
  try {
    const ticket = await googleOAuthClient.verifyIdToken({
      idToken,
      audience: audiences,
    });
    payload = ticket.getPayload();
  } catch {
    return { status: 401, message: "Invalid Google ID token" };
  }

  if (!payload?.sub) return { status: 401, message: "Invalid Google identity" };
  if (!payload.email || payload.email_verified !== true) {
    return { status: 401, message: "Google email is not verified" };
  }

  const googleSubject = payload.sub;
  const googleEmail = payload.email.toLowerCase();
  const googleFirstName = payload.given_name || "Google";
  const googleLastName = payload.family_name || "User";
  const googlePhoto = payload.picture || null;

  const existingUser = await prisma.systemUser.findFirst({
    where: { email: googleEmail.toLowerCase() },
  });

  if (existingUser) {
    const role = await prisma.role.findFirst({ where: { id: existingUser.userRole } });

    const now = new Date();
    await prisma.systemUser.update({
      where: { id: existingUser.id },
      data: {
        lastLogin: now,
        isLoggedIn: true,
        loginCount: (existingUser.loginCount || 0n) + 1n,
      },
    });

    if (deviceInfo) {
      await logSuccessfulLogin(existingUser, deviceInfo);
    }

    const token = generateToken(existingUser);

    return {
      status: 200,
      message: "Google login successful",
      data: {
        token,
        tokenType: "Bearer",
        id: existingUser.id,
        username: existingUser.username,
        email: existingUser.email,
        firstName: existingUser.firstName,
        lastName: existingUser.lastName,
        profilePhotoUrl: existingUser.profilePhotoUrl,
        coverPhotoUrl: existingUser.coverPhotoUrl,
        userRole: Number(existingUser.userRole),
        roleName: role?.roleName || "Member",
        subscriptionTier: existingUser.subscriptionTier,
        accessExpiresAt: existingUser.accessExpiresAt ? existingUser.accessExpiresAt.toISOString() : null,
      },
    };
  }

  const registrationProof = generateGoogleRegistrationProof({
    googleSubject,
    email: googleEmail,
    firstName: googleFirstName,
    lastName: googleLastName,
    photoUrl: googlePhoto,
  });

  return {
    status: 201,
    message: "New Google user - please complete registration",
    data: {
      needsRegistration: true,
      registrationProof,
      // Released clients submit this field back unchanged. It is now the
      // short-lived proof, never the raw Google token.
      googleId: registrationProof,
      email: googleEmail,
      firstName: googleFirstName,
      lastName: googleLastName,
      photoUrl: googlePhoto,
    },
  };
};

export const completeGoogleRegistration = async (data, deviceInfo = null) => {
  const { registrationProof, googleId, username, password, phoneNumber, gender } = data;

  const registrationCredential = registrationProof || googleId;
  if (!registrationCredential) {
    return { status: 400, message: "Google registration proof is required" };
  }
  if (!username) {
    return { status: 400, message: "Username is required" };
  }
  if (!password) {
    return { status: 400, message: "Password is required" };
  }

  let identity = verifyGoogleRegistrationProof(registrationCredential);
  // A user can cross the deployment boundary between the two registration
  // requests. Verify a legacy raw Google token rather than trusting its fields.
  if (!identity && googleId) {
    try {
      const ticket = await googleOAuthClient.verifyIdToken({
        idToken: googleId,
        audience: getGoogleOAuthAudiences(),
      });
      const payload = ticket.getPayload();
      if (payload?.sub && payload.email && payload.email_verified === true) {
        identity = {
          googleSubject: payload.sub,
          email: payload.email.toLowerCase(),
          firstName: payload.given_name || "Google",
          lastName: payload.family_name || "User",
          photoUrl: payload.picture || null,
        };
      }
    } catch {
      // The common invalid-proof response below intentionally hides details.
    }
  }
  if (!identity?.googleSubject || !identity.email) {
    return { status: 401, message: "Invalid or expired Google registration proof" };
  }
  const {
    email: verifiedEmail,
    firstName: verifiedFirstName,
    lastName: verifiedLastName,
    photoUrl: verifiedPhotoUrl,
  } = identity;

  const googlePasswordError = validatePassword(password);
  if (googlePasswordError) {
    return { status: 400, message: googlePasswordError };
  }

  const existingUsername = await prisma.systemUser.findFirst({ where: { username: username.toLowerCase() } });
  if (existingUsername) {
    return { status: 401, message: "Username already exists, try another one" };
  }

  const userEmail = verifiedEmail.toLowerCase();
  
  const existingEmail = await prisma.systemUser.findFirst({ where: { email: userEmail } });
  if (existingEmail) {
    if (existingEmail.email.endsWith('@google.com')) {
      const updatedUser = await prisma.systemUser.update({
        where: { id: existingEmail.id },
        data: {
          username: username.toLowerCase(),
          firstName: verifiedFirstName || existingEmail.firstName,
          lastName: verifiedLastName || existingEmail.lastName,
          profilePhotoUrl: verifiedPhotoUrl || existingEmail.profilePhotoUrl,
        },
      });
      
      const role = await prisma.role.findFirst({ where: { id: updatedUser.userRole } });
      await prisma.systemUser.update({
        where: { id: updatedUser.id },
        data: { isLoggedIn: true, loginCount: (updatedUser.loginCount || 0n) + 1n, lastLogin: new Date() },
      });

      const token = generateToken(updatedUser);
      return {
        status: 200,
        message: "Login successful",
        data: {
          token,
          tokenType: "Bearer",
          id: updatedUser.id,
          username: updatedUser.username,
          email: updatedUser.email,
          firstName: updatedUser.firstName,
          lastName: updatedUser.lastName,
          profilePhotoUrl: updatedUser.profilePhotoUrl,
          coverPhotoUrl: updatedUser.coverPhotoUrl,
          userRole: Number(updatedUser.userRole),
          roleName: role?.roleName || "Member",
          subscriptionTier: updatedUser.subscriptionTier,
          accessExpiresAt: updatedUser.accessExpiresAt ? updatedUser.accessExpiresAt.toISOString() : null,
        },
      };
    }
    return { status: 401, message: "Email already exists" };
  }

  const hashedPassword = await bcrypt.hash(password, 12);

  const user = await prisma.systemUser.create({
    data: {
      username: username.toLowerCase(),
      email: userEmail,
      password: hashedPassword,
      firstName: verifiedFirstName || "Google",
      lastName: verifiedLastName || "User",
      phoneNumber: phoneNumber || "",
      gender: gender || "Not specified",
      userRole: DEFAULT_REGISTRATION_ROLE,
      emailVerified: true,
      status: true,
      loginCount: 0n,
      profilePhotoUrl: verifiedPhotoUrl || null,
      subscriptionTier: "free",
    },
  });

  // Create Stripe customer instantly so the free tier is linked from the start
  try {
    const stripeCustomer = await stripe.customers.create({
      email: user.email,
      name: `${user.firstName} ${user.lastName}`.trim(),
      metadata: { userId: user.id, tier: "free" },
    });
    await prisma.systemUser.update({
      where: { id: user.id },
      data: { stripeCustomerId: stripeCustomer.id },
    });
  } catch (stripeError) {
    console.warn("[Auth] Failed to create Stripe customer during Google registration:", stripeError.message);
  }

  const role = await prisma.role.findFirst({ where: { id: user.userRole } });

  const now = new Date();
  await prisma.systemUser.update({
    where: { id: user.id },
    data: {
      lastLogin: now,
      isLoggedIn: true,
      loginCount: 1n,
    },
  });

  if (deviceInfo) {
    await logSuccessfulLogin(user, deviceInfo);
  }

  const token = generateToken(user);

  return {
    status: 200,      message: "Account created successfully",
      data: {
        token,
        tokenType: "Bearer",
        id: user.id,
        username: user.username,
        email: user.email,
        firstName: user.firstName,
        lastName: user.lastName,
        profilePhotoUrl: user.profilePhotoUrl,
        coverPhotoUrl: user.coverPhotoUrl,
      userRole: Number(user.userRole),
      roleName: role?.roleName || "Member",
      subscriptionTier: user.subscriptionTier,
      accessExpiresAt: user.accessExpiresAt ? user.accessExpiresAt.toISOString() : null,
    },
  };
};

const normalizeRegistrationEmail = value => typeof value === "string" ? value.trim().toLowerCase() : "";
const isRegistrationEmail = email => /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email);

// Use exact case-insensitive equality, not a LIKE pattern: addresses can
// contain literal underscores or percent signs.
const registrationEmailExists = async (email) => {
  const rows = await prisma.$queryRaw`
    SELECT 1 AS present FROM system_users WHERE lower(email) = ${email} LIMIT 1
  `;
  return rows.length > 0;
};

const duplicateRegistrationEmail = () => ({
  status: 409,
  message: "Email already exists, try another email address",
  data: { reason: "email_exists" },
});

export const checkEmailAvailability = async (data) => {
  const email = normalizeRegistrationEmail(data?.email);
  if (!isRegistrationEmail(email)) {
    return { status: 400, message: "Enter a valid email address" };
  }
  const existingUser = await prisma.systemUser.findFirst({
    where: { email },
    select: { emailVerified: true },
  });
  return {
    status: 200,
    message: existingUser ? "Email already exists" : "Email is available",
    data: {
      available: !existingUser,
      verified: existingUser?.emailVerified === true,
    },
  };
};

export const register = async (data) => {
  const { username, password, firstName, lastName, phoneNumber, dateOfBirth, gender } = data;
  const email = normalizeRegistrationEmail(data.email);

  if (!isRegistrationEmail(email)) {
    return { status: 400, message: "Enter a valid email address" };
  }
  if (!password) {
    return { status: 400, message: "Password is required" };
  }

  const passwordError = validatePassword(password, { requireSymbol: false });
  if (passwordError) {
    return { status: 400, message: passwordError };
  }

  if (await registrationEmailExists(email)) return duplicateRegistrationEmail();

  const existingUser = await prisma.systemUser.findFirst({ where: { username } });
  if (existingUser) {
    return { status: 401, message: "Username already exists, try another one" };
  }

  const hashedPassword = await bcrypt.hash(password, 10);
  const code = generateSixDigitCode();
  const expiresAt = new Date(Date.now() + EMAIL_VERIFICATION_TTL_MS);

  const user = await prisma.systemUser.create({
    data: {
      username,
      email,
      password: hashedPassword,
      firstName,
      lastName,
      phoneNumber: phoneNumber || "",
      ...(dateOfBirth && !isNaN(Date.parse(dateOfBirth)) && { dateOfBirth: new Date(dateOfBirth) }),
      gender: gender || "Not specified",
      // Public self-registration always creates a standard member account.
      // A caller-supplied `userRole` must never be honoured here, otherwise
      // anyone could register themselves as an admin.
      userRole: DEFAULT_REGISTRATION_ROLE,
      emailVerified: false,
      status: true,
      loginCount: 0n,
      subscriptionTier: "free",
    },
  }).catch(error => {
    // A competing signup can claim this address after the read above.
    const target = error?.meta?.target;
    if (error?.code === "P2002" &&
        (Array.isArray(target) ? target.includes("email") : target === "system_users_email_key")) return null;
    throw error;
  });
  if (!user) return duplicateRegistrationEmail();

  // Create Stripe customer instantly so the free tier is linked from the start
  try {
    const stripeCustomer = await stripe.customers.create({
      email: user.email,
      name: `${user.firstName} ${user.lastName}`.trim(),
      metadata: { userId: user.id, tier: "free" },
    });
    await prisma.systemUser.update({
      where: { id: user.id },
      data: { stripeCustomerId: stripeCustomer.id },
    });
  } catch (stripeError) {
    console.warn("[Auth] Failed to create Stripe customer during registration:", stripeError.message);
  }

  await prisma.verification.create({
    data: {
      code: hashCode(code),
      verificationType: "Email Verification",
      emailAddress: user.email,
      createdBy: user.id,
      expiresAt,
      status: false,
    },
  });

  const verificationEmail = await emailTemplates.verification(code, user.firstName, data.lang);

  await prisma.message.create({
    data: {
      message: verificationEmail.html,
      textMessage: verificationEmail.text,
      recipient: user.email,
      subject: verificationEmail.subject,
      status: "PENDING",
      sendCount: 0n,
      createdBy: user.id,
    },
  });

  return { status: 200, message: "Account created successfully, please verify your email before logging in" };
};

const markEmailVerified = (user, data = {}) => prisma.systemUser.update({
  where: { id: user.id, email: user.email },
  data: { ...data, emailVerified: true },
}).catch(error => {
  if (error.code === "P2025") return null;
  throw error;
});

export const verifyAccount = async (data) => {
  const { email, code } = data;

  if (!email || !code) {
    return { status: 400, message: "Email and code are required" };
  }

  // Return the routing decision with the verified session. Older readers can
  // have a study but no setup receipt; independent readers need no study.
  const user = await prisma.systemUser.findFirst({
    where: { email: email.toLowerCase() },
    include: {
      labSetupCompletion: { select: { firstSessionId: true, path: true } },
      exegesisSessions: { select: { id: true }, take: 1 },
    },
  });
  if (!user) {
    return { status: 404, message: "User with the provided email does not exist" };
  }

  const verification = await prisma.verification.findFirst({
    where: {
      emailAddress: user.email,
      verificationType: "Email Verification",
      status: false,
    },
    // Re-sending creates a newer row: only the latest code stays usable, while
    // older rows still count toward the resend cap.
    orderBy: [{ createdOn: "desc" }, { id: "desc" }],
  });

  if (!verification || !codeMatches(code, verification.code)) {
    return { status: 400, message: "Invalid verification code" };
  }

  if (new Date() > verification.expiresAt) {
    return { status: 400, message: "Verification code has expired" };
  }

  await prisma.verification.update({
    where: { id: verification.id },
    data: { status: true },
  });

  if (!await markEmailVerified(user, { isLoggedIn: true })) {
    return { status: 400, message: "Email changed. Request a new verification code." };
  }

  const role = await prisma.role.findFirst({ where: { id: user.userRole } });
  const token = generateToken(user);

  return {
    status: 200,
    message: "Email verified successfully",
    data: {
      setupCompleted: user.labSetupCompletion
        ? user.labSetupCompletion.path === "read" || Boolean(user.labSetupCompletion.firstSessionId)
        : Boolean(user.exegesisSessions?.length),
      token,
      tokenType: "Bearer",
      id: user.id,
      username: user.username,
      email: user.email,
      firstName: user.firstName,
      lastName: user.lastName,
      profilePhotoUrl: user.profilePhotoUrl,
      coverPhotoUrl: user.coverPhotoUrl,
      userRole: Number(user.userRole),
      roleName: role?.roleName || "Member",
      subscriptionTier: user.subscriptionTier,
      accessExpiresAt: user.accessExpiresAt ? user.accessExpiresAt.toISOString() : null,
    },
  };
};

export const verifyCode = async (data) => {
  const { email, code } = data;

  if (!email || !code) {
    return { status: 400, message: "Email and code are required" };
  }

  const user = await prisma.systemUser.findFirst({ where: { email: email.toLowerCase() } });
  if (!user) {
    return { status: 404, message: "User with the provided email does not exist" };
  }

  const verification = await prisma.verification.findFirst({
    where: {
      emailAddress: user.email,
      verificationType: "Email Verification",
      status: false,
    },
    orderBy: [{ createdOn: "desc" }, { id: "desc" }],
  });

  if (!verification || !codeMatches(code, verification.code)) {
    return { status: 400, message: "Invalid verification code" };
  }

  if (new Date() > verification.expiresAt) {
    return { status: 400, message: "Verification code has expired" };
  }

  const allPendingCodes = await prisma.verification.findMany({
    where: {
      emailAddress: user.email,
      verificationType: "Email Verification",
      status: false,
    },
  });

  if (allPendingCodes.length > 0) {
    await prisma.verification.updateMany({
      where: {
        emailAddress: user.email,
        verificationType: "Email Verification",
        status: false,
      },
      data: { status: true },
    });
  }

  if (!await markEmailVerified(user)) {
    return { status: 400, message: "Email changed. Request a new verification code." };
  }

  // Issue a short-lived proof that the caller proved control of this inbox.
  // `set-password` requires it, so knowing an email address is never enough
  // to take over an account.
  const passwordSetProof = generatePasswordSetProof({
    email: user.email,
    userId: String(user.id),
  });

  return {
    status: 200,
    message: "Verification code has been verified",
    data: { passwordSetProof },
  };
};

export const login = async (data, deviceInfo = null) => {
  const { username, password } = data;

  if (!username || !password) {
    return { status: 400, message: "Username and password are required" };
  }

  const user = await prisma.systemUser.findFirst({
    where: { OR: [{ username }, { email: username.toLowerCase() }] },
  });

  if (!user) {
    if (deviceInfo) {
      await logFailedLoginAttempt(username, deviceInfo);
    }
    return { status: 401, message: "Incorrect username or password" };
  }

  if (!user.emailVerified) {
    const existingCodes = await prisma.verification.findMany({
      where: {
        emailAddress: user.email,
        verificationType: "Email Verification",
        status: false,
        // Expired codes must not count towards the resend cap: without this,
        // a reader who lets three codes expire can never receive another one.
        expiresAt: { gt: new Date() },
      },
    });

    if (existingCodes.length <= 2) {
      const code = generateSixDigitCode();
      const expiresAt = new Date(Date.now() + EMAIL_VERIFICATION_TTL_MS);

      const verificationEmail = await emailTemplates.verification(code, user.firstName, data.lang);

      await prisma.message.create({
        data: {
          message: verificationEmail.html,
          textMessage: verificationEmail.text,
          recipient: user.email,
          subject: verificationEmail.subject,
          status: "PENDING",
          sendCount: 0n,
          createdBy: user.id,
        },
      });

      await prisma.verification.create({
        data: {
          code: hashCode(code),
          verificationType: "Email Verification",
          emailAddress: user.email,
          createdBy: user.id,
          expiresAt,
          status: false,
        },
      });
    }

    return { 
      status: 405, 
      message: "Email not verified. A verification code has been sent to your email. Please verify before logging in.",
      data: { needsVerification: true, email: user.email }
    };
  }

  const isValidPassword = await bcrypt.compare(password, user.password);
  if (!isValidPassword) {
    if (deviceInfo) {
      await logFailedLoginAttempt(username, deviceInfo);
    }
    return { status: 401, message: "Incorrect username or password" };
  }

  const role = await prisma.role.findFirst({ where: { id: user.userRole } });

  const now = new Date();
  await prisma.systemUser.update({
    where: { id: user.id },
    data: {
      lastLogin: now,
      isLoggedIn: true,
      loginCount: (user.loginCount || 0n) + 1n,
    },
  });

  if (deviceInfo) {
    await logSuccessfulLogin(user, deviceInfo);
  }

  const token = generateToken(user);

  return {
    status: 200,
    message: "Login successful",
    data: {
      token,
      tokenType: "Bearer",
      id: user.id,
      username: user.username,
      email: user.email,
      firstName: user.firstName,
      lastName: user.lastName,
      profilePhotoUrl: user.profilePhotoUrl,
      coverPhotoUrl: user.coverPhotoUrl,
      userRole: Number(user.userRole),
      roleName: role?.roleName || "Member",
      // Include subscription info so the client doesn't need a separate
      // /subscriptions/status call right after login — eliminates the race
      // condition where gated screens see tier='free' before the fetch resolves.
      subscriptionTier: user.subscriptionTier,
      accessExpiresAt: user.accessExpiresAt ? user.accessExpiresAt.toISOString() : null,
      // Client must route to the forced password-change screen when true
      mustChangePassword: !!user.mustChangePassword,
    },
  };
};

const logSuccessfulLogin = async (user, deviceInfo) => {
  try {
    await prisma.activity.create({
      data: {
        userId: String(user.id),
        username: user.username,
        email: user.email,
        ip: deviceInfo.ip || null,
        userAgent: deviceInfo.userAgent || null,
        browserName: deviceInfo.browserName || null,
        os: deviceInfo.os || null,
        deviceType: deviceInfo.deviceType || null,
        deviceName: deviceInfo.deviceName || null,
        engine: deviceInfo.engine || null,
        locale: deviceInfo.locale || null,
        success: true,
        loggedInAt: new Date(),
      },
    });
  } catch (error) {
    console.error("Error logging login activity:", error);
  }
};

const logFailedLoginAttempt = async (username, deviceInfo) => {
  try {
    const user = await prisma.systemUser.findFirst({
      where: { OR: [{ username }, { email: username.toLowerCase() }] },
    });

    await prisma.activity.create({
      data: {
        userId: user ? String(user.id) : null,
        username: username,
        email: user?.email || null,
        ip: deviceInfo.ip || null,
        userAgent: deviceInfo.userAgent || null,
        browserName: deviceInfo.browserName || null,
        os: deviceInfo.os || null,
        deviceType: deviceInfo.deviceType || null,
        deviceName: deviceInfo.deviceName || null,
        engine: deviceInfo.engine || null,
        locale: deviceInfo.locale || null,
        success: false,
        failureReason: "Invalid credentials",
        loggedInAt: new Date(),
      },
    });
  } catch (error) {
    console.error("Error logging failed login attempt:", error);
  }
};

export const logFailedLogin = async (data) => {
  const { username, deviceInfo } = data;
  
  if (!username || !deviceInfo) {
    return { status: 400, message: "Username and device info are required" };
  }

  await logFailedLoginAttempt(username, deviceInfo);
  return { status: 200, message: "Failed login logged" };
};

export const refreshToken = async (userId) => {
  // Retry transient DB blips — a failed refresh must not be mistaken for a
  // logged-out user (the app only ends the session on explicit 401/403).
  const user = await withDbRetry(() =>
    prisma.systemUser.findUnique({ where: { id: userId } }),
  );

  if (!user || !user.isLoggedIn) {
    return { status: 401, message: "Cannot refresh token: User is logged out" };
  }

  const role = await prisma.role.findFirst({ where: { id: user.userRole } });
  const token = generateToken(user);

  return {
    status: 200,
    message: "Token refreshed successfully",
    data: {
      token,
      tokenType: "Bearer",
      id: user.id,
      username: user.username,
      email: user.email,
      firstName: user.firstName,
      lastName: user.lastName,
      profilePhotoUrl: user.profilePhotoUrl,
      coverPhotoUrl: user.coverPhotoUrl,
      userRole: Number(user.userRole),
      roleName: role?.roleName || "Member",
    },
  };
};

export const logout = async (userId) => {
  await prisma.systemUser.update({
    where: { id: userId },
    data: {
      isLoggedIn: false,
      lastLogin: new Date(),
    },
  });

  await prisma.activity.updateMany({
    where: { userId, loggedOutAt: null },
    data: { loggedOutAt: new Date() },
  });

  return { status: 200, message: "Logout successful" };
};

export const getCurrentUser = async (userId) => {
  const user = await prisma.systemUser.findUnique({ where: { id: userId } });
  if (!user) {
    return { status: 404, message: "User not found" };
  }
  
  return { status: 200, message: "User details fetched successfully", data: { ...serializeBigInt(user), password: null } };
};

export const updateCurrentUser = async (userId, data) => {
  const user = await prisma.systemUser.findUnique({ where: { id: userId } });
  if (!user) {
    return { status: 404, message: "User not found" };
  }

  const updateData = {};
  if (data.firstName) updateData.firstName = data.firstName;
  if (data.lastName) updateData.lastName = data.lastName;
  if (data.middleName !== undefined) updateData.middleName = data.middleName;
  if (data.dateOfBirth && !isNaN(Date.parse(data.dateOfBirth))) updateData.dateOfBirth = new Date(data.dateOfBirth);
  if (data.gender) updateData.gender = data.gender;
  if (data.maritalStatus !== undefined) updateData.maritalStatus = data.maritalStatus;
  const newEmail = typeof data.email === "string" ? data.email.trim().toLowerCase() : "";
  if (newEmail && newEmail !== user.email.toLowerCase()) {
    const existingEmail = await prisma.systemUser.findFirst({
      where: { email: newEmail, id: { not: user.id } },
    });
    if (existingEmail) {
      return { status: 400, message: "Email already exists" };
    }
    updateData.email = newEmail;
    updateData.emailVerified = false;
  }
  if (data.phoneNumber) updateData.phoneNumber = data.phoneNumber;
  if (data.alternativePhone !== undefined) updateData.alternativePhone = data.alternativePhone;
  if (data.ministryGroup !== undefined) updateData.ministryGroup = data.ministryGroup;
  if (data.servicePosition !== undefined) updateData.servicePosition = data.servicePosition;
  if (data.spiritualGifts !== undefined) updateData.spiritualGifts = data.spiritualGifts;
  if (data.emergencyContactName !== undefined) updateData.emergencyContactName = data.emergencyContactName;
  if (data.emergencyContactPhone !== undefined) updateData.emergencyContactPhone = data.emergencyContactPhone;
  if (data.emergencyContactRelationship !== undefined) updateData.emergencyContactRelationship = data.emergencyContactRelationship;
  updateData.updatedOn = new Date();
  updateData.updatedBy = user.id;

  const updatedUser = await prisma.systemUser.update({
    where: { id: user.id },
    data: updateData,
  });

  updatedUser.password = null;
  return { status: 200, message: "Your profile updated successfully", data: updatedUser };
};

export const uploadCoverPhoto = async (userId, data) => {
  const decoded = decodeImageUpload(data?.coverPhoto, "coverPhoto");
  if (decoded.error) return decoded.error;
  const { buffer, extension: ext } = decoded;
  const key = `covers/${crypto.randomUUID()}.${ext}`;

  const user = await prisma.systemUser.findUnique({
    where: { id: userId },
    select: { coverPhotoUrl: true },
  });
  if (!user) return { status: 404, message: "User not found" };

  let stored;
  try {
    stored = await uploadObject({
      key,
      buffer,
      contentType: contentTypeForExtension(ext),
    });
  } catch (error) {
    console.error("Cover photo upload failed:", error);
    return { status: 500, message: "Failed to store cover photo" };
  }

  const coverPhotoUrl = stored.url;

  let updatedUser;
  try {
    updatedUser = await prisma.systemUser.update({
      where: { id: userId },
      data: {
        coverPhotoUrl,
        updatedOn: new Date(),
        updatedBy: userId,
      },
    });
  } catch (error) {
    await deleteObject(stored.key, stored.storage).catch((cleanupError) =>
      console.error("Failed to clean up unreferenced cover photo:", cleanupError),
    );
    throw error;
  }

  await deleteStoredMedia(user.coverPhotoUrl).catch((error) =>
    console.error("Failed to delete previous cover photo:", error),
  );

  return {
    status: 200,
    message: "Cover photo updated successfully",
    data: { coverPhotoUrl: updatedUser.coverPhotoUrl },
  };
};

export const uploadProfilePhoto = async (userId, data) => {
  const decoded = decodeImageUpload(data?.profilePhoto, "profilePhoto");
  if (decoded.error) return decoded.error;
  const { buffer, extension } = decoded;
  const key = `profile-photos/${crypto.randomUUID()}.${extension}`;

  const user = await prisma.systemUser.findUnique({
    where: { id: userId },
    select: { profilePhotoUrl: true },
  });
  if (!user) return { status: 404, message: "User not found" };

  let stored;
  try {
    stored = await uploadObject({
      key,
      buffer,
      contentType: contentTypeForExtension(extension),
    });
  } catch (error) {
    console.error("Profile photo upload failed:", error);
    return { status: 500, message: "Failed to store profile photo" };
  }

  const profilePhotoUrl = stored.url;
  let updatedUser;
  try {
    updatedUser = await prisma.systemUser.update({
      where: { id: userId },
      data: {
        profilePhotoUrl,
        updatedOn: new Date(),
        updatedBy: userId,
      },
    });
  } catch (error) {
    await deleteObject(stored.key, stored.storage).catch((cleanupError) =>
      console.error("Failed to clean up unreferenced profile photo:", cleanupError),
    );
    throw error;
  }

  await deleteStoredMedia(user.profilePhotoUrl).catch((error) =>
    console.error("Failed to delete previous profile photo:", error),
  );

  return {
    status: 200,
    message: "Profile photo updated successfully",
    data: { profilePhotoUrl: updatedUser.profilePhotoUrl },
  };
};

export const resendVerification = async (data) => {
  const { email } = data;
  if (!email) {
    return { status: 400, message: "Email is required to generate verification code" };
  }

  const user = await prisma.systemUser.findFirst({ where: { email: email.toLowerCase() } });
  if (!user) {
    return { status: 404, message: "User with the provided email does not exist" };
  }

  const existingCodes = await prisma.verification.findMany({
    where: {
      emailAddress: user.email,
      verificationType: "Email Verification",
      status: false,
      // Only unexpired codes should block a resend.
      expiresAt: { gt: new Date() },
    },
  });

  if (existingCodes.length > 2) {
    return { status: 201, message: "A verification code has already been sent to your email. Please check your inbox or spam." };
  }

  const code = generateSixDigitCode();
  const expiresAt = new Date(Date.now() + EMAIL_VERIFICATION_TTL_MS);

  const verificationEmail = await emailTemplates.verification(code, user.firstName, data.lang);

  await prisma.message.create({
    data: {
      message: verificationEmail.html,
      textMessage: verificationEmail.text,
      recipient: user.email,
      subject: verificationEmail.subject,
      status: "PENDING",
      sendCount: 0n,
      createdBy: user.id,
    },
  });

  await prisma.verification.create({
    data: {
      code: hashCode(code),
      verificationType: "Email Verification",
      emailAddress: user.email,
      createdBy: user.id,
      expiresAt,
      status: false,
    },
  });

  return { status: 200, message: "New verification code generated and sent to your email" };
};

export const setPassword = async (data) => {
  const { email, password, passwordSetProof } = data;
  if (!email || !password) {
    return { status: 400, message: "Email and password are required" };
  }

  const passwordError = validatePassword(password);
  if (passwordError) {
    return { status: 400, message: passwordError };
  }

  const user = await prisma.systemUser.findFirst({ where: { email: email.toLowerCase() } });
  if (!user) {
    return { status: 404, message: "User with the provided email does not exist" };
  }

  // Setting a password must be backed by proof that the caller controls this
  // inbox. The proof is minted by `verify-code` after a valid code is
  // submitted, and is bound to this email address.
  if (!passwordSetProof) {
    return {
      status: 400,
      message: "Email verification is required before setting a password",
    };
  }

  const proof = verifyPasswordSetProof(passwordSetProof);
  if (!proof || proof.email !== user.email) {
    return {
      status: 400,
      message: "Email verification is invalid or has expired. Please verify your email again.",
    };
  }

  const hashedPassword = await bcrypt.hash(password, 10);
  await prisma.systemUser.update({
    where: { id: user.id },
    data: {
      password: hashedPassword,
      updatedOn: new Date(),
      updatedBy: user.id,
    },
  });

  return { status: 200, message: "Password reset successfully" };
};

export const forgotPassword = async (data) => {
  const { email } = data;
  if (!email) {
    return { status: 400, message: "Email is required" };
  }

  const accepted = { status: 200, message: "If an eligible account exists, a reset code will be sent to its email address." };
  const user = await prisma.systemUser.findFirst({ where: { email: email.trim().toLowerCase() } });
  if (!user || !user.status || (user.accountStatus && user.accountStatus !== 'active')) return accepted;

  const existingCodes = await prisma.verification.findMany({
    where: {
      emailAddress: user.email,
      verificationType: "Password Reset",
      status: false,
      // Only unexpired codes should block a new reset request.
      expiresAt: { gt: new Date() },
    },
  });

  if (existingCodes.length > 2) {
    return accepted;
  }

  const code = generateSixDigitCode();
  const expiresAt = new Date(Date.now() + PASSWORD_RESET_TTL_MS);

  const resetEmail = await emailTemplates.passwordReset(code, user.firstName, data.lang);

  await prisma.message.create({
    data: {
      message: resetEmail.html,
      textMessage: resetEmail.text,
      recipient: user.email,
      subject: resetEmail.subject,
      status: "PENDING",
      sendCount: 0n,
      createdBy: user.id,
    },
  });

  await prisma.verification.create({
    data: {
      code: hashCode(code),
      verificationType: "Password Reset",
      emailAddress: user.email,
      createdBy: user.id,
      expiresAt,
      status: false,
    },
  });

  return accepted;
};

export const resetPassword = async (data) => {
  const { email, code, newPassword } = data;
  if (!email || !code || !newPassword) {
    return { status: 400, message: "Email, code, and new password are required" };
  }

  const passwordError = validatePassword(newPassword);
  if (passwordError) {
    return { status: 400, message: passwordError };
  }

  const user = await prisma.systemUser.findFirst({ where: { email: email.trim().toLowerCase() } });
  if (!user || !user.status || (user.accountStatus && user.accountStatus !== 'active')) {
    return { status: 400, message: "Invalid reset code" };
  }

  const verification = await prisma.verification.findFirst({
    where: {
      emailAddress: user.email,
      verificationType: "Password Reset",
      status: false,
    },
    orderBy: [{ createdOn: "desc" }, { id: "desc" }],
  });

  if (!verification || !codeMatches(code, verification.code)) {
    return { status: 400, message: "Invalid reset code" };
  }

  if (new Date() > verification.expiresAt) {
    return { status: 400, message: "Reset code has expired" };
  }

  const allPendingCodes = await prisma.verification.findMany({
    where: {
      emailAddress: user.email,
      verificationType: "Password Reset",
      status: false,
    },
  });

  if (allPendingCodes.length > 0) {
    await prisma.verification.updateMany({
      where: {
        emailAddress: user.email,
        verificationType: "Password Reset",
        status: false,
      },
      data: { status: true },
    });
  }

  const hashedPassword = await bcrypt.hash(newPassword, 10);
  await prisma.systemUser.update({
    where: { id: user.id },
    data: {
      password: hashedPassword,
      updatedOn: new Date(),
      updatedBy: user.id,
    },
  });

  return { status: 200, message: "Password reset successfully" };
};

export const updatePassword = async (userId, data) => {
  const { currentPassword, newPassword } = data;
  
  if (!currentPassword || !newPassword) {
    return { status: 400, message: "Current password and new password are required" };
  }

  const user = await prisma.systemUser.findUnique({ where: { id: userId } });
  if (!user) {
    return { status: 404, message: "User not found" };
  }

  const isValidPassword = await bcrypt.compare(currentPassword, user.password);
  if (!isValidPassword) {
    return { status: 422, message: "Current password is incorrect" };
  }

  if (newPassword.length < 8) {
    return { status: 400, message: PASSWORD_REQUIREMENTS_MESSAGE };
  }

  const hashedPassword = await bcrypt.hash(newPassword, 10);
  await prisma.systemUser.update({
    where: { id: user.id },
    data: {
      password: hashedPassword,
      updatedOn: new Date(),
      updatedBy: user.id,
    },
  });

  return { status: 200, message: "Password updated successfully" };
};

/**
 * Self-service account deletion (required by the Play Store / App Store for
 * any app that lets people create an account).
 *
 * The current password is re-checked so a stolen session token cannot destroy
 * an account. Deletion is the same billing-safe soft delete used by admins:
 * the person loses access, PII is erased, and invoices are retained.
 */
export const deleteAccount = async (userId, data = {}) => {
  const { password, confirmation } = data;

  if (!password) {
    return { status: 400, message: "Password is required to delete your account" };
  }
  if (confirmation !== "DELETE" && confirmation !== "delete") {
    return {
      status: 400,
      message: 'Type "DELETE" to confirm account deletion',
    };
  }

  const user = await prisma.systemUser.findUnique({ where: { id: userId } });
  if (!user) {
    return { status: 404, message: "User not found" };
  }
  if (user.accountStatus === "deleted") {
    return { status: 410, message: "This account has already been deleted" };
  }

  const isValidPassword = await bcrypt.compare(password, user.password);
  if (!isValidPassword) {
    return { status: 422, message: "Password is incorrect" };
  }

  const result = await deleteUserAccount({
    user,
    deletedBy: userId,
    source: ACCOUNT_DELETE_SOURCES.SELF,
  });

  return {
    ...result,
    message:
      "Your account has been deleted. Your subscription has been cancelled and billing records have been retained.",
  };
};

/**
 * Forced password change for users still signing in with the admin-issued
 * temporary password. Verifies the temporary password, enforces the same
 * password policy as updatePassword, blocks reuse of the temporary password,
 * and clears the mustChangePassword flag.
 */
export const forceChangePassword = async (userId, data) => {
  const { currentPassword, newPassword } = data;

  if (!currentPassword || !newPassword) {
    return { status: 400, message: "Current password and new password are required" };
  }

  const user = await prisma.systemUser.findUnique({ where: { id: userId } });
  if (!user) {
    return { status: 404, message: "User not found" };
  }

  if (!user.mustChangePassword) {
    return { status: 400, message: "No password change is required for this account" };
  }

  const isValidPassword = await bcrypt.compare(currentPassword, user.password);
  if (!isValidPassword) {
    return { status: 422, message: "Temporary password is incorrect" };
  }

  const passwordError = validatePassword(newPassword);
  if (passwordError) {
    return { status: 400, message: passwordError };
  }
  if (newPassword === currentPassword) {
    return { status: 400, message: "New password must be different from the temporary password" };
  }

  const hashedPassword = await bcrypt.hash(newPassword, 10);
  await prisma.systemUser.update({
    where: { id: user.id },
    data: {
      password: hashedPassword,
      mustChangePassword: false,
      updatedOn: new Date(),
      updatedBy: user.id,
    },
  });

  return { status: 200, message: "Password updated successfully" };
};
