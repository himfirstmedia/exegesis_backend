jest.mock("../services/objectStorage.js", () => ({
  readUiPackObject: jest.fn(),
}));

import { readUiPackObject } from "../services/objectStorage.js";
import { emailTemplates } from "./emailTemplates.js";
import { emailCopy, emailSource, emailPackKeys } from "./email-pack-data.js";

const ENGLISH_SUBJECT = "Your Exegesis Project verification code";

const makePack = (language, translate = (text) => `[${language}] ${text}`) => ({
  schemaVersion: 1,
  revision: emailSource.revision,
  language,
  translations: emailSource.texts.map(translate),
});

describe("emailTemplates localization", () => {
  beforeEach(() => {
    jest.clearAllMocks();
    readUiPackObject.mockResolvedValue(null);
  });

  test("renders clear English HTML and plain-text copy when no language is given", async () => {
    const { subject, html, text } = await emailTemplates.verification("048392", "Jane");
    expect(subject).toBe(ENGLISH_SUBJECT);
    expect(html).toContain("Verify your email address");
    expect(html).toContain("Hello Jane,");
    expect(html).toContain("Your verification code is:");
    expect(html).toContain(">048392<");
    expect(html).toContain("Enter this code on the website or in the app to complete your registration.");
    expect(html).toContain("This code expires in 24 hours. If you did not request this code, you can ignore this email.");
    expect(html).toContain("user-select: all");
    expect(html).not.toContain("onclick=");
    expect(html).not.toContain("<script");
    expect(html).toContain('lang="en"');
    expect(html).toContain(`© ${new Date().getFullYear()} Exegesis Bible App`);
    expect(text).toContain("Verify your email address");
    expect(text).toContain("Your verification code is:\n\n048392");
    expect(text).toContain("This code expires in 24 hours.");
    expect(text).not.toMatch(/<[^>]+>/);
    expect(readUiPackObject).not.toHaveBeenCalled();
  });

  test("renders localized copy from the published pack", async () => {
    readUiPackObject.mockResolvedValue(makePack("fr"));
    const { subject, html, text } = await emailTemplates.verification("123456", "Jane", "fr");
    expect(subject).toBe("[fr] Your Exegesis Project verification code");
    expect(html).toContain("[fr] Your verification code is:");
    expect(html).toContain("[fr] Hello Jane,");
    expect(html).toContain("[fr] This code expires in 24 hours.");
    expect(html).toContain('lang="fr"');
    expect(text).toContain("[fr] Enter this code on the website or in the app to complete your registration.");
    expect(text).toContain("[fr] This code expires in 24 hours.");
    expect(readUiPackObject).toHaveBeenCalledWith(emailPackKeys("fr").final);
  });

  test("regional and unsupported tags resolve before loading", async () => {
    readUiPackObject.mockResolvedValue(makePack("de"));
    const regional = await emailTemplates.verification("1", "A", "de-DE");
    expect(regional.subject).toBe("[de] Your Exegesis Project verification code");
    expect(readUiPackObject).toHaveBeenCalledWith(emailPackKeys("de").final);

    const unsupported = await emailTemplates.verification("1", "A", "zz");
    expect(unsupported.subject).toBe(ENGLISH_SUBJECT);
    expect(readUiPackObject).not.toHaveBeenCalledWith(emailPackKeys("zz").final);
  });

  test("falls back to English when a pack drops a placeholder", async () => {
    const greetingIndex = emailSource.texts.indexOf(emailCopy.verification.greeting);
    readUiPackObject.mockResolvedValue(makePack("es", (text, index) =>
      index === greetingIndex ? "Hola," : `[es] ${text}`));
    const { subject, html } = await emailTemplates.verification("1", "A", "es");
    expect(subject).toBe(ENGLISH_SUBJECT);
    expect(html).toContain("Hello A,");
  });

  test("falls back to English when pack storage fails", async () => {
    readUiPackObject.mockRejectedValueOnce(new Error("r2 unavailable"));
    const { subject } = await emailTemplates.verification("1", "A", "it");
    expect(subject).toBe(ENGLISH_SUBJECT);
  });

  test("localizes the footer year and company together", async () => {
    const year = new Date().getFullYear();
    readUiPackObject.mockResolvedValue(makePack("pt", (text) => {
      if (text === emailCopy.shared.footer) return "© {{year}} - {{company}}";
      if (text === emailCopy.shared.company) return "Aplicativo Bíblia Exegesis";
      return `[pt] ${text}`;
    }));
    const { html } = await emailTemplates.verification("1", "Jane", "pt");
    expect(html).toContain(`© ${year} - Aplicativo Bíblia Exegesis`);
    expect(html).not.toContain("Exegesis Bible App");
  });

  test("escapes interpolated user data", async () => {
    const { html } = await emailTemplates.verification("1", "<script>alert(1)</script>");
    expect(html).toContain("&lt;script&gt;alert(1)&lt;/script&gt;");
    expect(html).not.toContain("<script>alert(1)</script>");
  });

  test("every template returns a plain-text alternative", async () => {
    const templates = {
      verification: ["123456", "Jane"],
      welcome: ["Jane"],
      passwordReset: ["123456", "Jane"],
      accountCreated: [{ firstName: "Jo", username: "johndoe", password: "Xy9!kP2m" }],
      newSupportTicket: [{
        ticket: { ticketCode: "T-100", subject: "Help", category: "Account", priority: "high", messages: [{ body: "Help me" }] },
        reporter: { firstName: "Ann", email: "ann@example.com" }, adminUrl: "https://app.example.com/admin",
      }],
      renewalFailed: [{ deadline: new Date(Date.now() + 86_400_000), sandbox: true }],
      planInvitation: [{
        ownerName: "Ann", planName: "Family", inviteUrl: "https://app.example.com/invite/1",
        expiresAt: new Date(Date.now() + 86_400_000),
      }],
    };
    for (const [name, args] of Object.entries(templates)) {
      const { text } = await emailTemplates[name](...args);
      expect(text).toEqual(expect.any(String));
      expect(text.trim().length).toBeGreaterThan(20);
      expect(text).not.toMatch(/<[^>]+>/);
    }
  });

  test("accountCreated renders credential rows with an English role fallback", async () => {
    const { subject, html } = await emailTemplates.accountCreated({
      firstName: "Jo",
      username: "johndoe",
      password: "Xy9!kP2m",
    });
    expect(subject).toBe("Exegesis Project - Your Account Has Been Created");
    expect(html).toContain("Username");
    expect(html).toContain("Temporary password");
    expect(html).toContain("Xy9!kP2m");
    expect(html).toContain("Member");
  });

  test("newSupportTicket fills the subject token without HTML-escaping it", async () => {
    const { subject, html } = await emailTemplates.newSupportTicket({
      ticket: {
        subject: "Can't sign in",
        ticketCode: "T-100",
        category: "Account",
        priority: "high",
        deviceInfo: "Pixel 6a",
        messages: [{ body: "Help me please" }],
      },
      reporter: { firstName: "Ann", lastName: "Lee", email: "ann@example.com" },
      adminUrl: "https://app.example.com/admin/support",
    });
    expect(subject).toBe("[Support] Can't sign in");
    expect(html).toContain("Ann Lee sent a message through the app.");
    expect(html).toContain("ann@example.com");
    expect(html).toContain("T-100");
    expect(html).toContain("Help me please");
  });
});
