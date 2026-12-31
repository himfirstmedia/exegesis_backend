const mockStripeCustomerCreate = jest.fn();

jest.mock("stripe", () => ({
  __esModule: true,
  default: jest.fn(() => ({
    customers: { create: mockStripeCustomerCreate },
  })),
}));

jest.mock("../../../config/db.js", () => ({
  prisma: {
    $queryRaw: jest.fn(),
    systemUser: {
      findFirst: jest.fn(),
      findUnique: jest.fn(),
      create: jest.fn(),
      update: jest.fn(),
    },
    verification: {
      update: jest.fn(),
      findFirst: jest.fn(),
      findMany: jest.fn(),
      create: jest.fn(),
      updateMany: jest.fn(),
    },
    role: { findFirst: jest.fn() },
    activity: { create: jest.fn() },
    message: { create: jest.fn() },
  },
}));

jest.mock("../../../services/objectStorage.js", () => ({
  uploadObject: jest.fn(),
  deleteObject: jest.fn(),
  deleteStoredMedia: jest.fn(),
  contentTypeForExtension: jest.fn(),
}));

const { prisma } = require("../../../config/db.js");
const { register, setPassword, verifyAccount, verifyCode, checkEmailAvailability, updateCurrentUser } = require("../service.js");
const {
  generatePasswordSetProof,
  verifyPasswordSetProof,
  generateToken,
  verifyToken,
  generateSixDigitCode,
} = require("../../../utils/helpers.js");

const existingUser = {
  id: "user-1",
  username: "reader",
  email: "reader@example.com",
  firstName: "Read",
  lastName: "Er",
  password: "hashed",
  userRole: 2n,
  emailVerified: false,
  status: true,
  subscriptionTier: "free",
};

describe("onboarding email availability", () => {
  beforeEach(() => {
    jest.clearAllMocks();
    prisma.systemUser.findFirst.mockResolvedValue(null);
  });

  test("normalizes the email and reports an existing account", async () => {
    prisma.systemUser.findFirst.mockResolvedValue({ emailVerified: true });

    const result = await checkEmailAvailability({ email: " Read_Er@Example.COM " });

    expect(prisma.systemUser.findFirst).toHaveBeenCalledWith({
      where: { email: "read_er@example.com" }, select: { emailVerified: true },
    });
    expect(result).toMatchObject({ status: 200, data: { available: false, verified: true } });
  });

  test("reports a new email without creating an account", async () => {
    const result = await checkEmailAvailability({ email: "new@example.com" });

    expect(result).toMatchObject({ status: 200, data: { available: true } });
    expect(prisma.systemUser.create).not.toHaveBeenCalled();
  });

  test("rejects malformed input without querying the database", async () => {
    const result = await checkEmailAvailability({ email: "not-an-email" });

    expect(result.status).toBe(400);
    expect(prisma.systemUser.findFirst).not.toHaveBeenCalled();
  });
});

describe("registration cannot self-assign a privileged role", () => {
  beforeEach(() => {
    jest.clearAllMocks();
    prisma.$queryRaw.mockResolvedValue([]);
    process.env.JWT_SECRET = "auth-security-test-secret";
    prisma.systemUser.findFirst.mockResolvedValue(null);
    prisma.systemUser.create.mockImplementation(async ({ data }) => ({
      ...data,
      id: "new-user",
    }));
    prisma.role.findFirst.mockResolvedValue({ id: 2n, roleName: "USER" });
    prisma.message.create.mockResolvedValue({});
    prisma.verification.create.mockResolvedValue({});
  });

  test("ignores a caller-supplied admin userRole", async () => {
    await register({
      username: "attacker",
      email: "attacker@example.com",
      password: "Str0ng!Passw0rd",
      firstName: "At",
      lastName: "Tacker",
      userRole: 1,
    });

    expect(prisma.systemUser.create).toHaveBeenCalled();
    const { data } = prisma.systemUser.create.mock.calls[0][0];
    expect(Number(data.userRole)).toBe(2);
  });

  test("ignores a caller-supplied admin userRole sent as a string", async () => {
    await register({
      username: "attacker2",
      email: "attacker2@example.com",
      password: "Str0ng!Passw0rd",
      firstName: "At",
      lastName: "Tacker",
      userRole: "1",
    });

    const { data } = prisma.systemUser.create.mock.calls[0][0];
    expect(Number(data.userRole)).toBe(2);
  });

  test("accepts email signup passwords without a symbol", async () => {
    const result = await register({
      username: "newreader",
      email: "newreader@example.com",
      password: "Secure123",
      firstName: "New",
      lastName: "Reader",
    });

    expect(result.status).toBe(200);
    expect(prisma.systemUser.create.mock.calls[0][0].data.password).not.toBe("Secure123");
    expect(prisma.verification.create).toHaveBeenCalledTimes(1);
  });

  test("still rejects email signup passwords missing a required number", async () => {
    const result = await register({
      username: "newreader",
      email: "newreader@example.com",
      password: "NoDigitsHere",
      firstName: "New",
      lastName: "Reader",
    });

    expect(result.status).toBe(400);
    expect(result.message).not.toContain("special character");
    expect(prisma.systemUser.create).not.toHaveBeenCalled();
  });

  test("checks the normalized email again before registration or sending a code", async () => {
    prisma.$queryRaw.mockResolvedValueOnce([{ present: 1 }]);
    const result = await register({
      username: "newreader", email: " Reader@Example.COM ", password: "Secure123",
      firstName: "New", lastName: "Reader",
    });

    expect(prisma.$queryRaw.mock.calls[0][1]).toBe("reader@example.com");
    expect(result).toMatchObject({ status: 409, data: { reason: "email_exists" } });
    expect(prisma.systemUser.create).not.toHaveBeenCalled();
    expect(prisma.verification.create).not.toHaveBeenCalled();
    expect(prisma.message.create).not.toHaveBeenCalled();
  });

  test("reports an email claimed between the duplicate check and signup insert", async () => {
    prisma.systemUser.create.mockRejectedValueOnce({ code: "P2002", meta: { target: ["email"] } });
    const result = await register({
      username: "newreader", email: "reader@example.com", password: "Secure123",
      firstName: "New", lastName: "Reader",
    });
    expect(result).toMatchObject({ status: 409, data: { reason: "email_exists" } });
    expect(prisma.verification.create).not.toHaveBeenCalled();
    expect(prisma.message.create).not.toHaveBeenCalled();
  });
});

describe("set-password requires proof of email control", () => {
  beforeEach(() => {
    jest.clearAllMocks();
    process.env.JWT_SECRET = "auth-security-test-secret";
    prisma.systemUser.findFirst.mockResolvedValue(existingUser);
    prisma.systemUser.update.mockResolvedValue({});
  });

  test("refuses to set a password with only an email address", async () => {
    const result = await setPassword({
      email: "reader@example.com",
      password: "N3w!Password",
    });

    expect(result.status).toBe(400);
    expect(prisma.systemUser.update).not.toHaveBeenCalled();
  });

  test("refuses a proof issued for a different email", async () => {
    const proof = generatePasswordSetProof({
      email: "someone-else@example.com",
      userId: "user-2",
    });

    const result = await setPassword({
      email: "reader@example.com",
      password: "N3w!Password",
      passwordSetProof: proof,
    });

    expect(result.status).toBe(400);
    expect(prisma.systemUser.update).not.toHaveBeenCalled();
  });

  test("refuses a garbage proof", async () => {
    const result = await setPassword({
      email: "reader@example.com",
      password: "N3w!Password",
      passwordSetProof: "not-a-real-proof",
    });

    expect(result.status).toBe(400);
    expect(prisma.systemUser.update).not.toHaveBeenCalled();
  });

  test("sets the password when the proof matches the email", async () => {
    const proof = generatePasswordSetProof({
      email: "reader@example.com",
      userId: "user-1",
    });

    const result = await setPassword({
      email: "reader@example.com",
      password: "N3w!Password",
      passwordSetProof: proof,
    });

    expect(result.status).toBe(200);
    expect(prisma.systemUser.update).toHaveBeenCalled();
  });

  test("the proof is bound to the email and expires", () => {
    const proof = generatePasswordSetProof({
      email: "reader@example.com",
      userId: "user-1",
    });
    const decoded = verifyPasswordSetProof(proof);
    expect(decoded.email).toBe("reader@example.com");
    expect(decoded.exp).toBeGreaterThan(Math.floor(Date.now() / 1000));
  });
});

describe("verify-code issues a password-set proof", () => {
  beforeEach(() => {
    jest.clearAllMocks();
    process.env.JWT_SECRET = "auth-security-test-secret";
    prisma.systemUser.findFirst.mockResolvedValue(existingUser);
    prisma.systemUser.update.mockResolvedValue({});
    prisma.verification.findFirst.mockResolvedValue({
      id: 1n,
      code: require("../../../utils/codes.js").hashCode("123456"),
      expiresAt: new Date(Date.now() + 60_000),
      status: false,
    });
    prisma.verification.findMany.mockResolvedValue([]);
    prisma.verification.updateMany.mockResolvedValue({ count: 0 });
  });

  test.each([
    [null, [], false],
    [{ firstSessionId: "study-1" }, [], true],
    [{ firstSessionId: null }, [], false],
    [{ firstSessionId: null, path: "read" }, [], true],
    [{ firstSessionId: null, path: "plan" }, [], false],
    [null, [{ id: "old-study" }], true],
  ])("returns setup completion for a verified account (%j, %j)", async (labSetupCompletion, exegesisSessions, expected) => {
    prisma.systemUser.findFirst.mockResolvedValueOnce({ ...existingUser, labSetupCompletion, exegesisSessions });
    const result = await verifyAccount({ email: existingUser.email, code: "123456" });
    expect(result.data).toMatchObject({ id: existingUser.id, setupCompleted: expected });
    expect(result.data).not.toHaveProperty("exegesisSessions");
  });

  test("returns a usable proof after a valid code", async () => {
    const result = await verifyCode({
      email: "reader@example.com",
      code: "123456",
    });

    expect(result.status).toBe(200);
    expect(result.data?.passwordSetProof).toEqual(expect.any(String));
  });

  test("only the most recently issued code can be verified", async () => {
    prisma.verification.findFirst.mockResolvedValueOnce({
      id: 2n,
      code: require("../../../utils/codes.js").hashCode("654321"),
      expiresAt: new Date(Date.now() + 60_000),
      status: false,
    });
    const result = await verifyAccount({
      email: "reader@example.com",
      code: "123456",
    });

    expect(prisma.verification.findFirst).toHaveBeenCalledWith({
      where: {
        emailAddress: existingUser.email,
        verificationType: "Email Verification",
        status: false,
      },
      orderBy: [{ createdOn: "desc" }, { id: "desc" }],
    });
    expect(result.status).toBe(400);
    expect(result.message).toBe("Invalid verification code");
  });

  test("does not verify a different address if the account email changed during verification", async () => {
    prisma.systemUser.update.mockRejectedValueOnce(Object.assign(new Error("Record not found"), { code: "P2025" }));

    const result = await verifyCode({ email: existingUser.email, code: "123456" });

    expect(prisma.systemUser.update).toHaveBeenCalledWith({
      where: { id: existingUser.id, email: existingUser.email }, data: { emailVerified: true },
    });
    expect(result.status).toBe(400);
    expect(result.data?.passwordSetProof).toBeUndefined();
  });
});

test("profile updates cannot change the account email", async () => {
  prisma.systemUser.findUnique.mockResolvedValueOnce({ ...existingUser, emailVerified: true });
  prisma.systemUser.update.mockClear();

  const result = await updateCurrentUser(existingUser.id, { email: " New@Example.com " });

  expect(result.status).toBe(400);
  expect(prisma.systemUser.update).not.toHaveBeenCalled();
});

test("a full profile can update other fields without rewriting the email or verification", async () => {
  prisma.systemUser.findUnique.mockResolvedValueOnce({ ...existingUser, emailVerified: true });
  prisma.systemUser.update.mockResolvedValueOnce({});
  const result = await updateCurrentUser(existingUser.id, { email: existingUser.email, firstName: "Jane" });
  expect(result.status).toBe(200);
  const { data } = prisma.systemUser.update.mock.lastCall[0];
  expect(data.firstName).toBe("Jane");
  expect(data).not.toHaveProperty("email");
  expect(data).not.toHaveProperty("emailVerified");
});

describe("tokens and codes are not predictable", () => {
  beforeEach(() => {
    process.env.JWT_SECRET = "auth-security-test-secret";
  });

  test("generated tokens carry an expiry", () => {
    const token = generateToken({ id: "u1", username: "u", email: "e@x.com", userRole: 2 });
    const decoded = verifyToken(token);
    expect(decoded.exp).toBeGreaterThan(Math.floor(Date.now() / 1000));
  });

  test("a token expires once its window has passed", () => {
    const previous = process.env.JWT_EXPIRES_IN;
    process.env.JWT_EXPIRES_IN = "1s";
    jest.resetModules();
    // helpers.js reads JWT_EXPIRES_IN at import time.
    const { generateToken: freshGenerate } = require("../../../utils/helpers.js");
    const token = freshGenerate({ id: "u1", username: "u", email: "e@x.com", userRole: 2 });
    const decoded = require("jsonwebtoken").decode(token);
    expect(decoded.exp - decoded.iat).toBe(1);
    if (previous === undefined) delete process.env.JWT_EXPIRES_IN;
    else process.env.JWT_EXPIRES_IN = previous;
  });

  test("verification codes are six digits and vary between calls", () => {
    const codes = new Set();
    for (let i = 0; i < 50; i++) {
      const code = generateSixDigitCode();
      expect(code).toMatch(/^\d{6}$/);
      codes.add(code);
    }
    // A predictable generator would collapse to a handful of values.
    expect(codes.size).toBeGreaterThan(40);
  });
});
