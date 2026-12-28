import { buildMailOptions } from "./email.js";

describe("mail alternatives", () => {
  test("keeps an explicit plain-text version alongside the HTML body", () => {
    const options = buildMailOptions({
      to: "reader@example.com",
      subject: "Your verification code",
      html: "<p>Your verification code is <strong>012345</strong></p>",
      text: "Your verification code is:\n\n012345",
    });
    expect(options.text).toBe("Your verification code is:\n\n012345");
    expect(options.html).toContain("012345");
  });

  test("strips HTML for legacy queued messages without a plain-text column", () => {
    const options = buildMailOptions({
      to: "reader@example.com",
      subject: "Your verification code",
      html: "<p>Your verification code is <strong>012345</strong></p>",
    });
    expect(options.text).toBe("Your verification code is 012345");
  });
});
