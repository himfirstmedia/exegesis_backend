const mockSendMail = jest.fn().mockResolvedValue({ messageId: 'test' });
jest.mock('../config/email.js', () => ({
  getTransporter: () => ({ sendMail: mockSendMail }),
  buildMailOptions: (options) => options,
}));
jest.mock('../config/db.js', () => ({ prisma: {
  message: { findMany: jest.fn(), updateMany: jest.fn() },
} }));

const { sendEmail, processPendingMessages } = require('./emailService.js');
const { prisma } = require('../config/db.js');
const { emailTemplates, EMAIL_LOGO_URL } = require('../utils/emailTemplates.js');

describe('email queue ownership', () => {
  let row;
  beforeEach(() => {
    mockSendMail.mockClear();
    row = { id: 145n, recipient: 'reader@example.com', message: 'Reset', subject: 'Reset',
      status: 'PENDING', sendCount: 0n, failCount: 0, sentOn: null };
    prisma.message.findMany.mockImplementation(async () => [{ ...row }]);
    prisma.message.updateMany.mockImplementation(async ({ where, data }) => {
      if (Object.entries(where).some(([key, value]) => row[key] !== value)) return { count: 0 };
      row = { ...row, ...data, sendCount: row.sendCount + BigInt(data.sendCount?.increment ?? 0) };
      return { count: 1 };
    });
  });

  test('two workers reading one pending reset submit it once', async () => {
    const results = await Promise.all([processPendingMessages(), processPendingMessages()]);
    expect(mockSendMail).toHaveBeenCalledTimes(1);
    expect(results.map(r => r.processed).sort()).toEqual([0, 1]);
    expect(row).toMatchObject({ status: 'SENT', sendCount: 1n, sentOn: expect.any(Date) });
  });

  test('a stale pending snapshot cannot replay a delivered message', async () => {
    const stale = { ...row };
    await processPendingMessages();
    prisma.message.findMany.mockResolvedValueOnce([stale]);
    await processPendingMessages();
    expect(mockSendMail).toHaveBeenCalledTimes(1);
    expect(row.status).toBe('SENT');
  });

  test('a greeting timeout permits a later retry and success clears the old error', async () => {
    mockSendMail.mockRejectedValueOnce(new Error('Greeting never received'));
    await processPendingMessages();
    expect(row).toMatchObject({ status: 'PENDING', failCount: 1, sentOn: null });
    await processPendingMessages();
    expect(row).toMatchObject({ status: 'SENT', sendCount: 2n, lastError: null });
  });

  test('a failed status write after SMTP acceptance never requeues the message', async () => {
    mockSendMail.mockImplementationOnce(async () => {
      prisma.message.updateMany.mockRejectedValueOnce(new Error('write failed'));
    });
    await expect(processPendingMessages()).rejects.toThrow('write failed');
    expect(row.status).toBe('SENDING');
    // Simulate the next scan returning the abandoned claim after its timeout.
    await processPendingMessages();
    expect(mockSendMail).toHaveBeenCalledTimes(1);
    expect(row).toMatchObject({ status: 'FAILED', lastError: expect.stringContaining('Delivery unknown') });
  });
});

const templateArguments = {
  verification: ['123456', 'Reader'],
  welcome: ['Reader'],
  passwordReset: ['123456', 'Reader'],
  accountCreated: [{ firstName: 'Reader', username: 'reader', password: 'temporary', role: 'Member' }],
  newSupportTicket: [{
    ticket: { ticketCode: 'TEST-1', subject: 'Help', category: 'General', priority: 'Normal', messages: [{ body: 'Help please' }] },
    reporter: { firstName: 'Reader', email: 'reader@example.com' },
    adminUrl: 'https://app.exegesisproject.org/admin',
  }],
  renewalFailed: [{ deadline: new Date(Date.now() + 86_400_000), sandbox: true }],
  planInvitation: [{
    ownerName: 'Reader',
    planName: 'Sower',
    inviteUrl: 'https://app.exegesisproject.org/invite/TEST-1',
    expiresAt: new Date(Date.now() + 86_400_000),
  }],
};

test.each(Object.keys(emailTemplates))('%s sends the remote logo without an attachment', async (name) => {
  mockSendMail.mockClear();
  expect(templateArguments[name]).toBeDefined();
  const template = await emailTemplates[name](...templateArguments[name]);
  await sendEmail('reader@example.com', template.subject, template.html, template.text);
  const options = mockSendMail.mock.calls[0][0];
  expect(options.text).toBe(template.text);
  expect(options.html).toContain(`src="${EMAIL_LOGO_URL}"`);
  expect(options.html).not.toContain('cid:');
  expect(options.html).not.toContain('/assets/logo.png');
  expect(options.html).not.toContain('data:image/');
  expect(options.html.match(/<img\b/g)).toHaveLength(1);
  expect(options.html.match(/<h1\b/g)).toHaveLength(1);
  expect(options.attachments).toBeUndefined();
});
