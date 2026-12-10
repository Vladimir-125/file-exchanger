import assert from 'node:assert/strict';
import net from 'node:net';
import { test } from 'node:test';
import { loadConfig } from '../src/config.ts';
import { createMailer } from '../src/services/mailer.ts';

const cfg = (env: Record<string, string> = {}) => loadConfig({ APP_SECRET: 'ab'.repeat(32), ...env });

test('without SMTP_URL the mail, link included, is written to the log instead', async () => {
  const lines: unknown[][] = [];
  const orig = console.log;
  console.log = (...args: unknown[]) => void lines.push(args);
  try {
    await createMailer(cfg()).send({ to: 'a@example.com', subject: 'Confirm your email', text: 'open https://x.test/confirm/abc' });
  } finally {
    console.log = orig;
  }
  assert.equal(lines.length, 1);
  const out = String(lines[0]![0]);
  assert.match(out, /SMTP_URL not set/);
  assert.match(out, /to=a@example\.com/);
  assert.match(out, /https:\/\/x\.test\/confirm\/abc/);
});

/** A minimal SMTP server that accepts one session and records the envelope and the message. */
async function fakeSmtp() {
  const got = { from: '', to: [] as string[], data: '' };
  const server = net.createServer((sock) => {
    let buf = '';
    let inData = false;
    sock.write('220 fake ESMTP\r\n');
    sock.on('data', (chunk) => {
      buf += chunk.toString('utf8');
      for (;;) {
        if (inData) {
          const end = buf.indexOf('\r\n.\r\n');
          if (end < 0) return;
          got.data = buf.slice(0, end);
          buf = buf.slice(end + 5);
          inData = false;
          sock.write('250 queued\r\n');
          continue;
        }
        const nl = buf.indexOf('\r\n');
        if (nl < 0) return;
        const line = buf.slice(0, nl);
        buf = buf.slice(nl + 2);
        const cmd = line.slice(0, 4).toUpperCase();
        if (cmd === 'EHLO' || cmd === 'HELO') sock.write('250 fake\r\n');
        else if (cmd === 'MAIL') (got.from = line), sock.write('250 ok\r\n');
        else if (cmd === 'RCPT') got.to.push(line), sock.write('250 ok\r\n');
        else if (cmd === 'DATA') (inData = true), sock.write('354 go on\r\n');
        else if (cmd === 'QUIT') sock.end('221 bye\r\n');
        else sock.write('250 ok\r\n');
      }
    });
    sock.on('error', () => {});
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address() as net.AddressInfo;
  return { got, port, close: () => new Promise<void>((resolve) => server.close(() => resolve())) };
}

test('with SMTP_URL the mail goes out over SMTP from MAIL_FROM', async (t) => {
  const smtp = await fakeSmtp();
  t.after(() => smtp.close());
  const mailer = createMailer(
    cfg({ SMTP_URL: `smtp://127.0.0.1:${smtp.port}?ignoreTLS=true`, MAIL_FROM: 'Files <files@x.test>' }),
  );
  await mailer.send({ to: 'bob@example.com', subject: 'Confirm your email', text: 'link: https://x.test/confirm/abc' });
  assert.match(smtp.got.from, /<files@x\.test>/);
  assert.deepEqual(smtp.got.to.map((l) => l.match(/<(.*)>/)![1]), ['bob@example.com']);
  assert.match(smtp.got.data, /^Subject: Confirm your email$/m);
  assert.match(smtp.got.data, /^From: Files <files@x\.test>$/m);
  assert.match(smtp.got.data, /https:\/\/x\.test\/confirm\/abc/);
});

test('an SMTP failure rejects the send', async () => {
  const closed = net.createServer();
  await new Promise<void>((resolve) => closed.listen(0, '127.0.0.1', resolve));
  const { port } = closed.address() as net.AddressInfo;
  await new Promise<void>((resolve) => closed.close(() => resolve())); // nothing listens there now
  const mailer = createMailer(cfg({ SMTP_URL: `smtp://127.0.0.1:${port}` }));
  await assert.rejects(mailer.send({ to: 'x@example.com', subject: 's', text: 't' }));
});
